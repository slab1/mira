import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate } from '../storage/db.js'
import { createOwnerMemoryScope } from '../memory/scope.js'
import { KnowledgeBase } from './knowledge.js'
import { createLearningSystem, mountLearningRoutes } from './index.js'

const OWNERS: Record<string, string> = { 'tok-alice': 'alice', 'tok-bob': 'bob' }

async function setup() {
  const db = createDatabase(':memory:')
  await migrate(db)
  const system = createLearningSystem({ db, bus: new Bus() })
  await system.knowledge.load()
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountLearningRoutes(app, system, { resolveOwner: (t) => OWNERS[t] })
  const as = (tok: string) => ({
    headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
  })
  return { app, system, as }
}

describe('KnowledgeBase get/list/getGraph scope', () => {
  const alice = createOwnerMemoryScope('alice')
  const bob = createOwnerMemoryScope('bob')
  test('private entries are hidden from other readers', async () => {
    const kb = new KnowledgeBase({})
    const e = await kb.store(
      { tier: 'semantic', source: 'user', title: 'a note', content: 'private body' },
      alice,
    )
    expect(kb.get(e.id, bob)).toBeUndefined()
    expect(kb.list({}, bob).map((x) => x.id)).not.toContain(e.id)
    expect((await kb.getGraph(100, bob)).nodes.some((n) => n.id === e.id)).toBe(false)
    expect(kb.get(e.id, alice)?.id).toBe(e.id)
    expect(kb.list({}, alice).map((x) => x.id)).toContain(e.id)
    expect((await kb.getGraph(100, alice)).nodes.some((n) => n.id === e.id)).toBe(true)
  })
})

describe('learning routes honour the caller scope', () => {
  test('seeded knowledge is private to its owner across list, search, graph, touch and delete', async () => {
    const { app, as } = await setup()
    const seed = await app.request('/knowledge', {
      method: 'POST',
      ...as('tok-alice'),
      body: JSON.stringify({
        title: 'alice deploy notes',
        content: 'alice deploy notes about keys',
      }),
    })
    expect(seed.status).toBe(201)
    const { id } = (await seed.json()) as { id: string }

    const ids = async (tok: string, path: string) => {
      const r = (await (await app.request(path, as(tok))).json()) as any
      return JSON.stringify(r)
    }
    expect(await ids('tok-alice', '/learning/insights')).toContain(id)
    expect(await ids('tok-bob', '/learning/insights')).not.toContain(id)
    expect(await ids('tok-bob', '/learning/insights?q=alice+deploy+notes')).not.toContain(id)
    expect(await ids('tok-alice', '/learning/graph')).toContain(id)
    expect(await ids('tok-bob', '/learning/graph')).not.toContain(id)

    expect(
      (await app.request(`/knowledge/${id}/touch`, { method: 'POST', ...as('tok-bob') })).status,
    ).toBe(404)
    expect(
      (await app.request(`/knowledge/${id}`, { method: 'DELETE', ...as('tok-bob') })).status,
    ).toBe(404)
    expect(
      (await app.request(`/knowledge/${id}`, { method: 'DELETE', ...as('tok-alice') })).status,
    ).toBe(200)
  })

  test('without a resolvable owner behaviour is unchanged (global)', async () => {
    const { app } = await setup()
    const seed = await app.request('/knowledge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'shared', content: 'shared note body' }),
    })
    const { id } = (await seed.json()) as { id: string }
    const bob = await app.request('/learning/insights', {
      headers: { Authorization: 'Bearer tok-bob' },
    })
    expect(JSON.stringify(await bob.json())).toContain(id)
  })
})
