/**
 * Idempotency Key Ledger & Side-Effect Replay Journal (Gap 21)
 *
 * Eliminates duplicate non-idempotent side effects when agent tool calls are
 * retried after network/stream glitches or replayed across `session_fork`:
 *  1. Cryptographically derives canonical idempotency tokens via SHA-256 over
 *     `(sessionID, tool, canonicalArgsHash, explicitOrStepKey)`.
 *  2. Stores execution status (`pending` | `completed` | `failed`) and serialized
 *     outputs in SQLite WAL (`tool_idempotency_journal`) or an in-memory store.
 *  3. Coalesces concurrent duplicate invocations with the same idempotency key
 *     and returns cached outputs immediately in passthrough replay mode without
 *     re-executing side effects.
 *  4. Supports `seedFromFork()` so branched sessions inherit completed side-effect
 *     ledger entries cleanly without re-running prior mutations.
 */

import { createHash } from 'node:crypto'
import type { MiraDB } from '../storage/db.js'
import { withSqliteTransaction } from '../storage/retry.js'
import type { JsonValue } from '../types/index.js'

export type JournalEntryStatus = 'pending' | 'completed' | 'failed'

export interface JournalRecord {
  idempotencyKey: string
  sessionID: string
  tool: string
  argsHash: string
  status: JournalEntryStatus
  result?: JsonValue
  error?: string
  createdAt: number
  updatedAt: number
  expiresAt: number
}

export interface IdempotentExecutionResult {
  result: JsonValue
  replayed: boolean
  idempotencyKey: string
}

const DEFAULT_JOURNAL_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const initializedDbs = new WeakSet<object>()

export function canonicalizeJsonValue(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJsonValue(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJsonValue(obj[k])}`).join(',')}}`
}

export function hashToolArgs(args: unknown): string {
  return createHash('sha256').update(canonicalizeJsonValue(args ?? {}), 'utf8').digest('hex')
}

/**
 * Cryptographically derive a deterministic idempotency token for a tool invocation.
 * If the caller supplies an explicit `explicitKey`, scope it cleanly to `(sessionID, tool, argsHash)`.
 */
export function deriveToolIdempotencyKey(opts: {
  sessionID: string
  tool: string
  args: unknown
  explicitKey?: string
  turnSalt?: string
}): { idempotencyKey: string; argsHash: string } {
  const argsHash = hashToolArgs(opts.args)
  const rawToken =
    opts.explicitKey && opts.explicitKey.trim().length > 0
      ? opts.explicitKey.trim()
      : `${opts.sessionID}:${opts.tool}:${argsHash}:${opts.turnSalt ?? 'default'}`
  const idempotencyKey = createHash('sha256')
    .update(`${opts.sessionID}|${opts.tool}|${argsHash}|${rawToken}`, 'utf8')
    .digest('hex')
  return { idempotencyKey, argsHash }
}

