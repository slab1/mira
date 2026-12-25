import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { mountHealthRoutes } from './health.js'
import { mountConfigRoutes } from './config.js'
import { mountMiddleware } from '../middleware/index.js'
import { createOriginPolicy } from '../bootstrap/origin-policy.js'
import { getConfig } from '../config/index.js'
import type { MiraConfig } from '../types/index.js'
import type { Bus } from '../bus/index.js'

const ENV_KEYS = [
  'NODE_ENV',
  'MIRA_DEV_MODE',
  'MIRA_STRICT_AUTH',
  'HOST',
  'MIRA_TRUST_PROXY',
  'MIRA_ALLOW_TUNNEL_ORIGINS',
] as const
let savedEnv: Record<string, string | undefined> = {}

function makeHealthApp(
  requiredToken = 'secret-admin-token',
  corsList: string[] = [],
  peerIp: string | null = '127.0.0.1',
) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  const config = getConfig() as MiraConfig
  const API_KEY_OWNERS = new Map<string, string>()
  const getBunServer = () =>
    peerIp === null
      ? null
      : ({
          requestIP: () => ({ address: peerIp }),
        } as unknown as ReturnType<typeof Bun.serve>)

  const { metrics } = mountMiddleware(app, {
    CORS_ORIGIN_LIST: corsList,
    REQUIRED_TOKEN: requiredToken,
    API_KEY_OWNERS,
    resolveOwner: (t) => (t === requiredToken ? 'default' : undefined),
    bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : ''),
    getBunServer,
  })

  mountHealthRoutes(app, {
    GIT_SHA: 'test-sha',
    STARTED_AT: new Date().toISOString(),
    tools: { count: () => 0 },
    mcp: { count: () => 0 },
    config,
    bus: { recent: () => [] } as unknown as Bus,
    learning: { scheduler: { status: () => ({ ok: true }) } },
    gateway: {
      stats: (() => ({
        requests: 0,
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUSD: 0,
        byModel: {},
        avgLatencyMs: 0,
        latencyMs: { avg: 0, p50: 0, p95: 0, p99: 0 },
      })) as unknown as Parameters<typeof mountHealthRoutes>[1]['gateway']['stats'],
    },
    metrics,
    TERMINAL_ENABLED: false,
    TERMINAL_SANDBOX: true,
    REQUIRED_TOKEN: requiredToken,
    API_KEY_OWNERS,
    CORS_ORIGIN_LIST: corsList,
    getBunServer,
  })

  mountConfigRoutes(app)
  return app
}

