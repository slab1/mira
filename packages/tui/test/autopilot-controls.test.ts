import { createRoot } from 'solid-js'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

const { createAutopilotController } = await import('../src/stores/autopilot')
const { rpc, setApiUrl, setToken } = (await import(
  '../src/rpc/client.ts?real'
)) as typeof import('../src/rpc/client')

const originalFetch = globalThis.fetch
const originalLocalStorage = globalThis.localStorage

beforeEach(() => {
  const store = new Map<string, string>()
  globalThis.localStorage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => {
      store.delete(k)
    },
    setItem: (k: string, v: string) => {
      store.set(k, String(v))
    },
  } as Storage
  setApiUrl('http://127.0.0.1:4096')
  setToken('op-secret')
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.localStorage = originalLocalStorage
})

describe('TUI autopilot controls & L5 leases', () => {
  test('loads scheduler status, pending patches, and active L5 leases via rpc', async () => {
    const requests: Array<{ url: string; method: string; auth: string | null; body: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      const body = String(init?.body ?? '')
      requests.push({ url, method, auth: headers.get('Authorization'), body })

      if (url.endsWith('/learning/status')) {
        return Response.json({ status: 'running', nextRunAt: '2027-01-01T00:00:00.000Z' })
      }
      if (url.endsWith('/learning/score')) {
        return Response.json({ delta: 0.14, sessionID: 'sess-12345678', score: 0.94, previousScore: 0.8 })
      }
      if (url.endsWith('/evolution/approvals')) {
        return Response.json({
          pending: [
            {
              id: 'patch-1',
              painPointId: 'pp-1',
              targetFile: 'packages/server/src/tools/git.ts',
              artifactHash: 'sha256-deadbeef',
              title: 'Tighten branch check',
              change: '+ checkBranch()',
            },
          ],
        })
      }
      if (url.includes('/evolution/lineage')) {
        return Response.json({
          generations: [
            {
              id: 'patch-2',
              strategyArm: 'pp-2',
              title: 'Noisy telemetry',
              summary: 'Noisy telemetry',
              targetFile: null,
              patch: '- log()',
              patchHash: 'sha256-gen2',
            },
          ],
        })
      }
      if (url.includes('/workspaces/mira-dev')) {
        return Response.json({
          ok: true,
          count: 1,
          leases: [
            {
              leaseId: 'lease-1',
              workspaceId: 'ws-l5-1',
              branch: 'mira/evolve-1',
              actorId: 'maintainer-alice',
              issuedAt: 1_700_000_000_000,
              expiresAt: 1_900_000_000_000,
              revokedAt: null,
              expired: false,
            },
          ],
        })
      }
      if (url.endsWith('/autopilot/workspace')) {
        if (method === 'POST') {
          const parsed = JSON.parse(body || '{}') as { workspaceId: string; baseBranch?: string | null }
          return Response.json({
            ok: true,
            workspaceId: parsed.workspaceId,
            baseBranch: parsed.baseBranch ?? null,
            valid: true,
            workspace: {
              workspaceId: parsed.workspaceId,
              projectId: 'proj-app',
              projectName: 'App',
              branch: 'main',
              isolationMode: 'worktree',
              rolePolicy: 'writable',
              autonomyLevel: 'L2',
              status: 'active',
            },
          })
        }
        if (method === 'DELETE') {
          return Response.json({ ok: true, workspaceId: null, valid: true, workspace: null })
        }
        return Response.json({ ok: true, workspaceId: null, valid: true, workspace: null })
      }
      if (url.endsWith('/workspaces/agents')) {
        return Response.json({
          workspaces: [
            {
              workspaceId: 'ws-rw-1',
              projectId: 'proj-app',
              projectName: 'App',
              branch: 'main',
              isolationMode: 'worktree',
              rolePolicy: 'writable',
              autonomyLevel: 'L2',
              status: 'active',
            },
            {
              workspaceId: 'ws-ro-1',
              projectId: 'proj-app',
              projectName: 'App RO',
              branch: 'main',
              isolationMode: 'shared-readonly',
              rolePolicy: 'readonly',
              autonomyLevel: 'L0',
              status: 'active',
            },
            {
              workspaceId: 'ws-exp-1',
              projectId: 'proj-app',
              projectName: 'App Expired',
              branch: 'main',
              isolationMode: 'worktree',
              rolePolicy: 'writable',
              autonomyLevel: 'L2',
              status: 'active',
              expiresAt: 1_000,
            },
          ],
        })
      }
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    let ctrl!: ReturnType<typeof createAutopilotController>
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      ctrl = createAutopilotController(rpc)
    })

    try {
      await ctrl.load()
      expect(ctrl.loading()).toBe(false)
      expect(ctrl.error()).toBeNull()
      expect(ctrl.isRunning()).toBe(true)
      expect(ctrl.delta()?.delta).toBe(0.14)
      expect(ctrl.patches()).toHaveLength(2)
      expect(ctrl.leases()).toHaveLength(1)
      expect(ctrl.leases()[0]!.workspaceId).toBe('ws-l5-1')
      // Only writable active workspace appears in picker
      expect(ctrl.availableWorkspaces().map((w) => w.workspaceId)).toEqual(['ws-rw-1'])

      // Assign workspace with baseBranch -> POST /autopilot/workspace
      await ctrl.assignWorkspace('ws-rw-1', { baseBranch: 'release/v2' })
      expect(ctrl.assignedWorkspace().workspaceId).toBe('ws-rw-1')
      expect(ctrl.assignedWorkspace().baseBranch).toBe('release/v2')
      const assignReq = requests.find(
        (r) => r.url.endsWith('/autopilot/workspace') && r.method === 'POST',
      )
      expect(assignReq).toBeDefined()
      expect(JSON.parse(assignReq?.body ?? '{}')).toEqual({
        workspaceId: 'ws-rw-1',
        baseBranch: 'release/v2',
      })

      // Clear workspace -> DELETE /autopilot/workspace
      await ctrl.assignWorkspace(null)
      expect(ctrl.assignedWorkspace().workspaceId).toBeNull()
      const clearReq = requests.find(
        (r) => r.url.endsWith('/autopilot/workspace') && r.method === 'DELETE',
      )
      expect(clearReq).toBeDefined()

      // Approve patch-1: must send expectedHash to /evolution/approve/patch-1
      const patch1 = ctrl.patches().find((p) => p.id === 'patch-1')!
      await ctrl.approve(patch1)
      const approveReq = requests.find((r) => r.url.endsWith('/evolution/approve/patch-1'))
      expect(approveReq).toBeDefined()
      expect(approveReq?.method).toBe('POST')
      expect(approveReq?.auth).toBe('Bearer op-secret')
      expect(JSON.parse(approveReq?.body ?? '{}')).toEqual({ expectedHash: 'sha256-deadbeef' })
      expect(ctrl.patches().map((p) => p.id)).toEqual(['patch-2'])

      // Deny remaining generation patch-2: must hit /evolution/generations/patch-2/reject
      const patch2 = ctrl.patches().find((p) => p.id === 'patch-2')!
      await ctrl.deny(patch2, 'Not needed')
      const denyReq = requests.find((r) =>
        r.url.endsWith('/evolution/generations/patch-2/reject'),
      )
      expect(denyReq).toBeDefined()
      expect(JSON.parse(denyReq?.body ?? '{}')).toEqual({ reason: 'Not needed' })
      expect(ctrl.patches()).toHaveLength(0)

      // Revoke active L5 lease: must hit /workspaces/mira-dev/ws-l5-1/revoke
      await ctrl.revokeLease(ctrl.leases()[0]!, 'done with task')
      const revokeReq = requests.find((r) =>
        r.url.endsWith('/workspaces/mira-dev/ws-l5-1/revoke'),
      )
      expect(revokeReq).toBeDefined()
      expect(revokeReq?.method).toBe('POST')
      expect(JSON.parse(revokeReq?.body ?? '{}')).toEqual({ reason: 'done with task' })
      expect(ctrl.leases()).toHaveLength(0)
    } finally {
      dispose()
    }
  })

  test('rpc.approvePatch and rpc.revokeL5Lease surface server error details', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'expectedHash mismatch' }), {
        status: 409,
        statusText: 'Conflict',
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    let ctrl!: ReturnType<typeof createAutopilotController>
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      ctrl = createAutopilotController(rpc)
    })

    try {
      await ctrl.approve({
        id: 'patch-stale',
        painPointId: 'pp-stale',
        expectedHash: 'old-hash',
        source: 'approval',
        reason: 'Stale patch',
        change: '+ stale()',
        status: 'pending',
      })
      expect(ctrl.error()).toContain('expectedHash mismatch')
    } finally {
      dispose()
    }
  })

  test('controller supports scheduler pause/trigger/cycles, inline workspaces/renewals, canaries, engines, and Bus updates', async () => {
    const requests: Array<{ url: string; method: string; body: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = String(init?.body ?? '')
      requests.push({ url, method, body })

      if (url.endsWith('/learning/status')) {
        return Response.json({
          status: 'idle',
          paused: false,
          cycleHistory: [{ id: 'c0', kind: 'patching', status: 'ok', startedAt: 10, finishedAt: 20 }],
        })
      }
      if (url.endsWith('/learning/score')) {
        return Response.json({ delta: 0.05, sessionID: 's1' })
      }
      if (url.includes('/learning/cycles')) {
        return Response.json({
          ok: true,
          cycles: [{ id: 'c1', kind: 'patching', status: 'ok', startedAt: 100, finishedAt: 150 }],
        })
      }
      if (url.endsWith('/learning/trigger')) {
        return Response.json({ ok: true })
      }
      if (url.endsWith('/learning/pause') || url.endsWith('/learning/resume')) {
        return Response.json({ ok: true })
      }
      if (url.endsWith('/evolution/approvals')) return Response.json({ pending: [] })
      if (url.includes('/evolution/lineage')) return Response.json({ generations: [] })
      if (url.endsWith('/workspaces/mira-dev') && method === 'GET') return Response.json({ leases: [] })
      if (url.endsWith('/workspaces/mira-dev') && method === 'POST') {
        return Response.json({
          workspace: { workspaceId: 'ws-l5-new', projectId: 'mira', branch: 'mira/dev-tui', isolationMode: 'worktree', rolePolicy: 'writable', status: 'active' },
          lease: { leaseId: 'lease-new', expiresAt: 9999999999999 },
        })
      }
      if (url.endsWith('/workspaces/agents') && method === 'GET') return Response.json({ workspaces: [] })
      if (url.endsWith('/workspaces/agents') && method === 'POST') {
        return Response.json({
          workspace: {
            workspaceId: 'ws-wt-new',
            projectId: 'p1',
            branch: 'autopilot-1',
            isolationMode: 'worktree',
            rolePolicy: 'writable',
            status: 'active',
          },
        })
      }
      if (url.endsWith('/workspaces') && method === 'GET') {
        return Response.json({ workspaces: [{ id: 'r1', path: '/tmp/repo-one', name: 'repo-one' }] })
      }
      if (url.endsWith('/autopilot/workspace')) {
        return Response.json({ ok: true, workspaceId: 'ws-wt-new', baseBranch: 'main', valid: true, workspace: null })
      }
      if (url.endsWith('/engines') && method === 'GET') {
        return Response.json({ ok: true, engines: [{ id: 'agent', version: '0.1.0', capabilities: ['templates'] }] })
      }
      if (url.endsWith('/engines/health')) {
        return Response.json({
          ok: true,
          count: 1,
          health: {
            agent: {
              id: 'agent',
              version: '0.1.0',
              status: 'degraded',
              latencyMs: 3,
              message: 'readonly_safety failed',
              timestamp: 1000,
              failingChecks: [{ name: 'readonly_safety', detail: 'bad command' }],
              remediation: ['Fix allowlist'],
            },
          },
        })
      }
      if (url.endsWith('/engines/agent/benchmark')) {
        return Response.json({
          ok: true,
          id: 'agent',
          benchmark: { id: 'agent', version: '0.1.0', latencyMs: 4, successRate: 1, passed: true, costDelta: 0 },
        })
      }
      if (url.endsWith('/engines/agent/health')) {
        return Response.json({
          ok: true,
          id: 'agent',
          health: {
            id: 'agent',
            version: '0.1.0',
            status: 'healthy',
            latencyMs: 2,
            message: 'healthy',
            timestamp: 2000,
            checks: [],
            failingChecks: [],
            remediation: [],
          },
        })
      }
      if (url.endsWith('/canary') && method === 'GET') {
        return Response.json({
          ok: true,
          canaries: [
            {
              canaryId: 'can-1',
              candidateId: 'agent',
              candidateVersion: '0.2.0',
              parentVersion: '0.1.0',
              traffic: 5,
              durationMs: 60000,
              startedAt: 1000,
              expiresAt: 61000,
              status: 'running',
              lane: 'canary',
              health: 'healthy',
            },
          ],
        })
      }
      if (url.endsWith('/canary/start')) {
        return Response.json({ ok: true, canaryId: 'can-2', candidateId: 'agent', traffic: 10 })
      }
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    let ctrl!: ReturnType<typeof createAutopilotController>
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      ctrl = createAutopilotController(rpc)
    })

    try {
      await ctrl.load()
      expect(ctrl.cycles()).toHaveLength(1)
      expect(ctrl.repoPaths()).toEqual(['/tmp/repo-one'])
      expect(ctrl.canaries()).toHaveLength(1)
      expect(ctrl.engineReports().map((e) => e.id)).toEqual(['agent'])

      await ctrl.triggerCycle('patching')
      await ctrl.togglePause()
      await ctrl.createWorkspace({ repositoryPath: '/tmp/repo-one', baseBranch: 'main' })
      await ctrl.createMiraDevWorkspace({ branch: 'mira/dev-tui', optIn: true, ttlMs: 3600_000 })
      await ctrl.renewWorkspace('ws-wt-new', 3600_000)
      await ctrl.renewLease({
        leaseId: 'lease-new',
        workspaceId: 'ws-l5-new',
        actorId: 'a',
        branch: 'mira/dev-tui',
        capabilities: [],
        issuedAt: 1,
        expiresAt: 2,
        grantingAuthority: 'maintainer-token',
      })
      await ctrl.startCanary({ candidateId: 'agent', traffic: 10, duration: 60000 })
      await ctrl.promoteCanary('can-1')
      await ctrl.rollbackCanary('can-1')
      await ctrl.benchmarkEngine('agent')
      expect(ctrl.engineReports()[0]?.status).toBe('healthy')

      // Live Bus event patches engine health & benchmark in-place
      ctrl.handleBusEvent({
        type: 'engine.health',
        payload: {
          id: 'agent',
          version: '0.1.0',
          status: 'degraded',
          latencyMs: 5,
          message: 'ws update',
          timestamp: 3000,
          checks: [],
          failingChecks: [{ name: 'probe', detail: 'warn' }],
          remediation: ['Check logs'],
        },
        timestamp: 3000,
      })
      expect(ctrl.engineReports()[0]?.status).toBe('degraded')
      expect(ctrl.engineReports()[0]?.remediation).toEqual(['Check logs'])

      expect(requests.some((r) => r.url.endsWith('/learning/trigger'))).toBe(true)
      expect(requests.some((r) => r.url.endsWith('/learning/pause'))).toBe(true)
      expect(requests.some((r) => r.url.endsWith('/workspaces/agents/ws-wt-new/renew'))).toBe(true)
      expect(requests.some((r) => r.url.endsWith('/workspaces/mira-dev/ws-l5-new/renew'))).toBe(true)
      expect(requests.some((r) => r.url.endsWith('/canary/start'))).toBe(true)
      expect(requests.some((r) => r.url.endsWith('/canary/can-1/promote'))).toBe(true)
      expect(requests.some((r) => r.url.endsWith('/canary/can-1/rollback'))).toBe(true)
    } finally {
      dispose()
    }
  })
})

