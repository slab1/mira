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
})
