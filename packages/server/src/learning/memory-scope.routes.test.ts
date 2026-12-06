import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createLearningSystem, mountLearningRoutes } from './index.js'
import type { LearningRouteAuth } from './index.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { createSessionMemoryScope } from '../memory/scope.js'
import { Bus } from '../bus/index.js'

const auth: LearningRouteAuth = {
  resolveOwner: (token) =>
    ({
      'alice-token': 'alice',
      'bob-token': 'bob',
      'charlie-token': 'charlie',
    })[token],
  orgOfOwner: (ownerID) => ({ alice: 'org-one', bob: 'org-one', charlie: 'org-two' })[ownerID],
}

let db: MiraDB
let app: Hono<{ Variables: { requestId: string } }>
let system: ReturnType<typeof createLearningSystem>

beforeEach(async () => {
  db = createDatabase(':memory:')
  await migrate(db)
  const bus = new Bus()
  system = createLearningSystem({ db, bus })
  await system.knowledge.load()
  app = new Hono<{ Variables: { requestId: string } }>()
  mountLearningRoutes(app, system, auth)
})

afterEach(() => {
  db.sqlite.close()
})

function addSession(id: string, ownerID: string, cwd: string, orgID: string | null): void {
  const now = Date.now()
  db.sqlite
    .prepare(
      'INSERT INTO sessions (id, owner_id, org_id, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, ownerID, orgID, cwd, now, now)
  if (orgID) {
    db.sqlite
      .prepare(
        'INSERT OR IGNORE INTO org_members (org_id, owner, role, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(orgID, ownerID, 'member', now)
  }
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` }
}

function ownerScope(id: string, ownerID: string, cwd: string, orgID: string | null) {
  return createSessionMemoryScope({ id, ownerID, cwd, orgID })
}

describe('scoped memory HTTP routes', () => {
  test('workspace routes require persisted sessions and isolate owner plus exact workspace', async () => {
    const sharedCwd = '/tmp/mira-scope-shared-path'
    addSession('alice-one', 'alice', sharedCwd, 'org-one')
    addSession('alice-same-workspace', 'alice', sharedCwd, 'org-one')
    addSession('alice-other-workspace', 'alice', '/tmp/mira-scope-other-path', 'org-one')
    addSession('bob-same-path', 'bob', sharedCwd, 'org-one')

    const aliceItem = system.workspace.upsert(
      ownerScope('alice-one', 'alice', sharedCwd, 'org-one'),
      { kind: 'issue', title: 'Alice workspace-only issue' },
    )
    system.workspace.upsert(ownerScope('bob-same-path', 'bob', sharedCwd, 'org-one'), {
      kind: 'issue',
      title: 'Bob same-path issue',
    })

    const missingSession = await app.request('/workspace/items', { headers: bearer('alice-token') })
    expect(missingSession.status).toBe(400)

    const denied = await app.request('/workspace/items?sessionID=alice-one', {
      headers: bearer('unknown-token'),
    })
    expect(denied.status).toBe(401)

    const aliceSameWorkspace = await app.request(
      '/workspace/items?sessionID=alice-same-workspace&kind=issue',
      { headers: bearer('alice-token') },
    )
    expect(aliceSameWorkspace.status).toBe(200)
    expect((await aliceSameWorkspace.json()).map((item: { title: string }) => item.title)).toEqual([
      'Alice workspace-only issue',
    ])

    const aliceOtherWorkspace = await app.request(
      '/workspace/items?sessionID=alice-other-workspace&kind=issue',
      { headers: bearer('alice-token') },
    )
    expect(await aliceOtherWorkspace.json()).toEqual([])

    const bobSamePath = await app.request('/workspace/items?sessionID=bob-same-path&kind=issue', {
      headers: bearer('bob-token'),
    })
    expect((await bobSamePath.json()).map((item: { title: string }) => item.title)).toEqual([
      'Bob same-path issue',
    ])

    const crossOwnerSession = await app.request('/workspace/items?sessionID=alice-one', {
      headers: bearer('bob-token'),
    })
    expect(crossOwnerSession.status).toBe(404)

    const forgedWrite = await app.request('/workspace/items', {
      method: 'POST',
      headers: { ...bearer('alice-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionID: 'alice-one',
        kind: 'decision',
        title: 'Scope must come from persisted session',
        ownerID: 'bob',
        orgID: 'org-two',
        workspaceID: 'workspace:forged',
        scopeLevel: 'system',
      }),
    })
    expect(forgedWrite.status).toBe(201)
    const written = (await forgedWrite.json()) as { id: string }
    const persisted = db.sqlite
      .prepare(
        'SELECT owner_id, org_id, workspace_id, scope_level FROM workspace_items WHERE id = ?',
      )
      .get(written.id) as {
      owner_id: string
      org_id: string | null
      workspace_id: string
      scope_level: string
    }
    expect(persisted.owner_id).toBe('alice')
    expect(persisted.org_id).toBe('org-one')
    const expectedWorkspaceID = ownerScope('alice-one', 'alice', sharedCwd, 'org-one').workspaceID
    expect(expectedWorkspaceID).toBeTruthy()
    expect(persisted.workspace_id).toBe(expectedWorkspaceID as string)
    expect(persisted.scope_level).toBe('workspace')

    const foreignMutation = await app.request(`/workspace/items/${aliceItem.id}/status`, {
      method: 'PATCH',
      headers: { ...bearer('bob-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', sessionID: 'bob-same-path' }),
    })
    expect(foreignMutation.status).toBe(404)
  })

  test('strategic goals default private, share only with verified org, and remain creator-mutable', async () => {
    const privateResponse = await app.request('/goal', {
      method: 'POST',
      headers: { ...bearer('alice-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Alice private goal',
        ownerID: 'bob',
        orgID: 'org-two',
        scopeLevel: 'product',
      }),
    })
    expect(privateResponse.status).toBe(201)
    const privateGoal = (await privateResponse.json()) as { id: string; scopeLevel: string }
    expect(privateGoal.scopeLevel).toBe('owner')

    const sharedResponse = await app.request('/goal', {
      method: 'POST',
      headers: { ...bearer('alice-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Alice explicitly shared goal', visibility: 'org' }),
    })
    expect(sharedResponse.status).toBe(201)
    const sharedGoal = (await sharedResponse.json()) as { id: string; scopeLevel: string }
    expect(sharedGoal.scopeLevel).toBe('org')

    const bobGoalsResponse = await app.request('/goal', { headers: bearer('bob-token') })
    const bobGoals = (await bobGoalsResponse.json()) as Array<{ id: string }>
    expect(bobGoals.map((goal) => goal.id)).toEqual([sharedGoal.id])

    const charlieGoalsResponse = await app.request('/goal', { headers: bearer('charlie-token') })
    expect(await charlieGoalsResponse.json()).toEqual([])

    const bobMutation = await app.request(`/goal/${sharedGoal.id}/status`, {
      method: 'PATCH',
      headers: { ...bearer('bob-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'achieved' }),
    })
    expect(bobMutation.status).toBe(404)

    const aliceMutation = await app.request(`/goal/${sharedGoal.id}/status`, {
      method: 'PATCH',
      headers: { ...bearer('alice-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'achieved' }),
    })
    expect(aliceMutation.status).toBe(200)

    const productAttempt = await app.request('/goal', {
      method: 'POST',
      headers: { ...bearer('alice-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Not product-wide', visibility: 'product' }),
    })
    expect(productAttempt.status).toBe(400)

    const privateRow = db.sqlite
      .prepare('SELECT owner_id, org_id, scope_level FROM strategic_goals WHERE id = ?')
      .get(privateGoal.id) as { owner_id: string; org_id: string | null; scope_level: string }
    expect(privateRow).toEqual({ owner_id: 'alice', org_id: null, scope_level: 'owner' })
  })
})
