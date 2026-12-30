import { describe, test, expect, beforeEach, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate, type MiraDB } from './db.js'
import {
  snapshotFile,
  revertLast,
  revertToMessage,
  revertSnapshot,
  listSnapshots,
  getSnapshotContent,
} from './snapshots.js'

const dir = mkdtempSync(join(tmpdir(), 'mira-snap-'))
let db!: MiraDB

/** Insert a parent session row (snapshots FK-reference sessions) */
async function mkSession(id: string) {
  await db.insert(db.schema.sessions).values({
    id,
    title: id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    cwd: dir,
  })
}

beforeEach(async () => {
  // In-memory DB per test — avoids Windows file-lock/WAL sidecar races that
  // made file-based delete/recreate flaky under parallel test-file execution.
  db = createDatabase(':memory:')
  await migrate(db)
})
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
})

describe('snapshotFile', () => {
  test('stores existing file content', async () => {
    await mkSession('s1')
    const p = join(dir, 'a.txt')
    writeFileSync(p, 'original')
    const snap = snapshotFile(db, { sessionID: 's1', path: p })
    expect(snap).not.toBeNull()
    expect(snap!.existedBefore).toBe(true)
    const rows = listSnapshots(db, 's1')
    expect(rows).toHaveLength(1)
    expect(rows[0].path).toBe(p)
  })

  test('records non-existent files as created-by-agent', async () => {
    await mkSession('s1')
    const p = join(dir, 'new.txt')
    const snap = snapshotFile(db, { sessionID: 's1', path: p })
    expect(snap!.existedBefore).toBe(false)
  })

  test('returns null for unreadable paths', async () => {
    await mkSession('s1')
    expect(snapshotFile(db, { sessionID: 's1', path: '/nonexistent-root-dir/x/y' })).toBeNull()
    expect(snapshotFile(db, { sessionID: 's1', path: '' })).toBeNull()
  })
})

