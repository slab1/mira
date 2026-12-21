import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { mountMiddleware } from './index.js'

function createTestApp() {
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountMiddleware(app, {
    CORS_ORIGIN_LIST: [],
    REQUIRED_TOKEN: '',
    API_KEY_OWNERS: new Map(),
    resolveOwner: () => undefined,
    bearerOf: () => '',
    getBunServer: () => null,
  })
  app.post('/voice/transcribe', (c) => c.json({ ok: true }))
  app.post('/echo', (c) => c.json({ ok: true }))
  return app
}

describe('middleware body-size limit alignment', () => {
  test('keeps default 5MB cap on standard POST routes', async () => {
    const app = createTestApp()
    const res = await app.request('/echo', {
      method: 'POST',
      headers: { 'content-length': String(6 * 1024 * 1024) },
      body: 'x',
    })
    expect(res.status).toBe(413)
  })

  test('allows up to 22MB on POST /voice/transcribe and rejects above 22MB', async () => {
    const app = createTestApp()
    const okRes = await app.request('/voice/transcribe', {
      method: 'POST',
      headers: { 'content-length': String(16 * 1024 * 1024) },
      body: 'ok',
    })
    expect(okRes.status).toBe(200)

    const tooBig = await app.request('/voice/transcribe', {
      method: 'POST',
      headers: { 'content-length': String(23 * 1024 * 1024) },
      body: 'x',
    })
    expect(tooBig.status).toBe(413)
  })
})
