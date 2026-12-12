/**
 * Multi-Host / Shared-Storage Coordination Provider (C-01)
 *
 * Provides:
 * - `AsyncTransactionalCoordinationStore`: shared transactional abstraction
 *   for multi-host or single-host coordination backends.
 * - `wrapSyncCoordinationStore`: adapts local SQLite `TransactionalCoordinationStore`
 *   to the shared async contract.
 * - `createPostgresCoordinationStore`: PostgreSQL backend using parameterized
 *   queries, `SELECT ... FOR UPDATE` row locks, strictly monotonic per-resource
 *   fencing tokens, TTL lease sweeps, and retryable `SERIALIZABLE` transactions.
 * - `SharedCoordinationHub` + `createSharedCoordinationHub`: async coordinator
 *   supporting both local SQLite and multi-host PostgreSQL clusters.
 */

import { createHash } from 'node:crypto'
import type { MiraDB } from '../storage/db.js'
import { isPostgres, type PgMiraDB } from '../storage/pg-db.js'
import {
  FencingTokenError,
  createSqliteCoordinationStore,
  type ClaimDecision,
  type Conflict,
  type FencingFailureCode,
  type FileLock,
  type FileWrite,
  type TaskClaim,
  type TransactionalCoordinationStore,
} from './coordination.js'

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[]
  rowCount?: number | null
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>
  release(err?: unknown): void
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>
}

export interface FencingAssertionResult {
  ok: boolean
  code?: FencingFailureCode
  error?: string
  holder?: string
  expectedToken?: number
  providedToken?: number
}

export interface SharedCoordinationStatus {
  claims: TaskClaim[]
  locks: FileLock[]
  lastWrites: FileWrite[]
  activeTransactions: number
}

export interface AsyncTransactionalCoordinationStore {
  readonly asyncTransactional: true
  readonly providerKind: 'sqlite' | 'postgres' | (string & {})
  init(): Promise<void>
  sweepTx(now: number): Promise<{ expiredLocks: number; expiredClaims: number }>
  claimTaskTx(input: {
    taskId: string
    owner: string
    priority: number
    files: string[]
    deps: string[]
    claimTtlMs: number
    lockTtlMs: number
    now: number
  }): Promise<ClaimDecision>
  releaseTaskTx(input: {
    taskId: string
    owner: string
    fencingToken?: number
    now: number
  }): Promise<{ ok: boolean; error?: string }>
  renewTaskTx(input: {
    taskId: string
    owner: string
    fencingToken: number
    ttlMs: number
    now: number
  }): Promise<{ ok: boolean; expiresAt?: number; fencingToken?: number; error?: string }>
  lockFilesTx(input: {
    owner: string
    paths: string[]
    taskId?: string
    ttlMs: number
    now: number
    allOrNothing?: boolean
  }): Promise<{
    locked: string[]
    tokens: Record<string, number>
    locks: FileLock[]
    conflicts: Conflict[]
  }>
  unlockFilesTx(input: {
    owner: string
    paths: string[]
    fencingTokens?: number | Record<string, number>
    now: number
  }): Promise<{ unlocked: string[]; errors: string[] }>
  renewLocksTx(input: {
    owner: string
    paths: string[]
    fencingTokens: number | Record<string, number>
    ttlMs: number
    now: number
  }): Promise<{
    renewed: string[]
    expiresAt?: number
    errors: string[]
  }>
  assertFencingTx(input: {
    path: string
    owner: string
    fencingToken: number
    now: number
  }): Promise<FencingAssertionResult>
  recordWriteTx(input: {
    path: string
    hash: string
    owner: string
    fencingToken?: number
    requireFencing?: boolean
    now: number
  }): Promise<FileWrite>
  patchConflictsTx(
    path: string,
    baseHash: string,
    owner: string,
  ): Promise<{ stale: boolean; conflicts: Conflict[] }>
  beginTransactionTx(input: {
    txId: string
    owner: string
    paths: string[]
    taskIds: string[]
    ttlMs: number
    now: number
  }): Promise<{
    ok: boolean
    txId?: string
    tokens?: Record<string, number>
    conflicts: Conflict[]
  }>
  commitTransactionTx(input: {
    txId: string
    owner: string
    now: number
  }): Promise<{ ok: boolean; error?: string }>
  abortTransactionTx(input: {
    txId: string
    owner: string
    now: number
  }): Promise<{ ok: boolean; error?: string }>
  statusTx(now: number): Promise<SharedCoordinationStatus>
}

function envMs(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

function txIdHash(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 16)
}

function resolveTokenArg(
  path: string,
  tokens: number | Record<string, number> | undefined,
): number | undefined {
  if (tokens === undefined) return undefined
  if (typeof tokens === 'number') return tokens
  return tokens[path]
}

interface PgLeaseRow {
  resource_kind: 'claim' | 'lock'
  resource_key: string
  holder_id: string
  fencing_token: number | string
  task_id: string | null
  expires_at: number | string
  acquired_at: number | string
  payload: string | null
}

interface PgWriteRow {
  path: string
  hash: string
  holder_id: string
  fencing_token: number | string
  updated_at: number | string
}

interface PgTransactionRow {
  tx_id: string
  owner: string
  lock_paths: string
  lock_tokens: string
  task_ids: string
  created_at: number | string
  expires_at: number | string
}

function parsePgClaimRow(row: PgLeaseRow): TaskClaim {
  const parsed = row.payload ? (JSON.parse(row.payload) as Partial<TaskClaim>) : {}
  return {
    taskId: row.resource_key,
    owner: row.holder_id,
    priority: typeof parsed.priority === 'number' ? parsed.priority : 0,
    files: Array.isArray(parsed.files) ? parsed.files.map(String) : [],
    deps: Array.isArray(parsed.deps) ? parsed.deps.map(String) : [],
    status: 'claimed',
    claimedAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
    fencingToken: Number(row.fencing_token),
  }
}