describe('revertLast', () => {
  test('restores modified file to pre-edit content', async () => {
    await mkSession('s2')
    const p = join(dir, 'mod.txt')
    writeFileSync(p, 'v1')
    snapshotFile(db, { sessionID: 's2', path: p })
    writeFileSync(p, 'v2-agent-edit')

    const outcome = revertLast(db, 's2')
    expect(outcome.reverted).toHaveLength(1)
    expect(readFileSync(p, 'utf-8')).toBe('v1')
    // Snapshot consumed — second revert finds nothing
    const again = revertLast(db, 's2')
    expect(again.reverted).toHaveLength(0)
    expect(again.messagesDeleted).toBe(0)
  })

  test('deletes files the agent created', async () => {
    await mkSession('s3')
    const p = join(dir, 'created.txt')
    snapshotFile(db, { sessionID: 's3', path: p }) // did not exist
    writeFileSync(p, 'agent content')

    revertLast(db, 's3')
    expect(existsSync(p)).toBe(false)
  })

  test('reverts are per-session and LIFO', async () => {
    await mkSession('s4')
    await mkSession('s5')
    const a = join(dir, 'lifo-a.txt')
    const b = join(dir, 'lifo-b.txt')
    writeFileSync(a, 'A1')
    writeFileSync(b, 'B1')
    snapshotFile(db, { sessionID: 's4', path: a })
    writeFileSync(a, 'A2')
    snapshotFile(db, { sessionID: 's4', path: b })
    writeFileSync(b, 'B2')

    revertLast(db, 's4') // undoes B edit
    expect(readFileSync(b, 'utf-8')).toBe('B1')
    expect(readFileSync(a, 'utf-8')).toBe('A2') // untouched
    revertLast(db, 's5') // other session — isolated
    revertLast(db, 's4') // undoes A edit
    expect(readFileSync(a, 'utf-8')).toBe('A1')
  })

  test('revertLast deletes only the mutation message and later ones, not earlier user messages', async () => {
    const s = 's-revert-scope'
    await mkSession(s)
    // user msg → assistant mutation msg → later unrelated user msg
    await db
      .insert(db.schema.messages)
      .values({ id: 'm1', sessionID: s, role: 'user', createdAt: 1000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm2', sessionID: s, role: 'assistant', createdAt: 2000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm3', sessionID: s, role: 'user', createdAt: 3000 })

    const p = join(dir, 'revert-scope.txt')
    writeFileSync(p, 'v1')
    snapshotFile(db, { sessionID: s, messageID: 'm2', path: p })
    writeFileSync(p, 'v2-agent-edit')

    const outcome = revertLast(db, s)
    expect(outcome.reverted).toHaveLength(1)
    expect(readFileSync(p, 'utf-8')).toBe('v1')
    // m2 (mutation) and m3 (later) deleted; m1 (earlier user msg) survives
    expect(outcome.messagesDeleted).toBe(2)
    const remaining = (
      db.sqlite
        .prepare(`SELECT id FROM messages WHERE session_id = ? ORDER BY created_at, rowid`)
        .all(s) as Array<{ id: string }>
    ).map((r) => r.id)
    expect(remaining).toEqual(['m1'])
  })

  test('revertLast does not over-delete a message sharing the same millisecond but earlier in order', async () => {
    const s = 's-revert-ms'
    await mkSession(s)
    // Same created_at for m1 and m2; m1 inserted first (earlier rowid)
    await db
      .insert(db.schema.messages)
      .values({ id: 'm1', sessionID: s, role: 'user', createdAt: 2000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm2', sessionID: s, role: 'assistant', createdAt: 2000 })

    const p = join(dir, 'revert-ms.txt')
    writeFileSync(p, 'v1')
    snapshotFile(db, { sessionID: s, messageID: 'm2', path: p })
    writeFileSync(p, 'v2-agent-edit')

    const outcome = revertLast(db, s)
    expect(outcome.messagesDeleted).toBe(1)
    const remaining = (
      db.sqlite
        .prepare(`SELECT id FROM messages WHERE session_id = ? ORDER BY created_at, rowid`)
        .all(s) as Array<{ id: string }>
    ).map((r) => r.id)
    // m1 shares the millisecond but is earlier in conversation order — must survive
    expect(remaining).toEqual(['m1'])
  })

  test('revertLast does not wipe messages when snapshot message_id is missing', async () => {
    const s = 's-revert-nomid'
    await mkSession(s)
    const ts = 2000
    await db
      .insert(db.schema.messages)
      .values({ id: 'm1', sessionID: s, role: 'user', createdAt: ts })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm2', sessionID: s, role: 'assistant', createdAt: ts + 100 })

    const p = join(dir, 'revert-nomid.txt')
    writeFileSync(p, 'v1')
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('snap-nomid', s, null, p, 'v1', ts)
    writeFileSync(p, 'v2')

    const outcome = revertLast(db, s)
    expect(outcome.reverted).toHaveLength(1)
    expect(outcome.messagesDeleted).toBe(0)
    expect(readFileSync(p, 'utf-8')).toBe('v1')
    const remaining = db.sqlite
      .prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
      .all(s) as Array<{ id: string }>
    expect(remaining.map((r) => r.id)).toEqual(['m1', 'm2'])
  })
})

describe('revertToMessage', () => {
  test('rewinds all mutations at/after message boundary', async () => {
    const s = 's6'
    await mkSession(s)
    await db
      .insert(db.schema.messages)
      .values({ id: 'm1', sessionID: s, role: 'user', createdAt: 1000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm2', sessionID: s, role: 'assistant', createdAt: 2000 })

    const p1 = join(dir, 'rw-1.txt')
    const p2 = join(dir, 'rw-2.txt')
    writeFileSync(p1, 'one-v1')
    snapshotFile(db, { sessionID: s, messageID: 'm1', path: p1 })
    writeFileSync(p1, 'one-v2')
    snapshotFile(db, { sessionID: s, messageID: 'm2', path: p2 })
    writeFileSync(p2, 'two-created')

    const outcome = revertToMessage(db, s, 'm2')
    expect(outcome.reverted).toHaveLength(1)
    expect(existsSync(p2)).toBe(false) // agent-created file removed
    expect(readFileSync(p1, 'utf-8')).toBe('one-v2') // before boundary — untouched
    // Messages at/after the boundary are truncated; earlier ones survive
    expect(outcome.messagesDeleted).toBe(1)
    const remaining = (
      db.sqlite.prepare(`SELECT id FROM messages WHERE session_id = ?`).all(s) as Array<{
        id: string
      }>
    ).map((r) => r.id)
    expect(remaining).toEqual(['m1'])
  })

  test('throws for unknown message', () => {
    expect(() => revertToMessage(db, 'sx', 'nope')).toThrow('not found')
  })

  test('revertToMessage deletes from the target message onward, keeping earlier messages', async () => {
    const s = 's-revert-to-scope'
    await mkSession(s)
    // user msg → assistant mutation msg → later unrelated user msg
    await db
      .insert(db.schema.messages)
      .values({ id: 'm1', sessionID: s, role: 'user', createdAt: 1000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm2', sessionID: s, role: 'assistant', createdAt: 2000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'm3', sessionID: s, role: 'user', createdAt: 3000 })

    const p = join(dir, 'revert-to-scope.txt')
    writeFileSync(p, 'v1')
    snapshotFile(db, { sessionID: s, messageID: 'm2', path: p })
    writeFileSync(p, 'v2-agent-edit')

    const outcome = revertToMessage(db, s, 'm2')
    expect(outcome.reverted).toHaveLength(1)
    expect(readFileSync(p, 'utf-8')).toBe('v1')
    // m2 (target) and m3 (later) deleted; m1 (earlier) survives
    expect(outcome.messagesDeleted).toBe(2)
    const remaining = (
      db.sqlite
        .prepare(`SELECT id FROM messages WHERE session_id = ? ORDER BY created_at, rowid`)
        .all(s) as Array<{ id: string }>
    ).map((r) => r.id)
    expect(remaining).toEqual(['m1'])
  })
})

describe('getSnapshotContent', () => {
  test('retrieves stored snapshot content and metadata', async () => {
    await mkSession('s-detail')
    const p = join(dir, 'detail.txt')
    writeFileSync(p, 'hello world snapshot')
    const snap = snapshotFile(db, { sessionID: 's-detail', path: p })
    expect(snap).not.toBeNull()

    const detail = getSnapshotContent(db, snap!.id, 's-detail')
    expect(detail).not.toBeNull()
    expect(detail!.path).toBe(p)
    expect(detail!.content).toBe('hello world snapshot')
    expect(detail!.existedBefore).toBe(true)

    expect(getSnapshotContent(db, 'nonexistent-id')).toBeNull()
  })

  test('refuses to restore a tampered snapshot outside the session workspace', async () => {
    await mkSession('s-unsafe')
    const outside = join(dir, '..', 'mira-outside-snapshot.txt')
    writeFileSync(outside, 'must stay unchanged')
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, path, content, created_at) VALUES (?,?,?,?,?)',
      )
      .run('unsafe-row', 's-unsafe', outside, 'attacker content', Date.now())
    expect(() => revertLast(db, 's-unsafe')).toThrow('outside the canonical session workspace')
    expect(readFileSync(outside, 'utf-8')).toBe('must stay unchanged')
    rmSync(outside, { force: true })
  })
})

describe('revertSnapshot & listSnapshots ordering', () => {
  test('listSnapshots breaks created_at ties with rowid DESC', async () => {
    await mkSession('s-tie')
    const p = join(dir, 'tie.txt')
    const ts = 1_700_000_000_000
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('t1', 's-tie', 'm1', p, 'v1', ts)
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('t2', 's-tie', 'm2', p, 'v2', ts)

    const list = listSnapshots(db, 's-tie')
    expect(list.map((s) => s.id)).toEqual(['t2', 't1'])
  })

  test('revertSnapshot refuses out-of-order revert unless force is true', async () => {
    await mkSession('s-guard')
    const p = join(dir, 'guard.txt')
    const ts = 1_700_000_000_000
    writeFileSync(p, 'v3')
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('g1', 's-guard', 'm1', p, 'v1', ts)
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('g2', 's-guard', 'm2', p, 'v2', ts)

    const refused = revertSnapshot(db, 's-guard', { snapshotID: 'g1' })
    expect(refused.reverted).toBeNull()
    expect(refused.code).toBe('NEWER_SNAPSHOT_EXISTS')
    expect(refused.newerSnapshotID).toBe('g2')
    expect(readFileSync(p, 'utf-8')).toBe('v3')

    const forced = revertSnapshot(db, 's-guard', { snapshotID: 'g1', force: true })
    expect(forced.reverted?.id).toBe('g1')
    expect(readFileSync(p, 'utf-8')).toBe('v1')
  })

  test('revertToMessage rolls back disk writes if a later snapshot fails', async () => {
    await mkSession('s-rollback')
    await db
      .insert(db.schema.messages)
      .values({ id: 'm1', sessionID: 's-rollback', role: 'assistant', createdAt: 1000 })
    const good = join(dir, 'rb-good.txt')
    const outside = join(dir, '..', 'mira-rb-outside.txt')
    writeFileSync(good, 'after-edit')
    writeFileSync(outside, 'untouched')
    const ts = 1_700_000_000_000
    // Inserted earlier -> older rowid, restored second (throws)
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('rb-bad', 's-rollback', 'm1', outside, 'bad-restore', ts)
    // Inserted later -> newer rowid, restored first (writes good -> before-edit)
    db.sqlite
      .prepare(
        'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run('rb-good', 's-rollback', 'm1', good, 'before-edit', ts + 10)

    try {
      expect(() => revertToMessage(db, 's-rollback', 'm1')).toThrow(
        'outside the canonical session workspace',
      )
      expect(readFileSync(good, 'utf-8')).toBe('after-edit')
      expect(readFileSync(outside, 'utf-8')).toBe('untouched')
      expect(listSnapshots(db, 's-rollback')).toHaveLength(2)
    } finally {
      rmSync(outside, { force: true })
    }
  })
})

describe('revertToMessage filesOnly', () => {
  test('restores snapshots at/after boundary while preserving conversation messages', async () => {
    const s = 's-files-only'
    await mkSession(s)
    const p = join(dir, 'keep-msgs.txt')
    writeFileSync(p, 'before')
    await db
      .insert(db.schema.messages)
      .values({ id: 'u1', sessionID: s, role: 'user', createdAt: 1000 })
    await db
      .insert(db.schema.messages)
      .values({ id: 'a1', sessionID: s, role: 'assistant', createdAt: 2000 })
    snapshotFile(db, { sessionID: s, messageID: 'a1', path: p })
    writeFileSync(p, 'after-agent-edit')

    const outcome = revertToMessage(db, s, 'u1', { filesOnly: true })
    expect(outcome.reverted).toHaveLength(1)
    expect(outcome.messagesDeleted).toBe(0)
    expect(readFileSync(p, 'utf-8')).toBe('before')

    const remaining = db.sqlite
      .prepare(`SELECT id FROM messages WHERE session_id = ? ORDER BY created_at`)
      .all(s) as Array<{ id: string }>
    expect(remaining.map((r) => r.id)).toEqual(['u1', 'a1'])
  })
})
