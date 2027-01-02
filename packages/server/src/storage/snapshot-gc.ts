/**
 * Snapshot Retention & LRU Garbage Collector (Gap 9)
 *
 * Prevents unbounded disk/DB bloat from pre-mutation `file_snapshots`:
 *  1. Spares manually pinned snapshots (`pinned = 1`) across every eviction pass.
 *  2. Spares snapshots belonging to active sessions (updated recently, running jobs,
 *     or explicitly marked active by the caller).
 *  3. Prunes expired unpinned snapshots from completed/inactive sessions older than
 *     the configured retention TTL (default: 7 days).
 *  4. Enforces an optional per-session snapshot cap (default: 50 unpinned snapshots).
 *  5. Enforces a global LRU storage budget (`maxTotalBytes` / `maxTotalCount`),
 *     evicting least-recently-used unpinned snapshots from inactive sessions first.
 *  6. Provides a background startup + weekly scheduler with safe `.unref()` timers.
 */

import type { MiraDB } from './db.js'

export interface SnapshotGcPolicy {
  /** Retain unpinned snapshots for completed/inactive sessions for this many ms. Default: 7 days. */
  retentionMs?: number
  /** Sessions updated within this window are treated as active and spared. Default: 24 hours. */
  activeSessionWindowMs?: number
  /** Explicitly active session IDs whose snapshots must never be pruned in this pass. */
  activeSessionIds?: readonly string[]
  /** Maximum unpinned snapshots kept per inactive session. Default: 50. */
  perSessionCap?: number
  /** Global maximum byte size of stored snapshot content before LRU eviction triggers. Default: 512 MiB. */
  maxTotalBytes?: number
  /** Global maximum unpinned snapshot count before LRU eviction triggers. Default: 50_000. */
  maxTotalCount?: number
  /** If true, report what would be pruned without deleting rows. */
  dryRun?: boolean
  /** If true, execute VACUUM when rows were deleted (skipped on dryRun). */
  vacuum?: boolean
  /** Override current timestamp (ms) for deterministic testing. */
  now?: number
}

export interface SnapshotGcReport {
  dryRun: boolean
  scanned: number
  deletedByAge: number
  deletedBySessionCap: number
  deletedByLruBudget: number
  totalDeleted: number
  reclaimedBytes: number
  skippedPinned: number
  skippedActive: number
  remainingCount: number
  remainingBytes: number
  vacuumed: boolean
  durationMs: number
}

export interface SnapshotStorageStats {
  totalSnapshots: number
  pinnedSnapshots: number
  totalBytes: number
  pinnedBytes: number
  sessionCount: number
  oldestCreatedAt: number | null
  newestCreatedAt: number | null
}

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RETENTION_MS = 7 * DAY_MS
const DEFAULT_ACTIVE_WINDOW_MS = DAY_MS
const DEFAULT_PER_SESSION_CAP = 50
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024 // 512 MiB
const DEFAULT_MAX_TOTAL_COUNT = 50_000
const WEEKLY_INTERVAL_MS = 7 * DAY_MS
const SQL_CHUNK_SIZE = 500

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** Resolve default policy from environment variables with safe production defaults. */
export function resolveSnapshotGcPolicy(overrides?: SnapshotGcPolicy): Required<
  Omit<SnapshotGcPolicy, 'activeSessionIds'>