function parsePgLockRow(row: PgLeaseRow): FileLock {
  return {
    path: row.resource_key,
    owner: row.holder_id,
    taskId: row.task_id ?? undefined,
    acquiredAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
    fencingToken: Number(row.fencing_token),
  }
}

/**
 * Wrap the local synchronous SQLite `TransactionalCoordinationStore` behind
 * the shared async contract so callers can program against one multi-host API.
 */
export function wrapSyncCoordinationStore(
  syncStore: TransactionalCoordinationStore,
): AsyncTransactionalCoordinationStore {
  const localTxs = new Map<
    string,
    {
      owner: string
      lockPaths: string[]
      lockTokens: Record<string, number>
      taskIds: string[]
      expiresAt: number
    }
  >()

  return {
    asyncTransactional: true,
    providerKind: 'sqlite',

    async init() {},

    async sweepTx(now) {
      for (const [id, tx] of localTxs) {
        if (tx.expiresAt <= now) localTxs.delete(id)
      }
      return syncStore.sweepTx(now)
    },

    async claimTaskTx(input) {
      return syncStore.claimTaskTx(input)
    },

    async releaseTaskTx(input) {
      return syncStore.releaseTaskTx(input)
    },

    async renewTaskTx(input) {
      return syncStore.renewTaskTx(input)
    },

    async lockFilesTx(input) {
      return syncStore.lockFilesTx(input)
    },

    async unlockFilesTx(input) {
      return syncStore.unlockFilesTx(input)
    },

    async renewLocksTx(input) {
      return syncStore.renewLocksTx(input)
    },

    async assertFencingTx(input) {
      return syncStore.assertFencingTx(input)
    },

    async recordWriteTx(input) {
      return syncStore.recordWriteTx(input)
    },

    async patchConflictsTx(path, baseHash, owner) {
      return syncStore.patchConflictsTx(path, baseHash, owner)
    },

    async beginTransactionTx(input) {
      const res = syncStore.lockFilesTx({
        owner: input.owner,
        paths: input.paths,
        ttlMs: input.ttlMs,
        now: input.now,
        allOrNothing: true,
      })
      if (res.conflicts.length > 0) {
        return { ok: false, conflicts: res.conflicts }
      }
      localTxs.set(input.txId, {
        owner: input.owner,
        lockPaths: res.locked,
        lockTokens: res.tokens,
        taskIds: [...input.taskIds],
        expiresAt: input.now + input.ttlMs,
      })
      return { ok: true, txId: input.txId, tokens: res.tokens, conflicts: [] }
    },

    async commitTransactionTx(input) {
      syncStore.sweepTx(input.now)
      const tx = localTxs.get(input.txId)
      if (!tx || tx.expiresAt <= input.now) {
        localTxs.delete(input.txId)
        return { ok: false, error: 'no such transaction' }
      }
      if (tx.owner !== input.owner) return { ok: false, error: `owned by ${tx.owner}` }
      localTxs.delete(input.txId)
      return { ok: true }
    },

    async abortTransactionTx(input) {
      syncStore.sweepTx(input.now)
      const tx = localTxs.get(input.txId)
      if (!tx || tx.expiresAt <= input.now) {
        localTxs.delete(input.txId)
        return { ok: false, error: 'no such transaction' }
      }
      if (tx.owner !== input.owner) return { ok: false, error: `owned by ${tx.owner}` }
      localTxs.delete(input.txId)
      syncStore.unlockFilesTx({
        owner: input.owner,
        paths: tx.lockPaths,
        fencingTokens: tx.lockTokens,
        now: input.now,
      })
      return { ok: true }
    },

    async statusTx(now) {
      for (const [id, tx] of localTxs) {
        if (tx.expiresAt <= now) localTxs.delete(id)
      }
      const st = syncStore.statusTx(now)
      return { ...st, activeTransactions: localTxs.size }
    },
  }
}

export interface PostgresCoordinationStoreOptions {
  isolationLevel?: 'SERIALIZABLE' | 'READ COMMITTED'
  maxRetries?: number
  autoInit?: boolean
}

function isRetryablePgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: string }).code
  return code === '40001' || code === '40P01'
}

/**
 * Multi-host PostgreSQL transactional coordination store.
 * Every query is strictly parameterized (`$1..$N`) and mutating paths run inside
 * explicit `BEGIN ... COMMIT` transactions with row-level `FOR UPDATE` locking.
 */
