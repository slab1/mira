import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import type { MiraDB } from './db.js'
import {
  ensureSnapshotGcSchema,
  getSnapshotStorageStats,
  pinSnapshot,
  pruneSnapshots,
  startSnapshotGcScheduler,
  touchSnapshotAccess,
} from './snapshot-gc.js'

function makeTestDb(): MiraDB {
  const sqlite = new Database(':memory:')
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      child_session_id TEXT,
      status TEXT NOT NULL
    );
  `)
  const db = { sqlite } as unknown as MiraDB
  ensureSnapshotGcSchema(db)
  return db
}

const DAY_MS = 24 * 60 * 60 * 1000

describe('snapshot-gc (Gap 9)', () => {
  test('prunes expired unpinned snapshots from completed sessions while sparing active and pinned', () => {
    const db = makeTestDb()
    const now = 1_800_000_000_000
    const oldSessionTs = now - 10 * DAY_MS
    const activeSessionTs = now - 1 * 60 * 60 * 1000

    db.sqlite.prepare(`INSERT INTO sessions VALUES (?, ?, ?)`).run('s-old', 'old', oldSessionTs)
    db.sqlite.prepare(`INSERT INTO sessions VALUES (?, ?, ?)`).run('s-active', 'active', activeSessionTs)
    db.sqlite.prepare(`INSERT INTO sessions VALUES (?, ?, ?)`).run('s-job', 'job', oldSessionTs)
    db.sqlite.prepare(`INSERT INTO jobs VALUES (?, ?, ?, ?)`).run('j-1', 's-job', null, 'running')

    const insert = db.sqlite.prepare(
      `INSERT INTO file_snapshots (id, session_id, path, content, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    insert.run('snap-expired', 's-old', '/a.ts', 'x'.repeat(100), 0, now - 8 * DAY_MS)
    insert.run('snap-recent', 's-old', '/b.ts', 'y'.repeat(100), 0, now - 2 * DAY_MS)
    insert.run('snap-pinned', 's-old', '/c.ts', 'z'.repeat(100), 1, now - 30 * DAY_MS)
    insert.run('snap-active', 's-active', '/d.ts', 'a'.repeat(100), 0, now - 15 * DAY_MS)
    insert.run('snap-running-job', 's-job', '/e.ts', 'b'.repeat(100), 0, now - 15 * DAY_MS)

    const dry = pruneSnapshots(db, { now, dryRun: true, retentionMs: 7 * DAY_MS })
    expect(dry.deletedByAge).toBe(1)
    expect(dry.skippedPinned).toBe(1)
    expect(dry.skippedActive).toBe(2)
    // Dry run must not delete anything
    expect(getSnapshotStorageStats(db).totalSnapshots).toBe(5)

    const real = pruneSnapshots(db, { now, retentionMs: 7 * DAY_MS })
    expect(real.deletedByAge).toBe(1)
    expect(real.totalDeleted).toBe(1)
    expect(real.reclaimedBytes).toBe(100)

    const remainingIds = (
      db.sqlite.prepare(`SELECT id FROM file_snapshots ORDER BY id`).all() as Array<{ id: string }>
    ).map((r) => r.id)
    expect(remainingIds).toEqual(['snap-active', 'snap-pinned', 'snap-recent', 'snap-running-job'])
  })

  test('enforces per-session cap and global LRU byte budget honoring last_accessed_at and pins', () => {
    const db = makeTestDb()
    const now = 1_800_000_000_000
    db.sqlite.prepare(`INSERT INTO sessions VALUES (?, ?, ?)`).run('s-old', 'old', now - 10 * DAY_MS)

    const insert = db.sqlite.prepare(
      `INSERT INTO file_snapshots (id, session_id, path, content, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    // All within 7d retention so age pruning does not fire
    insert.run('s1', 's-old', '/1.ts', 'a'.repeat(200), 0, now - 5 * DAY_MS)
    insert.run('s2', 's-old', '/2.ts', 'b'.repeat(200), 0, now - 4 * DAY_MS)
    insert.run('s3', 's-old', '/3.ts', 'c'.repeat(200), 0, now - 3 * DAY_MS)
    insert.run('s4', 's-old', '/4.ts', 'd'.repeat(200), 0, now - 2 * DAY_MS)

    // Pin s1 and touch s2 recently so LRU evicts s3 before s2!
    expect(pinSnapshot(db, 's1', true)).toBe(true)
    touchSnapshotAccess(db, 's2', now - 1000)

    const report = pruneSnapshots(db, {
      now,
      retentionMs: 7 * DAY_MS,
      perSessionCap: 10,
      maxTotalBytes: 400,
    })
    expect(report.deletedByLruBudget).toBe(2)

    const remainingIds = (
      db.sqlite.prepare(`SELECT id FROM file_snapshots ORDER BY id`).all() as Array<{ id: string }>
    ).map((r) => r.id)
    expect(remainingIds).toEqual(['s1', 's2'])
  })

  test('startSnapshotGcScheduler runs cleanup and stops cleanly', async () => {
    const db = makeTestDb()
    const now = Date.now()
    db.sqlite.prepare(`INSERT INTO sessions VALUES (?, ?, ?)`).run('s-old', 'old', now - 10 * DAY_MS)
    db.sqlite
      .prepare(`INSERT INTO file_snapshots (id, session_id, path, content, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('old-1', 's-old', '/x.ts', 'data', 0, now - 10 * DAY_MS)

    let seen = 0
    const handle = startSnapshotGcScheduler(db, {
      intervalMs: 60_000,
      runOnStartup: true,
      policy: { now, retentionMs: 7 * DAY_MS },
      onReport: (r) => {
        seen += r.totalDeleted
      },
    })
    await new Promise((r) => setTimeout(r, 25))
    handle.stop()
    expect(seen).toBe(1)
    expect(getSnapshotStorageStats(db).totalSnapshots).toBe(0)
  })
})
