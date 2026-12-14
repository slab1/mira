import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { api } from '../api/client'

describe('training opt-in client and menu', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  test('get and set call the approval endpoint with the right method and body', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body as string })
      return new Response(JSON.stringify({ ok: true, approved: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    await api.getTrainingApproval('s 1')
    await api.setTrainingApproval('s 1', true)

    expect(calls[0].url).toContain('/session/s%201/training-approval')
    expect(calls[0].method).toBe('GET')
    expect(calls[1].method).toBe('POST')
    expect(JSON.parse(calls[1].body!)).toEqual({ approved: true })
  })

  test('menu item is a labelled checkbox that is disabled until the state is loaded', () => {
    const src = readFileSync(new URL('../components/SessionList.tsx', import.meta.url), 'utf8')
    expect(src).toContain('role="menuitemcheckbox"')
    expect(src).toContain('disabled={training() === undefined || trainingBusy()}')
    expect(src).toContain('Allow use for model training')
  })
})
