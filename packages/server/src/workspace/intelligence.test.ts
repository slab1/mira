import { describe, test, expect, beforeEach } from 'bun:test'
import {
  createWorkspaceIntelligence,
  setSharedWorkspace,
  type WorkspaceIntelligence,
} from './intelligence.js'
import { writeFinding, resolveFinding } from '../tools/findings.js'
import { createLearningSystem } from '../learning/index.js'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { SYSTEM_MEMORY_SCOPE, createOwnerMemoryScope, type MemoryScope } from '../memory/scope.js'

// Hermetic: the test preload (tests/preload.ts via bunfig.toml) redirects the
// decision ledger to a temp file, so the governance-transition tests below can
// exercise the full wiring without touching the repo's shared/context.json.

const alice: MemoryScope = {
  ownerID: 'alice',
  orgID: null,
  projectID: null,
  workspaceID: 'workspace-a',
  sessionID: 'session-1',
}
const aliceSecondSession: MemoryScope = { ...alice, sessionID: 'session-2' }
const aliceOtherWorkspace: MemoryScope = { ...alice, workspaceID: 'workspace-b' }
const aliceOtherOrg: MemoryScope = { ...alice, orgID: 'org-1' }
const bobSameWorkspace: MemoryScope = { ...alice, ownerID: 'bob' }

async function makeDB(): Promise<MiraDB> {
  const db = createDatabase(':memory:')
  await migrate(db)
  return db
}

async function makeWS(): Promise<{ ws: WorkspaceIntelligence; db: MiraDB }> {
  const db = await makeDB()
  const ws = createWorkspaceIntelligence({ db })
  return { ws, db }
}

describe('WorkspaceIntelligence', () => {
  let ws: WorkspaceIntelligence

  beforeEach(async () => {
    ;({ ws } = await makeWS())
    setSharedWorkspace(ws)
  })

  test('upsert deduplicates within one exact scope and reuses stable id', () => {
    const a = ws.upsert(alice, { kind: 'issue', title: 'bug one' })
    const b = ws.upsert(aliceSecondSession, { kind: 'issue', title: 'bug one' })
    expect(b.id).toBe(a.id)
    expect(ws.query(alice, { kind: 'issue' })).toHaveLength(1)
  })

  test('workspace items are shared only by the same owner, nullable org, and workspace', () => {
    ws.upsert(alice, { kind: 'issue', title: 'workspace bug' })
    expect(ws.query(aliceSecondSession)).toHaveLength(1)
    expect(ws.query(bobSameWorkspace)).toEqual([])
    expect(ws.query(aliceOtherWorkspace)).toEqual([])
    expect(ws.query(aliceOtherOrg)).toEqual([])
  })

  test('deduplication identity includes owner, org, and workspace', () => {
    const own = ws.upsert(alice, { kind: 'issue', title: 'same title' })
    expect(ws.upsert(aliceSecondSession, { kind: 'issue', title: 'same title' }).id).toBe(own.id)
    const differentOwner = ws.upsert(bobSameWorkspace, { kind: 'issue', title: 'same title' })
    const differentWorkspace = ws.upsert(aliceOtherWorkspace, {
      kind: 'issue',
      title: 'same title',
    })
    const differentOrg = ws.upsert(aliceOtherOrg, { kind: 'issue', title: 'same title' })
    expect(new Set([own.id, differentOwner.id, differentWorkspace.id, differentOrg.id]).size).toBe(
      4,
    )
    expect(ws.query(alice)).toHaveLength(1)
  })

  test('query filters by kind and status within scope', () => {
    ws.upsert(alice, { kind: 'issue', title: 'open bug' })
    ws.upsert(alice, { kind: 'decision', title: 'gov decision', status: 'resolved' })
    ws.upsert(bobSameWorkspace, { kind: 'issue', title: 'foreign bug' })
    expect(ws.query(alice, { kind: 'issue' })).toHaveLength(1)
    expect(ws.query(alice, { status: 'resolved' })).toHaveLength(1)
    expect(ws.query(alice, { kind: 'issue', status: 'open' })).toHaveLength(1)
    expect(ws.query(alice, { kind: 'issue', status: 'resolved' })).toHaveLength(0)
  })

  test('a foreign owner cannot get or mutate an item by its ID', () => {
    const item = ws.upsert(alice, { kind: 'tech-debt', title: 'refactor X' })
    ws.setStatus(bobSameWorkspace, item.id, 'resolved')
    expect(ws.get(bobSameWorkspace, item.id)).toBeNull()
    expect(ws.get(alice, item.id)?.status).toBe('open')
    expect(ws.get(aliceSecondSession, item.id)?.status).toBe('open')
  })

  test('summary counts only rows in the supplied scope', () => {
    ws.upsert(alice, { kind: 'roadmap', title: 'ship P0' })
    ws.upsert(alice, { kind: 'issue', title: 'bug a' })
    ws.upsert(alice, { kind: 'issue', title: 'bug b', status: 'resolved' })
    ws.upsert(bobSameWorkspace, { kind: 'issue', title: 'foreign bug' })
    const summary = ws.summary(alice)
    expect(summary['roadmap:open']).toBe(1)
    expect(summary['issue:open']).toBe(1)
    expect(summary['issue:resolved']).toBe(1)
    expect(ws.summary(bobSameWorkspace)['issue:open']).toBe(1)
  })

  test('workspace scope must have owner and workspace; system owner must be exact system scope', () => {
    expect(() => ws.query({ ...alice, workspaceID: null })).toThrow(/workspaceID/)
    expect(() => ws.summary({ ...SYSTEM_MEMORY_SCOPE, workspaceID: 'workspace-a' })).toThrow(
      /exact SYSTEM_MEMORY_SCOPE/,
    )
  })

  test('system rows are visible only to the exact system scope', () => {
    const item = ws.upsert(SYSTEM_MEMORY_SCOPE, { kind: 'decision', title: 'internal system note' })
    expect(ws.query(SYSTEM_MEMORY_SCOPE).map((row) => row.id)).toEqual([item.id])
    expect(ws.get(SYSTEM_MEMORY_SCOPE, item.id)?.id).toBe(item.id)
    expect(ws.query(alice)).toEqual([])
    expect(ws.get(alice, item.id)).toBeNull()
    expect(ws.summary(alice)).toEqual({})
  })

  test('legacy rows stay quarantined and are not visible after idempotent schema migration', async () => {
    const db = await makeDB()
    db.sqlite.exec(`
      CREATE TABLE workspace_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'medium',
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO workspace_items (id, kind, title, created_at, updated_at)
      VALUES ('legacy-1', 'issue', 'old issue', 1, 1);
    `)
    const migrated = createWorkspaceIntelligence({ db })
    const columns = db.sqlite.prepare('PRAGMA table_info(workspace_items)').all() as {
      name: string
      notnull: number
      dflt_value: string | null
    }[]
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['owner_id', 'org_id', 'workspace_id', 'scope_level']),
    )
    const scopeLevel = columns.find((column) => column.name === 'scope_level')
    expect(scopeLevel?.notnull).toBe(1)
    expect(scopeLevel?.dflt_value).toBe("'quarantined'")
    expect(
      (
        db.sqlite
          .prepare("SELECT scope_level FROM workspace_items WHERE id = 'legacy-1'")
          .get() as { scope_level: string }
      ).scope_level,
    ).toBe('quarantined')
    expect(migrated.query(alice)).toEqual([])
    expect(migrated.get(alice, 'legacy-1')).toBeNull()
    expect(migrated.summary(alice)).toEqual({})
    // Constructor can be called again without adding duplicate columns or failing.
    expect(() => createWorkspaceIntelligence({ db })).not.toThrow()
  })
})

