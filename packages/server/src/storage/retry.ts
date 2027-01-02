/**
 * SQLite WAL Retry-With-Backoff Middleware
 *
 * Complements `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000`
 * for concurrent multi-workspace / multi-agent writes. Retries transient
 * SQLITE_BUSY / SQLITE_LOCKED errors with exponential backoff and jitter,
 * and immediately rethrows all non-contention errors.
 */

import type { Database } from 'bun:sqlite'

export interface SqliteRetryOptions {
  /** Maximum retry attempts after the initial call (default: 4). */
  maxRetries?: number
  /** Initial backoff delay in ms (default: 25). */
  baseDelayMs?: number
  /** Maximum single backoff delay in ms (default: 500). */
  maxDelayMs?: number
  /** Add random jitter in [0, delay] to spread concurrent writers (default: true). */
  jitter?: boolean
  /** Optional hook invoked before each retry delay. */
  onRetry?: (attempt: number, delayMs: number, error: unknown) => void
  /** Optional async sleep override for deterministic tests. */
  sleep?: (ms: number) => Promise<void>
}

const BUSY_CODE_RE = /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/i
const BUSY_MSG_RE = /\b(?:SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked)\b/i

/** True if an error represents a transient SQLite lock/busy contention error. */
export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && BUSY_MSG_RE.test(err)
  }
  const maybeErr = err as { code?: unknown; message?: unknown; cause?: unknown }
  if (typeof maybeErr.code === 'string' && BUSY_CODE_RE.test(maybeErr.code)) {
    return true
  }
  if (typeof maybeErr.message === 'string' && BUSY_MSG_RE.test(maybeErr.message)) {
    return true
  }
  if (maybeErr.cause && maybeErr.cause !== err) {
    return isSqliteBusyError(maybeErr.cause)
  }
  return false
}

function computeBackoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number, jitter: boolean): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt)
  if (!jitter) return Math.round(exp)
  // Full jitter bounded between 50% and 100% so waits never collapse to 0ms in tight loops
  return Math.round(exp * (0.5 + Math.random() * 0.5))
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function syncSleep(ms: number): void {
  if (ms <= 0) return
  try {
    const sab = new SharedArrayBuffer(4)
    const view = new Int32Array(sab)
    Atomics.wait(view, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      // fallback busy-wait only when SharedArrayBuffer is unavailable
    }
  }
}

/**
 * Execute an async SQLite operation with exponential backoff retry on
 * transient SQLITE_BUSY / SQLITE_LOCKED contention errors.
 */
export async function withSqliteRetry<T>(
  fn: () => Promise<T> | T,
  opts: SqliteRetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(0, opts.maxRetries ?? 4)
  const baseDelayMs = Math.max(1, opts.baseDelayMs ?? 25)
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 500)
  const jitter = opts.jitter !== false
  const sleep = opts.sleep ?? defaultSleep

  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (!isSqliteBusyError(err) || attempt >= maxRetries) {
        throw err
      }
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, jitter)
      opts.onRetry?.(attempt + 1, delayMs, err)
      await sleep(delayMs)
    }
  }
  throw lastErr
}

/**
 * Execute a synchronous SQLite operation with exponential backoff retry on
 * transient SQLITE_BUSY / SQLITE_LOCKED contention errors.
 */
export function withSqliteRetrySync<T>(fn: () => T, opts: Omit<SqliteRetryOptions, 'sleep'> = {}): T {
  const maxRetries = Math.max(0, opts.maxRetries ?? 4)
  const baseDelayMs = Math.max(1, opts.baseDelayMs ?? 25)
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 500)
  const jitter = opts.jitter !== false

  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return fn()
    } catch (err) {
      lastErr = err
      if (!isSqliteBusyError(err) || attempt >= maxRetries) {
        throw err
      }
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, jitter)
      opts.onRetry?.(attempt + 1, delayMs, err)
      syncSleep(delayMs)
    }
  }
  throw lastErr
}

/**
 * Run a synchronous write transaction using `BEGIN IMMEDIATE` (acquires write
 * lock upfront to avoid read-to-write upgrade deadlocks in WAL mode), retrying
 * the entire transaction on transient busy/locked errors.
 */
export function withSqliteTransaction<T>(
  sqlite: Pick<Database, 'exec'>,
  fn: () => T,
  opts: Omit<SqliteRetryOptions, 'sleep'> = {},
): T {
  return withSqliteRetrySync(() => {
    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      const value = fn()
      sqlite.exec('COMMIT;')
      return value
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK;')
      } catch {
        // ROLLBACK may fail if SQLite already auto-rolled back on busy/IO error
      }
      throw err
    }
  }, opts)
}
