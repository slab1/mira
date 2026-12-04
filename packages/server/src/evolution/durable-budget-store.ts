/**
 * Durable Budget Store - SQLite-backed atomic budget accounting
 *
 * Addresses P1: "Cost counters reset after restart" from the risk mitigation plan.
 * Provides atomic budget reservation, settlement, and reconciliation.
 *
 * This is the AUTHORITATIVE budget store for long-running autonomous platforms.
 * When used, in-memory counters in resources.ts become a best-effort cache.
 */

import type { MiraDB } from '../storage/db.js'
import type { BudgetCaps } from './resources.js'

export interface BudgetScope {
  tenant: string
  agent: string
  mission: string
  day: string
}

export interface BudgetReservation {
  id: string
  scope: BudgetScope
  reservedUSD: number
  actualUSD: number | null
  state: 'reserved' | 'settled' | 'released' | 'expired'
  reason?: string
  createdAt: number
  settledAt?: number
  expiresAt: number
}

export interface BudgetSpend {
  tenant: number
  agent: number
  mission: number
  daily: number
}

export interface ReservationOptions {
  idempotencyKey?: string
  ttlMs?: number
}

export interface BudgetStoreConfig {
  failClosed: boolean
  defaultTtlMs: number
  maxTtlMs: number
}

const DEFAULT_CONFIG: BudgetStoreConfig = {
  failClosed: true,
  defaultTtlMs: 3600000, // 1 hour
  maxTtlMs: 86400000, // 24 hours
}

/**
 * Durable budget store for atomic budget accounting.
 * Uses Bun's native SQLite with WAL mode for concurrent access.
 */
export class DurableBudgetStore {
  private initialized = false
  private config: BudgetStoreConfig

  constructor(
    private db: MiraDB,
    config: Partial<BudgetStoreConfig> = {},
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.init().catch(console.error)
  }

  async init(): Promise<void> {
    if (this.initialized) return

    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS budget_caps (
        tenant TEXT PRIMARY KEY,
        per_task REAL NOT NULL,
        per_agent REAL NOT NULL,
        per_mission REAL NOT NULL,
        daily REAL NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)

    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS budget_reservations (
        id TEXT PRIMARY KEY,
        scope_tenant TEXT NOT NULL,
        scope_agent TEXT NOT NULL,
        scope_mission TEXT NOT NULL,
        scope_day TEXT NOT NULL,
        reserved_usd REAL NOT NULL,
        actual_usd REAL,
        state TEXT NOT NULL,
        reason TEXT,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        settled_at INTEGER,
        expires_at INTEGER NOT NULL
      )
    `)

    this.db.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_budget_reservations_scope 
      ON budget_reservations(scope_tenant, scope_agent, scope_mission, scope_day)
    `)