> & { activeSessionIds: string[] } {
  const envDays = process.env.MIRA_SNAPSHOT_RETENTION_DAYS
  const retentionMs =
    overrides?.retentionMs ??
    (envDays && Number.isFinite(Number(envDays)) && Number(envDays) > 0
      ? Math.floor(Number(envDays) * DAY_MS)
      : DEFAULT_RETENTION_MS)

  return {
    retentionMs: Math.max(0, retentionMs),
    activeSessionWindowMs:
      overrides?.activeSessionWindowMs ??
      envPositiveInt('MIRA_SNAPSHOT_ACTIVE_WINDOW_MS', DEFAULT_ACTIVE_WINDOW_MS),
    activeSessionIds: overrides?.activeSessionIds ? [...overrides.activeSessionIds] : [],
    perSessionCap:
      overrides?.perSessionCap ??
      envPositiveInt('MIRA_SNAPSHOT_PER_SESSION_CAP', DEFAULT_PER_SESSION_CAP),
    maxTotalBytes:
      overrides?.maxTotalBytes ??
      envPositiveInt('MIRA_SNAPSHOT_MAX_TOTAL_BYTES', DEFAULT_MAX_TOTAL_BYTES),
    maxTotalCount:
      overrides?.maxTotalCount ??
      envPositiveInt('MIRA_SNAPSHOT_MAX_TOTAL_COUNT', DEFAULT_MAX_TOTAL_COUNT),
    dryRun: overrides?.dryRun ?? process.env.MIRA_SNAPSHOT_GC_DRY_RUN === '1',
    vacuum: overrides?.vacuum ?? false,
    now: overrides?.now ?? Date.now(),
  }
}

/**
 * Idempotently ensure `pinned` and `last_accessed_at` columns exist on `file_snapshots`.
 * Safe to call repeatedly on both fresh and legacy SQLite databases.
 */
export function ensureSnapshotGcSchema(db: MiraDB): void {
  const sqlite = db.sqlite
  if (!sqlite) return
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS file_snapshots (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT,
      path TEXT NOT NULL,
      content TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS file_snapshots_session_idx ON file_snapshots(session_id);
    CREATE INDEX IF NOT EXISTS file_snapshots_created_idx ON file_snapshots(created_at);
  `)
  const addCol = (col: string, def: string) => {
    try {
      sqlite.exec(`ALTER TABLE file_snapshots ADD COLUMN ${col} ${def};`)
    } catch (e) {
      const msg = String(e)
      if (!msg.includes('duplicate column name')) {
        console.warn(`[snapshot-gc] addColumn file_snapshots.${col} failed:`, msg)
      }
    }
  }
  addCol('pinned', 'INTEGER NOT NULL DEFAULT 0')
  addCol('last_accessed_at', 'INTEGER')
  try {
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS file_snapshots_lru_idx ON file_snapshots(pinned, last_accessed_at, created_at);`,
    )
  } catch {
    // Non-fatal: index creation may fail on read-only DB handles.
  }
}

/** Pin or unpin a single snapshot so automatic GC never evicts it. */
export function pinSnapshot(db: MiraDB, snapshotID: string, pinned = true): boolean {
  const sqlite = db.sqlite
  if (!sqlite || !snapshotID) return false
  ensureSnapshotGcSchema(db)
  const res = sqlite
    .prepare(`UPDATE file_snapshots SET pinned = ?, last_accessed_at = ? WHERE id = ?`)
    .run(pinned ? 1 : 0, Date.now(), snapshotID)
  return Number((res as { changes?: number }).changes ?? 0) > 0
}

/** Pin or unpin all snapshots belonging to a session. */
export function pinSessionSnapshots(db: MiraDB, sessionID: string, pinned = true): number {
  const sqlite = db.sqlite
  if (!sqlite || !sessionID) return 0
  ensureSnapshotGcSchema(db)
  const res = sqlite
    .prepare(`UPDATE file_snapshots SET pinned = ?, last_accessed_at = ? WHERE session_id = ?`)
    .run(pinned ? 1 : 0, Date.now(), sessionID)
  return Number((res as { changes?: number }).changes ?? 0)
}

/** Touch `last_accessed_at` for LRU accounting when a snapshot is read/inspected. */
export function touchSnapshotAccess(db: MiraDB, snapshotID: string, now = Date.now()): void {
  const sqlite = db.sqlite
  if (!sqlite || !snapshotID) return
  try {
    sqlite
      .prepare(`UPDATE file_snapshots SET last_accessed_at = ? WHERE id = ?`)
      .run(now, snapshotID)
  } catch {
    // Best-effort LRU touch; legacy DBs without the column simply skip.
  }
}

