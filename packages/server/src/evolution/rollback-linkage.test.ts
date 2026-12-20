import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { RollbackManager } from './rollback.js'
import { EVOLUTION_SNAPSHOT_SESSION } from '../patching/applier.js'

// Rollback linkage — the old `session_id LIKE '%evolution%'` heuristic could
// capture UNRELATED sessions' snapshots and revert files no patch touched.
// Rollback points now exact-match the evolution marker session and, when
// patchIds are provided, the applier-recorded message_id.

let dir: string
let db: MiraDB

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mira-rb-link-'))
  db = createDatabase(':memory:')
  await migrate(db)
  // marker session (the applier creates this via INSERT OR IGNORE)
  db.sqlite
    .prepare(
      'INSERT OR IGNORE INTO sessions (id, title, model, provider, created_at, updated_at, cwd) VALUES (?,?,?,?,?,?,?)',
    )
    .run(EVOLUTION_SNAPSHOT_SESSION, 'evolution', 'm', 'p', Date.now(), Date.now(), dir)
  // an unrelated user session with its own snapshots — the old LIKE heuristic
  // would sweep these into every rollback point
  db.sqlite
    .prepare(
      'INSERT OR IGNORE INTO sessions (id, title, model, provider, created_at, updated_at, cwd) VALUES (?,?,?,?,?,?,?)',
    )
    .run('user-session-1', 'u', 'm', 'p', Date.now(), Date.now(), dir)
})

afterEach(() => {
  try {
    db.sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  } catch {}
})

const seedSnapshot = (
  sessionID: string,
  path: string,
  content: string | null,
  messageID?: string,
) =>
  db.sqlite
    .prepare(
      'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
    )
    .run(
      `sn_${Math.random().toString(36).slice(2)}`,
      sessionID,
      messageID ?? null,
      path,
      content,
      Date.now() + Math.random(),
    )

describe('rollback linkage (exact, no LIKE)', () => {
  test('patchIds link ONLY the applier-recorded evolution snapshots', () => {
    const target = join(dir, 'pkg.ts')
    writeFileSync(target, 'PATCHED', 'utf-8')
    // applier-recorded: evolution session, message_id = patch id
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, target, 'PRE-IMAGE', 'patch_123')
    // unrelated: a user session snapshot (old heuristic swept this in)
    const userFile = join(dir, 'user-file.ts')
    writeFileSync(userFile, 'user content', 'utf-8')
    seedSnapshot('user-session-1', userFile, 'user content')

    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    const point = mgr.createRollbackPoint('prop_1', ['patch_123'])
    expect(point.snapshotIds.length).toBe(1)

    // rollback restores exactly the patched file, nothing else
    mgr.rollback('prop_1')
    expect(readFileSync(target, 'utf-8')).toBe('PRE-IMAGE')
    expect(readFileSync(join(dir, 'user-file.ts'), 'utf-8')).toBe('user content')
    expect(existsUserSnapshot()).toBe(true)
  })

  test('without patchIds: scoped to the ledger id as patch id, not every evolution snapshot', () => {
    const target = join(dir, 'pkg.ts')
    writeFileSync(target, 'PATCHED', 'utf-8')
    const userFile = join(dir, 'user-file.ts')
    writeFileSync(userFile, 'user content', 'utf-8')
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, target, 'PRE-IMAGE', 'prop_2')
    seedSnapshot('user-session-1', userFile, 'user content')

    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    const point = mgr.createRollbackPoint('prop_2')
    expect(point.snapshotIds.length).toBe(1)
    mgr.rollback('prop_2')
    expect(readFileSync(target, 'utf-8')).toBe('PRE-IMAGE')
    expect(readFileSync(join(dir, 'user-file.ts'), 'utf-8')).toBe('user content')
  })

  test('created-by-patch files are removed on rollback (content null)', () => {
    const created = join(dir, 'new-file.ts')
    writeFileSync(created, 'generated', 'utf-8')
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, created, null, 'patch_new')

    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    mgr.createRollbackPoint('prop_3', ['patch_new'])
    mgr.rollback('prop_3')
    expect(existsSyncSafe(created)).toBe(false)
  })

  test('patchId with no matching snapshots → empty point, rollback still marks ledger', () => {
    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    const point = mgr.createRollbackPoint('prop_4', ['patch_never_applied'])
    expect(point.snapshotIds).toEqual([])
    // must not throw
    expect(() => mgr.rollback('prop_4')).not.toThrow()
  })
})

