/**
 * FollowUpQueue — Mika-inspired durable follow-up work queue.
 *
 * Persisted in SQLite (`follow_up_queue`) so scheduled follow-ups survive server
 * crashes and restarts. Uses atomic lease acquisition (`claimNext`) with TTLs,
 * stale-lease recovery (`requeueStale`), retry backoff (`fail`), and explicit
 * completion/cancellation.
 */

import type { Bus } from '../bus/index.js'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue } from '../types/index.js'

export type FollowUpStatus = 'pending' | 'claimed' | 'completed' | 'failed' | 'cancelled'

export interface FollowUpItem {
  id: string
  sessionID: string
  parentRunID: string | null
  parentJobID: string | null
  workspaceId: string | null
  title: string | null
  prompt: string
  priority: number
  status: FollowUpStatus
  leaseOwner: string | null
  leaseExpiresAt: number | null
  attempts: number
  maxAttempts: number
  runAfter: number
  result: string | null
  lastError: string | null
  metadata: Record<string, JsonValue>
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export interface EnqueueFollowUpInput {
  sessionID: string
  prompt: string
  title?: string
  parentRunID?: string
  parentJobID?: string
  workspaceId?: string
  priority?: number
  runAfter?: number
  maxAttempts?: number
  autoDispatch?: boolean
  metadata?: Record<string, JsonValue>
  now?: number
}

interface FollowUpRow {
  id: string
  session_id: string
  parent_run_id: string | null
  parent_job_id: string | null
  workspace_id: string | null
  title: string | null
  prompt: string
  priority: number
  status: FollowUpStatus
  lease_owner: string | null
  lease_expires_at: number | null
  attempts: number
  max_attempts: number
  run_after: number
  result: string | null
  last_error: string | null
  metadata_json: string
  created_at: number
  updated_at: number
  completed_at: number | null
}

function rowToItem(r: FollowUpRow): FollowUpItem {
  let metadata: Record<string, JsonValue> = {}
  try {
    const parsed = JSON.parse(r.metadata_json) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, JsonValue>
    }
  } catch {}
  return {
    id: r.id,
    sessionID: r.session_id,
    parentRunID: r.parent_run_id,
    parentJobID: r.parent_job_id,
    workspaceId: r.workspace_id,
    title: r.title,
    prompt: r.prompt,
    priority: r.priority,
    status: r.status,
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    runAfter: r.run_after,
    result: r.result,
    lastError: r.last_error,
    metadata,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
  }
}

export class FollowUpQueue {
  private readonly defaultLeaseTtlMs: number

  constructor(
    private deps: {
      db: MiraDB
      bus?: Bus
      defaultLeaseTtlMs?: number
    },
  ) {
    this.defaultLeaseTtlMs = Math.max(500, deps.defaultLeaseTtlMs ?? 5 * 60_000)
    this.ensureSchema()
  }

