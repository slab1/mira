/**
 * Session Checkpoints — named, reusable timeline savepoints within a single session.
 *
 * Distinct from File Snapshots (automatic, single-edit undo rows) and Branches
 * (parallel forked child sessions): a Checkpoint captures a cohesive savepoint
 * of workspace files, conversation boundary, and todos so you can safely
 * restore back to a known-good state (non-destructively, with an automatic
 * pre-restore safety backup) or spin off a Branch from that exact point.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { MiraDB } from './db.js'
import { safeWorkspacePath } from './snapshot-paths.js'
import type { TodoPriority, TodoStatus } from '../types/index.js'

const MAX_CHECKPOINT_FILE_BYTES = 512 * 1024
const MAX_CHECKPOINT_FILES = 100
const DEFAULT_MAX_AUTO_CHECKPOINTS = 10

export type CheckpointKind = 'manual' | 'auto' | 'pre-restore'

interface StoredCheckpointFileRef {
  path: string
  existed: boolean
  content?: string | null
  sha256: string | null
  bytes: number
}

export interface CheckpointFileEntry {
  path: string
  existed: boolean
  content: string | null
  sha256: string | null
  bytes: number
}

export interface CheckpointFileSummary {
  path: string
  existed: boolean
  sha256: string | null
  bytes: number
}

export interface CheckpointTodoSnapshot {
  id: string
  content: string
  status: TodoStatus
  priority: TodoPriority
  createdAt: number
}

export interface CheckpointSummary {
  id: string
  sessionID: string
  messageID: string | null
  label: string
  note: string | null
  kind: CheckpointKind
  messageCount: number
  fileCount: number
  todoCount: number
  gitHead: string | null
  files: CheckpointFileSummary[]
  createdAt: number
}

export interface CheckpointDetail extends Omit<CheckpointSummary, 'files'> {
  files: CheckpointFileEntry[]
  todos: CheckpointTodoSnapshot[]
}

export interface CheckpointDiffEntry {
  path: string
  status: 'unchanged' | 'modified' | 'deleted' | 'created_since'
  existedAtCheckpoint: boolean
  existsNow: boolean
  checkpointContent: string | null
  currentContent: string | null
}

export interface RestoreCheckpointResult {
  checkpoint: CheckpointSummary
  safetyCheckpoint: CheckpointSummary | null
  restoredFiles: string[]
  removedFiles: string[]
  messagesDeleted: number
  todosRestored: number
}

interface CheckpointRow {
  id: string
  session_id: string
  message_id: string | null
  label: string
  note: string | null
  kind: string
  message_count: number
  todos_json: string
  files_json: string
  git_head: string | null
  created_at: number
}

function ensureCheckpointsTable(db: MiraDB): void {
  db.sqlite?.exec(`
    CREATE TABLE IF NOT EXISTS session_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT,
      label TEXT NOT NULL,
      note TEXT,
      kind TEXT NOT NULL DEFAULT 'manual',
      message_count INTEGER NOT NULL DEFAULT 0,
      todos_json TEXT NOT NULL DEFAULT '[]',
      files_json TEXT NOT NULL DEFAULT '[]',
      git_head TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_checkpoints_session_idx
      ON session_checkpoints(session_id, created_at);
    CREATE TABLE IF NOT EXISTS checkpoint_blobs (
      sha256 TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
}

function isProbablyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function sessionWorkspace(db: MiraDB, sessionID: string): string {
  const row = db.sqlite
    .prepare('SELECT cwd FROM sessions WHERE id = ?')
    .get(sessionID) as { cwd?: string | null } | undefined
  const cwd = row?.cwd || process.cwd()
  try {
    if (!existsSync(cwd)) {
      mkdirSync(cwd, { recursive: true })
    }
  } catch {}
  return cwd
}

function sha256Of(text: string | null): string | null {
  if (text === null) return null
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function detectGitHead(workspace: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: workspace,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    })
      .toString('utf8')
      .trim()
    return out || null
  } catch {
    return null
  }
}

function listGitDirtyPaths(workspace: string): string[] {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '-uall'], {
      cwd: workspace,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).toString('utf8')
    const paths: string[] = []
    for (const line of out.split('\n')) {
      if (!line || line.length < 4) continue
      let rel = line.slice(3).trim()
      if (rel.includes(' -> ')) {
        rel = rel.split(' -> ').pop()!.trim()
      }
      if (!rel) continue
      // Strip optional git quoting
      if (rel.startsWith('"') && rel.endsWith('"')) {
        rel = rel.slice(1, -1)
      }
      paths.push(resolve(workspace, rel))
    }
    return paths
  } catch {
    return []
  }
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToSummary(row: CheckpointRow): CheckpointSummary {
  const files = parseJsonSafe<StoredCheckpointFileRef[]>(row.files_json, [])
  const todos = parseJsonSafe<CheckpointTodoSnapshot[]>(row.todos_json, [])
  const kind: CheckpointKind =
    row.kind === 'auto' || row.kind === 'pre-restore' ? row.kind : 'manual'
  return {
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id ?? null,
    label: row.label,
    note: row.note ?? null,
    kind,
    messageCount: Number(row.message_count ?? 0),
    fileCount: files.length,
    todoCount: todos.length,
    gitHead: row.git_head ?? null,
    files: files.map((f) => ({
      path: f.path,
      existed: Boolean(f.existed),
      sha256: f.sha256 ?? null,
      bytes: Number(f.bytes ?? 0),
    })),
    createdAt: row.created_at,
  }
}

function resolveBlobContents(
  db: MiraDB,
  refs: StoredCheckpointFileRef[],
): CheckpointFileEntry[] {
  const sqlite = db.sqlite
  const missingHashes = Array.from(
    new Set(
      refs
        .filter((r) => r.existed && r.content == null && typeof r.sha256 === 'string' && r.sha256)
        .map((r) => r.sha256 as string),
    ),
  )
  const blobMap = new Map<string, string>()
  if (sqlite && missingHashes.length > 0) {
    const placeholders = missingHashes.map(() => '?').join(', ')
    const rows = sqlite
      .prepare(`SELECT sha256, content FROM checkpoint_blobs WHERE sha256 IN (${placeholders})`)
      .all(...missingHashes) as Array<{ sha256: string; content: string }>
    for (const row of rows) {
      blobMap.set(row.sha256, row.content)
    }
  }
  return refs.map((r) => {
    const resolved =
      !r.existed
        ? null
        : typeof r.content === 'string'
          ? r.content
          : r.sha256
            ? (blobMap.get(r.sha256) ?? null)
            : null
    return {
      path: r.path,
      existed: Boolean(r.existed),
      content: resolved,
      sha256: r.sha256 ?? null,
      bytes: Number(r.bytes ?? 0),
    }
  })
}

function rowToDetail(db: MiraDB, row: CheckpointRow): CheckpointDetail {
  const summary = rowToSummary(row)
  const refs = parseJsonSafe<StoredCheckpointFileRef[]>(row.files_json, [])
  const todos = parseJsonSafe<CheckpointTodoSnapshot[]>(row.todos_json, [])
  return {
    ...summary,
    files: resolveBlobContents(db, refs),
    todos,
  }
}

export function gcOrphanCheckpointBlobs(db: MiraDB): number {
  const sqlite = db.sqlite
  if (!sqlite) return 0
  ensureCheckpointsTable(db)
  const referenced = new Set<string>()
  const rows = sqlite
    .prepare('SELECT files_json FROM session_checkpoints')
    .all() as Array<{ files_json: string }>
  for (const r of rows) {
    const refs = parseJsonSafe<StoredCheckpointFileRef[]>(r.files_json, [])
    for (const f of refs) {
      if (f.sha256) referenced.add(f.sha256)
    }
  }
  const allBlobs = sqlite
    .prepare('SELECT sha256 FROM checkpoint_blobs')
    .all() as Array<{ sha256: string }>
  let deleted = 0
  const delStmt = sqlite.prepare('DELETE FROM checkpoint_blobs WHERE sha256 = ?')
  for (const b of allBlobs) {
    if (!referenced.has(b.sha256)) {
      const res = delStmt.run(b.sha256)
      deleted += Number((res as { changes?: number }).changes ?? 0)
    }
  }
  return deleted
}

export function pruneAutoCheckpoints(
  db: MiraDB,
  sessionID: string,
  keepCount = DEFAULT_MAX_AUTO_CHECKPOINTS,
): number {
  const sqlite = db.sqlite
  if (!sqlite) return 0
  ensureCheckpointsTable(db)
  const cap = Math.max(0, Math.floor(keepCount))
  const rows = sqlite
    .prepare(
      `SELECT id FROM session_checkpoints
       WHERE session_id = ? AND kind IN ('auto', 'pre-restore')
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(sessionID) as Array<{ id: string }>
  if (rows.length <= cap) return 0
  const toRemove = rows.slice(cap).map((r) => r.id)
  const placeholders = toRemove.map(() => '?').join(', ')
  const res = sqlite
    .prepare(`DELETE FROM session_checkpoints WHERE id IN (${placeholders})`)
    .run(...toRemove)
  const removed = Number((res as { changes?: number }).changes ?? 0)
  if (removed > 0) gcOrphanCheckpointBlobs(db)
  return removed
}

export function createCheckpoint(
  db: MiraDB,
  opts: {
    sessionID: string
    label?: string
    note?: string
    messageID?: string
    kind?: CheckpointKind
    paths?: string[]
  },
): CheckpointSummary {
  const sqlite = db.sqlite
  if (!sqlite) throw new Error('database unavailable')
  ensureCheckpointsTable(db)

  const workspace = sessionWorkspace(db, opts.sessionID)
  const now = Date.now()

  // Resolve message boundary (explicit messageID or latest message in session)
  let boundaryMsgID: string | null = null
  let messageCount = 0

  if (opts.messageID) {
    const target = sqlite
      .prepare('SELECT id, created_at, rowid FROM messages WHERE id = ? AND session_id = ?')
      .get(opts.messageID, opts.sessionID) as
      | { id: string; created_at: number; rowid: number }
      | undefined
    if (!target) {
      throw new Error(`message ${opts.messageID} not found in session ${opts.sessionID}`)
    }
    boundaryMsgID = target.id
    const cnt = sqlite
      .prepare(
        'SELECT COUNT(*) as c FROM messages WHERE session_id = ? AND (created_at, rowid) <= (?, ?)',
      )
      .get(opts.sessionID, target.created_at, target.rowid) as { c: number } | undefined
    messageCount = Number(cnt?.c ?? 0)
  } else {
    const latest = sqlite
      .prepare(
        'SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(opts.sessionID) as { id: string } | undefined
    boundaryMsgID = latest?.id ?? null
    const cnt = sqlite
      .prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?')
      .get(opts.sessionID) as { c: number } | undefined
    messageCount = Number(cnt?.c ?? 0)
  }

  // Snapshot todos
  const todoRows = sqlite
    .prepare(
      'SELECT id, content, status, priority, created_at FROM todos WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
    )
    .all(opts.sessionID) as Array<{
    id: string
    content: string
    status: TodoStatus
    priority: TodoPriority
    created_at: number
  }>
  const todos: CheckpointTodoSnapshot[] = todoRows.map((t) => ({
    id: t.id,
    content: t.content,
    status: t.status,
    priority: t.priority,
    createdAt: t.created_at,
  }))

  // Collect candidate file paths: session snapshots + explicit paths + git dirty paths
  const candidateSet = new Set<string>()
  try {
    const snapPaths = sqlite
      .prepare('SELECT DISTINCT path FROM file_snapshots WHERE session_id = ?')
      .all(opts.sessionID) as Array<{ path: string }>
    for (const r of snapPaths) {
      if (r.path) candidateSet.add(r.path)
    }
  } catch {
    // file_snapshots optional in isolated DBs
  }

  for (const raw of opts.paths ?? []) {
    if (!raw) continue
    candidateSet.add(isAbsolute(raw) ? raw : resolve(workspace, raw))
  }

  for (const gp of listGitDirtyPaths(workspace)) {
    candidateSet.add(gp)
  }

  const files: StoredCheckpointFileRef[] = []
  const seenCanonical = new Set<string>()
  const insertBlobStmt = sqlite.prepare(
    'INSERT OR IGNORE INTO checkpoint_blobs (sha256, content, bytes, created_at) VALUES (?, ?, ?, ?)',
  )

  for (const rawPath of candidateSet) {
    if (files.length >= MAX_CHECKPOINT_FILES) break
    const safePath = safeWorkspacePath(rawPath, workspace)
    if (!safePath || seenCanonical.has(safePath)) continue
    seenCanonical.add(safePath)

    if (!existsSync(safePath)) {
      files.push({
        path: safePath,
        existed: false,
        sha256: null,
        bytes: 0,
      })
      continue
    }

    try {
      const st = statSync(safePath)
      if (!st.isFile() || st.size > MAX_CHECKPOINT_FILE_BYTES) continue
      const buf = readFileSync(safePath)
      if (isProbablyBinary(buf)) continue
      const content = buf.toString('utf8')
      const hash = sha256Of(content)!
      const bytes = Buffer.byteLength(content, 'utf8')
      insertBlobStmt.run(hash, content, bytes, now)
      files.push({
        path: safePath,
        existed: true,
        sha256: hash,
        bytes,
      })
    } catch {
      // Skip unreadable files gracefully
    }
  }

  const existingCountRow = sqlite
    .prepare('SELECT COUNT(*) as c FROM session_checkpoints WHERE session_id = ?')
    .get(opts.sessionID) as { c: number } | undefined
  const nextIdx = Number(existingCountRow?.c ?? 0) + 1
  const label = opts.label?.trim() || `Checkpoint ${nextIdx}`
  const note = opts.note?.trim() || null
  const kind: CheckpointKind = opts.kind ?? 'manual'
  const gitHead = detectGitHead(workspace)
  const id = `chk_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`

  sqlite
    .prepare(
      `INSERT INTO session_checkpoints
       (id, session_id, message_id, label, note, kind, message_count, todos_json, files_json, git_head, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.sessionID,
      boundaryMsgID,
      label,
      note,
      kind,
      messageCount,
      JSON.stringify(todos),
      JSON.stringify(files),
      gitHead,
      now,
    )

  if (kind === 'auto' || kind === 'pre-restore') {
    pruneAutoCheckpoints(db, opts.sessionID, DEFAULT_MAX_AUTO_CHECKPOINTS)
  }

  const row = sqlite
    .prepare('SELECT * FROM session_checkpoints WHERE id = ?')
    .get(id) as CheckpointRow
  return rowToSummary(row)
}

export function listCheckpoints(
  db: MiraDB,
  sessionID: string,
  limit = 50,
): CheckpointSummary[] {
  const sqlite = db.sqlite
  if (!sqlite) return []
  ensureCheckpointsTable(db)
  const rows = sqlite
    .prepare(
      `SELECT * FROM session_checkpoints
       WHERE session_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(sessionID, Math.max(1, Math.min(200, limit))) as CheckpointRow[]
  return rows.map(rowToSummary)
}

export function getCheckpoint(
  db: MiraDB,
  checkpointID: string,
  sessionID: string,
): CheckpointDetail | null {
  const sqlite = db.sqlite
  if (!sqlite) return null
  ensureCheckpointsTable(db)
  const row = sqlite
    .prepare('SELECT * FROM session_checkpoints WHERE id = ? AND session_id = ?')
    .get(checkpointID, sessionID) as CheckpointRow | undefined
  return row ? rowToDetail(db, row) : null
}

export function diffCheckpoint(
  db: MiraDB,
  checkpointID: string,
  sessionID: string,
): CheckpointDiffEntry[] {
  const detail = getCheckpoint(db, checkpointID, sessionID)
  if (!detail) throw new Error(`checkpoint ${checkpointID} not found`)

  const workspace = sessionWorkspace(db, sessionID)
  const diffs: CheckpointDiffEntry[] = []
  const recordedPaths = new Set<string>()

  for (const f of detail.files) {
    const safePath = safeWorkspacePath(f.path, workspace)
    if (!safePath) continue
    recordedPaths.add(safePath)

    const existsNow = existsSync(safePath)
    let currentContent: string | null = null
    if (existsNow) {
      try {
        currentContent = readFileSync(safePath, 'utf8')
      } catch {
        currentContent = null
      }
    }

    let status: CheckpointDiffEntry['status'] = 'unchanged'
    if (f.existed && !existsNow) {
      status = 'deleted'
    } else if (!f.existed && existsNow) {
      status = 'created_since'
    } else if (f.existed && existsNow && currentContent !== f.content) {
      status = 'modified'
    }

    diffs.push({
      path: safePath,
      status,
      existedAtCheckpoint: f.existed,
      existsNow,
      checkpointContent: f.content,
      currentContent,
    })
  }

  // Also detect files mutated/created after this checkpoint via file_snapshots
  try {
    const laterRows = db.sqlite
      .prepare(
        `SELECT path, content FROM file_snapshots
         WHERE session_id = ? AND created_at > ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionID, detail.createdAt) as Array<{ path: string; content: string | null }>

    const firstPostByPath = new Map<string, string | null>()
    for (const r of laterRows) {
      const safePath = safeWorkspacePath(r.path, workspace)
      if (!safePath || recordedPaths.has(safePath) || firstPostByPath.has(safePath)) continue
      firstPostByPath.set(safePath, r.content ?? null)
    }

    for (const [safePath, preContent] of firstPostByPath.entries()) {
      const existsNow = existsSync(safePath)
      let currentContent: string | null = null
      if (existsNow) {
        try {
          currentContent = readFileSync(safePath, 'utf8')
        } catch {
          currentContent = null
        }
      }
      const existedAtCheckpoint = preContent !== null
      let status: CheckpointDiffEntry['status'] = 'unchanged'
      if (!existedAtCheckpoint && existsNow) status = 'created_since'
      else if (existedAtCheckpoint && !existsNow) status = 'deleted'
      else if (existedAtCheckpoint && existsNow && currentContent !== preContent) status = 'modified'

      diffs.push({
        path: safePath,
        status,
        existedAtCheckpoint,
        existsNow,
        checkpointContent: preContent,
        currentContent,
      })
    }
  } catch {
    // file_snapshots optional
  }

  return diffs
}

export function restoreCheckpoint(
  db: MiraDB,
  checkpointID: string,
  sessionID: string,
  opts: {
    restoreFiles?: boolean
    restoreConversation?: boolean
    createSafetyCheckpoint?: boolean
  } = {},
): RestoreCheckpointResult {
  const sqlite = db.sqlite
  if (!sqlite) throw new Error('database unavailable')
  ensureCheckpointsTable(db)

  const detail = getCheckpoint(db, checkpointID, sessionID)
  if (!detail) throw new Error(`checkpoint ${checkpointID} not found`)

  const restoreFiles = opts.restoreFiles !== false
  const restoreConversation = opts.restoreConversation !== false
  const createSafetyCheckpoint = opts.createSafetyCheckpoint !== false

  const workspace = sessionWorkspace(db, sessionID)

  // Collect all tracked paths (both checkpoint files and any files created/mutated since)
  const extraPaths: string[] = detail.files.map((f) => f.path)
  const postSnapFirstByPath = new Map<string, string | null>()
  try {
    const laterRows = sqlite
      .prepare(
        `SELECT path, content FROM file_snapshots
         WHERE session_id = ? AND created_at > ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionID, detail.createdAt) as Array<{ path: string; content: string | null }>
    for (const r of laterRows) {
      const safePath = safeWorkspacePath(r.path, workspace)
      if (!safePath) continue
      extraPaths.push(safePath)
      if (!postSnapFirstByPath.has(safePath)) {
        postSnapFirstByPath.set(safePath, r.content ?? null)
      }
    }
  } catch {
    // file_snapshots optional
  }

  let safetyCheckpoint: CheckpointSummary | null = null
  if (createSafetyCheckpoint) {
    safetyCheckpoint = createCheckpoint(db, {
      sessionID,
      label: `Pre-restore backup (${detail.label})`,
      note: `Automatic safety savepoint before restoring checkpoint ${detail.id}`,
      kind: 'pre-restore',
      paths: extraPaths,
    })
  }

  const restoredFiles: string[] = []
  const removedFiles: string[] = []

  if (restoreFiles) {
    const recordedSet = new Set<string>()
    for (const f of detail.files) {
      const safePath = safeWorkspacePath(f.path, workspace)
      if (!safePath) continue
      recordedSet.add(safePath)
      if (!f.existed || f.content === null) {
        if (existsSync(safePath)) {
          try {
            unlinkSync(safePath)
            removedFiles.push(safePath)
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
          }
        }
      } else {
        const current = existsSync(safePath)
          ? (() => {
              try {
                return readFileSync(safePath, 'utf8')
              } catch {
                return null
              }
            })()
          : null
        if (current !== f.content) {
          mkdirSync(dirname(safePath), { recursive: true })
          writeFileSync(safePath, f.content, 'utf8')
          restoredFiles.push(safePath)
        }
      }
    }

    // Revert any files first mutated/created after the checkpoint
    for (const [safePath, preContent] of postSnapFirstByPath.entries()) {
      if (recordedSet.has(safePath)) continue
      if (preContent === null) {
        if (existsSync(safePath)) {
          try {
            unlinkSync(safePath)
            removedFiles.push(safePath)
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
          }
        }
      } else {
        mkdirSync(dirname(safePath), { recursive: true })
        writeFileSync(safePath, preContent, 'utf8')
        restoredFiles.push(safePath)
      }
    }
  }

  let messagesDeleted = 0
  let todosRestored = 0

  if (restoreConversation) {
    sqlite.exec('BEGIN')
    try {
      if (detail.messageID) {
        const boundary = sqlite
          .prepare('SELECT created_at, rowid FROM messages WHERE id = ? AND session_id = ?')
          .get(detail.messageID, sessionID) as { created_at: number; rowid: number } | undefined
        if (boundary) {
          const res = sqlite
            .prepare(
              'DELETE FROM messages WHERE session_id = ? AND (created_at, rowid) > (?, ?)',
            )
            .run(sessionID, boundary.created_at, boundary.rowid)
          messagesDeleted = Number((res as { changes?: number }).changes ?? 0)
        }
      } else if (detail.messageCount === 0) {
        const res = sqlite.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionID)
        messagesDeleted = Number((res as { changes?: number }).changes ?? 0)
      }

      // Restore todos to the checkpointed list
      sqlite.prepare('DELETE FROM todos WHERE session_id = ?').run(sessionID)
      for (const t of detail.todos) {
        sqlite
          .prepare(
            `INSERT INTO todos (id, session_id, content, status, priority, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(t.id, sessionID, t.content, t.status, t.priority, t.createdAt)
        todosRestored++
      }

      sqlite.exec('COMMIT')
    } catch (err) {
      sqlite.exec('ROLLBACK')
      throw err
    }
  }

  const summary = getCheckpoint(db, checkpointID, sessionID)
  return {
    checkpoint: summary
      ? {
          id: summary.id,
          sessionID: summary.sessionID,
          messageID: summary.messageID,
          label: summary.label,
          note: summary.note,
          kind: summary.kind,
          messageCount: summary.messageCount,
          fileCount: summary.files.length,
          todoCount: summary.todos.length,
          gitHead: summary.gitHead,
          files: summary.files.map((f) => ({
            path: f.path,
            existed: f.existed,
            sha256: f.sha256,
            bytes: f.bytes,
          })),
          createdAt: summary.createdAt,
        }
      : detail,
    safetyCheckpoint,
    restoredFiles,
    removedFiles,
    messagesDeleted,
    todosRestored,
  }
}

export function deleteCheckpoint(
  db: MiraDB,
  checkpointID: string,
  sessionID: string,
): boolean {
  const sqlite = db.sqlite
  if (!sqlite) return false
  ensureCheckpointsTable(db)
  const res = sqlite
    .prepare('DELETE FROM session_checkpoints WHERE id = ? AND session_id = ?')
    .run(checkpointID, sessionID)
  const deleted = Number((res as { changes?: number }).changes ?? 0) > 0
  if (deleted) gcOrphanCheckpointBlobs(db)
  return deleted
}