function existsUserSnapshot(): boolean {
  const row = db.sqlite
    .prepare('SELECT COUNT(*) AS c FROM file_snapshots WHERE session_id = ?')
    .get('user-session-1') as { c: number }
  return row.c > 0
}

function existsSyncSafe(p: string): boolean {
  try {
    return readFileSync(p, 'utf-8') !== undefined
  } catch {
    return false
  }
}

// ── Applier ↔ snapshot integration ────────────────────────────────────
describe('applier records pre-images under the marker session', () => {
  test('apply snapshots the pre-image with message_id = patch.id', async () => {
    const { Applier } = await import('../patching/applier.js')
    const target = join(dir, 'mod.ts')
    writeFileSync(target, 'ORIGINAL', 'utf-8')
    const applier = new Applier({ db, bus: new Bus() }, { rootDir: dir, allowWrite: true })
    const res = await applier.apply(
      {
        id: 'patch_link1',
        painPointId: 'pp1',
        kind: 'fix',
        targetFile: 'mod.ts',
        reason: 'test',
        change: 'REPLACED',
        severity: 'minor',
        score: 1,
      } as never,
      { verified: true, reason: 'test' } as never,
    )
    expect(res.applied).toBe(true)
    // applyChange appends a review note — the pre-image content must survive
    expect(readFileSync(target, 'utf-8')).toContain('ORIGINAL')

    // the snapshot exists under the marker session with the patch id
    const row = db.sqlite
      .prepare('SELECT content FROM file_snapshots WHERE session_id = ? AND message_id = ?')
      .get(EVOLUTION_SNAPSHOT_SESSION, 'patch_link1') as { content: string }
    expect(row.content).toBe('ORIGINAL')

    // and the rollback point restores it
    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    mgr.createRollbackPoint('prop_link', ['patch_link1'])
    mgr.rollback('prop_link')
    // exact pre-image restored — the appended note is gone
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL')
  })
})

describe('rollback verification, point preservation & concurrency locking (R-03/R-04)', () => {
  test('preserves rollback point on verification failure and clears it once verified passes', async () => {
    const target = join(dir, 'verified.ts')
    writeFileSync(target, 'PATCHED', 'utf-8')
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, target, 'ORIGINAL', 'patch_v1')

    let allowVerify = false
    const mgr = new RollbackManager({
      db,
      bus: new Bus(),
      workspaceRoot: dir,
      verifyFn: async () => ({
        buildPassed: allowVerify,
        healthPassed: true,
        regressionPassed: true,
        errors: allowVerify ? [] : ['typecheck broken'],
      }),
    })
    mgr.createRollbackPoint('prop_ver', ['patch_v1'])

    const failed = await mgr.rollback('prop_ver', { verify: true, owner: 'alice' })
    expect(failed.success).toBe(false)
    expect(failed.escalated).toBe(true)
    expect(failed.verification.buildPassed).toBe(false)
    // Rollback point MUST still exist on disk & in memory after failure
    const preservedRow = db.sqlite
      .prepare('SELECT ledger_id FROM evolution_rollbacks WHERE ledger_id = ?')
      .get('prop_ver') as { ledger_id: string } | undefined
    expect(preservedRow?.ledger_id).toBe('prop_ver')

    allowVerify = true
    const ok = await mgr.rollback('prop_ver', {
      verify: true,
      owner: 'alice',
      idempotencyKey: 'rb-key-1',
    })
    expect(ok.success).toBe(true)
    expect(ok.escalated).toBe(false)

    // Replay with the same idempotencyKey returns cached idempotent replay result
    const replay = await mgr.rollback('prop_ver', {
      verify: true,
      owner: 'alice',
      idempotencyKey: 'rb-key-1',
    })
    expect(replay.idempotentReplay).toBe(true)
    expect(replay.success).toBe(true)
  })

  test('rejects concurrent rollback claims while an active claim holds the lock', async () => {
    const target = join(dir, 'conc.ts')
    writeFileSync(target, 'PATCHED', 'utf-8')
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, target, 'ORIGINAL', 'patch_c1')

    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    mgr.createRollbackPoint('prop_conc', ['patch_c1'])

    // Simulate an active in-progress claim from another worker
    db.sqlite
      .prepare(
        `INSERT INTO evolution_rollback_claims (ledger_id, owner, claim_token, status, idempotency_key, claimed_at, expires_at) VALUES (?, ?, ?, 'in_progress', NULL, ?, ?)`,
      )
      .run('prop_conc', 'other-worker', 1, Date.now(), Date.now() + 60_000)

    const blocked = await mgr.rollback('prop_conc', { owner: 'alice' })
    expect(blocked.success).toBe(false)
    expect(blocked.escalated).toBe(true)
    expect(blocked.verification.errors[0]).toContain('concurrent rollback already in progress')
  })
})

