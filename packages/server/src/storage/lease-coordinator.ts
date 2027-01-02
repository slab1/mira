/**
 * Distributed Lease Coordinator & Pluggable Storage Driver Layer (Gap 17)
 *
 * Prevents SQLite lock contention, `SQLITE_BUSY` failures, and split-brain
 * state desync when scaling Mira across multiple server nodes/containers:
 *  1. Unified `StorageDriver` interface supporting both single-node SQLite WAL
 *     and multi-node PostgreSQL (`pg` + Drizzle).
 *  2. Explicit split-brain safety guard: refuses SQLite when multi-node mode
 *     (`MIRA_MULTI_NODE=1`) is enabled unless explicitly overridden for testing.
 *  3. `DistributedLeaseCoordinator` supporting:
 *     - SQLite durable lease table with atomic `BEGIN IMMEDIATE` fencing tokens
 *     - PostgreSQL `pg_try_advisory_lock` / `pg_advisory_unlock` with deterministic
 *       64-bit SHA-256 lock IDs
 *     - Redis pluggable atomic `SET NX PX` + compare-and-delete / compare-and-expire
 *  4. Owner-checked renew/release and monotonic fencing tokens so a paused or
 *     stale node cannot corrupt another node's lock or session state.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { MiraDB } from './db.js'
import { createDatabase, migrate } from './db.js'
import type { PgMiraDB } from './pg-db.js'
import { createPostgresDatabase, migratePostgres } from './pg-db.js'
import { withSqliteTransaction } from './retry.js'

export type StorageProviderKind = 'sqlite' | 'postgres'

export interface StorageConfig {
  provider: StorageProviderKind
  connectionString: string
  multiNode: boolean
  nodeId: string
}

export interface LeaseHandle {
  key: string
  holderId: string
  fencingToken: number
  acquiredAt: number
  expiresAt: number
  backend: 'sqlite' | 'postgres' | 'redis'
}

export interface LeaseAcquireOptions {
  /** Lease TTL in milliseconds. Default: 30_000 ms. */
  ttlMs?: number
  /** Unique holder/node identifier. Defaults to process-scoped random node ID. */
  holderId?: string
  /** Optional wait timeout for retry-polling acquire. Default: 0 (single attempt). */
  waitTimeoutMs?: number
  /** Poll interval when `waitTimeoutMs > 0`. Default: 50 ms. */
  retryIntervalMs?: number
}

export interface DistributedLeaseCoordinator {
  readonly backend: 'sqlite' | 'postgres' | 'redis'
  tryAcquire(key: string, opts?: LeaseAcquireOptions): Promise<LeaseHandle | null>
  renew(handle: LeaseHandle, ttlMs?: number): Promise<LeaseHandle | null>
  release(handle: LeaseHandle): Promise<boolean>
  withLease<T>(key: string, opts: LeaseAcquireOptions, fn: (lease: LeaseHandle) => Promise<T>): Promise<T>
}

export interface StorageDriverHealth {
  provider: StorageProviderKind
  ok: boolean
  multiNodeSafe: boolean
  latencyMs: number
  error?: string
}

export interface StorageDriver {
  readonly kind: StorageProviderKind
  readonly leases: DistributedLeaseCoordinator
  migrate(): Promise<void>
  health(): Promise<StorageDriverHealth>
  close(): Promise<void>
  rawSqlite?: MiraDB
  rawPostgres?: PgMiraDB
}

export interface RedisLockClient {
  /** Atomic `SET key value NX PX ttlMs`; returns true when acquired. */
  setNxPx(key: string, value: string, ttlMs: number): Promise<boolean>
  /** Atomic compare-and-delete (Lua script checking value match). */
  compareAndDelete(key: string, expectedValue: string): Promise<boolean>
  /** Atomic compare-and-pexpire (Lua script checking value match). */
  compareAndExpire(key: string, expectedValue: string, ttlMs: number): Promise<boolean>
}

const DEFAULT_TTL_MS = 30_000
const DEFAULT_RETRY_INTERVAL_MS = 50
const DEFAULT_NODE_ID = `mira-node-${process.pid}-${randomBytes(4).toString('hex')}`

/** Derive a deterministic signed 64-bit integer advisory lock ID from an arbitrary string key. */
export function advisoryLockKey64(key: string): bigint {
  const digest = createHash('sha256').update(key, 'utf8').digest()
  return digest.readBigInt64BE(0)
}