/** Compute live storage metrics for `file_snapshots`. */
export function getSnapshotStorageStats(db: MiraDB): SnapshotStorageStats {
  const sqlite = db.sqlite
  if (!sqlite) {
    return {
      totalSnapshots: 0,
      pinnedSnapshots: 0,
      totalBytes: 0,
      pinnedBytes: 0,
      sessionCount: 0,
      oldestCreatedAt: null,
      newestCreatedAt: null,
    }
  }
  ensureSnapshotGcSchema(db)
  const row = sqlite
    .prepare(
      `SELECT
         COUNT(*) AS total_snapshots,
         SUM(CASE WHEN COALESCE(pinned, 0) = 1 THEN 1 ELSE 0 END) AS pinned_snapshots,
         COALESCE(SUM(CASE WHEN content IS NOT NULL THEN LENGTH(CAST(content AS BLOB)) ELSE 0 END), 0) AS total_bytes,
         COALESCE(SUM(CASE WHEN COALESCE(pinned, 0) = 1 AND content IS NOT NULL THEN LENGTH(CAST(content AS BLOB)) ELSE 0 END), 0) AS pinned_bytes,
         COUNT(DISTINCT session_id) AS session_count,
         MIN(created_at) AS oldest_created_at,
         MAX(created_at) AS newest_created_at
       FROM file_snapshots`,
    )
    .get() as
    | {
        total_snapshots: number
        pinned_snapshots: number | null
        total_bytes: number
        pinned_bytes: number
        session_count: number
        oldest_created_at: number | null
        newest_created_at: number | null
      }
    | undefined

  return {
    totalSnapshots: Number(row?.total_snapshots ?? 0),
    pinnedSnapshots: Number(row?.pinned_snapshots ?? 0),
    totalBytes: Number(row?.total_bytes ?? 0),
    pinnedBytes: Number(row?.pinned_bytes ?? 0),
    sessionCount: Number(row?.session_count ?? 0),
    oldestCreatedAt: row?.oldest_created_at ?? null,
    newestCreatedAt: row?.newest_created_at ?? null,
  }
}

function resolveActiveSessionSet(
  db: MiraDB,
  explicitIds: readonly string[],
  activeCutoff: number,
): Set<string> {
  const active = new Set<string>(explicitIds.filter(Boolean))
  const sqlite = db.sqlite
  if (!sqlite) return active

  // Sessions updated recently are considered active.
  try {
    const rows = sqlite
      .prepare(`SELECT id FROM sessions WHERE updated_at >= ?`)
      .all(activeCutoff) as Array<{ id: string }>
    for (const r of rows) active.add(r.id)
  } catch {
    // Isolated test DBs may lack sessions.updated_at.
  }

  // Sessions with running background jobs are always considered active.
  try {
    const rows = sqlite
      .prepare(
        `SELECT parent_session_id, child_session_id FROM jobs WHERE status = 'running'`,
      )
      .all() as Array<{ parent_session_id?: string | null; child_session_id?: string | null }>
    for (const r of rows) {
      if (r.parent_session_id) active.add(r.parent_session_id)
      if (r.child_session_id) active.add(r.child_session_id)
    }
  } catch {
    // Jobs table optional in isolated DBs.
  }

  return active
}

interface SnapshotCandidateRow {
  id: string
  session_id: string
  byte_size: number
  pinned: number
  lru_at: number
  created_at: number
  rowid: number
}