describe('findings remain separate from workspace intelligence', () => {
  let ws: WorkspaceIntelligence
  let db: MiraDB

  beforeEach(async () => {
    ;({ ws, db } = await makeWS())
    setSharedWorkspace(ws)
  })

  test('writeFinding does not mirror private finding text into workspace items', async () => {
    const finding = await writeFinding(db, {
      title: 'critical bug in auth',
      severity: 'critical',
      evidence: 'stack trace at auth.ts:42',
      source: 'agent',
    })
    expect(ws.query(alice, { kind: 'issue' })).toEqual([])
    const persisted = db.sqlite
      .prepare('SELECT id, title FROM findings WHERE id = ?')
      .get(finding.id) as { id: string; title: string } | undefined
    expect(persisted?.title).toBe('critical bug in auth')
  })

  test('resolveFinding does not need or mutate a workspace item', async () => {
    const finding = await writeFinding(db, { title: 'minor issue', severity: 'minor' })
    expect((await resolveFinding(db, finding.id))?.status).toBe('resolved')
    expect(ws.query(alice, { kind: 'issue' })).toEqual([])
  })
})

describe('governance transition hooks require an explicit workspace scope', () => {
  test('server-generated governance hooks create system-only workspace rows', async () => {
    const bus = new Bus()
    const db = await makeDB()
    const system = createLearningSystem({ db, bus })
    bus.publish({
      type: 'learning.updated',
      payload: {
        kind: 'governance.transition',
        proposalId: 'prop_test_1',
        stage: 'benchmark',
        from: 'PROPOSED',
        to: 'BENCHMARK_PASSED',
        passed: true,
        reason: 'ok',
      },
      timestamp: Date.now(),
    })
    expect(system.workspace.query(SYSTEM_MEMORY_SCOPE)).toHaveLength(1)
    expect(
      system.workspace.query({ ...createOwnerMemoryScope('alice'), workspaceID: 'workspace-a' }),
    ).toEqual([])
  })

  test('terminal governance transitions remain system-only', async () => {
    const bus = new Bus()
    const db = await makeDB()
    const system = createLearningSystem({ db, bus })
    bus.publish({
      type: 'learning.updated',
      payload: {
        kind: 'governance.transition',
        proposalId: 'p1',
        from: 'CANARY_PASSED',
        to: 'PROMOTED',
        passed: true,
      },
      timestamp: Date.now(),
    })
    bus.publish({
      type: 'learning.updated',
      payload: {
        kind: 'governance.transition',
        proposalId: 'p2',
        from: 'PROPOSED',
        to: 'REJECTED',
        passed: false,
        reason: 'security',
      },
      timestamp: Date.now(),
    })
    expect(system.workspace.query(SYSTEM_MEMORY_SCOPE)).toHaveLength(2)
    expect(
      system.workspace.query({ ...createOwnerMemoryScope('alice'), workspaceID: 'workspace-a' }),
    ).toEqual([])
  })
})