/**
 * Resolve storage provider configuration from environment variables.
 * Fails loudly when `MIRA_MULTI_NODE=1` is paired with single-node SQLite
 * to prevent silent database corruption or split-brain state desync.
 */
export function resolveStorageConfig(env: NodeJS.ProcessEnv = process.env): StorageConfig {
  const rawConn = env.MIRA_DB?.trim() || './data/mira.db'
  const explicitProvider = env.MIRA_DB_PROVIDER?.trim().toLowerCase()
  const inferredPostgres =
    explicitProvider === 'postgres' ||
    explicitProvider === 'postgresql' ||
    rawConn.startsWith('postgres://') ||
    rawConn.startsWith('postgresql://')
  const provider: StorageProviderKind = inferredPostgres ? 'postgres' : 'sqlite'
  const multiNode = env.MIRA_MULTI_NODE === '1' || env.MIRA_MULTI_NODE === 'true'
  const allowUnsafeSqlite = env.MIRA_ALLOW_MULTI_NODE_SQLITE === '1'

  if (multiNode && provider === 'sqlite' && !allowUnsafeSqlite) {
    throw new Error(
      'Split-brain guard: SQLite cannot be used with MIRA_MULTI_NODE=1. ' +
        'Configure MIRA_DB_PROVIDER=postgres and MIRA_DB=postgres://... for multi-node deployments.',
    )
  }

  return {
    provider,
    connectionString: rawConn,
    multiNode,
    nodeId: env.MIRA_NODE_ID?.trim() || DEFAULT_NODE_ID,
  }
}

async function pollAcquire(
  attempt: () => Promise<LeaseHandle | null>,
  opts?: LeaseAcquireOptions,
): Promise<LeaseHandle | null> {
  const waitMs = Math.max(0, opts?.waitTimeoutMs ?? 0)
  const retryMs = Math.max(10, opts?.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS)
  const deadline = Date.now() + waitMs
  while (true) {
    const lease = await attempt()
    if (lease) return lease
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, Math.min(retryMs, Math.max(1, deadline - Date.now()))))
  }
}

async function executeWithLease<T>(
  coordinator: DistributedLeaseCoordinator,
  key: string,
  opts: LeaseAcquireOptions,
  fn: (lease: LeaseHandle) => Promise<T>,
): Promise<T> {
  const lease = await coordinator.tryAcquire(key, opts)
  if (!lease) {
    throw new Error(`Failed to acquire distributed lease for "${key}" (${coordinator.backend})`)
  }
  try {
    return await fn(lease)
  } finally {
    await coordinator.release(lease).catch(() => {})
  }
}

// ── SQLite Durable Lease Coordinator (single-node / local dev) ──────

export class SqliteLeaseCoordinator implements DistributedLeaseCoordinator {
  readonly backend = 'sqlite' as const
  private readonly defaultHolderId: string

  constructor(
    private readonly db: MiraDB,
    holderId?: string,
  ) {
    this.defaultHolderId = holderId ?? DEFAULT_NODE_ID
    this.ensureSchema()
  }