  private ensureSchema(): void {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS follow_up_queue (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_run_id TEXT,
        parent_job_id TEXT,
        workspace_id TEXT,
        title TEXT,
        prompt TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        lease_owner TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        run_after INTEGER NOT NULL,
        result TEXT,
        last_error TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS follow_up_queue_ready_idx ON follow_up_queue(status, priority, run_after, created_at);
      CREATE INDEX IF NOT EXISTS follow_up_queue_session_idx ON follow_up_queue(session_id, status);
      CREATE INDEX IF NOT EXISTS follow_up_queue_lease_idx ON follow_up_queue(lease_expires_at);
    `)
  }

  /** Persist a new follow-up work item. Survives server restarts. */
  enqueue(input: EnqueueFollowUpInput): FollowUpItem {
    const now = input.now ?? Date.now()
    const id = `fu_${crypto.randomUUID()}`
    const priority = Number.isFinite(input.priority) ? Math.floor(input.priority!) : 0
    const maxAttempts =
      Number.isFinite(input.maxAttempts) && input.maxAttempts! > 0
        ? Math.floor(input.maxAttempts!)
        : 3
    const runAfter = Number.isFinite(input.runAfter) ? Math.floor(input.runAfter!) : now
    const metadata: Record<string, JsonValue> = {
      ...(input.metadata ?? {}),
      ...(input.autoDispatch !== undefined ? { autoDispatch: input.autoDispatch } : {}),
    }

    this.deps.db.sqlite
      .prepare(
        `INSERT INTO follow_up_queue
           (id, session_id, parent_run_id, parent_job_id, workspace_id, title, prompt, priority, status, attempts, max_attempts, run_after, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionID,
        input.parentRunID ?? null,
        input.parentJobID ?? null,
        input.workspaceId ?? null,
        input.title ? input.title.slice(0, 300) : null,
        input.prompt,
        priority,
        maxAttempts,
        runAfter,
        JSON.stringify(metadata),
        now,
        now,
      )

    this.deps.bus?.publish({
      type: 'session.updated',
      sessionID: input.sessionID,
      payload: {
        kind: 'followup.queued',
        followUpID: id,
        priority,
        runAfter,
      } as JsonValue,
      timestamp: now,
    })

    return this.get(id)!
  }

  get(id: string): FollowUpItem | undefined {
    const row = this.deps.db.sqlite
      .prepare('SELECT * FROM follow_up_queue WHERE id = ?')
      .get(id) as FollowUpRow | undefined
    return row ? rowToItem(row) : undefined
  }

  list(
    filter: {
      sessionID?: string
      status?: FollowUpStatus
      limit?: number
    } = {},
  ): FollowUpItem[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter.sessionID) {
      clauses.push('session_id = ?')
      params.push(filter.sessionID)
    }
    if (filter.status) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)))
    const rows = this.deps.db.sqlite
      .prepare(
        `SELECT * FROM follow_up_queue ${where}
         ORDER BY priority DESC, run_after ASC, created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(...params, limit) as FollowUpRow[]
    return rows.map(rowToItem)
  }

  /**
   * Recover stale `'claimed'` items after worker crashes or restarts.
   * Items still below `maxAttempts` return to `'pending'`; exhausted items transition to `'failed'`.
   */
  requeueStale(
    now = Date.now(),
    opts: { includeAllClaimedOnRestart?: boolean } = {},
  ): { requeued: number; deadLettered: number } {
    const sqlite = this.deps.db.sqlite
    sqlite.exec('BEGIN IMMEDIATE')
    try {
      const staleRows = (
        opts.includeAllClaimedOnRestart
          ? sqlite
              .prepare(`SELECT * FROM follow_up_queue WHERE status = 'claimed'`)
              .all()
          : sqlite
              .prepare(
                `SELECT * FROM follow_up_queue
                 WHERE status = 'claimed' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
              )
              .all(now)
      ) as FollowUpRow[]

      let requeued = 0
      let deadLettered = 0
      const failStmt = sqlite.prepare(
        `UPDATE follow_up_queue
         SET status = 'failed', lease_owner = NULL, lease_expires_at = NULL,
             last_error = ?, updated_at = ?
         WHERE id = ? AND status = 'claimed'`,
      )
      const requeueStmt = sqlite.prepare(
        `UPDATE follow_up_queue
         SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
             last_error = COALESCE(last_error, ?), run_after = ?, updated_at = ?
         WHERE id = ? AND status = 'claimed'`,
      )

      for (const r of staleRows) {
        if (r.attempts >= r.max_attempts) {
          failStmt.run(
            r.last_error ?? 'lease expired after reaching maxAttempts',
            now,
            r.id,
          )
          deadLettered++
        } else {
          requeueStmt.run('recovered expired lease after restart', now, now, r.id)
          requeued++
        }
      }
      sqlite.exec('COMMIT')
      return { requeued, deadLettered }
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  /** Atomically claim the next ready pending follow-up (reclaiming expired leases first). */
  claimNext(input: {
    owner: string
    sessionID?: string
    leaseTtlMs?: number
    now?: number
    autoDispatchOnly?: boolean
    excludeSessionIDs?: string[]
  }): FollowUpItem | null {
    const now = input.now ?? Date.now()
    const ttl = Math.max(500, input.leaseTtlMs ?? this.defaultLeaseTtlMs)
    const sqlite = this.deps.db.sqlite
    const excludeSet =
      input.excludeSessionIDs && input.excludeSessionIDs.length > 0
        ? new Set(input.excludeSessionIDs)
        : null
    const needsFilter = Boolean(input.autoDispatchOnly || excludeSet)

    this.requeueStale(now)

    sqlite.exec('BEGIN IMMEDIATE')
    try {
      let row: FollowUpRow | undefined
      if (!needsFilter) {
        row = (
          input.sessionID
            ? sqlite
                .prepare(
                  `SELECT * FROM follow_up_queue
                   WHERE status = 'pending' AND session_id = ? AND run_after <= ?
                   ORDER BY priority DESC, run_after ASC, created_at ASC, rowid ASC
                   LIMIT 1`,
                )
                .get(input.sessionID, now)
            : sqlite
                .prepare(
                  `SELECT * FROM follow_up_queue
                   WHERE status = 'pending' AND run_after <= ?
                   ORDER BY priority DESC, run_after ASC, created_at ASC, rowid ASC
                   LIMIT 1`,
                )
                .get(now)
        ) as FollowUpRow | undefined
      } else {
        const candidates = (
          input.sessionID
            ? sqlite
                .prepare(
                  `SELECT * FROM follow_up_queue
                   WHERE status = 'pending' AND session_id = ? AND run_after <= ?
                   ORDER BY priority DESC, run_after ASC, created_at ASC, rowid ASC
                   LIMIT 100`,
                )
                .all(input.sessionID, now)
            : sqlite
                .prepare(
                  `SELECT * FROM follow_up_queue
                   WHERE status = 'pending' AND run_after <= ?
                   ORDER BY priority DESC, run_after ASC, created_at ASC, rowid ASC
                   LIMIT 100`,
                )
                .all(now)
        ) as FollowUpRow[]
        row = candidates.find((c) => {
          if (excludeSet?.has(c.session_id)) return false
          if (input.autoDispatchOnly) {
            try {
              const meta = JSON.parse(c.metadata_json) as Record<string, unknown> | null
              return meta?.autoDispatch === true
            } catch {
              return false
            }
          }
          return true
        })
      }

      if (!row) {
        sqlite.exec('COMMIT')
        return null
      }

      const expiresAt = now + ttl
      const upd = sqlite
        .prepare(
          `UPDATE follow_up_queue
           SET status = 'claimed', lease_owner = ?, lease_expires_at = ?,
               attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(input.owner, expiresAt, now, row.id)

      if (Number(upd.changes ?? 0) === 0) {
        sqlite.exec('COMMIT')
        return null
      }

      const claimed = sqlite
        .prepare('SELECT * FROM follow_up_queue WHERE id = ?')
        .get(row.id) as FollowUpRow
      sqlite.exec('COMMIT')

      this.deps.bus?.publish({
        type: 'session.updated',
        sessionID: claimed.session_id,
        payload: {
          kind: 'followup.claimed',
          followUpID: claimed.id,
          owner: input.owner,
          attempts: claimed.attempts,
        } as JsonValue,
        timestamp: now,
      })

      return rowToItem(claimed)
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  /** Renew lease for a currently claimed follow-up owned by `owner`. */
  renewLease(
    id: string,
    owner: string,
    leaseTtlMs = this.defaultLeaseTtlMs,
    now = Date.now(),
  ): { ok: boolean; expiresAt?: number; error?: string } {
    const item = this.get(id)
    if (!item) return { ok: false, error: 'follow-up not found' }
    if (item.status !== 'claimed') return { ok: false, error: `status is ${item.status}` }
    if (item.leaseOwner !== owner) return { ok: false, error: `leased by ${item.leaseOwner}` }
    if (item.leaseExpiresAt !== null && item.leaseExpiresAt <= now) {
      return { ok: false, error: 'lease expired' }
    }
    const expiresAt = now + Math.max(500, leaseTtlMs)
    const res = this.deps.db.sqlite
      .prepare(
        `UPDATE follow_up_queue SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'claimed' AND lease_owner = ?`,
      )
      .run(expiresAt, now, id, owner)
    return Number(res.changes ?? 0) > 0 ? { ok: true, expiresAt } : { ok: false, error: 'conflict' }
  }

  complete(id: string, result?: string, owner?: string, now = Date.now()): FollowUpItem | undefined {
    if (owner) {
      this.deps.db.sqlite
        .prepare(
          `UPDATE follow_up_queue
           SET status = 'completed', result = ?, lease_owner = NULL, lease_expires_at = NULL,
               updated_at = ?, completed_at = ?
           WHERE id = ? AND status = 'claimed' AND lease_owner = ?`,
        )
        .run(result ?? null, now, now, id, owner)
    } else {
      this.deps.db.sqlite
        .prepare(
          `UPDATE follow_up_queue
           SET status = 'completed', result = ?, lease_owner = NULL, lease_expires_at = NULL,
               updated_at = ?, completed_at = ?
           WHERE id = ? AND status IN ('pending', 'claimed')`,
        )
        .run(result ?? null, now, now, id)
    }
    const updated = this.get(id)
    if (updated?.status === 'completed') {
      this.deps.bus?.publish({
        type: 'session.updated',
        sessionID: updated.sessionID,
        payload: {
          kind: 'followup.completed',
          followUpID: updated.id,
        } as JsonValue,
        timestamp: now,
      })
    }
    return updated
  }

  /** Record failure: reschedules to `'pending'` while `attempts < maxAttempts`, else marks `'failed'`. */
  fail(
    id: string,
    error: string,
    opts: { retryDelayMs?: number; owner?: string; now?: number } = {},
  ): FollowUpItem | undefined {
    const now = opts.now ?? Date.now()
    const item = this.get(id)
    if (!item) return undefined
    if (opts.owner && item.leaseOwner && item.leaseOwner !== opts.owner) {
      return item
    }
    if (item.status === 'completed' || item.status === 'cancelled') return item

    const exhausted = item.attempts >= item.maxAttempts
    if (exhausted) {
      this.deps.db.sqlite
        .prepare(
          `UPDATE follow_up_queue
           SET status = 'failed', last_error = ?, lease_owner = NULL, lease_expires_at = NULL,
               updated_at = ?, completed_at = ?
           WHERE id = ?`,
        )
        .run(error.slice(0, 2000), now, now, id)
    } else {
      const nextRunAt = now + Math.max(0, opts.retryDelayMs ?? 1_000)
      this.deps.db.sqlite
        .prepare(
          `UPDATE follow_up_queue
           SET status = 'pending', last_error = ?, lease_owner = NULL, lease_expires_at = NULL,
               run_after = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(error.slice(0, 2000), nextRunAt, now, id)
    }
    return this.get(id)
  }

  cancel(id: string, reason = 'cancelled', now = Date.now()): FollowUpItem | undefined {
    this.deps.db.sqlite
      .prepare(
        `UPDATE follow_up_queue
         SET status = 'cancelled', last_error = ?, lease_owner = NULL, lease_expires_at = NULL,
             updated_at = ?, completed_at = ?
         WHERE id = ? AND status IN ('pending', 'claimed')`,
      )
      .run(reason.slice(0, 1000), now, now, id)
    return this.get(id)
  }

  cancelForSession(sessionID: string, reason = 'session cancelled', now = Date.now()): number {
    const res = this.deps.db.sqlite
      .prepare(
        `UPDATE follow_up_queue
         SET status = 'cancelled', last_error = ?, lease_owner = NULL, lease_expires_at = NULL,
             updated_at = ?, completed_at = ?
         WHERE session_id = ? AND status IN ('pending', 'claimed')`,
      )
      .run(reason.slice(0, 1000), now, now, sessionID)
    return Number(res.changes ?? 0)
  }
}
