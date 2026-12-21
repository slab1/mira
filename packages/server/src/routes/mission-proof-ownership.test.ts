import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { ensurePlaybookTables } from '../playbooks/store.js'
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

describe('other session-evidence routes under strict auth', () => {
  async function app2() {
    const db = createDatabase(':memory:')
    await migrate(db)
    const ins = db.sqlite.prepare(
      'INSERT INTO sessions (id, title, model, provider, created_at, updated_at, owner_id) VALUES (?,?,?,?,?,?,?)',
    )
    ins.run('s-alice', 't', 'm', 'p', 1, 1, 'alice')
    ins.run('s-bob', 't', 'm', 'p', 1, 1, 'bob')
    ensurePlaybookTables(db)
    const b = db.sqlite.prepare(
      `INSERT INTO mission_proof_bundles (id, session_id, playbook_id, playbook_version, playbook_hash, tool_compliance_json, checks_json, verdict, unresolved_risks_json, telemetry_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    b.run('b1', 's-alice', 'pb', '1.0.0', 'h', '{}', '{}', 'FAILED_VERIFICATION', '[]', '{}', 1)
    b.run('b2', 's-bob', 'pb', '1.0.0', 'h', '{}', '{}', 'FAILED_VERIFICATION', '[]', '{}', 2)
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountPlaybookRoutes(app, {
      db,
      bus: new Bus(),
      requireAuth: true,
      resolveOwner: (t) => ({ 'tok-alice': 'alice', 'tok-bob': 'bob' })[t],
      resolveRole: () => 'operator',
    })
    return app
  }
  const h = (t: string) => ({ authorization: `Bearer ${t}` })

  test('execution history only lists the caller-visible sessions', async () => {
    const app = await app2()
    const r = await app.request('/playbooks/history/executions', { headers: h('tok-alice') })
    const j = (await r.json()) as { history: Array<{ sessionID: string }> }
    expect(j.history.every((x) => x.sessionID === 's-alice')).toBe(true)
  })
  test('synthesize refuses another owner session and cross-session aggregation by non-admins', async () => {
    const app = await app2()
    const post = (body: object) =>
      app.request('/playbooks/pb/proposals/synthesize', {
        method: 'POST',
        headers: { ...h('tok-alice'), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ sessionID: 's-bob' })).status).toBe(404)
    expect((await post({})).status).toBe(404)
  })
})
