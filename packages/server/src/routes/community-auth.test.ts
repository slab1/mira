import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { mountCommunityRoutes } from './community.js'
import type { Role } from '../auth/roles.js'

const creds = {
  resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
  resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
  bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
}
const mk = () => {
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountCommunityRoutes(app, { ...creds })
  return app
}
const call = (app: ReturnType<typeof mk>, method: string, path: string, tok?: string) =>
  app.request(path, {
    method,
    headers: tok ? { authorization: `Bearer ${tok}` } : {},
  })

describe('community write routes need admin', () => {
  const writes: Array<[string, string]> = [
    ['POST', '/community/skills/x'],
    ['DELETE', '/community/skills/x'],
    ['POST', '/community/agents/x'],
    ['DELETE', '/community/agents/x'],
    ['POST', '/community/verticals/x'],
    ['DELETE', '/community/verticals/x'],
    ['POST', '/community/knowledge/x'],
    ['POST', '/community/publish'],
    ['DELETE', '/community/published/skill/x'],
  ]
  for (const [m, p] of writes) {
    test(`${m} ${p}: operator 403, admin passes gate`, async () => {
      const app = mk()
      expect((await call(app, m, p, 'op')).status).toBe(403)
      expect((await call(app, m, p, 'adm')).status).not.toBe(403)
    })
  }
  test('reads stay open to operators', async () => {
    const r = await call(mk(), 'GET', '/community/registry', 'op')
    expect(r.status).not.toBe(403)
  })
  test('no credential (dev mode) is not gated', async () => {
    const r = await call(mk(), 'POST', '/community/skills/x')
    expect(r.status).not.toBe(403)
  })
})