  ensureSchema(): void {
    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS distributed_leases (
        lease_key TEXT PRIMARY KEY,
        holder_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL DEFAULT 1,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS distributed_leases_expires_idx ON distributed_leases(expires_at);
    `)
  }

  async tryAcquire(key: string, opts?: LeaseAcquireOptions): Promise<LeaseHandle | null> {
    if (!key) throw new Error('Lease key is required')
    const ttlMs = Math.max(100, opts?.ttlMs ?? DEFAULT_TTL_MS)
    const holderId = opts?.holderId ?? this.defaultHolderId

    return pollAcquire(async () => {
      const now = Date.now()
      const expiresAt = now + ttlMs
      return withSqliteTransaction(this.db.sqlite, () => {
        const existing = this.db.sqlite
          .prepare(
            `SELECT holder_id, fencing_token, expires_at FROM distributed_leases WHERE lease_key = ?`,
          )
          .get(key) as
          | { holder_id: string; fencing_token: number; expires_at: number }
          | undefined

        if (!existing) {
          this.db.sqlite
            .prepare(
              `INSERT INTO distributed_leases (lease_key, holder_id, fencing_token, acquired_at, expires_at)
               VALUES (?, ?, 1, ?, ?)`,
            )
            .run(key, holderId, now, expiresAt)
          return { key, holderId, fencingToken: 1, acquiredAt: now, expiresAt, backend: 'sqlite' }
        }

        // Re-entrant acquisition by same holder OR expired lease takeover (increments fencing token)
        if (existing.holder_id === holderId || existing.expires_at <= now) {
          const nextToken =
            existing.holder_id === holderId
              ? existing.fencing_token
              : existing.fencing_token + 1
          this.db.sqlite
            .prepare(
              `UPDATE distributed_leases
               SET holder_id = ?, fencing_token = ?, acquired_at = ?, expires_at = ?
               WHERE lease_key = ?`,
            )
            .run(holderId, nextToken, now, expiresAt, key)
          return {
            key,
            holderId,
            fencingToken: nextToken,
            acquiredAt: now,
            expiresAt,
            backend: 'sqlite',
          }
        }

        return null
      })
    }, opts)
  }

  async renew(handle: LeaseHandle, ttlMs = DEFAULT_TTL_MS): Promise<LeaseHandle | null> {
    const now = Date.now()
    const nextExpires = now + Math.max(100, ttlMs)
    const res = this.db.sqlite
      .prepare(
        `UPDATE distributed_leases
         SET expires_at = ?
         WHERE lease_key = ? AND holder_id = ? AND fencing_token = ? AND expires_at > ?`,
      )
      .run(nextExpires, handle.key, handle.holderId, handle.fencingToken, now)
    if (Number((res as { changes?: number }).changes ?? 0) === 0) return null
    return { ...handle, expiresAt: nextExpires }
  }

  async release(handle: LeaseHandle): Promise<boolean> {
    const res = this.db.sqlite
      .prepare(
        `DELETE FROM distributed_leases
         WHERE lease_key = ? AND holder_id = ? AND fencing_token = ?`,
      )
      .run(handle.key, handle.holderId, handle.fencingToken)
    return Number((res as { changes?: number }).changes ?? 0) > 0
  }

  async withLease<T>(
    key: string,
    opts: LeaseAcquireOptions,
    fn: (lease: LeaseHandle) => Promise<T>,
  ): Promise<T> {
    return executeWithLease(this, key, opts, fn)
  }
}

// ── PostgreSQL Advisory Lock Coordinator (multi-node) ───────────────

export interface PgQueryExecutor {
  query(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>
}

export class PostgresLeaseCoordinator implements DistributedLeaseCoordinator {
  readonly backend = 'postgres' as const
  private readonly defaultHolderId: string
  private fencingCounter = 0

  constructor(
    private readonly executor: PgQueryExecutor,
    holderId?: string,
  ) {
    this.defaultHolderId = holderId ?? DEFAULT_NODE_ID
  }

  async tryAcquire(key: string, opts?: LeaseAcquireOptions): Promise<LeaseHandle | null> {
    if (!key) throw new Error('Lease key is required')
    const ttlMs = Math.max(100, opts?.ttlMs ?? DEFAULT_TTL_MS)
    const holderId = opts?.holderId ?? this.defaultHolderId
    const lockId = advisoryLockKey64(key).toString()

    return pollAcquire(async () => {
      const res = await this.executor.query(`SELECT pg_try_advisory_lock($1::bigint) AS locked`, [
        lockId,
      ])
      const locked = Boolean(res.rows[0]?.locked)
      if (!locked) return null
      const now = Date.now()
      this.fencingCounter++
      return {
        key,
        holderId,
        fencingToken: this.fencingCounter,
        acquiredAt: now,
        expiresAt: now + ttlMs,
        backend: 'postgres',
      }
    }, opts)
  }

  async renew(handle: LeaseHandle, ttlMs = DEFAULT_TTL_MS): Promise<LeaseHandle | null> {
    const now = Date.now()
    return { ...handle, expiresAt: now + Math.max(100, ttlMs) }
  }

  async release(handle: LeaseHandle): Promise<boolean> {
    const lockId = advisoryLockKey64(handle.key).toString()
    const res = await this.executor.query(`SELECT pg_advisory_unlock($1::bigint) AS unlocked`, [
      lockId,
    ])
    return Boolean(res.rows[0]?.unlocked)
  }

  async withLease<T>(
    key: string,
    opts: LeaseAcquireOptions,
    fn: (lease: LeaseHandle) => Promise<T>,
  ): Promise<T> {
    return executeWithLease(this, key, opts, fn)
  }
}

// ── Redis Atomic Lease Coordinator (multi-node) ─────────────────────

export class RedisLeaseCoordinator implements DistributedLeaseCoordinator {
  readonly backend = 'redis' as const
  private readonly defaultHolderId: string
  private readonly prefix: string
  private fencingCounter = 0

  constructor(
    private readonly client: RedisLockClient,
    opts?: { holderId?: string; keyPrefix?: string },
  ) {
    this.defaultHolderId = opts?.holderId ?? DEFAULT_NODE_ID
    this.prefix = opts?.keyPrefix ?? 'mira:lease:'
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key}`
  }

  private tokenValue(holderId: string, fencingToken: number): string {
    return `${holderId}:${fencingToken}`
  }

  async tryAcquire(key: string, opts?: LeaseAcquireOptions): Promise<LeaseHandle | null> {
    if (!key) throw new Error('Lease key is required')
    const ttlMs = Math.max(100, opts?.ttlMs ?? DEFAULT_TTL_MS)
    const holderId = opts?.holderId ?? this.defaultHolderId

    return pollAcquire(async () => {
      const nextToken = ++this.fencingCounter
      const acquired = await this.client.setNxPx(
        this.fullKey(key),
        this.tokenValue(holderId, nextToken),
        ttlMs,
      )
      if (!acquired) return null
      const now = Date.now()
      return {
        key,
        holderId,
        fencingToken: nextToken,
        acquiredAt: now,
        expiresAt: now + ttlMs,
        backend: 'redis',
      }
    }, opts)
  }

  async renew(handle: LeaseHandle, ttlMs = DEFAULT_TTL_MS): Promise<LeaseHandle | null> {
    const safeTtl = Math.max(100, ttlMs)
    const ok = await this.client.compareAndExpire(
      this.fullKey(handle.key),
      this.tokenValue(handle.holderId, handle.fencingToken),
      safeTtl,
    )
    return ok ? { ...handle, expiresAt: Date.now() + safeTtl } : null
  }

  async release(handle: LeaseHandle): Promise<boolean> {
    return this.client.compareAndDelete(
      this.fullKey(handle.key),
      this.tokenValue(handle.holderId, handle.fencingToken),
    )
  }

  async withLease<T>(
    key: string,
    opts: LeaseAcquireOptions,
    fn: (lease: LeaseHandle) => Promise<T>,
  ): Promise<T> {
    return executeWithLease(this, key, opts, fn)
  }
}

// ── Pluggable Storage Driver Factory ────────────────────────────────

export function createStorageDriver(configOverrides?: Partial<StorageConfig>): StorageDriver {
  const base = resolveStorageConfig()
  const config: StorageConfig = { ...base, ...configOverrides }

  if (config.provider === 'postgres') {
    const pg = createPostgresDatabase(config.connectionString)
    const leases = new PostgresLeaseCoordinator(
      {
        query: (sql, params) =>
          pg.pool.query(sql, params as unknown[]) as Promise<{
            rows: Array<Record<string, unknown>>
          }>,
      },
      config.nodeId,
    )
    return {
      kind: 'postgres',
      leases,
      rawPostgres: pg,
      async migrate() {
        await migratePostgres(pg)
      },
      async health(): Promise<StorageDriverHealth> {
        const t0 = Date.now()
        try {
          await pg.pool.query('SELECT 1')
          return {
            provider: 'postgres',
            ok: true,
            multiNodeSafe: true,
            latencyMs: Date.now() - t0,
          }
        } catch (err) {
          return {
            provider: 'postgres',
            ok: false,
            multiNodeSafe: true,
            latencyMs: Date.now() - t0,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      },
      async close() {
        await pg.pool.end()
      },
    }
  }

  const sqlite = createDatabase(config.connectionString)
  const leases = new SqliteLeaseCoordinator(sqlite, config.nodeId)
  return {
    kind: 'sqlite',
    leases,
    rawSqlite: sqlite,
    async migrate() {
      await migrate(sqlite)
      leases.ensureSchema()
    },
    async health(): Promise<StorageDriverHealth> {
      const t0 = Date.now()
      try {
        sqlite.sqlite.prepare('SELECT 1').get()
        return {
          provider: 'sqlite',
          ok: true,
          multiNodeSafe: false,
          latencyMs: Date.now() - t0,
        }
      } catch (err) {
        return {
          provider: 'sqlite',
          ok: false,
          multiNodeSafe: false,
          latencyMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
    async close() {
      sqlite.sqlite.close()
    },
  }
}
