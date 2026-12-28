// @ts-nocheck
import { afterEach, describe, expect, test } from 'bun:test'
import viteConfig from '../../vite.config'
import { ApiError, req } from '../api/client'

const originalFetch = globalThis.fetch
const originalWindow = globalThis.window

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.window = originalWindow
})

describe('Sandbox proxy & HTML fallback guard', () => {
  test('vite.config.ts proxies /sandbox for both dev and preview servers', () => {
    const devProxy = viteConfig.server?.proxy as Record<string, unknown> | undefined
    const previewProxy = viteConfig.preview?.proxy as Record<string, unknown> | undefined
    expect(devProxy?.['/sandbox']).toBeDefined()
    expect(previewProxy?.['/sandbox']).toBeDefined()
  })

  test('req() rejects text/html responses instead of returning {} to UI views', async () => {
    globalThis.window = {
      location: {
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
        protocol: 'http:',
        hostname: 'localhost',
        search: '',
      },
      localStorage: { getItem: () => null, removeItem: () => {} },
      dispatchEvent: () => true,
    } as unknown as Window & typeof globalThis

    globalThis.fetch = (async () =>
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })) as unknown as typeof fetch

    await expect(req('/sandbox/status')).rejects.toThrow(ApiError)
  })

  function installWindowStub() {
    globalThis.window = {
      location: {
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
        protocol: 'http:',
        hostname: 'localhost',
        search: '',
      },
      localStorage: { getItem: () => null, removeItem: () => {} },
      dispatchEvent: () => true,
    } as unknown as Window & typeof globalThis
  }

  test('req() does NOT retry non-idempotent POST/PATCH/DELETE on network TypeError without Idempotency-Key', async () => {
    installWindowStub()
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      let calls = 0
      globalThis.fetch = (async () => {
        calls += 1
        throw new TypeError('Failed to fetch')
      }) as unknown as typeof fetch

      await expect(req('/session', { method, body: '{}' })).rejects.toThrow(TypeError)
      expect(calls).toBe(1)
    }
  })

  test('req() retries GET and POST with explicit Idempotency-Key on network TypeError', async () => {
    installWindowStub()
    let getCalls = 0
    globalThis.fetch = (async () => {
      getCalls += 1
      if (getCalls === 1) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    expect(await req<{ ok: boolean }>('/health')).toEqual({ ok: true })
    expect(getCalls).toBe(2)

    let postCalls = 0
    globalThis.fetch = (async () => {
      postCalls += 1
      if (postCalls === 1) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({ id: 'sess-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    expect(
      await req<{ id: string }>('/session', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-123' },
        body: '{}',
      }),
    ).toEqual({ id: 'sess-1' })
    expect(postCalls).toBe(2)
  })
})