export function ensureToolJournalSchema(db: MiraDB): void {
  const sqlite = db?.sqlite
  if (!sqlite || initializedDbs.has(sqlite)) return
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tool_idempotency_journal (
      idempotency_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      args_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tool_idempotency_session_idx
      ON tool_idempotency_journal(session_id, created_at);
    CREATE INDEX IF NOT EXISTS tool_idempotency_expires_idx
      ON tool_idempotency_journal(expires_at);
  `)
  initializedDbs.add(sqlite)
}

export interface JournalStore {
  get(idempotencyKey: string, nowMs: number): JournalRecord | null
  reserve(record: Omit<JournalRecord, 'status' | 'result' | 'error'>): {
    acquired: boolean
    existing?: JournalRecord
  }
  complete(idempotencyKey: string, result: JsonValue, nowMs: number): void
  fail(idempotencyKey: string, error: string, nowMs: number): void
  listBySession(sessionID: string): JournalRecord[]
  seedFork(sourceSessionID: string, targetSessionID: string, nowMs: number): number
  pruneExpired(nowMs: number): number
}

export class InMemoryJournalStore implements JournalStore {
  private readonly records = new Map<string, JournalRecord>()

  get(idempotencyKey: string, nowMs: number): JournalRecord | null {
    const rec = this.records.get(idempotencyKey)
    if (!rec) return null
    if (rec.expiresAt <= nowMs) {
      this.records.delete(idempotencyKey)
      return null
    }
    return { ...rec }
  }

  reserve(record: Omit<JournalRecord, 'status' | 'result' | 'error'>): {
    acquired: boolean
    existing?: JournalRecord
  } {
    const current = this.get(record.idempotencyKey, record.createdAt)
    if (current) {
      // Allow reclaiming a previously failed execution when explicitly re-reserved
      if (current.status === 'failed') {
        const next: JournalRecord = { ...record, status: 'pending' }
        this.records.set(record.idempotencyKey, next)
        return { acquired: true }
      }
      return { acquired: false, existing: current }
    }
    this.records.set(record.idempotencyKey, { ...record, status: 'pending' })
    return { acquired: true }
  }

  complete(idempotencyKey: string, result: JsonValue, nowMs: number): void {
    const existing = this.records.get(idempotencyKey)
    if (!existing) return
    existing.status = 'completed'
    existing.result = result
    existing.error = undefined
    existing.updatedAt = nowMs
  }

  fail(idempotencyKey: string, error: string, nowMs: number): void {
    const existing = this.records.get(idempotencyKey)
    if (!existing) return
    existing.status = 'failed'
    existing.error = error
    existing.updatedAt = nowMs
  }

  listBySession(sessionID: string): JournalRecord[] {
    return [...this.records.values()]
      .filter((r) => r.sessionID === sessionID)
      .map((r) => ({ ...r }))
  }

  seedFork(sourceSessionID: string, targetSessionID: string, nowMs: number): number {
    let count = 0
    for (const r of [...this.records.values()]) {
      if (r.sessionID !== sourceSessionID || r.status !== 'completed') continue
      const derivedKey = createHash('sha256')
        .update(`${targetSessionID}|fork-from|${r.idempotencyKey}`, 'utf8')
        .digest('hex')
      if (!this.records.has(derivedKey)) {
        this.records.set(derivedKey, {
          ...r,
          idempotencyKey: derivedKey,
          sessionID: targetSessionID,
          createdAt: nowMs,
          updatedAt: nowMs,
        })
        count++
      }
    }
    return count
  }

  pruneExpired(nowMs: number): number {
    let pruned = 0
    for (const [k, v] of this.records) {
      if (v.expiresAt <= nowMs) {
        this.records.delete(k)
        pruned++
      }
    }
    return pruned
  }
}

export class SqliteJournalStore implements JournalStore {
  constructor(private readonly db: MiraDB) {
    ensureToolJournalSchema(db)
  }

  private rowToRecord(row: {
    idempotency_key: string
    session_id: string
    tool: string
    args_hash: string
    status: string
    result_json: string | null
    error: string | null
    created_at: number
    updated_at: number
    expires_at: number
  }): JournalRecord {
    return {
      idempotencyKey: row.idempotency_key,
      sessionID: row.session_id,
      tool: row.tool,
      argsHash: row.args_hash,
      status: row.status as JournalEntryStatus,
      result: row.result_json ? (JSON.parse(row.result_json) as JsonValue) : undefined,
      error: row.error ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    }
  }

  get(idempotencyKey: string, nowMs: number): JournalRecord | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT * FROM tool_idempotency_journal WHERE idempotency_key = ? AND expires_at > ? LIMIT 1`,
      )
      .get(idempotencyKey, nowMs) as Parameters<SqliteJournalStore['rowToRecord']>[0] | undefined
    return row ? this.rowToRecord(row) : null
  }

  reserve(record: Omit<JournalRecord, 'status' | 'result' | 'error'>): {
    acquired: boolean
    existing?: JournalRecord
  } {
    return withSqliteTransaction(this.db.sqlite, () => {
      const existingRow = this.db.sqlite
        .prepare(`SELECT * FROM tool_idempotency_journal WHERE idempotency_key = ? LIMIT 1`)
        .get(record.idempotencyKey) as Parameters<SqliteJournalStore['rowToRecord']>[0] | undefined

      if (existingRow) {
        const existing = this.rowToRecord(existingRow)
        if (existing.expiresAt <= record.createdAt || existing.status === 'failed') {
          this.db.sqlite
            .prepare(
              `UPDATE tool_idempotency_journal
                 SET status = 'pending', result_json = NULL, error = NULL, updated_at = ?, expires_at = ?
               WHERE idempotency_key = ?`,
            )
            .run(record.updatedAt, record.expiresAt, record.idempotencyKey)
          return { acquired: true }
        }
        return { acquired: false, existing }
      }

      this.db.sqlite
        .prepare(
          `INSERT INTO tool_idempotency_journal
             (idempotency_key, session_id, tool, args_hash, status, result_json, error, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)`,
        )
        .run(
          record.idempotencyKey,
          record.sessionID,
          record.tool,
          record.argsHash,
          record.createdAt,
          record.updatedAt,
          record.expiresAt,
        )
      return { acquired: true }
    })
  }

  complete(idempotencyKey: string, result: JsonValue, nowMs: number): void {
    this.db.sqlite
      .prepare(
        `UPDATE tool_idempotency_journal
            SET status = 'completed', result_json = ?, error = NULL, updated_at = ?
          WHERE idempotency_key = ?`,
      )
      .run(JSON.stringify(result ?? null), nowMs, idempotencyKey)
  }

  fail(idempotencyKey: string, error: string, nowMs: number): void {
    this.db.sqlite
      .prepare(
        `UPDATE tool_idempotency_journal
            SET status = 'failed', error = ?, updated_at = ?
          WHERE idempotency_key = ?`,
      )
      .run(error.slice(0, 2000), nowMs, idempotencyKey)
  }

  listBySession(sessionID: string): JournalRecord[] {
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM tool_idempotency_journal WHERE session_id = ? ORDER BY created_at ASC`)
      .all(sessionID) as Array<Parameters<SqliteJournalStore['rowToRecord']>[0]>
    return rows.map((r) => this.rowToRecord(r))
  }

  seedFork(sourceSessionID: string, targetSessionID: string, nowMs: number): number {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM tool_idempotency_journal WHERE session_id = ? AND status = 'completed' AND expires_at > ?`,
      )
      .all(sourceSessionID, nowMs) as Array<Parameters<SqliteJournalStore['rowToRecord']>[0]>
    if (rows.length === 0) return 0
    return withSqliteTransaction(this.db.sqlite, () => {
      let inserted = 0
      const stmt = this.db.sqlite.prepare(
        `INSERT OR IGNORE INTO tool_idempotency_journal
           (idempotency_key, session_id, tool, args_hash, status, result_json, error, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, 'completed', ?, NULL, ?, ?, ?)`,
      )
      for (const r of rows) {
        const derivedKey = createHash('sha256')
          .update(`${targetSessionID}|fork-from|${r.idempotency_key}`, 'utf8')
          .digest('hex')
        const res = stmt.run(
          derivedKey,
          targetSessionID,
          r.tool,
          r.args_hash,
          r.result_json,
          nowMs,
          nowMs,
          r.expires_at,
        ) as { changes?: number }
        if ((res.changes ?? 0) > 0) inserted++
      }
      return inserted
    })
  }

  pruneExpired(nowMs: number): number {
    const res = this.db.sqlite
      .prepare(`DELETE FROM tool_idempotency_journal WHERE expires_at <= ?`)
      .run(nowMs) as { changes?: number }
    return Number(res.changes ?? 0)
  }
}