function deleteIdsInChunks(db: MiraDB, ids: readonly string[]): number {
  const sqlite = db.sqlite
  if (!sqlite || ids.length === 0) return 0
  let deleted = 0
  sqlite.exec('BEGIN IMMEDIATE')
  try {
    for (let i = 0; i < ids.length; i += SQL_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SQL_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const res = sqlite
        .prepare(
          `DELETE FROM file_snapshots WHERE COALESCE(pinned, 0) = 0 AND id IN (${placeholders})`,
        )
        .run(...chunk)
      deleted += Number((res as { changes?: number }).changes ?? 0)
    }
    sqlite.exec('COMMIT')
  } catch (e) {
    try {
      sqlite.exec('ROLLBACK')
    } catch {}
    throw e
  }
  return deleted
}

/**
 * Execute an automated snapshot retention + LRU garbage collection pass.
 *
 * Deletion order:
 *  1. Expired unpinned snapshots in inactive sessions (`created_at < now - retentionMs`).
 *  2. Excess unpinned snapshots per inactive session beyond `perSessionCap` (oldest first).
 *  3. Global LRU eviction across remaining unpinned snapshots in inactive sessions until
 *     total storage is within `maxTotalBytes` and `maxTotalCount`.
 */
export function pruneSnapshots(db: MiraDB, overrides?: SnapshotGcPolicy): SnapshotGcReport {
  const started = Date.now()
  const policy = resolveSnapshotGcPolicy(overrides)
  const sqlite = db.sqlite

  if (!sqlite) {
    return {
      dryRun: policy.dryRun,
      scanned: 0,
      deletedByAge: 0,
      deletedBySessionCap: 0,
      deletedByLruBudget: 0,
      totalDeleted: 0,
      reclaimedBytes: 0,
      skippedPinned: 0,
      skippedActive: 0,
      remainingCount: 0,
      remainingBytes: 0,
      vacuumed: false,
      durationMs: Date.now() - started,
    }
  }

  ensureSnapshotGcSchema(db)

  const retentionCutoff = policy.now - policy.retentionMs
  const activeCutoff = policy.now - policy.activeSessionWindowMs
  const activeSessions = resolveActiveSessionSet(db, policy.activeSessionIds, activeCutoff)

  const rows = sqlite
    .prepare(
      `SELECT
         id,
         session_id,
         CASE WHEN content IS NOT NULL THEN LENGTH(CAST(content AS BLOB)) ELSE 0 END AS byte_size,
         COALESCE(pinned, 0) AS pinned,
         COALESCE(last_accessed_at, created_at) AS lru_at,
         created_at,
         rowid
       FROM file_snapshots`,
    )
    .all() as SnapshotCandidateRow[]

  let totalBytes = 0
  let skippedPinned = 0
  let skippedActive = 0
  const evictable: SnapshotCandidateRow[] = []

  for (const r of rows) {
    totalBytes += Number(r.byte_size ?? 0)
    if (r.pinned === 1) {
      skippedPinned++
      continue
    }
    if (activeSessions.has(r.session_id)) {
      skippedActive++
      continue
    }
    evictable.push(r)
  }

  const marked = new Set<string>()
  let deletedByAge = 0
  let deletedBySessionCap = 0
  let deletedByLruBudget = 0
  let reclaimedBytes = 0

  // Phase 1: Age-based expiration for completed/inactive sessions
  for (const r of evictable) {
    if (r.created_at < retentionCutoff) {
      marked.add(r.id)
      deletedByAge++
      reclaimedBytes += Number(r.byte_size ?? 0)
    }
  }

  // Phase 2: Per-session cap for remaining evictable snapshots (keep newest N)
  if (policy.perSessionCap >= 0) {
    const bySession = new Map<string, SnapshotCandidateRow[]>()
    for (const r of evictable) {
      if (marked.has(r.id)) continue
      const list = bySession.get(r.session_id) ?? []
      list.push(r)
      bySession.set(r.session_id, list)
    }
    for (const list of bySession.values()) {
      if (list.length <= policy.perSessionCap) continue
      list.sort((a, b) => b.created_at - a.created_at || b.rowid - a.rowid)
      for (let i = policy.perSessionCap; i < list.length; i++) {
        const victim = list[i]!
        marked.add(victim.id)
        deletedBySessionCap++
        reclaimedBytes += Number(victim.byte_size ?? 0)
      }
    }
  }

  // Phase 3: Global LRU budget enforcement (bytes & total count)
  let remainingCount = rows.length - marked.size
  let remainingBytes = totalBytes - reclaimedBytes

  if (remainingBytes > policy.maxTotalBytes || remainingCount > policy.maxTotalCount) {
    const lruQueue = evictable
      .filter((r) => !marked.has(r.id))
      .sort((a, b) => a.lru_at - b.lru_at || a.created_at - b.created_at || a.rowid - b.rowid)

    for (const victim of lruQueue) {
      if (remainingBytes <= policy.maxTotalBytes && remainingCount <= policy.maxTotalCount) break
      marked.add(victim.id)
      deletedByLruBudget++
      const b = Number(victim.byte_size ?? 0)
      reclaimedBytes += b
      remainingBytes -= b
      remainingCount--
    }
  }

  const idsToDelete = [...marked]
  let actualDeleted = idsToDelete.length
  let vacuumed = false

  if (!policy.dryRun && idsToDelete.length > 0) {
    actualDeleted = deleteIdsInChunks(db, idsToDelete)
    if (policy.vacuum && actualDeleted > 0) {
      try {
        sqlite.exec('VACUUM;')
        vacuumed = true
      } catch (e) {
        console.warn('[snapshot-gc] VACUUM failed:', String(e))
      }
    }
  }

  return {
    dryRun: policy.dryRun,
    scanned: rows.length,
    deletedByAge,
    deletedBySessionCap,
    deletedByLruBudget,
    totalDeleted: actualDeleted,
    reclaimedBytes,
    skippedPinned,
    skippedActive,
    remainingCount,
    remainingBytes,
    vacuumed,
    durationMs: Date.now() - started,
  }
}

