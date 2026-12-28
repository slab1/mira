import { describe, expect, test } from 'bun:test'
import { createClient } from './client.js'

describe('createClient retry idempotency guard', () => {
  test('does NOT retry non-idempotent POST/PATCH/DELETE on TypeError without Idempotency-Key', async () => {
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch

    try {
      const client = createClient({
        baseUrl: 'http://127.0.0.1:4096',
        getToken: () => 'tok',
        maxRetries: 2,
      })
      for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
        calls = 0
        await expect(client.req('/session', { method, body: '{}' })).rejects.toThrow(
          'Failed to fetch',
        )
        expect(calls).toBe(1)
      }
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('retries GET and POST with Idempotency-Key on TypeError', async () => {
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      if (calls === 1) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    try {
      const client = createClient({
        baseUrl: 'http://127.0.0.1:4096',
        getToken: () => 'tok',
        maxRetries: 2,
      })

      calls = 0
      await expect(client.req('/health')).resolves.toEqual({ ok: true })
      expect(calls).toBe(2)

      calls = 0
      await expect(
        client.req('/session', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'idem-123' },
          body: '{}',
        }),
      ).resolves.toEqual({ ok: true })
      expect(calls).toBe(2)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
