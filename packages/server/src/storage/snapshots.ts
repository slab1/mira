/**
 * File Snapshots — undo/rewind for agent file mutations
 *
 * Every mutating tool call (edit/write/patch) snapshots the target file
 * BEFORE the mutation lands. Revert restores content; if the file did not
 * exist pre-mutation (content: null), revert deletes it.
 *
 * Mira-parity safety net: no agent edit is unrecoverable.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import type { JsonValue } from '../types/index.js'
import { dirname } from 'node:path'
import { safeWorkspacePath } from './snapshot-paths.js'

export interface Snapshot extends Record<string, JsonValue> {
  id: string
  sessionID: string
  messageID: string | null
  path: string
  existedBefore: boolean
  createdAt: number
}

/** Raw file_snapshots row as returned by bun:sqlite (snake_case columns). */
interface SnapshotRow {
  id: string
  session_id: string
  message_id?: string | null
  path: string
  content?: string | null
  created_at: number
}

/** Snapshot a file's current content before a mutation. No-op if path missing entirely. */
import type { MiraDB } from './db.js'

export function snapshotFile(
  db: MiraDB,
  opts: { sessionID: string; messageID?: string; path: string },
): Snapshot | null {
  const sqlite = db.sqlite
  if (!sqlite || !opts.path) return null
  const safePath = safeWorkspacePath(opts.path, sessionWorkspace(db, opts.sessionID))
  if (!safePath) return null
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS file_snapshots (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT,
      path TEXT NOT NULL,
      content TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS file_snapshots_session_idx ON file_snapshots(session_id);
  `)
  const existed = existsSync(safePath)
  let content: string | null = null
  if (existed) {
    try {
      content = readFileSync(safePath, 'utf-8')
    } catch {
      return null
    }
  }
  const snap: Snapshot = {
    id: `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    sessionID: opts.sessionID,
    messageID: opts.messageID ?? null,
    path: safePath,
    existedBefore: existed,
    createdAt: Date.now(),
  }
  sqlite
    .prepare(
      `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(snap.id, snap.sessionID, snap.messageID, snap.path, content, snap.createdAt)
  return snap
}

/** Outcome of a rewind: restored files + truncated message count. */
export interface RevertOutcome {
  reverted: Snapshot[]
  messagesDeleted: number
}

/** A message's position in conversation order — (created_at, rowid) is the stable sort key. */
interface MessageBoundary {
  created_at: number
  rowid: number
}

/** Resolve a message's conversation-order position, or null if it doesn't exist. */
function messageBoundary(db: MiraDB, sessionID: string, messageID: string): MessageBoundary | null {
  const row = db.sqlite
    .prepare(`SELECT created_at, rowid FROM messages WHERE id = ? AND session_id = ?`)
    .get(messageID, sessionID) as { created_at: number; rowid: number } | undefined
  return row ? { created_at: row.created_at, rowid: row.rowid } : null
}

/**
 * Delete a session's messages at/after a conversation-order boundary
 * (parts cascade via FK). Uses row-value comparison so a message sharing the
 * boundary's millisecond but earlier in conversation order is NOT over-deleted.
 */
function deleteMessagesAtOrAfter(db: MiraDB, sessionID: string, boundary: MessageBoundary): number {
  const res = db.sqlite
    .prepare(`DELETE FROM messages WHERE session_id = ? AND (created_at, rowid) >= (?, ?)`)
    .run(sessionID, boundary.created_at, boundary.rowid)
  return Number((res as { changes?: number }).changes ?? 0)
}

/** Undo the most recent mutation in a session: restore content (or delete if newly created). */
export function revertLast(db: MiraDB, sessionID: string): RevertOutcome {
  const sqlite = db.sqlite
  if (!sqlite) return { reverted: [], messagesDeleted: 0 }
  const row = sqlite
    .prepare(
      `SELECT * FROM file_snapshots WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionID) as SnapshotRow | undefined
  if (!row) return { reverted: [], messagesDeleted: 0 }

  // G-24: Backup current disk state before any mutation, then restore disk +
  // delete snapshot row atomically. If anything fails, rollback disk to
  // pre-revert state.
  const workspace = sessionWorkspace(db, sessionID)
  const safePath = safeWorkspacePath(row.path ?? '', workspace)
  if (!safePath) {
    // Fail loudly (matches the pre-G-24 restoreRow contract + AC 18): a
    // tampered snapshot pointing outside the session workspace must throw,
    // never silently no-op. Thrown before any disk mutation, so the target
    // file is provably untouched.
    throw new Error('snapshot path is outside the canonical session workspace')
  }
  let backup: { existed: boolean; bytes: Buffer | null } | null = null
  try {
    if (existsSync(safePath)) {
      backup = { existed: true, bytes: readFileSync(safePath) }
    } else {
      backup = { existed: false, bytes: null }
    }
  } catch {
    backup = { existed: false, bytes: null }
  }

  const rollbackDisk = () => {
    if (!backup) return
    try {
      if (backup.existed && backup.bytes !== null) {
        mkdirSync(dirname(safePath), { recursive: true })
        writeFileSync(safePath, backup.bytes)
      } else {
        try {
          unlinkSync(safePath)
        } catch {}
      }
    } catch {}
  }

  try {
    restoreRow(row, workspace)
  } catch (e) {
    console.warn(`[snapshots] revertLast failed to restore ${row.path}:`, String(e))
    return { reverted: [], messagesDeleted: 0 }
  }

  // Scope deletion strictly to the snapshot's message and everything after it in
  // conversation order. If the snapshot has no valid message_id (or the message
  // was already deleted), restore the file without wiping unrelated messages.
  const boundary: MessageBoundary | null = row.message_id
    ? messageBoundary(db, sessionID, row.message_id)
    : null

  try {
    sqlite.exec('BEGIN')
    sqlite.prepare(`DELETE FROM file_snapshots WHERE id = ?`).run(row.id)
    const messagesDeleted = boundary ? deleteMessagesAtOrAfter(db, sessionID, boundary) : 0
    sqlite.exec('COMMIT')
    return { reverted: [rowToSnapshot(row)], messagesDeleted }
  } catch (e) {
    rollbackDisk()
    sqlite.exec('ROLLBACK')
    throw e
  }
}

