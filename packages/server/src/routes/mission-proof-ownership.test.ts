import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { mountPlaybookRoutes } from './playbooks-routes.js'

async function setup() {
  const db = createDatabase(':memory:')
  await migrate(db)
  const ins = db.sqlite.prepare(
    'INSERT INTO sessions (id, title, model, provider, created_at, updated_at, owner_id, org_id) VALUES (?,?,?,?,?,?,?,?)',
  )
  ins.run('s-alice', 't', 'm', 'p', 1, 1, 'alice', 'org1')
  ins.run('s-orphan', 't', 'm', 'p', 1, 1, null, null)
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountPlaybookRoutes(app, {
    db,
    bus: new Bus(),
    requireAuth: true,
    resolveOwner: (t) => ({ 'tok-alice': 'alice', 'tok-bob': 'bob', 'tok-carol': 'carol' })[t],
    orgOfOwner: (o) => (o === 'carol' ? 'org1' : undefined),
  })
  const get = (id: string, tok?: string) =>
    app.request(`/missions/${id}/proof`, {
      headers: tok ? { authorization: `Bearer ${tok}` } : {},
    })
  return { get }
}

describe('GET /missions/:id/proof ownership (no optional deps wired)', () => {
  test('owner reads own session', async () => {
    const { get } = await setup()
    expect((await get('s-alice', 'tok-alice')).status).toBe(200)
  })
  test('other owner is refused', async () => {
    const { get } = await setup()
    expect((await get('s-alice', 'tok-bob')).status).toBe(404)
  })
  test('same-org member can read', async () => {
    const { get } = await setup()
    expect((await get('s-alice', 'tok-carol')).status).toBe(200)
  })
  test('ownerless session is refused under strict auth', async () => {
    const { get } = await setup()
    expect((await get('s-orphan', 'tok-alice')).status).toBe(404)
  })
  test('missing session and missing token are refused', async () => {
    const { get } = await setup()
    expect((await get('nope', 'tok-alice')).status).toBe(404)
    expect((await get('s-alice')).status).toBe(401)
  })
})
