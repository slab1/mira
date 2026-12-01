import { describe, test, expect, afterEach } from 'bun:test'
import { api } from '../api/client'
import { createSettingsStore } from '../stores/settings'

describe('Checkpoints API client & HelpOverlay Quick Actions', () => {
  const realFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  test('checkpoint client methods send expected endpoints, methods, and payloads', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url, method, body })

      if (url.endsWith('/checkpoints') && method === 'GET') {
        return new Response(JSON.stringify({ ok: true, checkpoints: [{ id: 'chk_1', label: 'Save 1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/checkpoints') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, checkpoint: { id: 'chk_2', label: 'Pivot' } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/checkpoints/chk_2?diff=1')) {
        return new Response(JSON.stringify({ ok: true, checkpoint: { id: 'chk_2' }, diffs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/checkpoints/chk_2/restore')) {
        return new Response(
          JSON.stringify({
            ok: true,
            checkpoint: { id: 'chk_2' },
            safetyCheckpoint: { id: 'chk_safe' },
            restoredFiles: ['src/app.ts'],
            removedFiles: [],
            messagesDeleted: 2,
            todosRestored: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/checkpoints/chk_2/branch')) {
        return new Response(JSON.stringify({ ok: true, id: 'sess_branch', copiedMessages: 3 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const list = await api.listCheckpoints('sess_1')
    expect(list).toHaveLength(1)
    expect(list[0]?.id).toBe('chk_1')

    const created = await api.createCheckpoint('sess_1', { label: 'Pivot', kind: 'manual' })
    expect(created.id).toBe('chk_2')

    const detail = await api.getCheckpoint('sess_1', 'chk_2', true)
    expect(detail.diffs).toEqual([])

    const restored = await api.restoreCheckpoint('sess_1', 'chk_2', {
      restoreFiles: true,
      restoreConversation: false,
      createSafetyCheckpoint: true,
    })
    expect(restored.restoredFiles).toEqual(['src/app.ts'])

    const branched = await api.branchFromCheckpoint('sess_1', 'chk_2', {
      hypothesisLabel: 'Try B',
    })
    expect(branched.id).toBe('sess_branch')

    await api.deleteCheckpoint('sess_1', 'chk_2')

    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET', 'POST', 'POST', 'DELETE'])
    expect(calls[1]?.body).toBe(JSON.stringify({ label: 'Pivot', kind: 'manual' }))
    expect(calls[3]?.body).toBe(
      JSON.stringify({ restoreFiles: true, restoreConversation: false, createSafetyCheckpoint: true }),
    )
    expect(calls[4]?.body).toBe(JSON.stringify({ hypothesisLabel: 'Try B' }))
  })

  test('settingsStore.allCommands merges synthetic quick actions with server commands without duplicates', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/commands')) {
        return new Response(
          JSON.stringify([
            { name: '/me', description: 'dup me', source: 'command' },
            { name: '/compact', description: 'Compact conversation', source: 'command' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/skills')) {
        return new Response(JSON.stringify([{ name: 'code-review', description: 'Review diff' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const store = createSettingsStore()
    await Promise.all([store.loadCommands(), store.loadSkills()])
    const names = store.allCommands().map((c) => c.name)
    expect(names).toContain('/me')
    expect(names).toContain('/connect')
    expect(names).toContain('/compact')
    expect(names).toContain('/code-review')
    expect(names.filter((n) => n === '/me')).toHaveLength(1)
  })

  test('settingsStore.loadSkills populates skillsDiagnostics and preserves backward compatibility when diagnostics 404s', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/skills')) {
        return new Response(
          JSON.stringify([{ name: 'agentic-security-review', description: 'OWASP ASI review' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/skills/diagnostics')) {
        return new Response(
          JSON.stringify({
            skills: [
              {
                name: 'agentic-security-review',
                description: 'OWASP ASI review',
                version: '1.0.0',
                trustTier: 'packaged-core',
                origin: 'builtin',
                sourceKind: 'packaged',
                contentHash: 'a'.repeat(64),
                triggers: ['asi01'],
                dependsOn: [],
                conflictsWith: [],
                scanPassed: true,
                findingsCount: 0,
              },
            ],
            quarantined: [{ name: 'bad-pack', reasons: ['ASI01 prompt injection'], findings: [] }],
            warnings: [
              {
                skillName: 'bad-pack',
                code: 'quarantined',
                asi: 'ASI01',
                severity: 'critical',
                message: 'Quarantined due to ASI01 finding',
              },
            ],
            loadedAt: 1700000000000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const store = createSettingsStore()
    await store.loadSkills('/tmp/ws')
    expect(store.state.skills).toEqual([
      { name: 'agentic-security-review', description: 'OWASP ASI review' },
    ])
    expect(store.state.skillsDiagnostics?.skills[0]?.trustTier).toBe('packaged-core')
    expect(store.state.skillsDiagnostics?.quarantined[0]?.name).toBe('bad-pack')
    expect(store.state.skillsDiagnostics?.warnings[0]?.asi).toBe('ASI01')

    // Degrades cleanly if an older server returns 404 on /skills/diagnostics
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/skills')) {
        return new Response(
          JSON.stringify([{ name: 'code-review', description: 'Review diff' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/skills/diagnostics')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch

    await store.loadSkills()
    expect(store.state.skills).toEqual([{ name: 'code-review', description: 'Review diff' }])
    expect(store.state.skillsDiagnostics).toBeNull()
  })
})