/** Rewind to a message boundary: revert every snapshot tied to that message or later ones. */
export function revertToMessage(
  db: MiraDB,
  sessionID: string,
  messageID: string,
  opts?: { filesOnly?: boolean },
): RevertOutcome {
  const sqlite = db.sqlite
  if (!sqlite) return { reverted: [], messagesDeleted: 0 }
  const target = messageBoundary(db, sessionID, messageID)
  if (!target) throw new Error(`message ${messageID} not found in session ${sessionID}`)

  // Message IDs at/after the boundary (conversation order), then matching snapshots
  const msgIds: string[] = sqlite
    .prepare(
      `SELECT id FROM messages WHERE session_id = ? AND (created_at, rowid) >= (?, ?) ORDER BY created_at, rowid`,
    )
    .all(sessionID, target.created_at, target.rowid)
    .map((r) => (r as { id: string }).id)

  const restored: Snapshot[] = []
  const workspace = sessionWorkspace(db, sessionID)
  const diskBackups = new Map<string, { existed: boolean; bytes: Buffer | null }>()
  const backupPath = (rawPath: string) => {
    const safePath = safeWorkspacePath(rawPath, workspace)
    if (!safePath || diskBackups.has(safePath)) return
    if (existsSync(safePath)) {
      diskBackups.set(safePath, { existed: true, bytes: readFileSync(safePath) })
    } else {
      diskBackups.set(safePath, { existed: false, bytes: null })
    }
  }
  const rollbackDisk = () => {
    for (const [safePath, backup] of diskBackups) {
      try {
        if (backup.existed && backup.bytes !== null) {
          mkdirSync(dirname(safePath), { recursive: true })
          writeFileSync(safePath, backup.bytes)
        } else {
          unlinkSync(safePath)
        }
      } catch {
        // Best-effort rollback of previously touched files
      }
    }
  }

  sqlite.exec('BEGIN')
  try {
    for (const mid of msgIds) {
      const rows = sqlite
        .prepare(
          `SELECT * FROM file_snapshots WHERE session_id = ? AND message_id = ? ORDER BY created_at DESC, rowid DESC`,
        )
        .all(sessionID, mid) as SnapshotRow[]
      for (const row of rows) {
        backupPath(row.path)
        restoreRow(row, workspace)
        sqlite.prepare(`DELETE FROM file_snapshots WHERE id = ?`).run(row.id)
        restored.push(rowToSnapshot(row))
      }
    }
    const messagesDeleted = opts?.filesOnly ? 0 : deleteMessagesAtOrAfter(db, sessionID, target)
    sqlite.exec('COMMIT')
    return { reverted: restored, messagesDeleted }
  } catch (e) {
    rollbackDisk()
    sqlite.exec('ROLLBACK')
    throw e
  }
}

