import { afterEach, describe, expect, test } from 'bun:test'
import { api } from '../api/client'
import { filterWritableAgentWorkspaces } from './autopilotHelpers'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Web AutopilotPanel workspace controls & API client', () => {
  test('filterWritableAgentWorkspaces excludes readonly, L0, closed, and expired workspaces', () => {
    const filtered = filterWritableAgentWorkspaces([
      {
        workspaceId: 'ws-rw',
        projectId: 'p1',
        branch: 'main',
        isolationMode: 'worktree',
        rolePolicy: 'writable',
        autonomyLevel: 'L2',
        status: 'active',
      },
      {
        workspaceId: 'ws-ro',
        projectId: 'p1',
        branch: 'main',
        isolationMode: 'shared-readonly',
        rolePolicy: 'readonly',
        autonomyLevel: 'L0',
        status: 'active',
      },
      {
        workspaceId: 'ws-exp',
        projectId: 'p1',
        branch: 'main',
        isolationMode: 'worktree',
        rolePolicy: 'writable',
        autonomyLevel: 'L2',
        status: 'active',
        expiresAt: 1_000,
      },
      {
        workspaceId: 'ws-closed',
        projectId: 'p1',
        branch: 'main',
        isolationMode: 'worktree',
        rolePolicy: 'writable',
        autonomyLevel: 'L2',
        status: 'closed',
      },
    ])

    expect(filtered.map((w) => w.workspaceId)).toEqual(['ws-rw'])
  })

  test('web api client reads and updates /autopilot/workspace with baseBranch', async () => {
    const calls: Array<{ url: string; method: string; body: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = String(init?.body ?? '')
      calls.push({ url, method, body })

      if (url.endsWith('/learning/status')) {
        return Response.json({
          status: 'idle',
          assignedWorkspaceId: 'ws-rw',
          assignedWorkspaceValid: false,
          assignedWorkspaceReason: 'expired',
          assignedWorkspaceBaseBranch: 'release/v1',
        })
      }
      if (url.endsWith('/autopilot/workspace')) {
        if (method === 'POST') {
          const parsed = JSON.parse(body || '{}') as { workspaceId: string; baseBranch?: string }
          return Response.json({
            ok: true,
            workspaceId: parsed.workspaceId,
            baseBranch: parsed.baseBranch ?? null,
            valid: true,
            workspace: {
              workspaceId: parsed.workspaceId,
              projectId: 'p1',
              branch: 'main',
              isolationMode: 'worktree',
              rolePolicy: 'writable',
              autonomyLevel: 'L2',
              status: 'active',
            },
          })
        }
        if (method === 'DELETE') {
          return Response.json({ ok: true, workspaceId: null, baseBranch: null, valid: true, workspace: null })
        }
        return Response.json({ ok: true, workspaceId: 'ws-rw', baseBranch: 'release/v1', valid: true, workspace: null })
      }
      if (url.endsWith('/workspaces/agents')) {
        return Response.json({ workspaces: [] })
      }
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    const st = await api.getLearningSchedulerStatus()
    expect(st.assignedWorkspaceId).toBe('ws-rw')
    expect(st.assignedWorkspaceValid).toBe(false)
    expect(st.assignedWorkspaceBaseBranch).toBe('release/v1')

    const assigned = await api.assignAutopilotWorkspace('ws-rw', { baseBranch: 'release/v1' })
    expect(assigned.workspaceId).toBe('ws-rw')
    expect(assigned.baseBranch).toBe('release/v1')

    const cleared = await api.assignAutopilotWorkspace(null)
    expect(cleared.workspaceId).toBeNull()
    expect(calls.some((c) => c.url.endsWith('/autopilot/workspace') && c.method === 'DELETE')).toBe(
      true,
    )
  })
})