export function createPostgresCoordinationStore(
  target: PgPoolLike | PgMiraDB,
  opts: PostgresCoordinationStoreOptions = {},
): AsyncTransactionalCoordinationStore {
  const pool: PgPoolLike = 'pool' in target ? target.pool : target
  const isolation = opts.isolationLevel === 'READ COMMITTED' ? 'READ COMMITTED' : 'SERIALIZABLE'
  const maxRetries = Math.max(1, opts.maxRetries ?? 5)
  const autoInit = opts.autoInit ?? true
  let initialized = false
  let initPromise: Promise<void> | null = null

  const ensureInit = async (): Promise<void> => {
    if (initialized) return
    if (!initPromise) {
      initPromise = (async () => {
        const client = await pool.connect()
        try {
          await client.query(`
            CREATE TABLE IF NOT EXISTS coordination_sequences (
              resource_key TEXT PRIMARY KEY,
              next_token BIGINT NOT NULL DEFAULT 0
            )
          `)
          await client.query(`
            CREATE TABLE IF NOT EXISTS coordination_leases (
              resource_kind TEXT NOT NULL,
              resource_key TEXT NOT NULL,
              holder_id TEXT NOT NULL,
              fencing_token BIGINT NOT NULL,
              task_id TEXT,
              expires_at BIGINT NOT NULL,
              acquired_at BIGINT NOT NULL,
              payload TEXT,
              PRIMARY KEY (resource_kind, resource_key)
            )
          `)
          await client.query(`
            CREATE INDEX IF NOT EXISTS coordination_leases_expires_idx
              ON coordination_leases(expires_at)
          `)
          await client.query(`
            CREATE INDEX IF NOT EXISTS coordination_leases_holder_idx
              ON coordination_leases(holder_id)
          `)
          await client.query(`
            CREATE TABLE IF NOT EXISTS coordination_writes (
              path TEXT PRIMARY KEY,
              hash TEXT NOT NULL,
              holder_id TEXT NOT NULL,
              fencing_token BIGINT NOT NULL DEFAULT 0,
              updated_at BIGINT NOT NULL
            )
          `)
          await client.query(`
            CREATE TABLE IF NOT EXISTS coordination_transactions (
              tx_id TEXT PRIMARY KEY,
              owner TEXT NOT NULL,
              lock_paths TEXT NOT NULL,
              lock_tokens TEXT NOT NULL,
              task_ids TEXT NOT NULL,
              created_at BIGINT NOT NULL,
              expires_at BIGINT NOT NULL
            )
          `)
          await client.query(`
            CREATE INDEX IF NOT EXISTS coordination_transactions_expires_idx
              ON coordination_transactions(expires_at)
          `)
          initialized = true
        } finally {
          client.release()
        }
      })().catch((err) => {
        initPromise = null
        throw err
      })
    }
    await initPromise
  }

  const runTx = async <T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> => {
    if (autoInit) await ensureInit()
    let lastErr: unknown
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const client = await pool.connect()
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`)
        const result = await fn(client)
        await client.query('COMMIT')
        return result
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {}
        lastErr = err
        if (isRetryablePgError(err) && attempt + 1 < maxRetries) {
          continue
        }
        throw err
      } finally {
        client.release()
      }
    }
    throw lastErr
  }

  const nextToken = async (client: PgClientLike, seqKey: string): Promise<number> => {
    const res = await client.query<{ next_token: number | string }>(
      `INSERT INTO coordination_sequences (resource_key, next_token) VALUES ($1, 1)
       ON CONFLICT (resource_key) DO UPDATE SET next_token = coordination_sequences.next_token + 1
       RETURNING next_token`,
      [seqKey],
    )
    return Number(res.rows[0]?.next_token ?? 1)
  }

  const currentSeqToken = async (client: PgClientLike, seqKey: string): Promise<number> => {
    const res = await client.query<{ next_token: number | string }>(
      `SELECT next_token FROM coordination_sequences WHERE resource_key = $1`,
      [seqKey],
    )
    return res.rows[0] ? Number(res.rows[0].next_token) : 0
  }

  const sweepInTx = async (
    client: PgClientLike,
    now: number,
  ): Promise<{ expiredLocks: number; expiredClaims: number }> => {
    await client.query(`DELETE FROM coordination_transactions WHERE expires_at <= $1`, [now])

    const expiredClaims = await client.query<{
      resource_key: string
      holder_id: string
      payload: string | null
    }>(
      `SELECT resource_key, holder_id, payload
       FROM coordination_leases
       WHERE resource_kind = 'claim' AND expires_at <= $1
       FOR UPDATE`,
      [now],
    )

    let expiredLocks = 0
    const lockDel = await client.query(
      `DELETE FROM coordination_leases
       WHERE resource_kind = 'lock' AND expires_at <= $1`,
      [now],
    )
    expiredLocks += Number(lockDel.rowCount ?? 0)

    for (const c of expiredClaims.rows) {
      if (c.payload) {
        try {
          const parsed = JSON.parse(c.payload) as { files?: string[] }
          for (const f of parsed.files ?? []) {
            const del = await client.query(
              `DELETE FROM coordination_leases
               WHERE resource_kind = 'lock' AND resource_key = $1 AND holder_id = $2`,
              [f, c.holder_id],
            )
            expiredLocks += Number(del.rowCount ?? 0)
          }
        } catch {}
      }
      await client.query(
        `DELETE FROM coordination_leases
         WHERE resource_kind = 'claim' AND resource_key = $1`,
        [c.resource_key],
      )
    }

    return { expiredLocks, expiredClaims: expiredClaims.rows.length }
  }

  const checkFencingInTx = async (
    client: PgClientLike,
    input: {
      path: string
      owner: string
      fencingToken?: number
      requireFencing?: boolean
      now: number
    },
  ): Promise<
    | { ok: true; effectiveToken: number }
    | {
        ok: false
        code: FencingFailureCode
        error: string
        holder?: string
        expectedToken?: number
        providedToken?: number
      }
  > => {
    const lockRes = await client.query<PgLeaseRow>(
      `SELECT * FROM coordination_leases
       WHERE resource_kind = 'lock' AND resource_key = $1
       FOR UPDATE`,
      [input.path],
    )
    const lockRow = lockRes.rows[0]
    const writeRes = await client.query<PgWriteRow>(
      `SELECT * FROM coordination_writes WHERE path = $1 FOR UPDATE`,
      [input.path],
    )
    const writeRow = writeRes.rows[0]
    const lastWriteToken = writeRow ? Number(writeRow.fencing_token) : 0
    const seqToken = await currentSeqToken(client, `lock:${input.path}`)
    const strict = input.fencingToken !== undefined || input.requireFencing === true

    if (strict) {
      if (!lockRow) {
        return {
          ok: false,
          code: seqToken > 0 ? 'EXPIRED_LEASE' : 'MISSING_LEASE',
          error:
            seqToken > 0
              ? `lease for ${input.path} is no longer active (last token ${seqToken})`
              : `no active lease for ${input.path}`,
          expectedToken: seqToken > 0 ? seqToken : undefined,
          providedToken: input.fencingToken,
        }
      }
      const expiresAt = Number(lockRow.expires_at)
      const activeToken = Number(lockRow.fencing_token)
      if (expiresAt <= input.now) {
        return {
          ok: false,
          code: 'EXPIRED_LEASE',
          error: `lease for ${input.path} held by ${lockRow.holder_id} has expired`,
          holder: lockRow.holder_id,
          expectedToken: activeToken,
          providedToken: input.fencingToken,
        }
      }
      if (lockRow.holder_id !== input.owner) {
        return {
          ok: false,
          code: 'HOLDER_MISMATCH',
          error: `file ${input.path} lease is held by ${lockRow.holder_id}, not ${input.owner}`,
          holder: lockRow.holder_id,
          expectedToken: activeToken,
          providedToken: input.fencingToken,
        }
      }
      if (input.fencingToken !== undefined && activeToken !== input.fencingToken) {
        return {
          ok: false,
          code: 'STALE_FENCING_TOKEN',
          error: `stale fencing token ${input.fencingToken} for ${input.path}; active token is ${activeToken}`,
          holder: lockRow.holder_id,
          expectedToken: activeToken,
          providedToken: input.fencingToken,
        }
      }
      if (input.fencingToken !== undefined && input.fencingToken < lastWriteToken) {
        return {
          ok: false,
          code: 'STALE_FENCING_TOKEN',
          error: `fencing token ${input.fencingToken} is behind last committed write token ${lastWriteToken} for ${input.path}`,
          holder: writeRow?.holder_id,
          expectedToken: lastWriteToken,
          providedToken: input.fencingToken,
        }
      }
      return { ok: true, effectiveToken: input.fencingToken ?? activeToken }
    }

    if (lockRow && Number(lockRow.expires_at) > input.now && lockRow.holder_id !== input.owner) {
      return {
        ok: false,
        code: 'HOLDER_MISMATCH',
        error: `file ${input.path} is actively locked by ${lockRow.holder_id}`,
        holder: lockRow.holder_id,
        expectedToken: Number(lockRow.fencing_token),
      }
    }
    const effective =
      lockRow && Number(lockRow.expires_at) > input.now && lockRow.holder_id === input.owner
        ? Math.max(Number(lockRow.fencing_token), lastWriteToken)
        : lastWriteToken
    return { ok: true, effectiveToken: effective }
  }

  const upsertLease = async (
    client: PgClientLike,
    kind: 'claim' | 'lock',
    key: string,
    owner: string,
    token: number,
    taskId: string | null,
    expiresAt: number,
    acquiredAt: number,
    payload: string,
  ): Promise<void> => {
    await client.query(
      `INSERT INTO coordination_leases
         (resource_kind, resource_key, holder_id, fencing_token, task_id, expires_at, acquired_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (resource_kind, resource_key) DO UPDATE SET
         holder_id = EXCLUDED.holder_id,
         fencing_token = EXCLUDED.fencing_token,
         task_id = EXCLUDED.task_id,
         expires_at = EXCLUDED.expires_at,
         acquired_at = EXCLUDED.acquired_at,
         payload = EXCLUDED.payload`,
      [kind, key, owner, token, taskId, expiresAt, acquiredAt, payload],
    )
  }

  const lockFilesInTx = async (
    client: PgClientLike,
    input: {
      owner: string
      paths: string[]
      taskId?: string
      ttlMs: number
      now: number
      allOrNothing?: boolean
    },
  ): Promise<{
    locked: string[]
    tokens: Record<string, number>
    locks: FileLock[]
    conflicts: Conflict[]
  }> => {
    const locked: string[] = []
    const tokens: Record<string, number> = {}
    const locks: FileLock[] = []
    const conflicts: Conflict[] = []

    for (const raw of input.paths) {
      const path = String(raw)
      const res = await client.query<PgLeaseRow>(
        `SELECT * FROM coordination_leases
         WHERE resource_kind = 'lock' AND resource_key = $1
         FOR UPDATE`,
        [path],
      )
      const existing = res.rows[0]
      if (
        existing &&
        Number(existing.expires_at) > input.now &&
        existing.holder_id !== input.owner
      ) {
        conflicts.push({
          kind: 'lock',
          path,
          holder: existing.holder_id,
          detail: `file ${path} locked by ${existing.holder_id} (task ${existing.task_id ?? 'none'})`,
        })
      }
    }

    if (input.allOrNothing && conflicts.length > 0) {
      return { locked: [], tokens: {}, locks: [], conflicts }
    }

    for (const raw of input.paths) {
      const path = String(raw)
      if (conflicts.some((c) => c.path === path)) continue
      const token = await nextToken(client, `lock:${path}`)
      const lock: FileLock = {
        path,
        owner: input.owner,
        taskId: input.taskId,
        acquiredAt: input.now,
        expiresAt: input.now + input.ttlMs,
        fencingToken: token,
      }
      await upsertLease(
        client,
        'lock',
        path,
        input.owner,
        token,
        input.taskId ?? null,
        lock.expiresAt,
        lock.acquiredAt,
        JSON.stringify(lock),
      )
      locked.push(path)
      tokens[path] = token
      locks.push(lock)
    }

    return { locked, tokens, locks, conflicts }
  }

  return {
    asyncTransactional: true,
    providerKind: 'postgres',

    async init() {
      await ensureInit()
    },

    async sweepTx(now) {
      return runTx((client) => sweepInTx(client, now))
    },

    async claimTaskTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        const conflicts: Conflict[] = []

        const existingRes = await client.query<PgLeaseRow>(
          `SELECT * FROM coordination_leases
           WHERE resource_kind = 'claim' AND resource_key = $1
           FOR UPDATE`,
          [input.taskId],
        )
        const existing = existingRes.rows[0]
        if (
          existing &&
          Number(existing.expires_at) > input.now &&
          existing.holder_id !== input.owner
        ) {
          const c = parsePgClaimRow(existing)
          conflicts.push({
            kind: 'claim',
            taskId: input.taskId,
            holder: c.owner,
            detail: `task ${input.taskId} already claimed by ${c.owner} (priority ${c.priority})`,
          })
        }

        const otherRes = await client.query<PgLeaseRow>(
          `SELECT * FROM coordination_leases
           WHERE resource_kind = 'claim' AND expires_at > $1 AND holder_id != $2
           FOR UPDATE`,
          [input.now, input.owner],
        )
        const otherClaims = otherRes.rows

        const files = input.files.map(String)
        for (const f of files) {
          for (const oc of otherClaims) {
            const parsed = parsePgClaimRow(oc)
            if (parsed.files.includes(f)) {
              conflicts.push({
                kind: 'claim',
                path: f,
                holder: parsed.owner,
                detail: `file ${f} is in claimed task ${parsed.taskId} (owner ${parsed.owner})`,
              })
              break
            }
          }
          const lockRes = await client.query<PgLeaseRow>(
            `SELECT * FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1 AND expires_at > $2
             FOR UPDATE`,
            [f, input.now],
          )
          const existingLock = lockRes.rows[0]
          if (existingLock && existingLock.holder_id !== input.owner) {
            conflicts.push({
              kind: 'lock',
              path: f,
              holder: existingLock.holder_id,
              detail: `file ${f} locked by ${existingLock.holder_id} (task ${existingLock.task_id ?? 'none'})`,
            })
          }
        }

        for (const dep of input.deps) {
          const depRes = await client.query<PgLeaseRow>(
            `SELECT * FROM coordination_leases
             WHERE resource_kind = 'claim' AND resource_key = $1 AND expires_at > $2
             FOR UPDATE`,
            [dep, input.now],
          )
          const depRow = depRes.rows[0]
          if (depRow && depRow.holder_id !== input.owner) {
            conflicts.push({
              kind: 'dependency',
              taskId: dep,
              holder: depRow.holder_id,
              detail: `dependency ${dep} still claimed by ${depRow.holder_id}`,
            })
          }
        }

        if (conflicts.length > 0) return { ok: false, conflicts }

        const claimToken = await nextToken(client, `claim:${input.taskId}`)
        const claim: TaskClaim = {
          taskId: input.taskId,
          owner: input.owner,
          priority: input.priority,
          files,
          deps: [...input.deps],
          status: 'claimed',
          claimedAt: input.now,
          expiresAt: input.now + input.claimTtlMs,
          fencingToken: claimToken,
        }
        await upsertLease(
          client,
          'claim',
          input.taskId,
          input.owner,
          claimToken,
          input.taskId,
          claim.expiresAt,
          claim.claimedAt,
          JSON.stringify(claim),
        )

        const lockTokens: Record<string, number> = {}
        for (const f of files) {
          const lockToken = await nextToken(client, `lock:${f}`)
          lockTokens[f] = lockToken
          const lock: FileLock = {
            path: f,
            owner: input.owner,
            taskId: input.taskId,
            acquiredAt: input.now,
            expiresAt: input.now + input.lockTtlMs,
            fencingToken: lockToken,
          }
          await upsertLease(
            client,
            'lock',
            f,
            input.owner,
            lockToken,
            input.taskId,
            lock.expiresAt,
            lock.acquiredAt,
            JSON.stringify(lock),
          )
        }

        return { ok: true, claim, lockTokens, conflicts: [] }
      })
    },

    async releaseTaskTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        const res = await client.query<PgLeaseRow>(
          `SELECT * FROM coordination_leases
           WHERE resource_kind = 'claim' AND resource_key = $1
           FOR UPDATE`,
          [input.taskId],
        )
        const row = res.rows[0]
        if (!row) return { ok: false, error: 'not claimed' }
        if (row.holder_id !== input.owner) return { ok: false, error: `owned by ${row.holder_id}` }
        const activeToken = Number(row.fencing_token)
        if (input.fencingToken !== undefined && activeToken !== input.fencingToken) {
          return {
            ok: false,
            error: `stale fencing token ${input.fencingToken} (current ${activeToken})`,
          }
        }
        const parsed = parsePgClaimRow(row)
        await client.query(
          `DELETE FROM coordination_leases
           WHERE resource_kind = 'claim' AND resource_key = $1`,
          [input.taskId],
        )
        for (const f of parsed.files) {
          await client.query(
            `DELETE FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1 AND holder_id = $2`,
            [f, input.owner],
          )
        }
        return { ok: true }
      })
    },

    async renewTaskTx(input) {
      return runTx(async (client) => {
        const res = await client.query<PgLeaseRow>(
          `SELECT * FROM coordination_leases
           WHERE resource_kind = 'claim' AND resource_key = $1
           FOR UPDATE`,
          [input.taskId],
        )
        const row = res.rows[0]
        if (!row) return { ok: false, error: 'claim not found' }
        if (Number(row.expires_at) <= input.now) {
          await sweepInTx(client, input.now)
          return { ok: false, error: 'claim expired — renewal rejected' }
        }
        if (row.holder_id !== input.owner) {
          return { ok: false, error: `owned by ${row.holder_id}` }
        }
        const activeToken = Number(row.fencing_token)
        if (activeToken !== input.fencingToken) {
          return {
            ok: false,
            error: `fencing token mismatch (expected ${activeToken}, got ${input.fencingToken})`,
          }
        }
        const newExpiresAt = input.now + input.ttlMs
        const parsed = parsePgClaimRow(row)
        parsed.expiresAt = newExpiresAt
        await client.query(
          `UPDATE coordination_leases SET expires_at = $1, payload = $2
           WHERE resource_kind = 'claim' AND resource_key = $3 AND holder_id = $4 AND fencing_token = $5`,
          [newExpiresAt, JSON.stringify(parsed), input.taskId, input.owner, input.fencingToken],
        )
        return { ok: true, expiresAt: newExpiresAt, fencingToken: activeToken }
      })
    },

    async lockFilesTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        return lockFilesInTx(client, input)
      })
    },

    async unlockFilesTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        const unlocked: string[] = []
        const errors: string[] = []
        for (const raw of input.paths) {
          const path = String(raw)
          const res = await client.query<PgLeaseRow>(
            `SELECT * FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1
             FOR UPDATE`,
            [path],
          )
          const row = res.rows[0]
          if (!row) {
            unlocked.push(path)
            continue
          }
          if (row.holder_id !== input.owner) {
            errors.push(`file ${path} locked by ${row.holder_id}`)
            continue
          }
          const activeToken = Number(row.fencing_token)
          const expectedTok = resolveTokenArg(path, input.fencingTokens)
          if (expectedTok !== undefined && activeToken !== expectedTok) {
            errors.push(
              `file ${path} fencing token mismatch (expected ${activeToken}, got ${expectedTok})`,
            )
            continue
          }
          await client.query(
            `DELETE FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1`,
            [path],
          )
          unlocked.push(path)
        }
        return { unlocked, errors }
      })
    },

    async renewLocksTx(input) {
      return runTx(async (client) => {
        const renewed: string[] = []
        const errors: string[] = []
        const newExpiresAt = input.now + input.ttlMs
        for (const raw of input.paths) {
          const path = String(raw)
          const tok = resolveTokenArg(path, input.fencingTokens)
          const res = await client.query<PgLeaseRow>(
            `SELECT * FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1
             FOR UPDATE`,
            [path],
          )
          const row = res.rows[0]
          if (!row) {
            errors.push(`file ${path} has no active lock`)
            continue
          }
          if (Number(row.expires_at) <= input.now) {
            await client.query(
              `DELETE FROM coordination_leases
               WHERE resource_kind = 'lock' AND resource_key = $1`,
              [path],
            )
            errors.push(`file ${path} lock expired — renewal rejected`)
            continue
          }
          if (row.holder_id !== input.owner) {
            errors.push(`file ${path} locked by ${row.holder_id}`)
            continue
          }
          const activeToken = Number(row.fencing_token)
          if (tok === undefined || activeToken !== tok) {
            errors.push(`file ${path} fencing token mismatch (expected ${activeToken}, got ${tok})`)
            continue
          }
          const updated = parsePgLockRow(row)
          updated.expiresAt = newExpiresAt
          await client.query(
            `UPDATE coordination_leases SET expires_at = $1, payload = $2
             WHERE resource_kind = 'lock' AND resource_key = $3 AND holder_id = $4 AND fencing_token = $5`,
            [newExpiresAt, JSON.stringify(updated), path, input.owner, tok],
          )
          renewed.push(path)
        }
        return {
          renewed,
          expiresAt: renewed.length > 0 ? newExpiresAt : undefined,
          errors,
        }
      })
    },

    async assertFencingTx(input) {
      return runTx(async (client) => {
        const res = await checkFencingInTx(client, {
          path: input.path,
          owner: input.owner,
          fencingToken: input.fencingToken,
          requireFencing: true,
          now: input.now,
        })
        if (res.ok) return { ok: true }
        return res
      })
    },

    async recordWriteTx(input) {
      return runTx(async (client) => {
        const check = await checkFencingInTx(client, {
          path: input.path,
          owner: input.owner,
          fencingToken: input.fencingToken,
          requireFencing: input.requireFencing,
          now: input.now,
        })
        if (!check.ok) {
          throw new FencingTokenError(check.error, {
            code: check.code,
            path: input.path,
            holder: check.holder,
            expectedToken: check.expectedToken,
            providedToken: check.providedToken,
          })
        }
        const hash = String(input.hash).slice(0, 64)
        await client.query(
          `INSERT INTO coordination_writes (path, hash, holder_id, fencing_token, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (path) DO UPDATE SET
             hash = EXCLUDED.hash,
             holder_id = EXCLUDED.holder_id,
             fencing_token = GREATEST(coordination_writes.fencing_token, EXCLUDED.fencing_token),
             updated_at = EXCLUDED.updated_at`,
          [input.path, hash, input.owner, check.effectiveToken, input.now],
        )
        return {
          path: input.path,
          hash,
          owner: input.owner,
          at: input.now,
          fencingToken: check.effectiveToken > 0 ? check.effectiveToken : undefined,
        }
      })
    },

    async patchConflictsTx(path, baseHash, owner) {
      if (autoInit) await ensureInit()
      const res = await pool.query<PgWriteRow>(
        `SELECT * FROM coordination_writes WHERE path = $1`,
        [path],
      )
      const last = res.rows[0]
      if (!last) return { stale: false, conflicts: [] }
      if (last.hash === String(baseHash).slice(0, 64)) return { stale: false, conflicts: [] }
      return {
        stale: true,
        conflicts: [
          {
            kind: 'stale-base',
            path,
            holder: last.holder_id,
            detail: `patch base ${String(baseHash).slice(0, 12)} is stale — ${last.holder_id} wrote ${last.hash.slice(0, 12)} since (requested by ${owner})`,
          },
        ],
      }
    },

    async beginTransactionTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        const res = await lockFilesInTx(client, {
          owner: input.owner,
          paths: input.paths,
          ttlMs: input.ttlMs,
          now: input.now,
          allOrNothing: true,
        })
        if (res.conflicts.length > 0) {
          return { ok: false, conflicts: res.conflicts }
        }
        await client.query(
          `INSERT INTO coordination_transactions
             (tx_id, owner, lock_paths, lock_tokens, task_ids, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            input.txId,
            input.owner,
            JSON.stringify(res.locked),
            JSON.stringify(res.tokens),
            JSON.stringify(input.taskIds),
            input.now,
            input.now + input.ttlMs,
          ],
        )
        return { ok: true, txId: input.txId, tokens: res.tokens, conflicts: [] }
      })
    },

    async commitTransactionTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        const res = await client.query<PgTransactionRow>(
          `SELECT * FROM coordination_transactions WHERE tx_id = $1 FOR UPDATE`,
          [input.txId],
        )
        const row = res.rows[0]
        if (!row) return { ok: false, error: 'no such transaction' }
        if (row.owner !== input.owner) return { ok: false, error: `owned by ${row.owner}` }
        await client.query(`DELETE FROM coordination_transactions WHERE tx_id = $1`, [input.txId])
        return { ok: true }
      })
    },

    async abortTransactionTx(input) {
      return runTx(async (client) => {
        await sweepInTx(client, input.now)
        const res = await client.query<PgTransactionRow>(
          `SELECT * FROM coordination_transactions WHERE tx_id = $1 FOR UPDATE`,
          [input.txId],
        )
        const row = res.rows[0]
        if (!row) return { ok: false, error: 'no such transaction' }
        if (row.owner !== input.owner) return { ok: false, error: `owned by ${row.owner}` }
        await client.query(`DELETE FROM coordination_transactions WHERE tx_id = $1`, [input.txId])

        const lockPaths = JSON.parse(row.lock_paths) as string[]
        const lockTokens = JSON.parse(row.lock_tokens) as Record<string, number>
        for (const path of lockPaths) {
          const lockRes = await client.query<PgLeaseRow>(
            `SELECT * FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1
             FOR UPDATE`,
            [path],
          )
          const lockRow = lockRes.rows[0]
          if (!lockRow || lockRow.holder_id !== input.owner) continue
          const expectedTok = lockTokens[path]
          if (expectedTok !== undefined && Number(lockRow.fencing_token) !== expectedTok) continue
          await client.query(
            `DELETE FROM coordination_leases
             WHERE resource_kind = 'lock' AND resource_key = $1`,
            [path],
          )
        }
        return { ok: true }
      })
    },

    async statusTx(now) {
      return runTx(async (client) => {
        await sweepInTx(client, now)
        const claimsRes = await client.query<PgLeaseRow>(
          `SELECT * FROM coordination_leases
           WHERE resource_kind = 'claim' AND expires_at > $1`,
          [now],
        )
        const locksRes = await client.query<PgLeaseRow>(
          `SELECT * FROM coordination_leases
           WHERE resource_kind = 'lock' AND expires_at > $1`,
          [now],
        )
        const writesRes = await client.query<PgWriteRow>(
          `SELECT * FROM coordination_writes ORDER BY updated_at DESC LIMIT 50`,
        )
        const txCountRes = await client.query<{ cnt: number | string }>(
          `SELECT COUNT(*) AS cnt FROM coordination_transactions WHERE expires_at > $1`,
          [now],
        )
        return {
          claims: claimsRes.rows.map(parsePgClaimRow),
          locks: locksRes.rows.map(parsePgLockRow),
          lastWrites: writesRes.rows.map((w) => ({
            path: w.path,
            hash: w.hash,
            owner: w.holder_id,
            at: Number(w.updated_at),
            fencingToken: Number(w.fencing_token) > 0 ? Number(w.fencing_token) : undefined,
          })),
          activeTransactions: Number(txCountRes.rows[0]?.cnt ?? 0),
        }
      })
    },
  }
}

