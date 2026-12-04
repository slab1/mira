/**
 * RunInbox — Mika-inspired mid-run interruption, redirection, and cancellation inbox.
 *
 * Unlike `MessageQueue` (which chains turns after completion), `RunInbox` delivers
 * live control signals into an in-flight run at step boundaries:
 * - `redirect` / `steer`: injects new user instructions/course corrections mid-run
 * - `note`: appends contextual guidance without disrupting active plans
 * - `cancel`: aborts an active run's AbortController cleanly and records the reason
 *
 * Persisted in SQLite (`run_inbox`) so signals survive reloads and leave an audit trail.
 */

import type { Bus } from '../bus/index.js'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue } from '../types/index.js'

export type RunSignalKind = 'redirect' | 'steer' | 'cancel' | 'note'
export type RunSignalStatus = 'pending' | 'delivered' | 'cancelled'

export interface RunSignal {
  id: string
  sessionID: string
  runID: string | null
  kind: RunSignalKind
  text: string
  reason: string | null
  sender: string
  priority: number
  status: RunSignalStatus
  metadata: Record<string, JsonValue>
  createdAt: number
  deliveredAt: number | null
}

export interface SendRunSignalInput {
  sessionID: string
  runID?: string
  kind: RunSignalKind
  text?: string
  reason?: string
  sender?: string
  priority?: number
  metadata?: Record<string, JsonValue>
  now?: number
}

export interface RunControlDirectives {
  cancelled: boolean
  cancelReason?: string
  steeringMessages: Array<{
    id: string
    kind: Exclude<RunSignalKind, 'cancel'>
    text: string
    sender: string
    reason: string | null
  }>
  consumed: RunSignal[]
}

interface RunInboxRow {
  id: string
  session_id: string
  run_id: string | null
  kind: RunSignalKind
  text: string
  reason: string | null
  sender: string
  priority: number
  status: RunSignalStatus
  metadata_json: string
  created_at: number
  delivered_at: number | null
}

function rowToSignal(r: RunInboxRow): RunSignal {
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
    runID: r.run_id,
    kind: r.kind,
    text: r.text,
    reason: r.reason,
    sender: r.sender,
    priority: r.priority,
    status: r.status,
    metadata,
    createdAt: r.created_at,
    deliveredAt: r.delivered_at,
  }
}

export class RunInbox {
  private liveRuns = new Map<string, Map<string, AbortController>>()

  constructor(
    private deps: {
      db: MiraDB
      bus?: Bus
    },
  ) {
    this.ensureSchema()
  }

  private ensureSchema(): void {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS run_inbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        reason TEXT,
        sender TEXT NOT NULL DEFAULT 'user',
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS run_inbox_session_status_idx ON run_inbox(session_id, status, created_at);
      CREATE INDEX IF NOT EXISTS run_inbox_run_status_idx ON run_inbox(run_id, status);
    `)
  }

  /** Register an active run's AbortController so `cancel` signals abort immediately. */
  registerRun(sessionID: string, runID: string, controller: AbortController): () => void {
    let byRun = this.liveRuns.get(sessionID)
    if (!byRun) {
      byRun = new Map()
      this.liveRuns.set(sessionID, byRun)
    }
    byRun.set(runID, controller)
    return () => {
      const m = this.liveRuns.get(sessionID)
      if (!m) return
      if (m.get(runID) === controller) m.delete(runID)
      if (m.size === 0) this.liveRuns.delete(sessionID)
    }
  }

  /** Active runIDs registered on this host for a session. */
  activeRunIDs(sessionID: string): string[] {
    return [...(this.liveRuns.get(sessionID)?.keys() ?? [])]
  }

  /** Send a persistent signal to an active (or pending) run. */
  send(input: SendRunSignalInput): RunSignal {
    const now = input.now ?? Date.now()
    const id = `sig_${crypto.randomUUID()}`
    const text = (input.text ?? '').slice(0, 100_000)
    const reason = input.reason ? input.reason.slice(0, 1_000) : null
    const sender = (input.sender ?? 'user').slice(0, 200)
    const priority = Number.isFinite(input.priority) ? Math.floor(input.priority!) : 0
    const runID = input.runID ? input.runID.slice(0, 200) : null
    const metadataJson = JSON.stringify(input.metadata ?? {})

    this.deps.db.sqlite
      .prepare(
        `INSERT INTO run_inbox
           (id, session_id, run_id, kind, text, reason, sender, priority, status, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, input.sessionID, runID, input.kind, text, reason, sender, priority, metadataJson, now)

    if (input.kind === 'cancel') {
      const live = this.liveRuns.get(input.sessionID)
      if (live) {
        if (runID) {
          const ac = live.get(runID)
          if (ac && !ac.signal.aborted) ac.abort()
        } else {
          for (const ac of live.values()) {
            if (!ac.signal.aborted) ac.abort()
          }
        }
      }
      this.deps.bus?.publish({
        type: 'session.abort',
        sessionID: input.sessionID,
        payload: {
          runID: runID ?? null,
          reason: reason ?? 'cancelled via run inbox',
          signalID: id,
        } as JsonValue,
        timestamp: now,
      })
    } else {
      this.deps.bus?.publish({
        type: 'session.updated',
        sessionID: input.sessionID,
        payload: {
          kind: 'run.inbox.signal',
          signalID: id,
          signalKind: input.kind,
          runID: runID ?? null,
        } as JsonValue,
        timestamp: now,
      })
    }

    const row = this.deps.db.sqlite
      .prepare('SELECT * FROM run_inbox WHERE id = ?')
      .get(id) as RunInboxRow
    return rowToSignal(row)
  }

