/**
 * Cost Tracker for Mira
 *
 * Provides atomic budget tracking with:
 * - Per-tenant cost accounting
 * - Budget reservations and releases
 * - Usage reporting and optimization suggestions
 * - SQLite-backed durability
 */

import { Database } from 'bun:sqlite'
import { getLogger } from '../logger'

import { estimateCostUSD } from '../session/helpers.js'

const logger = getLogger('cost')

export const PRICING_CATALOG_VERSION = '2026.12.1'

// ============================================================================
// Types
// ============================================================================

export interface CostConfig {
  dbPath: string
  defaultBudget: number
  budgetWarningThreshold: number // Percentage (0-100)
  budgetCriticalThreshold: number // Percentage (0-100)
}

export interface TenantBudget {
  tenantId: string
  allocated: number
  used: number
  reserved: number
  available: number
  warningThreshold: number
  criticalThreshold: number
}

export interface CostRecord {
  id: string
  tenantId: string
  operation: string
  amount: number
  timestamp: string
  metadata: Record<string, unknown>
}

export interface Reservation {
  id: string
  tenantId: string
  amount: number
  purpose: string
  createdAt: string
  expiresAt?: string
  released: boolean
  releasedAt?: string
}

export interface CostReport {
  tenantId: string
  period: string
  totalUsed: number
  totalReserved: number
  operations: Record<string, { count: number; total: number }>
  topOperations: Array<{ operation: string; count: number; total: number }>
}

export interface CostAttributionBreakdown {
  pricingVersion: string
  tenantId: string
  period: string
  totalUSD: number
  totalInputTokens: number
  totalOutputTokens: number
  byModel: Record<string, { runs: number; usd: number; inputTokens: number; outputTokens: number }>
  byAgent: Record<string, { runs: number; usd: number }>
  bySession: Record<string, { runs: number; usd: number }>
}

export interface BudgetCircuitBreakerStatus {
  tenantId: string
  tripped: boolean
  status: 'healthy' | 'warning' | 'critical' | 'exhausted'
  usagePercent: number
  available: number
  reason?: string
}

export interface BudgetStatus {
  tenantId: string
  allocated: number
  used: number
  reserved: number
  available: number
  usagePercent: number
  status: 'healthy' | 'warning' | 'critical' | 'exhausted'
  suggestions: string[]
}

// ============================================================================
// Default Configuration
// ============================================================================

const DEFAULT_CONFIG: CostConfig = {
  dbPath: 'cost-tracker.db',
  defaultBudget: 10000, // Default budget in tokens/cents/units
  budgetWarningThreshold: 80,
  budgetCriticalThreshold: 95,
}

// ============================================================================
// Cost Tracker Class
// ============================================================================

export class CostTracker {
  private db: Database
  private config: CostConfig

  constructor(config: Partial<CostConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.db = new Database(this.config.dbPath)
    this.initializeDatabase()
  }