    this.db.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_budget_reservations_state 
      ON budget_reservations(state)
    `)

    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS budget_spend (
        tenant TEXT NOT NULL,
        agent TEXT NOT NULL,
        mission TEXT NOT NULL,
        day TEXT NOT NULL,
        total_usd REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant, agent, mission, day)
      )
    `)

    await this.ensureDefaultCaps()
    this.initialized = true
  }

  private async ensureDefaultCaps(): Promise<void> {
    const row = this.db.sqlite
      .prepare('SELECT COUNT(*) as count FROM budget_caps WHERE tenant = ?')
      .get('default') as { count: number } | null

    if (Number(row?.count) === 0) {
      this.db.sqlite
        .prepare(
          `
        INSERT INTO budget_caps (tenant, per_task, per_agent, per_mission, daily, updated_at) 
        VALUES (?, ?, ?, ?, ?, ?)
      `,
        )
        .run('default', 0.5, 10, 20, 50, Date.now())
    }
  }

  async getCaps(tenant: string = 'default'): Promise<BudgetCaps> {
    const row = this.db.sqlite
      .prepare('SELECT per_task, per_agent, per_mission, daily FROM budget_caps WHERE tenant = ?')
      .get(tenant) as {
      per_task: number
      per_agent: number
      per_mission: number
      daily: number
    } | null

    if (row) {
      return {
        perTask: Number(row.per_task),
        perAgent: Number(row.per_agent),
        perMission: Number(row.per_mission),
        daily: Number(row.daily),
      }
    }

    return {
      perTask: 0.5,
      perAgent: 10,
      perMission: 20,
      daily: 50,
    }
  }

  async setCaps(tenant: string, caps: BudgetCaps): Promise<void> {
    this.db.sqlite
      .prepare(
        `
      INSERT OR REPLACE INTO budget_caps (tenant, per_task, per_agent, per_mission, daily, updated_at) 
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(tenant, caps.perTask, caps.perAgent, caps.perMission, caps.daily, Date.now())
  }

  async reserve(
    scope: BudgetScope,
    amountUSD: number,
    options: ReservationOptions = {},
  ): Promise<BudgetReservation | null> {
    const id = options.idempotencyKey ?? `res_${Date.now()}_${Math.random().toString(36).slice(2)}`
    const ttlMs = options.ttlMs ?? this.config.defaultTtlMs
    const expiresAt = Date.now() + ttlMs

    try {
      this.db.sqlite
        .prepare(
          `
        INSERT INTO budget_reservations 
        (id, scope_tenant, scope_agent, scope_mission, scope_day, reserved_usd, actual_usd, state, reason, idempotency_key, created_at, settled_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          id,
          scope.tenant,
          scope.agent,
          scope.mission,
          scope.day,
          amountUSD,
          null,
          'reserved',
          null,
          options.idempotencyKey ?? null,
          Date.now(),
          null,
          expiresAt,
        )

      const reservation = await this.getReservation(id)
      return reservation
    } catch (e) {
      if (this.config.failClosed) {
        return null
      }
      throw e
    }
  }

  async settle(reservationId: string, actualUSD: number): Promise<boolean> {
    try {
      this.db.sqlite
        .prepare(
          `
        UPDATE budget_reservations 
        SET actual_usd = ?, state = 'settled', settled_at = ?
        WHERE id = ? AND state = 'reserved'
      `,
        )
        .run(actualUSD, Date.now(), reservationId)

      return true
    } catch (e) {
      if (this.config.failClosed) {
        return false
      }
      throw e
    }
  }

  async release(reservationId: string, reason?: string): Promise<boolean> {
    try {
      this.db.sqlite
        .prepare(
          `
        UPDATE budget_reservations 
        SET state = 'released', reason = ?, settled_at = ?
        WHERE id = ? AND state = 'reserved'
      `,
        )
        .run(reason ?? null, Date.now(), reservationId)

      return true
    } catch (e) {
      if (this.config.failClosed) {
        return false
      }
      throw e
    }
  }

  async expireOldReservations(): Promise<number> {
    const now = Date.now()
    const result = this.db.sqlite
      .prepare(
        `
      UPDATE budget_reservations 
      SET state = 'expired', reason = 'TTL expired'
      WHERE state = 'reserved' AND expires_at < ?
    `,
      )
      .run(now)

    return result.changes
  }

  async getReservation(id: string): Promise<BudgetReservation | null> {
    const row = this.db.sqlite
      .prepare('SELECT * FROM budget_reservations WHERE id = ?')
      .get(id) as {
      id: string
      scope_tenant: string
      scope_agent: string
      scope_mission: string
      scope_day: string
      reserved_usd: number
      actual_usd: number | null
      state: string
      reason: string | null
      idempotency_key: string | null
      created_at: number
      settled_at: number | null
      expires_at: number
    } | null

    if (!row) return null

    return {
      id: row.id,
      scope: {
        tenant: row.scope_tenant,
        agent: row.scope_agent,
        mission: row.scope_mission,
        day: row.scope_day,
      },
      reservedUSD: row.reserved_usd,
      actualUSD: row.actual_usd,
      state: row.state as BudgetReservation['state'],
      reason: row.reason ?? undefined,
      createdAt: row.created_at,
      settledAt: row.settled_at ?? undefined,
      expiresAt: row.expires_at,
    }
  }

  async getReservationByIdempotencyKey(key: string): Promise<BudgetReservation | null> {
    const row = this.db.sqlite
      .prepare('SELECT * FROM budget_reservations WHERE idempotency_key = ?')
      .get(key) as {
      id: string
      scope_tenant: string
      scope_agent: string
      scope_mission: string
      scope_day: string
      reserved_usd: number
      actual_usd: number | null
      state: string
      reason: string | null
      idempotency_key: string | null
      created_at: number
      settled_at: number | null
      expires_at: number
    } | null

    if (!row) return null

    return {
      id: row.id,
      scope: {
        tenant: row.scope_tenant,
        agent: row.scope_agent,
        mission: row.scope_mission,
        day: row.scope_day,
      },
      reservedUSD: row.reserved_usd,
      actualUSD: row.actual_usd,
      state: row.state as BudgetReservation['state'],
      reason: row.reason ?? undefined,
      createdAt: row.created_at,
      settledAt: row.settled_at ?? undefined,
      expiresAt: row.expires_at,
    }
  }

  async listReservations(state?: string): Promise<BudgetReservation[]> {
    const sql = state
      ? 'SELECT * FROM budget_reservations WHERE state = ?'
      : 'SELECT * FROM budget_reservations'
    const stmt = this.db.sqlite.prepare(sql)
    const rows = state ? stmt.all(state) : stmt.all()

    return (
      rows as Array<{
        id: string
        scope_tenant: string
        scope_agent: string
        scope_mission: string
        scope_day: string
        reserved_usd: number
        actual_usd: number | null
        state: string
        reason: string | null
        idempotency_key: string | null
        created_at: number
        settled_at: number | null
        expires_at: number
      }>
    ).map((row) => ({
      id: row.id,
      scope: {
        tenant: row.scope_tenant,
        agent: row.scope_agent,
        mission: row.scope_mission,
        day: row.scope_day,
      },
      reservedUSD: row.reserved_usd,
      actualUSD: row.actual_usd,
      state: row.state as BudgetReservation['state'],
      reason: row.reason ?? undefined,
      createdAt: row.created_at,
      settledAt: row.settled_at ?? undefined,
      expiresAt: row.expires_at,
    }))
  }

  async cleanupOldReservations(days: number = 30): Promise<number> {
    const thirtyDaysAgo = Date.now() - days * 24 * 60 * 60 * 1000
    const result = this.db.sqlite
      .prepare(
        `
      DELETE FROM budget_reservations 
      WHERE state IN ('settled', 'released', 'expired') AND created_at < ?
    `,
      )
      .run(thirtyDaysAgo)

    return result.changes
  }

  async checkBudget(scope: BudgetScope, amountUSD: number): Promise<boolean> {
    const caps = await this.getCaps(scope.tenant)

    const row = this.db.sqlite
      .prepare(
        `
      SELECT COALESCE(SUM(reserved_usd), 0) as total 
      FROM budget_reservations 
      WHERE scope_tenant = ? AND scope_agent = ? AND scope_mission = ? AND scope_day = ? 
        AND state IN ('reserved', 'settled')
    `,
      )
      .get(scope.tenant, scope.agent, scope.mission, scope.day) as { total: number } | null

    const currentSpend = row ? Number(row.total) : 0
    const cap = this.getCapForScope(scope, caps)

    return currentSpend + amountUSD <= cap
  }

  async getSpend(scope: BudgetScope): Promise<BudgetSpend> {
    const day = scope.day ?? new Date().toISOString().slice(0, 10)

    const row = this.db.sqlite
      .prepare(
        'SELECT tenant, agent, mission, day, total_usd FROM budget_spend WHERE tenant = ? AND day = ?',
      )
      .get(scope.tenant, day) as {
      tenant: number
      agent: number
      mission: number
      day: string
      total_usd: number
    } | null

    if (row) {
      return {
        tenant: row.tenant,
        agent: row.agent,
        mission: row.mission,
        daily: row.total_usd,
      }
    }

    return {
      tenant: 0,
      agent: 0,
      mission: 0,
      daily: 0,
    }
  }

  async recordSpend(scope: BudgetScope): Promise<void> {
    const day = scope.day ?? new Date().toISOString().slice(0, 10)
    const now = Date.now()

    this.db.sqlite
      .prepare(
        `
      DELETE FROM budget_spend WHERE day = ?
    `,
      )
      .run(day)

    const reservations = await this.listReservations()
    for (const r of reservations) {
      const effective = r.actualUSD ?? r.reservedUSD
      this.db.sqlite
        .prepare(
          `
        INSERT INTO budget_spend (tenant, agent, mission, day, total_usd, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
        )
        .run(r.scope.tenant, r.scope.agent, r.scope.mission, day, effective, now)
    }
  }

  async getTotalSpend(scope: BudgetScope): Promise<number> {
    const day = scope.day ?? new Date().toISOString().slice(0, 10)

    const row = this.db.sqlite
      .prepare(
        `
      SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN actual_usd ELSE reserved_usd END), 0) as total 
      FROM budget_reservations 
      WHERE scope_tenant = ? AND scope_agent = ? AND scope_mission = ? AND scope_day = ?
        AND state IN ('reserved', 'settled')
    `,
      )
      .get(scope.tenant, scope.agent, scope.mission, day) as { total: number } | null

    return row ? Number(row.total) : 0
  }

  async getEffectiveSpend(scope: BudgetScope): Promise<number> {
    const day = scope.day ?? new Date().toISOString().slice(0, 10)

    const row = this.db.sqlite
      .prepare(
        `
      SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN actual_usd ELSE reserved_usd END), 0) as total 
      FROM budget_reservations 
      WHERE scope_tenant = ? AND scope_agent = ? AND scope_mission = ? AND scope_day = ?
        AND state IN ('reserved', 'settled')
    `,
      )
      .get(scope.tenant, scope.agent, scope.mission, day) as { total: number } | null

    return row ? Number(row.total) : 0
  }

  async getBudgetHealth(scope: BudgetScope): Promise<{
    caps: BudgetCaps
    currentSpend: number
    reservations: BudgetReservation[]
  }> {
    const caps = await this.getCaps(scope.tenant)
    const currentSpend = await this.getTotalSpend(scope)
    const reservations = await this.listReservations()

    return { caps, currentSpend, reservations }
  }

  private getCapForScope(scope: BudgetScope, caps: BudgetCaps): number {
    if (scope.mission) return caps.perMission
    if (scope.agent) return caps.perAgent
    return caps.daily
  }
}
