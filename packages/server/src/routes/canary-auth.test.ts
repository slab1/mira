import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { mountCanaryRoutes } from './canary.js'
import type { CanaryManager } from '../canary/canary.js'
import type { Role } from '../auth/roles.js'

// A manager that knows no canaries: requests that pass the gate end in 404/400, never 403.
const manager = { get: () => undefined, list: () => [] } as unknown as CanaryManager

function build(withAuth: boolean) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountCanaryRoutes(app, {
    manager,
    ...(withAuth
      ? {
          resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
          resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
          bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
        }
      : {}),
  })
  const post = (path: string, tok?: string) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(tok ? { authorization: `Bearer ${tok}` } : {}),
      },
      body: '{}',
    })
  return { app, post }
}

describe('canary rollout controls require admin when credentials resolve', () => {
  test('operator is refused on start, promote and rollback', async () => {
    const { post } = build(true)
    for (const p of ['/canary/start', '/canary/c1/promote', '/canary/c1/rollback']) {
      expect((await post(p, 'op')).status).toBe(403)
    }
  })
  test('admin passes the gate', async () => {
    const { post } = build(true)
    expect((await post('/canary/c1/promote', 'adm')).status).toBe(404)
    expect((await post('/canary/c1/rollback', 'adm')).status).toBe(404)
    expect((await post('/canary/start', 'adm')).status).toBe(400)
  })
  test('reads stay open to operators', async () => {
    const { app } = build(true)
    const r = await app.request('/canary/health', { headers: { authorization: 'Bearer op' } })
    expect(r.status).not.toBe(403)
  })
  test('without credential deps (local dev) nothing changes', async () => {
    const { post } = build(false)
    expect((await post('/canary/c1/promote')).status).toBe(404)
  })
})