  /**
   * Initialize database schema
   */
  private initializeDatabase(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        tenant_id TEXT PRIMARY KEY,
        allocated INTEGER NOT NULL DEFAULT ${this.config.defaultBudget},
        used INTEGER NOT NULL DEFAULT 0,
        reserved INTEGER NOT NULL DEFAULT 0,
        warning_threshold INTEGER NOT NULL DEFAULT ${this.config.budgetWarningThreshold},
        critical_threshold INTEGER NOT NULL DEFAULT ${this.config.budgetCriticalThreshold},
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cost_records (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        amount INTEGER NOT NULL,
        timestamp TEXT NOT NULL DEFAULT (datetime('now')),
        metadata TEXT NOT NULL DEFAULT '{}',
        FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
      )
    `)

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reservations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        purpose TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT,
        released BOOLEAN NOT NULL DEFAULT FALSE,
        released_at TEXT,
        FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
      )
    `)

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cost_records_tenant ON cost_records(tenant_id)
    `)

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cost_records_timestamp ON cost_records(timestamp)
    `)

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_reservations_tenant ON reservations(tenant_id)
    `)

    logger.info('Cost tracker database initialized')
  }

  /**
   * Ensure a tenant exists
   */
  private ensureTenant(tenantId: string): void {
    const existing = this.db.query('SELECT 1 FROM tenants WHERE tenant_id = ?').get(tenantId) as {
      '1': number
    } | null
    if (!existing) {
      this.db.exec(
        'INSERT INTO tenants (tenant_id, allocated, used, reserved, warning_threshold, critical_threshold) VALUES (?, ?, 0, 0, ?, ?)',
        [
          tenantId,
          this.config.defaultBudget,
          this.config.budgetWarningThreshold,
          this.config.budgetCriticalThreshold,
        ],
      )
      logger.info('Created new tenant', { tenantId })
    }
  }

  /**
   * Get tenant budget
   */
  getTenantBudget(tenantId: string): TenantBudget {
    this.ensureTenant(tenantId)

    const row = this.db
      .query(
        `
      SELECT allocated, used, reserved, warning_threshold, critical_threshold 
      FROM tenants 
      WHERE tenant_id = ?
    `,
      )
      .get(tenantId) as {
      allocated: number
      used: number
      reserved: number
      warning_threshold: number
      critical_threshold: number
    }

    return {
      tenantId,
      allocated: row.allocated,
      used: row.used,
      reserved: row.reserved,
      available: row.allocated - row.used - row.reserved,
      warningThreshold: row.warning_threshold,
      criticalThreshold: row.critical_threshold,
    }
  }

  /**
   * Record a cost for a tenant
   */
  recordCost(
    tenantId: string,
    operation: string,
    amount: number,
    metadata: Record<string, unknown> = {},
  ): CostRecord {
    this.ensureTenant(tenantId)

    const id = this.generateId()
    const timestamp = new Date().toISOString()
    const metadataJson = JSON.stringify(metadata)

    // Start transaction for atomic update
    const tx = this.db.transaction(() => {
      // Update tenant used amount
      this.db.exec(
        "UPDATE tenants SET used = used + ?, updated_at = datetime('now') WHERE tenant_id = ?",
        [amount, tenantId],
      )

      // Insert cost record
      this.db.exec(
        'INSERT INTO cost_records (id, tenant_id, operation, amount, timestamp, metadata) VALUES (?, ?, ?, ?, ?, ?)',
        [id, tenantId, operation, amount, timestamp, metadataJson],
      )
    })

    tx()

    const record: CostRecord = {
      id,
      tenantId,
      operation,
      amount,
      timestamp,
      metadata,
    }

    logger.info('Cost recorded', { tenantId, operation, amount, recordId: id })

    return record
  }

  /**
   * Attribute model token usage using Mira's versioned pricing catalog and record it
   * across org/user/session/agent/model/tool dimensions. Amount is stored in micro-cents
   * (1 USD = 100_000 units) or token units so integer accounting stays exact.
   */
  attributeModelCost(input: {
    tenantId?: string
    orgId?: string
    userId?: string
    sessionId?: string
    agent?: string
    model: string
    tool?: string
    inputTokens: number
    outputTokens: number
  }): { record: CostRecord; costUSD: number; pricingVersion: string } {
    const tenantId = input.tenantId ?? input.orgId ?? input.userId ?? 'default'
    const costUSD = estimateCostUSD(input.model, input.inputTokens, input.outputTokens)
    const microUnits = Math.max(1, Math.round(costUSD * 100_000))
    const record = this.recordCost(tenantId, input.tool ? `tool:${input.tool}` : `model:${input.model}`, microUnits, {
      pricingVersion: PRICING_CATALOG_VERSION,
      orgId: input.orgId ?? null,
      userId: input.userId ?? null,
      sessionId: input.sessionId ?? null,
      agent: input.agent ?? 'default',
      model: input.model,
      tool: input.tool ?? null,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      costUSD,
    })
    return { record, costUSD, pricingVersion: PRICING_CATALOG_VERSION }
  }

  /**
   * Reserve budget for a tenant
   * Returns true if reservation was successful, false if budget exhausted
   */
  reserveBudget(
    tenantId: string,
    amount: number,
    purpose: string,
    expiresAt?: Date,
  ): Reservation | null {
    this.ensureTenant(tenantId)

    const budget = this.getTenantBudget(tenantId)

    if (budget.available < amount) {
      logger.warn('Budget reservation failed - insufficient funds', {
        tenantId,
        requested: amount,
        available: budget.available,
      })
      return null
    }

    const id = this.generateId()
    const createdAt = new Date().toISOString()
    const expiresAtStr = expiresAt ? expiresAt.toISOString() : undefined

    // Start transaction for atomic reservation
    const tx = this.db.transaction(() => {
      // Update tenant reserved amount
      this.db.exec(
        "UPDATE tenants SET reserved = reserved + ?, updated_at = datetime('now') WHERE tenant_id = ?",
        [amount, tenantId],
      )

      // Insert reservation
      this.db.exec(
        'INSERT INTO reservations (id, tenant_id, amount, purpose, created_at, expires_at, released) VALUES (?, ?, ?, ?, ?, ?, FALSE)',
        [id, tenantId, amount, purpose, createdAt, expiresAtStr ?? null],
      )
    })

    tx()

    const reservation: Reservation = {
      id,
      tenantId,
      amount,
      purpose,
      createdAt,
      expiresAt: expiresAtStr,
      released: false,
    }

    logger.info('Budget reserved', { tenantId, amount, purpose, reservationId: id })

    return reservation
  }

  /**
   * Release a reserved budget
   */
  releaseReservation(reservationId: string): boolean {
    const reservation = this.db
      .query(
        `
      SELECT tenant_id, amount FROM reservations 
      WHERE id = ? AND released = FALSE
    `,
      )
      .get(reservationId) as { tenant_id: string; amount: number } | null

    if (!reservation) {
      logger.warn('Reservation not found or already released', { reservationId })
      return false
    }

    const releasedAt = new Date().toISOString()

    // Start transaction for atomic release
    const tx = this.db.transaction(() => {
      // Update tenant reserved amount
      this.db.exec(
        "UPDATE tenants SET reserved = reserved - ?, updated_at = datetime('now') WHERE tenant_id = ?",
        [reservation.amount, reservation.tenant_id],
      )

      // Mark reservation as released
      this.db.exec('UPDATE reservations SET released = TRUE, released_at = ? WHERE id = ?', [
        releasedAt,
        reservationId,
      ])
    })

    tx()

    logger.info('Reservation released', {
      reservationId,
      tenantId: reservation.tenant_id,
      amount: reservation.amount,
    })

    return true
  }

  /**
   * Release all reservations for a tenant
   */
  releaseAllReservations(tenantId: string): number {
    const reservations = this.db
      .query(
        `
      SELECT id, amount FROM reservations 
      WHERE tenant_id = ? AND released = FALSE
    `,
      )
      .all(tenantId) as Array<{ id: string; amount: number }>

    if (reservations.length === 0) {
      return 0
    }

    const totalAmount = reservations.reduce((sum, r) => sum + r.amount, 0)
    const releasedAt = new Date().toISOString()

    // Start transaction for atomic release
    const tx = this.db.transaction(() => {
      // Update tenant reserved amount
      this.db.exec(
        "UPDATE tenants SET reserved = reserved - ?, updated_at = datetime('now') WHERE tenant_id = ?",
        [totalAmount, tenantId],
      )

      // Mark all reservations as released
      this.db.exec(
        'UPDATE reservations SET released = TRUE, released_at = ? WHERE tenant_id = ? AND released = FALSE',
        [releasedAt, tenantId],
      )
    })

    tx()

    logger.info('All reservations released for tenant', {
      tenantId,
      count: reservations.length,
      totalAmount,
    })

    return reservations.length
  }

  /**
   * Get budget status for a tenant
   */
  getBudgetStatus(tenantId: string): BudgetStatus {
    const budget = this.getTenantBudget(tenantId)
    const usagePercent = budget.allocated > 0 ? ((budget.used + budget.reserved) / budget.allocated) * 100 : 100

    let status: 'healthy' | 'warning' | 'critical' | 'exhausted'
    const suggestions: string[] = []

    if (usagePercent >= 100) {
      status = 'exhausted'
      suggestions.push('Budget exhausted - no more operations can be performed')
    } else if (usagePercent >= budget.criticalThreshold) {
      status = 'critical'
      suggestions.push(
        `Budget critically low (${usagePercent.toFixed(1)}%) - consider increasing budget`,
      )
    } else if (usagePercent >= budget.warningThreshold) {
      status = 'warning'
      suggestions.push(`Budget approaching limit (${usagePercent.toFixed(1)}%) - monitor usage`)
    } else {
      status = 'healthy'
      if (usagePercent > 50) {
        suggestions.push('Budget usage is moderate - consider optimizing operations')
      }
    }

    // Add optimization suggestions
    if (budget.reserved > 0) {
      suggestions.push(`Consider releasing unused reservations (${budget.reserved} units reserved)`)
    }

    return {
      tenantId,
      allocated: budget.allocated,
      used: budget.used,
      reserved: budget.reserved,
      available: budget.available,
      usagePercent,
      status,
      suggestions,
    }
  }

  checkBudgetCircuitBreaker(tenantId = 'default'): BudgetCircuitBreakerStatus {
    const st = this.getBudgetStatus(tenantId)
    const tripped = st.status === 'exhausted' || st.available <= 0
    return {
      tenantId,
      tripped,
      status: st.status,
      usagePercent: Number(st.usagePercent.toFixed(2)),
      available: st.available,
      ...(tripped
        ? {
            reason: `Budget circuit breaker tripped for "${tenantId}" (${st.usagePercent.toFixed(1)}% utilized, ${st.available} remaining)`,
          }
        : {}),
    }
  }

  private periodCutoffIso(period: 'day' | 'week' | 'month' | 'all'): string | null {
    if (period === 'all') return null
    const now = new Date()
    let startDate: Date
    switch (period) {
      case 'day':
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        break
      case 'week':
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
        break
      case 'month':
        startDate = new Date(now.getFullYear(), now.getMonth() - 1, now.getDate())
        break
    }
    return startDate.toISOString()
  }

  /**
   * Generate cost report for a tenant
   */
  getCostReport(tenantId: string, period: 'day' | 'week' | 'month' | 'all' = 'all'): CostReport {
    this.ensureTenant(tenantId)

    const cutoff = this.periodCutoffIso(period)
    const rows = (
      cutoff
        ? this.db
            .query(
              `SELECT operation, amount, metadata FROM cost_records
               WHERE tenant_id = ? AND timestamp >= datetime(?)
               ORDER BY timestamp DESC`,
            )
            .all(tenantId, cutoff)
        : this.db
            .query(
              `SELECT operation, amount, metadata FROM cost_records
               WHERE tenant_id = ?
               ORDER BY timestamp DESC`,
            )
            .all(tenantId)
    ) as Array<{ operation: string; amount: number; metadata: string }>

    const operations: Record<string, { count: number; total: number }> = {}
    for (const row of rows) {
      if (!operations[row.operation]) {
        operations[row.operation] = { count: 0, total: 0 }
      }
      operations[row.operation].count++
      operations[row.operation].total += row.amount
    }

    const sortedOperations = Object.entries(operations)
      .sort(([, a], [, b]) => b.total - a.total)
      .slice(0, 10)
      .map(([operation, stats]) => ({ operation, ...stats }))

    const totalUsed = rows.reduce((sum, row) => sum + row.amount, 0)
    const totalReserved = this.getTenantBudget(tenantId).reserved

    return {
      tenantId,
      period,
      totalUsed,
      totalReserved,
      operations,
      topOperations: sortedOperations,
    }
  }

  getAttributionBreakdown(
    tenantId: string,
    period: 'day' | 'week' | 'month' | 'all' = 'all',
  ): CostAttributionBreakdown {
    this.ensureTenant(tenantId)
    const cutoff = this.periodCutoffIso(period)
    const rows = (
      cutoff
        ? this.db
            .query(
              `SELECT operation, amount, metadata FROM cost_records
               WHERE tenant_id = ? AND timestamp >= datetime(?)
               ORDER BY timestamp DESC LIMIT 1000`,
            )
            .all(tenantId, cutoff)
        : this.db
            .query(
              `SELECT operation, amount, metadata FROM cost_records
               WHERE tenant_id = ?
               ORDER BY timestamp DESC LIMIT 1000`,
            )
            .all(tenantId)
    ) as Array<{ operation: string; amount: number; metadata: string }>

    let totalUSD = 0
    let totalInputTokens = 0
    let totalOutputTokens = 0
    const byModel: CostAttributionBreakdown['byModel'] = {}
    const byAgent: CostAttributionBreakdown['byAgent'] = {}
    const bySession: CostAttributionBreakdown['bySession'] = {}

    for (const row of rows) {
      let meta: Record<string, unknown> = {}
      try {
        meta = JSON.parse(row.metadata) as Record<string, unknown>
      } catch {}
      const usd = typeof meta.costUSD === 'number' ? meta.costUSD : row.amount / 100_000
      const inTok = typeof meta.inputTokens === 'number' ? meta.inputTokens : 0
      const outTok = typeof meta.outputTokens === 'number' ? meta.outputTokens : 0
      const model = typeof meta.model === 'string' && meta.model ? meta.model : row.operation
      const agent = typeof meta.agent === 'string' && meta.agent ? meta.agent : 'default'
      const sessionId = typeof meta.sessionId === 'string' && meta.sessionId ? meta.sessionId : 'unscoped'

      totalUSD += usd
      totalInputTokens += inTok
      totalOutputTokens += outTok

      byModel[model] ??= { runs: 0, usd: 0, inputTokens: 0, outputTokens: 0 }
      byModel[model].runs++
      byModel[model].usd += usd
      byModel[model].inputTokens += inTok
      byModel[model].outputTokens += outTok

      byAgent[agent] ??= { runs: 0, usd: 0 }
      byAgent[agent].runs++
      byAgent[agent].usd += usd

      bySession[sessionId] ??= { runs: 0, usd: 0 }
      bySession[sessionId].runs++
      bySession[sessionId].usd += usd
    }

    return {
      pricingVersion: PRICING_CATALOG_VERSION,
      tenantId,
      period,
      totalUSD: Number(totalUSD.toFixed(6)),
      totalInputTokens,
      totalOutputTokens,
      byModel,
      byAgent,
      bySession,
    }
  }

  /**
   * Get all tenants with their budget status
   */
  getAllTenantStatuses(): BudgetStatus[] {
    const tenants = this.db.query('SELECT tenant_id FROM tenants').all() as Array<{
      tenant_id: string
    }>
    return tenants.map((t) => this.getBudgetStatus(t.tenant_id))
  }

  /**
   * Reset a tenant's budget (for testing or periodic reset)
   */
  resetTenantBudget(tenantId: string): void {
    this.ensureTenant(tenantId)

    this.db.exec(
      "UPDATE tenants SET used = 0, reserved = 0, updated_at = datetime('now') WHERE tenant_id = ?",
      [tenantId],
    )

    logger.info('Tenant budget reset', { tenantId })
  }

  /**
   * Get active reservations for a tenant
   */
  getActiveReservations(tenantId: string): Reservation[] {
    const rows = this.db
      .query(
        `
      SELECT id, tenant_id, amount, purpose, created_at, expires_at, released, released_at 
      FROM reservations 
      WHERE tenant_id = ? AND released = FALSE
      ORDER BY created_at DESC
    `,
      )
      .all(tenantId) as Array<{
      id: string
      tenant_id: string
      amount: number
      purpose: string
      created_at: string
      expires_at: string | null
      released: boolean
      released_at: string | null
    }>

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      amount: row.amount,
      purpose: row.purpose,
      createdAt: row.created_at,
      expiresAt: row.expires_at || undefined,
      released: row.released,
      releasedAt: row.released_at || undefined,
    }))
  }

  /**
   * Cleanup expired reservations
   */
  cleanupExpiredReservations(): number {
    const now = new Date().toISOString()

    const expired = this.db
      .query(
        `
      SELECT id, tenant_id, amount FROM reservations 
      WHERE expires_at IS NOT NULL AND expires_at < ? AND released = FALSE
    `,
      )
      .all(now) as Array<{ id: string; tenant_id: string; amount: number }>

    if (expired.length === 0) {
      return 0
    }

    const releasedAt = new Date().toISOString()

    // Start transaction for atomic cleanup
    const tx = this.db.transaction(() => {
      // Update tenant reserved amounts
      for (const reservation of expired) {
        this.db.exec(
          "UPDATE tenants SET reserved = reserved - ?, updated_at = datetime('now') WHERE tenant_id = ?",
          [reservation.amount, reservation.tenant_id],
        )
      }

      // Mark reservations as released
      this.db.exec(
        'UPDATE reservations SET released = TRUE, released_at = ? WHERE expires_at IS NOT NULL AND expires_at < ? AND released = FALSE',
        [releasedAt, now],
      )
    })

    tx()

    logger.info('Cleaned up expired reservations', { count: expired.length })

    return expired.length
  }

  /**
   * Generate a unique ID
   */
  private generateId(): string {
    return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
  }

  /**
   * Close the database connection
   */
  close(): void {
    this.db.close()
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let defaultTracker: CostTracker | null = null

export function getCostTracker(config?: Partial<CostConfig>): CostTracker {
  if (!defaultTracker) {
    defaultTracker = new CostTracker(config)
  }
  return defaultTracker
}

export function resetCostTracker(): void {
  if (defaultTracker) {
    defaultTracker.close()
    defaultTracker = null
  }
}