export interface SnapshotGcSchedulerHandle {
  stop: () => void
  runNow: () => SnapshotGcReport
  intervalMs: number
}

/**
 * Start the automated background snapshot GC job:
 *  - Optionally runs once on startup (default: true).
 *  - Schedules recurring passes (default: weekly, configurable via MIRA_SNAPSHOT_GC_INTERVAL_MS).
 *  - All timers are `.unref()`'d so they never block clean process shutdown.
 */
export function startSnapshotGcScheduler(
  db: MiraDB,
  opts?: {
    policy?: SnapshotGcPolicy
    intervalMs?: number
    runOnStartup?: boolean
    onReport?: (report: SnapshotGcReport) => void
  },
): SnapshotGcSchedulerHandle {
  const intervalMs =
    opts?.intervalMs ?? envPositiveInt('MIRA_SNAPSHOT_GC_INTERVAL_MS', WEEKLY_INTERVAL_MS)
  const runOnStartup = opts?.runOnStartup ?? process.env.MIRA_SNAPSHOT_GC_ON_STARTUP !== '0'
  let stopped = false

  const runNow = (): SnapshotGcReport => {
    const report = pruneSnapshots(db, opts?.policy)
    opts?.onReport?.(report)
    return report
  }

  let startupTimer: ReturnType<typeof setTimeout> | null = null
  if (runOnStartup) {
    startupTimer = setTimeout(() => {
      if (stopped) return
      try {
        runNow()
      } catch (e) {
        console.warn('[snapshot-gc] startup cleanup failed:', String(e))
      }
    }, 0)
    startupTimer.unref?.()
  }

  const timer = setInterval(() => {
    if (stopped) return
    try {
      runNow()
    } catch (e) {
      console.warn('[snapshot-gc] scheduled cleanup failed:', String(e))
    }
  }, intervalMs)
  timer.unref?.()

  return {
    intervalMs,
    runNow,
    stop: () => {
      stopped = true
      if (startupTimer) clearTimeout(startupTimer)
      clearInterval(timer)
    },
  }
}
