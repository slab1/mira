import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { mountShadowRoutes } from './shadow.js'
import type { Role } from '../auth/roles.js'

const creds = {
  resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
  resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
  bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
}
const shadow = {
  health: () => ({}),
  get: () => undefined,
  list: () => [],
} as never
const mk = () => {
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountShadowRoutes(app, { shadow, ...creds })
  return app
}
const call = (app: ReturnType<typeof mk>, method: string, path: string, tok?: string) =>
  app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(tok ? { authorization: `Bearer ${tok}` } : {}),
    },
    body: method === 'GET' ? undefined : '{}',
  })

describe('shadow write routes need admin', () => {
  for (const p of ['/shadow/start', '/shadow/abc/compare']) {
    test(`POST ${p}: operator 403, admin passes gate, tokenless not gated`, async () => {
      const app = mk()
      expect((await call(app, 'POST', p, 'op')).status).toBe(403)
      expect((await call(app, 'POST', p, 'adm')).status).not.toBe(403)
      expect((await call(app, 'POST', p)).status).not.toBe(403)
    })
  }
  test('GET /shadow/health stays open to operators', async () => {
    expect((await call(mk(), 'GET', '/shadow/health', 'op')).status).not.toBe(403)
  })
})