export interface SharedCoordinationHubOptions {
  store: AsyncTransactionalCoordinationStore
  lockTtlMs?: number
  claimTtlMs?: number
  requireFencingOnWrites?: boolean
}

/**
 * Multi-host async coordination hub backed by any `AsyncTransactionalCoordinationStore`
 * (PostgreSQL cluster backend or local SQLite wrapper).
 */
export class SharedCoordinationHub {
  readonly asyncHub = true as const
  private readonly store: AsyncTransactionalCoordinationStore
  private readonly lockTtlMs: number
  private readonly claimTtlMs: number
  private readonly requireFencingOnWrites: boolean

  constructor(opts: SharedCoordinationHubOptions) {
    this.store = opts.store
    this.lockTtlMs = opts.lockTtlMs ?? envMs('MIRA_LOCK_TTL_MS', 600_000)
    this.claimTtlMs = opts.claimTtlMs ?? envMs('MIRA_CLAIM_TTL_MS', 1_800_000)
    this.requireFencingOnWrites = opts.requireFencingOnWrites ?? false
  }

  get providerKind(): string {
    return this.store.providerKind
  }

  async init(): Promise<void> {
    await this.store.init()
  }

  async sweep(now = Date.now()): Promise<{ expiredLocks: number; expiredClaims: number }> {
    return this.store.sweepTx(now)
  }