  /** Atomically consume all pending signals targeted at `(sessionID, runID?)`. */
  consumePending(sessionID: string, runID?: string, now = Date.now()): RunSignal[] {
    const sqlite = this.deps.db.sqlite
    sqlite.exec('BEGIN IMMEDIATE')
    try {
      const rows = (
        runID
          ? sqlite
              .prepare(
                `SELECT * FROM run_inbox
                 WHERE session_id = ? AND status = 'pending' AND (run_id IS NULL OR run_id = ?)
                 ORDER BY priority DESC, created_at ASC, rowid ASC`,
              )
              .all(sessionID, runID)
          : sqlite
              .prepare(
                `SELECT * FROM run_inbox
                 WHERE session_id = ? AND status = 'pending'
                 ORDER BY priority DESC, created_at ASC, rowid ASC`,
              )
              .all(sessionID)
      ) as RunInboxRow[]

      if (rows.length > 0) {
        const mark = sqlite.prepare(
          `UPDATE run_inbox SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'`,
        )
        for (const r of rows) {
          mark.run(now, r.id)
        }
      }
      sqlite.exec('COMMIT')
      return rows.map((r) => ({
        ...rowToSignal(r),
        status: 'delivered',
        deliveredAt: now,
      }))
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  /** Consume and classify pending signals at a loop step boundary. */
  consumeControlDirectives(sessionID: string, runID?: string, now = Date.now()): RunControlDirectives {
    const consumed = this.consumePending(sessionID, runID, now)
    let cancelled = false
    let cancelReason: string | undefined
    const steeringMessages: RunControlDirectives['steeringMessages'] = []

    for (const sig of consumed) {
      if (sig.kind === 'cancel') {
        cancelled = true
        cancelReason = sig.reason ?? (sig.text || 'cancelled via run inbox')
      } else if (sig.text.trim()) {
        steeringMessages.push({
          id: sig.id,
          kind: sig.kind,
          text: sig.text,
          sender: sig.sender,
          reason: sig.reason,
        })
      }
    }
    return {
      cancelled,
      ...(cancelReason ? { cancelReason } : {}),
      steeringMessages,
      consumed,
    }
  }

  /** Non-destructive view of pending signals for a session (and optional run). */
  peek(sessionID: string, runID?: string): RunSignal[] {
    const rows = (
      runID
        ? this.deps.db.sqlite
            .prepare(
              `SELECT * FROM run_inbox
               WHERE session_id = ? AND status = 'pending' AND (run_id IS NULL OR run_id = ?)
               ORDER BY priority DESC, created_at ASC, rowid ASC`,
            )
            .all(sessionID, runID)
        : this.deps.db.sqlite
            .prepare(
              `SELECT * FROM run_inbox
               WHERE session_id = ? AND status = 'pending'
               ORDER BY priority DESC, created_at ASC, rowid ASC`,
            )
            .all(sessionID)
    ) as RunInboxRow[]
    return rows.map(rowToSignal)
  }

  /** Cancel pending (undelivered) signals for a session or specific run. */
  cancelPending(sessionID: string, runID?: string): number {
    const res = runID
      ? this.deps.db.sqlite
          .prepare(
            `UPDATE run_inbox SET status = 'cancelled'
             WHERE session_id = ? AND run_id = ? AND status = 'pending'`,
          )
          .run(sessionID, runID)
      : this.deps.db.sqlite
          .prepare(
            `UPDATE run_inbox SET status = 'cancelled'
             WHERE session_id = ? AND status = 'pending'`,
          )
          .run(sessionID)
    return Number(res.changes ?? 0)
  }

  /** Inspect recent signals for audit/debugging. */
  history(sessionID: string, limit = 50): RunSignal[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows = this.deps.db.sqlite
      .prepare(
        `SELECT * FROM run_inbox
         WHERE session_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(sessionID, safeLimit) as RunInboxRow[]
    return rows.map(rowToSignal)
  }
}
