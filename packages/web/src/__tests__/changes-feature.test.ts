import { afterEach, describe, expect, test } from 'bun:test'
import { createRoot } from 'solid-js'
import type { ChangeEntry } from '../api/client'
import { createChangesFeatureStore, filterChangesList } from '../features/changes'

function makeEntry(overrides: Partial<ChangeEntry> = {}): ChangeEntry {
  return {
    id: 'snap_1',
    type: 'update',
    path: '/repo/src/index.ts',
    diff: '--- a/repo/src/index.ts\n+++ b/repo/src/index.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
    agent: 'coder',
    tools: null,
    before: 'old\n',
    after: 'new\n',
    tests: null,
    verification: 'VERIFIED',
    snapshot: 'snap_1',
    rollback: 'available',
    approval: null,
    sessionId: 'sess_1',
    messageId: 'msg_1',
    createdAt: 1_700_000_000_000,
    ...overrides,
  }
}

describe('Changes feature store and filtering', () => {
  const realFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  test('filterChangesList filters by type, sessionId, and search query', () => {
    const entries: ChangeEntry[] = [
      makeEntry({ id: 'c1', type: 'create', path: '/repo/new.ts', agent: 'architect', sessionId: 's1' }),
      makeEntry({ id: 'u1', type: 'update', path: '/repo/app.ts', agent: 'coder', sessionId: 's2' }),
      makeEntry({ id: 'u2', type: 'update', path: '/repo/util.ts', agent: null, sessionId: 's1' }),
    ]

    expect(
      filterChangesList(entries, { filterType: 'create', searchQuery: '', sessionFilter: '' }).map((e) => e.id),
    ).toEqual(['c1'])

    expect(
      filterChangesList(entries, { filterType: 'all', searchQuery: 'coder', sessionFilter: '' }).map((e) => e.id),
    ).toEqual(['u1'])

    expect(
      filterChangesList(entries, { filterType: 'all', searchQuery: '', sessionFilter: 's1' }).map((e) => e.id),
    ).toEqual(['c1', 'u2'])
  })

  test('createChangesFeatureStore loads changes, preserves deep-linked selection, and reverts snapshots', async () => {
    let dataset: ChangeEntry[] = Array.from({ length: 7 }, (_, idx) =>
      makeEntry({
        id: `snap_${idx + 1}`,
        type: idx % 2 === 0 ? 'update' : 'create',
        path: `/repo/file_${idx + 1}.ts`,
        sessionId: idx < 3 ? 's_alpha' : 's_beta',
      }),
    )

    const calledUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      calledUrls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/changes/snap_7/revert') && init?.method === 'POST') {
        dataset = dataset.filter((item) => item.id !== 'snap_7')
        return new Response(
          JSON.stringify({
            ok: true,
            id: 'snap_7',
            sessionId: 's_beta',
            path: '/repo/file_7.ts',
            existedBefore: true,
            action: 'restored',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/changes')) {
        return new Response(JSON.stringify(dataset), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('Not found', { status: 404 })
    }) as unknown as typeof fetch

    await createRoot(async (dispose) => {
      const store = createChangesFeatureStore('snap_7')
      const loaded = await store.loadChanges(100)
      expect(loaded).toHaveLength(7)
      expect(store.operationalState()).toBe('live')
      expect(store.stats()).toEqual({ total: 7, creates: 3, updates: 4, filtered: 7 })
      // Deep-linked item snap_7 is surfaced inside initial 5 visible items
      expect(store.visibleChanges().some((c) => c.id === 'snap_7')).toBe(true)

      const res = await store.revertChangeById('snap_7')
      expect(res.ok).toBe(true)
      expect(res.action).toBe('restored')
      expect(store.changes()).toHaveLength(6)
      expect(store.changes().some((c) => c.id === 'snap_7')).toBe(false)
      expect(store.state().selectedChangeId).toBeNull()
      expect(calledUrls.some((u) => u.includes('POST') && u.includes('/changes/snap_7/revert'))).toBe(true)
      const listCalls = calledUrls.filter((u) => u.startsWith('GET ') && u.includes('/changes'))
      expect(listCalls.length).toBeGreaterThanOrEqual(2)
      dispose()
    })
  })
})