  async claimTask(input: {
    taskId: string
    owner: string
    priority?: number
    files?: string[]
    deps?: string[]
    now?: number
  }): Promise<ClaimDecision> {
    return this.store.claimTaskTx({
      taskId: input.taskId,
      owner: input.owner,
      priority: input.priority ?? 0,
      files: (input.files ?? []).map(String),
      deps: (input.deps ?? []).map(String),
      claimTtlMs: this.claimTtlMs,
      lockTtlMs: this.lockTtlMs,
      now: input.now ?? Date.now(),
    })
  }

  async renewTask(
    taskId: string,
    owner: string,
    fencingToken: number,
    opts: { ttlMs?: number; now?: number } = {},
  ): Promise<{ ok: boolean; expiresAt?: number; fencingToken?: number; error?: string }> {
    return this.store.renewTaskTx({
      taskId,
      owner,
      fencingToken,
      ttlMs: opts.ttlMs ?? this.claimTtlMs,
      now: opts.now ?? Date.now(),
    })
  }

  async releaseTask(
    taskId: string,
    owner: string,
    nowOrOpts: number | { now?: number; fencingToken?: number } = Date.now(),
  ): Promise<{ ok: boolean; error?: string }> {
    const now = typeof nowOrOpts === 'number' ? nowOrOpts : (nowOrOpts.now ?? Date.now())
    const fencingToken = typeof nowOrOpts === 'number' ? undefined : nowOrOpts.fencingToken
    return this.store.releaseTaskTx({ taskId, owner, fencingToken, now })
  }

