import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { mountMiddleware } from './index'

function appWith(list: string[]) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountMiddleware(app, {
    CORS_ORIGIN_LIST: list,
    REQUIRED_TOKEN: '',
    API_KEY_OWNERS: new Map(),
    resolveOwner: () => undefined,
    bearerOf: () => '',
    getBunServer: () => null,
  })
  app.get('/ping', (c) => c.text('ok'))
  return app
}

async function acao(app: Hono<any>, origin: string) {
  const res = await app.request('/ping', { headers: { Origin: origin } })
  return res.headers.get('access-control-allow-origin')
}

describe('CORS: hosting-provider wildcards are dev-only', () => {
  test('prod allowlist ignores *.run.app / *.trycloudflare.com / *.github.dev', async () => {
    const app = appWith(['https://app.example.com'])
    expect(await acao(app, 'https://app.example.com')).toBe('https://app.example.com')
    for (const o of [
      'https://evil.run.app',
      'https://evil.trycloudflare.com',
      'https://evil.github.dev',
      'https://evil.app.github.dev',
    ]) {
      expect(await acao(app, o)).toBeFalsy()
    }
  })

  test('dev (empty list) denies tunnel hosts by default and allows only with MIRA_ALLOW_TUNNEL_ORIGINS=1', async () => {
    const prev = process.env.MIRA_ALLOW_TUNNEL_ORIGINS
    try {
      delete process.env.MIRA_ALLOW_TUNNEL_ORIGINS
      const defaultApp = appWith([])
      expect(await acao(defaultApp, 'https://x.trycloudflare.com')).toBeFalsy()

      process.env.MIRA_ALLOW_TUNNEL_ORIGINS = '1'
      const optInApp = appWith([])
      expect(await acao(optInApp, 'https://x.trycloudflare.com')).toBe('https://x.trycloudflare.com')
    } finally {
      if (prev === undefined) delete process.env.MIRA_ALLOW_TUNNEL_ORIGINS
      else process.env.MIRA_ALLOW_TUNNEL_ORIGINS = prev
    }
  })
})