/**
 * Coordinates idempotent execution + passthrough replay of non-idempotent
 * tool calls across retries, network glitches, and session forks.
 */
export class SideEffectReplayJournal {
  private readonly store: JournalStore
  private readonly inflight = new Map<string, Promise<JsonValue>>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(opts: { db?: MiraDB; store?: JournalStore; ttlMs?: number; now?: () => number } = {}) {
    this.store = opts.store ?? (opts.db?.sqlite ? new SqliteJournalStore(opts.db) : new InMemoryJournalStore())
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? DEFAULT_JOURNAL_TTL_MS)
    this.now = opts.now ?? Date.now
  }

  /** Lookup a completed cached side-effect result without executing anything. */
  getReplay(opts: {
    sessionID: string
    tool: string
    args: unknown
    explicitKey?: string
    turnSalt?: string
  }): { hit: boolean; idempotencyKey: string; result?: JsonValue } {
    const { idempotencyKey } = deriveToolIdempotencyKey(opts)
    const existing = this.store.get(idempotencyKey, this.now())
    if (existing && existing.status === 'completed' && existing.result !== undefined) {
      return { hit: true, idempotencyKey, result: existing.result }
    }
    return { hit: false, idempotencyKey }
  }

  /**
   * Execute `fn` exactly once per `(sessionID, tool, canonicalArgsHash, key)`.
   * Subsequent retries or passthrough replays return the stored output without
   * re-triggering side effects; concurrent identical calls share the in-flight promise.
   */
  async runIdempotent(
    opts: {
      sessionID: string
      tool: string
      args: unknown
      explicitKey?: string
      turnSalt?: string
      passthroughOnly?: boolean
      ttlMs?: number
    },
    fn: () => Promise<JsonValue>,
  ): Promise<IdempotentExecutionResult> {
    const { idempotencyKey, argsHash } = deriveToolIdempotencyKey(opts)
    const nowMs = this.now()

    const existingPromise = this.inflight.get(idempotencyKey)
    if (existingPromise) {
      const result = await existingPromise
      return { result, replayed: true, idempotencyKey }
    }

    const cached = this.store.get(idempotencyKey, nowMs)
    if (cached && cached.status === 'completed' && cached.result !== undefined) {
      return { result: cached.result, replayed: true, idempotencyKey }
    }

    if (opts.passthroughOnly) {
      throw new Error(
        `Passthrough replay miss: no completed journal entry for tool "${opts.tool}" (key=${idempotencyKey.slice(0, 12)})`,
      )
    }

    const reservation = this.store.reserve({
      idempotencyKey,
      sessionID: opts.sessionID,
      tool: opts.tool,
      argsHash,
      createdAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + (opts.ttlMs ?? this.ttlMs),
    })

    if (!reservation.acquired && reservation.existing?.status === 'completed' && reservation.existing.result !== undefined) {
      return { result: reservation.existing.result, replayed: true, idempotencyKey }
    }

    const runPromise = (async () => {
      try {
        const result = await fn()
        this.store.complete(idempotencyKey, result, this.now())
        return result
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.store.fail(idempotencyKey, msg, this.now())
        throw err
      } finally {
        this.inflight.delete(idempotencyKey)
      }
    })()

    this.inflight.set(idempotencyKey, runPromise)
    const result = await runPromise
    return { result, replayed: false, idempotencyKey }
  }

  seedFork(sourceSessionID: string, targetSessionID: string): number {
    return this.store.seedFork(sourceSessionID, targetSessionID, this.now())
  }

  listSessionRecords(sessionID: string): JournalRecord[] {
    return this.store.listBySession(sessionID)
  }

  pruneExpired(): number {
    return this.store.pruneExpired(this.now())
  }
}

const journalByDb = new WeakMap<MiraDB, SideEffectReplayJournal>()
const fallbackJournal = new SideEffectReplayJournal()

export function sideEffectJournalFor(db?: MiraDB): SideEffectReplayJournal {
  if (!db || !db.sqlite) return fallbackJournal
  let journal = journalByDb.get(db)
  if (!journal) {
    journal = new SideEffectReplayJournal({ db })
    journalByDb.set(db, journal)
  }
  return journal
}