  async lockFiles(
    owner: string,
    paths: string[],
    opts: { taskId?: string; ttlMs?: number; now?: number } = {},
  ): Promise<{
    locked: string[]
    tokens: Record<string, number>
    locks: FileLock[]
    conflicts: Conflict[]
  }> {
    return this.store.lockFilesTx({
      owner,
      paths,
      taskId: opts.taskId,
      ttlMs: opts.ttlMs ?? this.lockTtlMs,
      now: opts.now ?? Date.now(),
    })
  }

  async renewLocks(
    owner: string,
    paths: string[],
    fencingTokens: number | Record<string, number>,
    opts: { ttlMs?: number; now?: number } = {},
  ): Promise<{ renewed: string[]; expiresAt?: number; errors: string[] }> {
    return this.store.renewLocksTx({
      owner,
      paths,
      fencingTokens,
      ttlMs: opts.ttlMs ?? this.lockTtlMs,
      now: opts.now ?? Date.now(),
    })
  }

  async unlockFiles(
    owner: string,
    paths: string[],
    nowOrOpts:
      number | { now?: number; fencingTokens?: number | Record<string, number> } = Date.now(),
  ): Promise<{ unlocked: string[]; errors: string[] }> {
    const now = typeof nowOrOpts === 'number' ? nowOrOpts : (nowOrOpts.now ?? Date.now())
    const fencingTokens = typeof nowOrOpts === 'number' ? undefined : nowOrOpts.fencingTokens
    return this.store.unlockFilesTx({ owner, paths, fencingTokens, now })
  }