describe('Security hardening — token endpoints, security headers, origin policy, and route cwd', () => {
  beforeEach(() => {
    savedEnv = {}
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    delete process.env.MIRA_DEV_MODE
    delete process.env.MIRA_STRICT_AUTH
    delete process.env.HOST
    delete process.env.MIRA_TRUST_PROXY
    delete process.env.MIRA_ALLOW_TUNNEL_ORIGINS
    process.env.NODE_ENV = 'test'
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  test('blocks /auth/token and /__mira/token in production mode', async () => {
    process.env.NODE_ENV = 'production'
    const app = makeHealthApp()
    const r1 = await app.request('/auth/token')
    const r2 = await app.request('/__mira/token')
    expect(r1.status).toBe(401)
    expect(r2.status).toBe(401)

    // Even with MIRA_TOKEN unset in middleware, handler rejects production mode with 403
    const appNoGate = makeHealthApp('')
    const r3 = await appNoGate.request('/auth/token')
    expect(r3.status).toBe(403)
  })

  test('blocks /auth/token when bound to 0.0.0.0 or accessed via non-loopback/forwarded headers', async () => {
    process.env.NODE_ENV = 'development'
    const app = makeHealthApp()

    const forwarded = await app.request('/auth/token', {
      headers: { 'x-forwarded-for': '203.0.113.5' },
    })
    expect(forwarded.status).toBe(403)

    const remoteHost = await app.request('/auth/token', {
      headers: { host: 'mira.example.com' },
    })
    expect(remoteHost.status).toBe(403)

    process.env.HOST = '0.0.0.0'
    const wildcardBind = await app.request('/auth/token', {
      headers: { host: '127.0.0.1:4190' },
    })
    expect(wildcardBind.status).toBe(403)
  })

  test('allows /auth/token on local dev loopback with Cache-Control: no-store', async () => {
    process.env.NODE_ENV = 'development'
    process.env.HOST = '127.0.0.1'
    const app = makeHealthApp('dev-local-tok')
    const res = await app.request('/auth/token', {
      headers: { host: '127.0.0.1:4190' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const data = (await res.json()) as { ok: boolean; token: string }
    expect(data.token).toBe('dev-local-tok')
  })

  test('GET /providers and /providers/:id/models reject traversal ?cwd= paths', async () => {
    process.env.NODE_ENV = 'development'
    const app = makeHealthApp('tok')
    const r1 = await app.request('/providers?cwd=../../etc', {
      headers: { Authorization: 'Bearer tok' },
    })
    expect(r1.status).toBe(400)

    const r2 = await app.request('/providers/google/models?cwd=../../etc', {
      headers: { Authorization: 'Bearer tok' },
    })
    expect(r2.status).toBe(400)
  })

  test('origin policy requires exact host:port on same-host check and rejects CR/LF in vscode origins', () => {
    const { isOriginAllowed } = createOriginPolicy(['https://app.example.com'])
    expect(isOriginAllowed('https://mira.internal:9999', 'mira.internal:8443')).toBe(false)
    expect(isOriginAllowed('vscode-webview://abc\r\nX-Injected: 1')).toBe(false)
  })

  test('control-plane protects workspace, permission, and core routes and evolution validator flags added hazards', async () => {
    const { isProtectedControlPlanePath } = await import('../evolution/control-plane.js')
    const { SecurityValidator } = await import('../evolution/security.js')
    const { mountAdminRoutes } = await import('./admin.js')
    const { createDatabase, migrate } = await import('../storage/db.js')

    expect(isProtectedControlPlanePath('packages/server/src/workspace/isolation-policy.ts')).toBe(
      true,
    )
    expect(isProtectedControlPlanePath('packages/server/src/permission/index.ts')).toBe(true)
    expect(isProtectedControlPlanePath('packages/server/src/routes/health.ts')).toBe(true)

    const validator = new SecurityValidator()
    const res = validator.validate(
      '+++ b/src/foo.ts\n+el.innerHTML = body\n+const k = "ghp_123456789012345678901234567890123456"',
    )
    expect(res.passed).toBe(false)
    expect(res.findings.length).toBeGreaterThanOrEqual(2)

    // Open-mode admin blocks forwarded/proxied requests even on local dev
    process.env.NODE_ENV = 'development'
    process.env.HOST = '127.0.0.1'
    const db = createDatabase(':memory:')
    await migrate(db)
    const adminApp = new Hono<{ Variables: { requestId: string } }>()
    mountAdminRoutes(adminApp, {
      db,
      REQUIRED_TOKEN: '',
      NO_AUTH_MODE: false,
      API_KEY_OWNERS: new Map(),
      API_KEY_CREDENTIAL_ROLES: new Map(),
      API_KEY_EXPIRES_AT: new Map(),
      API_KEY_REVOKED_AT: new Map(),
      LEGACY_API_KEY_ROLES: new Map(),
      resolveOwner: () => undefined,
      resolveRole: () => 'operator',
      bearerOf: () => '',
      sessionOwnerCache: new Map(),
    })
    const proxiedRes = await adminApp.request('/admin/api-keys', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    expect(proxiedRes.status).toBe(401)
  })

  test('SEC-1: rejects spoofed Host, spoofed X-Forwarded-For, missing requestIP, and cross-site Origins on /auth/token', async () => {
    process.env.NODE_ENV = 'development'
    process.env.HOST = '127.0.0.1'

    // SEC1-01: remote TCP peer spoofing Host: localhost
    const remoteApp = makeHealthApp('secret-tok', [], '203.0.113.10')
    const r1 = await remoteApp.request('/auth/token', { headers: { host: 'localhost:3000' } })
    const r2 = await remoteApp.request('/__mira/token', { headers: { host: '127.0.0.1:3000' } })
    expect(r1.status).toBe(403)
    expect(r2.status).toBe(403)

    // SEC1-02: spoofed X-Forwarded-For: 127.0.0.1 from remote peer
    const r3 = await remoteApp.request('/auth/token', {
      headers: { host: 'localhost:3000', 'x-forwarded-for': '127.0.0.1' },
    })
    expect(r3.status).toBe(403)

    // SEC1-05: unavailable socket peer IP fails closed
    const noPeerApp = makeHealthApp('secret-tok', [], null)
    const r4 = await noPeerApp.request('/auth/token', { headers: { host: 'localhost:3000' } })
    expect(r4.status).toBe(403)

    // SEC1-06: cross-site Origin & Sec-Fetch-Site denied even from 127.0.0.1
    const localApp = makeHealthApp('secret-tok', [], '127.0.0.1')
    const r5 = await localApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        origin: 'https://evil.trycloudflare.com',
      },
    })
    expect(r5.status).toBe(403)
    expect(r5.headers.get('access-control-allow-origin')).toBeNull()

    const r6 = await localApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        'sec-fetch-site': 'cross-site',
      },
    })
    expect(r6.status).toBe(403)
  })

  test('SEC-1: handles IPv4/IPv6 loopback, trusted-proxy policy, and opt-in dev tunnel CORS', async () => {
    process.env.NODE_ENV = 'development'
    process.env.HOST = '127.0.0.1'

    // SEC1-04: IPv6 and IPv4-mapped IPv6 loopback accepted
    for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const app = makeHealthApp('loop-tok', [], addr)
      const res = await app.request('/auth/token', {
        headers: {
          host: addr === '::1' ? '[::1]:3000' : '127.0.0.1:3000',
          origin: 'http://localhost:5173',
          'sec-fetch-site': 'same-site',
        },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
    }

    // SEC1-03: trusted proxy still rejects remote client IP in X-Forwarded-For
    process.env.MIRA_TRUST_PROXY = '1'
    const proxyApp = makeHealthApp('loop-tok', [], '127.0.0.1')
    const remoteViaProxy = await proxyApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        'x-forwarded-for': '203.0.113.9, 127.0.0.1',
      },
    })
    expect(remoteViaProxy.status).toBe(403)

    // Left-most spoofed loopback followed by real remote proxy hop must fail closed
    const spoofedLeftMost = await proxyApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        'x-forwarded-for': '127.0.0.1, 203.0.113.9',
      },
    })
    expect(spoofedLeftMost.status).toBe(403)

    const withForwardedHeader = await proxyApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        forwarded: 'for=127.0.0.1;proto=http',
      },
    })
    expect(withForwardedHeader.status).toBe(403)

    const withRemoteRealIp = await proxyApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        'x-real-ip': '198.51.100.4',
      },
    })
    expect(withRemoteRealIp.status).toBe(403)

    const localViaProxy = await proxyApp.request('/auth/token', {
      headers: {
        host: '127.0.0.1:3000',
        'x-forwarded-for': '127.0.0.1',
      },
    })
    expect(localViaProxy.status).toBe(200)
    delete process.env.MIRA_TRUST_PROXY

    // SEC1-07: wildcard tunnel CORS denied by default, allowed only with MIRA_ALLOW_TUNNEL_ORIGINS=1
    const deniedPreflight = await proxyApp.request('/auth/token', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://attacker.trycloudflare.com',
        'access-control-request-method': 'GET',
      },
    })
    expect(deniedPreflight.headers.get('access-control-allow-origin')).toBeNull()

    process.env.MIRA_ALLOW_TUNNEL_ORIGINS = '1'
    const optedInCors = await proxyApp.request('/healthz', {
      headers: { origin: 'https://preview.run.app' },
    })
    expect(optedInCors.headers.get('access-control-allow-origin')).toBe('https://preview.run.app')
  })
})