function listAll(db: MiraDB, sessionID: string, limit = 50): Snapshot[] {
  const rows = (db.sqlite
    ?.prepare(
      `SELECT id, session_id, message_id, path, content IS NOT NULL AS had_content, created_at FROM file_snapshots WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(sessionID, limit) ?? []) as Array<{
    id: string
    session_id: string
    message_id?: string | null
    path: string
    had_content: number
    created_at: number
  }>
  return rows.map((r) => ({
    id: r.id,
    sessionID: r.session_id,
    messageID: r.message_id ?? null,
    path: r.path,
    existedBefore: !!r.had_content,
    createdAt: r.created_at,
  }))
}

export function getSnapshotContent(
  db: MiraDB,
  snapshotID: string,
  sessionID?: string,
): { path: string; content: string | null; existedBefore: boolean } | null {
  const sqlite = db.sqlite
  if (!sqlite) return null
  const row = (
    sessionID
      ? sqlite
          .prepare(
            `SELECT path, content, content IS NOT NULL AS had_content FROM file_snapshots WHERE id = ? AND session_id = ?`,
          )
          .get(snapshotID, sessionID)
      : sqlite
          .prepare(
            `SELECT path, content, content IS NOT NULL AS had_content FROM file_snapshots WHERE id = ?`,
          )
          .get(snapshotID)
  ) as { path: string; content: string | null; had_content: number } | undefined
  if (!row) return null
  const workspace = sessionID ? sessionWorkspace(db, sessionID) : process.cwd()
  if (!safeWorkspacePath(row.path, workspace)) return null
  return { path: row.path, content: row.content, existedBefore: !!row.had_content }
}

export { listAll as listSnapshots }

/**
 * File-scoped revert (P3.6 groundwork / agent self-correction).
 *
 * Unlike revertLast(), this touches ONLY the filesystem: it restores one
 * snapshot's pre-image (or deletes the file if the snapshot recorded it as
 * newly created) and drops that snapshot row. Conversation messages are left
 * alone — an agent correcting its own bad edit must not lose its context.
 *
 * Exactly one snapshot is restored; older snapshots for the same path stay put
 * so the edit remains undoable in the normal way.
 */
export function revertSnapshot(
  db: MiraDB,
  sessionID: string,
  opts: { snapshotID?: string; path?: string; force?: boolean },
): {
  reverted: Snapshot | null
  reason?: string
  code?: 'NEWER_SNAPSHOT_EXISTS'
  newerSnapshotID?: string
} {
  const sqlite = db.sqlite
  if (!sqlite) return { reverted: null, reason: 'database unavailable' }
  if (!opts.snapshotID && !opts.path)
    return { reverted: null, reason: 'snapshotID or path is required' }
  const targetPath = opts.path ?? ''

  const row = (
    opts.snapshotID
      ? sqlite
          .prepare(`SELECT *, rowid FROM file_snapshots WHERE id = ? AND session_id = ?`)
          .get(opts.snapshotID, sessionID)
      : sqlite
          .prepare(
            `SELECT *, rowid FROM file_snapshots WHERE session_id = ? AND path = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(sessionID, targetPath)
  ) as (SnapshotRow & { rowid: number }) | undefined

  if (!row) return { reverted: null, reason: 'no matching snapshot in this session' }

  if (opts.snapshotID && !opts.force) {
    const newer = sqlite
      .prepare(
        `SELECT id FROM file_snapshots
         WHERE session_id = ? AND path = ? AND (created_at, rowid) > (?, ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(sessionID, row.path, row.created_at, row.rowid) as { id: string } | undefined
    if (newer) {
      return {
        reverted: null,
        code: 'NEWER_SNAPSHOT_EXISTS',
        newerSnapshotID: newer.id,
        reason: `a newer snapshot (${newer.id}) exists for this file; revert it first or pass force: true`,
      }
    }
  }

  // G-24: Atomic multi-file revert — backup current disk state before any
  // mutation, then restore disk + delete snapshot row atomically. If anything
  // fails, rollback disk to pre-revert state.
  const workspace = sessionWorkspace(db, sessionID)
  const safePath = safeWorkspacePath(row.path ?? '', workspace)
  if (!safePath) {
    return { reverted: null, reason: 'snapshot path is outside the canonical session workspace' }
  }
  let backup: { existed: boolean; bytes: Buffer | null } | null = null
  try {
    if (existsSync(safePath)) {
      backup = { existed: true, bytes: readFileSync(safePath) }
    } else {
      backup = { existed: false, bytes: null }
    }
  } catch {
    backup = { existed: false, bytes: null }
  }

  const rollbackDisk = () => {
    if (!backup) return
    try {
      if (backup.existed && backup.bytes !== null) {
        mkdirSync(dirname(safePath), { recursive: true })
        writeFileSync(safePath, backup.bytes)
      } else {
        try {
          unlinkSync(safePath)
        } catch {
          // ignore ENOENT
        }
      }
    } catch {}
  }

  try {
    restoreRow(row, workspace)
  } catch (e) {
    // G-24 atomicity: undo any partial disk mutation from this revert …
    rollbackDisk()
    // … then AC 18 fail-loud: propagate the disk-write failure instead of
    // swallowing it. Callers surface it as a tool error, an HTTP 5xx, or a
    // critic error — a silent { reverted: null } would hide a broken rollback.
    throw e
  }

  try {
    sqlite.exec('BEGIN')
    sqlite.prepare(`DELETE FROM file_snapshots WHERE id = ?`).run(row.id)
    sqlite.exec('COMMIT')
  } catch (e) {
    rollbackDisk()
    throw e
  }

  return { reverted: rowToSnapshot(row) }
}

/**
 * G-24: Atomically revert multiple snapshots at once. All snapshots are
 * reverted within a single SQLite transaction with disk backup/rollback.
 * If any snapshot fails to restore, all disk changes are rolled back and no
 * snapshot rows are deleted — leaving the workspace in a consistent state.
 *
 * Returns the list of successfully reverted snapshots. On failure, throws
 * with no partial changes applied.
 */
export function revertSnapshots(
  db: MiraDB,
  sessionID: string,
  opts: { snapshotIDs: string[]; force?: boolean },
): {
  reverted: Snapshot[]
  reason?: string
} {
  const sqlite = db.sqlite
  if (!sqlite) return { reverted: [], reason: 'database unavailable' }
  if (!opts.snapshotIDs || opts.snapshotIDs.length === 0)
    return { reverted: [], reason: 'no snapshots specified' }

  // Load all snapshot rows first
  const rows: (SnapshotRow & { rowid: number })[] = []
  for (const id of opts.snapshotIDs) {
    const row = sqlite
      .prepare(`SELECT *, rowid FROM file_snapshots WHERE id = ? AND session_id = ?`)
      .get(id, sessionID) as (SnapshotRow & { rowid: number }) | undefined
    if (!row) {
      return { reverted: [], reason: `snapshot ${id} not found in this session` }
    }
    rows.push(row)
  }

  // Check for newer snapshots blocking force-less reverts
  if (!opts.force) {
    for (const row of rows) {
      const newer = sqlite
        .prepare(
          `SELECT id FROM file_snapshots
           WHERE session_id = ? AND path = ? AND (created_at, rowid) > (?, ?)
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(sessionID, row.path, row.created_at, row.rowid) as { id: string } | undefined
      if (newer) {
        return {
          reverted: [],
          reason: `snapshot ${row.id} has a newer snapshot (${newer.id}); revert it first or pass force: true`,
        }
      }
    }
  }

  // Backup current disk state for all snapshot paths
  const workspace = sessionWorkspace(db, sessionID)
  const backups = new Map<string, { existed: boolean; bytes: Buffer | null }>()
  for (const row of rows) {
    const safePath = safeWorkspacePath(row.path ?? '', workspace)
    if (!safePath || backups.has(safePath)) continue
    try {
      if (existsSync(safePath)) {
        backups.set(safePath, { existed: true, bytes: readFileSync(safePath) })
      } else {
        backups.set(safePath, { existed: false, bytes: null })
      }
    } catch {
      backups.set(safePath, { existed: false, bytes: null })
    }
  }

  const rollbackDisk = () => {
    for (const [safePath, backup] of backups) {
      try {
        if (backup.existed && backup.bytes !== null) {
          mkdirSync(dirname(safePath), { recursive: true })
          writeFileSync(safePath, backup.bytes)
        } else {
          try {
            unlinkSync(safePath)
          } catch {}
        }
      } catch {}
    }
  }

  // Restore all disk files first
  for (const row of rows) {
    try {
      restoreRow(row, workspace)
    } catch (e) {
      rollbackDisk()
      return {
        reverted: [],
        reason: `failed to restore ${row.path}: ${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  // Atomically delete all snapshot rows in one transaction
  try {
    sqlite.exec('BEGIN')
    for (const row of rows) {
      sqlite.prepare(`DELETE FROM file_snapshots WHERE id = ?`).run(row.id)
    }
    sqlite.exec('COMMIT')
  } catch (e) {
    rollbackDisk()
    throw e
  }

  return { reverted: rows.map(rowToSnapshot) }
}

/** Recent snapshots for a session — lets an agent see what it can undo. */
export function listRecentSnapshots(db: MiraDB, sessionID: string, limit = 20): Snapshot[] {
  const sqlite = db.sqlite
  if (!sqlite) return []
  const rows = sqlite
    .prepare(
      `SELECT * FROM file_snapshots WHERE session_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(sessionID, Math.max(1, Math.min(200, limit))) as SnapshotRow[]
  return rows.map(rowToSnapshot)
}

// ── Internals ──────────────────────────────────────────────────────

function sessionWorkspace(db: MiraDB, sessionID: string): string {
  const row = db.sqlite.prepare('SELECT cwd FROM sessions WHERE id = ?').get(sessionID) as
    { cwd?: string | null } | undefined
  const cwd = row?.cwd || process.cwd()
  try {
    if (!existsSync(cwd)) {
      mkdirSync(cwd, { recursive: true })
    }
  } catch {}
  return cwd
}

function restoreRow(row: SnapshotRow, workspace: string): void {
  const path = safeWorkspacePath(row.path ?? '', workspace)
  if (!path) throw new Error('snapshot path is outside the canonical session workspace')
  const content: string | null = row.content ?? null
  if (row.content === null) {
    // File was created by the agent — remove it (ignore only if already absent)
    try {
      unlinkSync(path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
    }
  } else {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content ?? '', 'utf-8')
  }
}

function rowToSnapshot(row: SnapshotRow): Snapshot {
  return {
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id ?? null,
    path: row.path,
    existedBefore: row.content !== null,
    createdAt: row.created_at,
  }
}