  async assertValidFencingToken(
    path: string,
    owner: string,
    fencingToken: number,
    now = Date.now(),
  ): Promise<FencingAssertionResult> {
    return this.store.assertFencingTx({
      path: String(path),
      owner,
      fencingToken,
      now,
    })
  }

  async recordWrite(
    path: string,
    hash: string,
    owner: string,
    nowOrOpts:
      number | { now?: number; fencingToken?: number; requireFencing?: boolean } = Date.now(),
  ): Promise<FileWrite> {
    const now = typeof nowOrOpts === 'number' ? nowOrOpts : (nowOrOpts.now ?? Date.now())
    const fencingToken = typeof nowOrOpts === 'number' ? undefined : nowOrOpts.fencingToken
    const requireFencing =
      (typeof nowOrOpts === 'number' ? false : Boolean(nowOrOpts.requireFencing)) ||
      this.requireFencingOnWrites
    return this.store.recordWriteTx({
      path: String(path),
      hash,
      owner,
      fencingToken,
      requireFencing,
      now,
    })
  }

  async recordFencedWrite(input: {
    path: string
    hash: string
    owner: string
    fencingToken: number
    now?: number
  }): Promise<FileWrite> {
    return this.recordWrite(input.path, input.hash, input.owner, {
      now: input.now,
      fencingToken: input.fencingToken,
      requireFencing: true,
    })
  }

