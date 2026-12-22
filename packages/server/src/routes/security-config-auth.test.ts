import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { mountConfigRoutes } from './config.js'
import { mountMcpRoutes } from './mcp.js'
import { adminGate, securityKeysTouched } from '../auth/admin-gate.js'
import type { Role } from '../auth/roles.js'
import type { MCPManager } from '../mcp/index.js'
import type { InboundMcpDeps } from '../mcp/inbound.js'

const creds = {
  resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
  resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
  bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
}
const call = (
  app: Hono<{ Variables: { requestId: string } }>,
  method: string,
  path: string,
  tok?: string,
  body: object = {},
) =>
  app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(tok ? { authorization: `Bearer ${tok}` } : {}),
    },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  })

describe('securityKeysTouched', () => {
  test('flags only security-relevant top-level keys', () => {
    expect(securityKeysTouched({ theme: 'dark', model: 'x' })).toEqual([])
    expect(securityKeysTouched({ permission: {}, mcp: {}, model: 'x' })).toEqual([
      'permission',
      'mcp',
    ])
    expect(securityKeysTouched({ tools: { terminal: { enabled: true } } })).toEqual(['tools'])
    expect(securityKeysTouched(null)).toEqual([])
    expect(securityKeysTouched([])).toEqual([])
  })
})

describe('config routes: security-relevant writes need admin', () => {
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountConfigRoutes(app, { ...creds })

  test('operator is refused when the patch touches a security key (flat or wrapped)', async () => {
    expect(
      (await call(app, 'PATCH', '/config', 'op', { permission: { bash: 'allow' } })).status,
    ).toBe(403)
    expect(
      (await call(app, 'PATCH', '/config', 'op', { patch: { mcp: {} }, layer: 'local' })).status,
    ).toBe(403)
    expect((await call(app, 'PATCH', '/config', 'op', { provider: { x: {} } })).status).toBe(403)
  })
  test('operator cannot remove a provider; admin passes the gate', async () => {
    expect((await call(app, 'DELETE', '/providers/nope', 'op')).status).toBe(403)
    expect((await call(app, 'DELETE', '/provider/nope', 'op')).status).toBe(403)
    expect((await call(app, 'DELETE', '/providers/nope', 'adm')).status).toBe(404)
  })
})

describe('mcp routes: changing servers needs admin', () => {
  const mcp = {
    removeServer: async () => {
      throw new Error('unknown server')
    },
    listServers: () => [],
  } as unknown as MCPManager
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountMcpRoutes(app, mcp, creds as unknown as InboundMcpDeps)

  test('operator is refused on add, install, patch and delete', async () => {
    expect((await call(app, 'POST', '/mcp', 'op', { name: 'x', command: 'sh' })).status).toBe(403)
    expect((await call(app, 'POST', '/mcp/marketplace/foo', 'op')).status).toBe(403)
    expect((await call(app, 'PATCH', '/mcp/foo', 'op', {})).status).toBe(403)
    expect((await call(app, 'DELETE', '/mcp/foo', 'op')).status).toBe(403)
  })
  test('admin passes the gate; reads stay open', async () => {
    expect((await call(app, 'DELETE', '/mcp/foo', 'adm')).status).toBe(404)
    expect((await call(app, 'GET', '/mcp', 'op')).status).toBe(200)
  })
})

describe('adminGate without credential resolution', () => {
  test('stays out of the way (local dev)', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    app.get('/x', (c) => adminGate(c, undefined, 'x') ?? c.json({ ok: true }))
    expect((await app.request('/x')).status).toBe(200)
  })
})