describe('rollback scope (no cross-proposal reverts)', () => {
  test("rolling back one proposal does not revert another proposal's patched file", () => {
    const fileA = join(dir, 'a.ts')
    const fileB = join(dir, 'b.ts')
    writeFileSync(fileA, 'A-PATCHED', 'utf-8')
    writeFileSync(fileB, 'B-PATCHED', 'utf-8')
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, fileA, 'A-PRE', 'prop_a')
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, fileB, 'B-PRE', 'prop_b')

    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    mgr.createRollbackPoint('prop_b', ['prop_b'])
    mgr.rollback('prop_b')
    expect(readFileSync(fileB, 'utf-8')).toBe('B-PRE')
    expect(readFileSync(fileA, 'utf-8')).toBe('A-PATCHED')
  })

  test('snapshots written AFTER the point is created are still restored', () => {
    const f = join(dir, 'late.ts')
    writeFileSync(f, 'ORIGINAL', 'utf-8')
    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    const point = mgr.createRollbackPoint('prop_late', ['prop_late'])
    expect(point.snapshotIds).toEqual([])
    // applier runs later: pre-image recorded, then file changed
    seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, f, 'ORIGINAL', 'prop_late')
    writeFileSync(f, 'PATCHED', 'utf-8')
    mgr.rollback('prop_late')
    expect(readFileSync(f, 'utf-8')).toBe('ORIGINAL')
  })

  test('more than 20 snapshots are all restored (no silent truncation)', () => {
    const files = Array.from({ length: 25 }, (_, i) => join(dir, `many-${i}.ts`))
    for (const f of files) {
      writeFileSync(f, 'PATCHED', 'utf-8')
      seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, f, 'PRE', 'prop_many')
    }
    const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
    mgr.createRollbackPoint('prop_many', ['prop_many'])
    mgr.rollback('prop_many')
    for (const f of files) expect(readFileSync(f, 'utf-8')).toBe('PRE')
  })
})

describe('workspaceRoot confinement', () => {
  test('constructing without a workspaceRoot throws', () => {
    expect(() => new RollbackManager({ db, bus: new Bus() } as never)).toThrow(/workspaceRoot/)
  })

  test('a snapshot path outside the workspace is refused, not written', () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'rb-outside-'))
    const outside = join(outsideDir, 'victim.txt')
    try {
      seedSnapshot(EVOLUTION_SNAPSHOT_SESSION, outside, 'OVERWRITTEN', 'prop_oob')
      const mgr = new RollbackManager({ db, bus: new Bus(), workspaceRoot: dir })
      mgr.createRollbackPoint('prop_oob', ['prop_oob'])
      mgr.rollback('prop_oob')
      expect(existsSyncSafe(outside)).toBe(false)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})