  async patchConflicts(
    path: string,
    baseHash: string,
    owner: string,
  ): Promise<{ stale: boolean; conflicts: Conflict[] }> {
    return this.store.patchConflictsTx(String(path), baseHash, owner)
  }

  async beginTransaction(
    owner: string,
    paths: string[],
    taskIds: string[] = [],
    now = Date.now(),
  ): Promise<{
    ok: boolean
    txId?: string
    tokens?: Record<string, number>
    conflicts: Conflict[]
  }> {
    const txId = `tx_${txIdHash(`${owner}:${paths.join(',')}:${now}:${Math.random()}`)}`
    return this.store.beginTransactionTx({
      txId,
      owner,
      paths,
      taskIds,
      ttlMs: this.lockTtlMs,
      now,
    })
  }

  async commit(
    txId: string,
    owner: string,
    now = Date.now(),
  ): Promise<{ ok: boolean; error?: string }> {
    return this.store.commitTransactionTx({ txId, owner, now })
  }

  async abort(
    txId: string,
    owner: string,
    now = Date.now(),
  ): Promise<{ ok: boolean; error?: string }> {
    return this.store.abortTransactionTx({ txId, owner, now })
  }

  async status(now = Date.now()): Promise<SharedCoordinationStatus> {
    return this.store.statusTx(now)
  }
}

export function isSharedCoordinationHub(v: unknown): v is SharedCoordinationHub {
  return Boolean(
    v && typeof v === 'object' && (v as Partial<SharedCoordinationHub>).asyncHub === true,
  )
}

/**
 * Factory creating a `SharedCoordinationHub` automatically backed by Postgres
 * (multi-host) when given a `PgMiraDB` / `PgPoolLike`, or SQLite locally.
 */
export function createSharedCoordinationHub(
  db: MiraDB | PgMiraDB | PgPoolLike,
  opts: {
    lockTtlMs?: number
    claimTtlMs?: number
    requireFencingOnWrites?: boolean
    pgOptions?: PostgresCoordinationStoreOptions
  } = {},
): SharedCoordinationHub {
  let store: AsyncTransactionalCoordinationStore
  if (
    isPostgres(db) ||
    (typeof (db as PgPoolLike).connect === 'function' &&
      typeof (db as PgPoolLike).query === 'function')
  ) {
    store = createPostgresCoordinationStore(db as PgMiraDB | PgPoolLike, opts.pgOptions)
  } else {
    store = wrapSyncCoordinationStore(createSqliteCoordinationStore(db as MiraDB))
  }
  return new SharedCoordinationHub({
    store,
    lockTtlMs: opts.lockTtlMs,
    claimTtlMs: opts.claimTtlMs,
    requireFencingOnWrites: opts.requireFencingOnWrites,
  })
}
