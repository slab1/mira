import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { createDatabase, migrate, type MiraDB } from './db.js'
import { snapshotFile } from './snapshots.js'
import {
  createCheckpoint,
  deleteCheckpoint,
  diffCheckpoint,
  getCheckpoint,
  listCheckpoints,
  pruneAutoCheckpoints,
  restoreCheckpoint,
} from './checkpoints.js'
import { Bus } from '../bus/index.js'
import { SessionPrompt } from '../session/prompt.js'
import { mountCheckpointRoutes } from '../routes/checkpoints.js'

function createStubPrompt(db: MiraDB, bus: Bus): SessionPrompt {
  return new SessionPrompt({
    db,
    bus,
    gateway: { stream: async () => ({ async *[Symbol.asyncIterator]() {} }) } as never,
    tools: { list: () => [], get: () => undefined, execute: async () => '' } as never,
    permissions: { check: async () => ({ allowed: true }) } as never,
  })
}

describe('Session Checkpoints', () => {
  let workspace: string
  let db: MiraDB
  let bus: Bus
  let prompt: SessionPrompt
  let sessionID: string

  beforeEach(async () => {
    workspace = mkdtempSync(join(tmpdir(), 'mira-chk-'))
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(join(workspace, 'src/app.ts'), 'export const version = 1\n', 'utf8')

    db = createDatabase(':memory:')
    await migrate(db)
    bus = new Bus()
    prompt = createStubPrompt(db, bus)

    const sess = await prompt.createSession({
      title: 'Checkpoint Test Session',
      cwd: workspace,
    })
    sessionID = sess.id
  })

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  test('creates, lists, diffs, and non-destructively restores a checkpoint with safety backup', async () => {
    const fileA = join(workspace, 'src/app.ts')
    const fileB = join(workspace, 'src/extra.ts')

    // Message 1 + snapshot on fileA
    const m1 = crypto.randomUUID()
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(m1, sessionID, 'user', 1000)
    await prompt.setTodos(sessionID, [
      { id: 't1', sessionID, content: 'Implement auth', status: 'in_progress', priority: 'high', createdAt: 1000 },
    ])
    snapshotFile(db, { sessionID, messageID: m1, path: fileA })
    writeFileSync(fileA, 'export const version = 2\n', 'utf8')

    // Create Checkpoint 1 at message 1 (when version = 2)
    const chk = createCheckpoint(db, {
      sessionID,
      label: 'Working v2',
      note: 'Auth scaffold passing',
    })

    expect(chk.label).toBe('Working v2')
    expect(chk.kind).toBe('manual')
    expect(chk.messageID).toBe(m1)
    expect(chk.messageCount).toBe(1)
    expect(chk.todoCount).toBe(1)
    expect(chk.fileCount).toBe(1)

    // Subsequent work after checkpoint: message 2, edit fileA -> version 3, create fileB, change todos
    const m2 = crypto.randomUUID()
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(m2, sessionID, 'assistant', 2000)
    await new Promise((r) => setTimeout(r, 5))
    snapshotFile(db, { sessionID, messageID: m2, path: fileA })
    writeFileSync(fileA, 'export const version = 3\n', 'utf8')
    snapshotFile(db, { sessionID, messageID: m2, path: fileB })
    writeFileSync(fileB, 'export const extra = true\n', 'utf8')
    await prompt.setTodos(sessionID, [
      { id: 't1', sessionID, content: 'Implement auth', status: 'completed', priority: 'high', createdAt: 1000 },
      { id: 't2', sessionID, content: 'Broken step', status: 'pending', priority: 'low', createdAt: 2000 },
    ])

    // Diff shows fileA modified and fileB created_since
    const diffs = diffCheckpoint(db, chk.id, sessionID)
    const diffA = diffs.find((d) => d.path === fileA)
    const diffB = diffs.find((d) => d.path === fileB)
    expect(diffA?.status).toBe('modified')
    expect(diffB?.status).toBe('created_since')

    // Restore checkpoint
    const res = restoreCheckpoint(db, chk.id, sessionID)
    expect(res.restoredFiles).toContain(fileA)
    expect(res.removedFiles).toContain(fileB)
    expect(res.messagesDeleted).toBe(1)
    expect(res.todosRestored).toBe(1)
    expect(res.safetyCheckpoint).not.toBeNull()
    expect(res.safetyCheckpoint?.kind).toBe('pre-restore')

    // Verify disk, conversation, and todos reverted cleanly
    expect(readFileSync(fileA, 'utf8')).toBe('export const version = 2\n')
    expect(existsSync(fileB)).toBe(false)
    const msgs = await prompt.getMessages(sessionID)
    expect(msgs.length).toBe(1)
    expect(msgs[0]!.id).toBe(m1)
    const todos = await prompt.getTodos(sessionID)
    expect(todos.length).toBe(1)
    expect(todos[0]!.status).toBe('in_progress')

    // Checkpoint itself remains reusable in listCheckpoints alongside the pre-restore safety checkpoint
    const all = listCheckpoints(db, sessionID)
    expect(all.length).toBe(2)
    expect(all.some((c) => c.id === chk.id)).toBe(true)
  })

  test('supports files-only restore without truncating conversation', async () => {
    const fileA = join(workspace, 'src/app.ts')
    const m1 = crypto.randomUUID()
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(m1, sessionID, 'user', 1000)

    const chk = createCheckpoint(db, {
      sessionID,
      label: 'Clean file v1',
      paths: ['src/app.ts'],
    })

    const m2 = crypto.randomUUID()
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(m2, sessionID, 'assistant', 2000)
    writeFileSync(fileA, 'export const version = 99\n', 'utf8')

    const res = restoreCheckpoint(db, chk.id, sessionID, {
      restoreFiles: true,
      restoreConversation: false,
      createSafetyCheckpoint: false,
    })

    expect(res.messagesDeleted).toBe(0)
    expect(readFileSync(fileA, 'utf8')).toBe('export const version = 1\n')
    expect((await prompt.getMessages(sessionID)).length).toBe(2)
  })

  test('rejects paths escaping the workspace boundary', () => {
    const chk = createCheckpoint(db, {
      sessionID,
      label: 'Boundary check',
      paths: ['/etc/passwd', '../outside.txt', 'src/app.ts'],
    })
    expect(chk.fileCount).toBe(1)
    expect(chk.files[0]!.path).toBe(join(workspace, 'src/app.ts'))
  })

  test('HTTP routes support create, list, detail+diff, branch-from-checkpoint, restore, and delete', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountCheckpointRoutes(app, {
      db,
      bus,
      prompt,
      authorizedSession: async (id) => (await prompt.getSession(id)) ?? null,
    })

    const m1 = crypto.randomUUID()
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(m1, sessionID, 'user', 1000)
    const m2 = crypto.randomUUID()
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?, ?, ?, ?)')
      .run(m2, sessionID, 'assistant', 2000)

    // Create checkpoint at m1
    const createRes = await app.request(`/session/${sessionID}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Before pivot',
        messageID: m1,
        paths: ['src/app.ts'],
      }),
    })
    expect(createRes.status).toBe(201)
    const createdJson = (await createRes.json()) as { ok: boolean; checkpoint: { id: string } }
    const chkId = createdJson.checkpoint.id

    // List
    const listRes = await app.request(`/session/${sessionID}/checkpoints`)
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { checkpoints: Array<{ id: string }> }
    expect(listJson.checkpoints.length).toBe(1)

    // Branch from checkpoint (should copy only up to m1 = 1 message, not m2)
    const branchRes = await app.request(`/session/${sessionID}/checkpoints/${chkId}/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hypothesisLabel: 'Alt from checkpoint' }),
    })
    expect(branchRes.status).toBe(201)
    const branchJson = (await branchRes.json()) as {
      ok: boolean
      id: string
      copiedMessages: number
      session: { parentID: string; hypothesisLabel: string }
    }
    expect(branchJson.copiedMessages).toBe(1)
    expect(branchJson.session.parentID).toBe(sessionID)
    expect(branchJson.session.hypothesisLabel).toBe('Alt from checkpoint')

    // Inspect detail + diff
    writeFileSync(join(workspace, 'src/app.ts'), 'export const version = 42\n', 'utf8')
    const detailRes = await app.request(`/session/${sessionID}/checkpoints/${chkId}`)
    expect(detailRes.status).toBe(200)
    const detailJson = (await detailRes.json()) as {
      diffs: Array<{ status: string }>
    }
    expect(detailJson.diffs[0]?.status).toBe('modified')
    expect(getCheckpoint(db, chkId, sessionID)).not.toBeNull()

    // Delete
    const delRes = await app.request(`/session/${sessionID}/checkpoints/${chkId}`, {
      method: 'DELETE',
    })
    expect(delRes.status).toBe(200)
    expect(deleteCheckpoint(db, chkId, sessionID)).toBe(false)
  })

  test('deduplicates blobs via checkpoint_blobs, skips binary files, and prunes auto checkpoints', () => {
    writeFileSync(join(workspace, 'src/binary.dat'), Buffer.from([0x00, 0x01, 0x02, 0x00]))

    const c1 = createCheckpoint(db, {
      sessionID,
      label: 'Dedup A',
      paths: ['src/app.ts', 'src/binary.dat'],
    })
    const c2 = createCheckpoint(db, {
      sessionID,
      label: 'Dedup B',
      paths: ['src/app.ts'],
    })

    // Binary file must be excluded
    expect(c1.files.map((f) => f.path)).toEqual([join(workspace, 'src/app.ts')])

    // Identical content shares a single blob row in checkpoint_blobs
    const blobCount = db.sqlite
      .prepare('SELECT COUNT(*) as c FROM checkpoint_blobs')
      .get() as { c: number }
    expect(blobCount.c).toBe(1)

    // Detail still resolves content from checkpoint_blobs
    const detail = getCheckpoint(db, c1.id, sessionID)
    expect(detail?.files[0]?.content).toBe('export const version = 1\n')

    // Deleting c1 keeps shared blob because c2 still references it
    expect(deleteCheckpoint(db, c1.id, sessionID)).toBe(true)
    const blobCountAfterOne = db.sqlite
      .prepare('SELECT COUNT(*) as c FROM checkpoint_blobs')
      .get() as { c: number }
    expect(blobCountAfterOne.c).toBe(1)

    // Deleting c2 garbage-collects the orphaned blob
    expect(deleteCheckpoint(db, c2.id, sessionID)).toBe(true)
    const blobCountAfterTwo = db.sqlite
      .prepare('SELECT COUNT(*) as c FROM checkpoint_blobs')
      .get() as { c: number }
    expect(blobCountAfterTwo.c).toBe(0)

    // Retention pruning keeps manual checkpoints while trimming old auto checkpoints
    const manual = createCheckpoint(db, { sessionID, label: 'Manual Keep', kind: 'manual' })
    for (let i = 0; i < 4; i++) {
      createCheckpoint(db, { sessionID, label: `Auto ${i}`, kind: 'auto' })
    }
    const pruned = pruneAutoCheckpoints(db, sessionID, 2)
    expect(pruned).toBe(2)

    const remaining = listCheckpoints(db, sessionID)
    expect(remaining.some((c) => c.id === manual.id)).toBe(true)
    expect(remaining.filter((c) => c.kind === 'auto').length).toBe(2)
  })
})
