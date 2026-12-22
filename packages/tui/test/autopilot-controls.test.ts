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
})
