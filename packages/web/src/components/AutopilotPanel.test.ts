import { afterEach, describe, expect, test } from 'bun:test'
import { api } from '../api/client'
import {
  deriveCanaryGateState,
  filterWritableAgentWorkspaces,
  formatCanaryAttribution,
  formatCanaryDelta,
  formatCycleDuration,
  formatLeaseCountdown,
  formatProposalFallbackMarkdown,
} from './autopilotHelpers'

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

  test('formatting and canary gate helpers compute deltas, countdowns, durations, and fences cleanly', () => {
    const now = 1_000_000
    expect(formatLeaseCountdown(now - 1, now)).toBe('Expired')
    expect(formatLeaseCountdown(now + 90_000, now)).toBe('1m left')
    expect(formatLeaseCountdown(now + 7_200_000, now)).toBe('2h 0m left')
    expect(formatCycleDuration(450)).toBe('450ms')
    expect(formatCycleDuration(12_500)).toBe('12.5s')
    expect(formatCycleDuration(125_000)).toBe('2m 05s')

    const delta = formatCanaryDelta(
      {
        success: 0.9,
        errors: 1,
        regression: 0.01,
        latency: 100,
        cost: 0.1,
        timestamp: now,
      },
      {
        success: 0.95,
        errors: 0,
        regression: 0.01,
        latency: 80,
        cost: 0.1,
        timestamp: now + 1000,
      },
    )
    expect(delta.successPp).toBe('+5.0pp')
    expect(delta.latencyPct).toBe('-20%')
    expect(delta.errorDelta).toBe('-1')
    expect(
      formatCanaryAttribution({
        routed: { canary: 4, default: 96, sharePct: 4 },
        recorded: { canary: 3, default: 12 },
        totalSamples: 15,
      }),
    ).toBe('samples canary:3/default:12')

    const gate = deriveCanaryGateState({
      canaryId: 'c1',
      candidateId: 'agent',
      candidateVersion: '0.2.0',
      parentVersion: '0.1.0',
      traffic: 5,
      durationMs: 60000,
      startedAt: now,
      expiresAt: now + 60000,
      status: 'rolledback',
      lane: 'canary',
      health: 'failed',
      evaluation: {
        decision: 'rollback',
        reason: 'auto-rollback triggered',
      },
    })
    expect(gate.autoRollbackTriggered).toBe(true)
    expect(gate.label).toBe('AUTO-ROLLED BACK')

    const md = formatProposalFallbackMarkdown({
      painPointId: 'pp1',
      targetFile: 'src/a.ts',
      expectedHash: 'abc',
      reason: 'fix',
      change: '```nested\n+ a\n```',
    })
    expect(md).toContain('````diff')
  })

  test('web api client covers autopilot scheduler, workspaces, leases, engines, and canary endpoints', async () => {
    const calls: Array<{ url: string; method: string; body: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = String(init?.body ?? '')
      calls.push({ url, method, body })

      if (url.endsWith('/learning/status')) {
        return Response.json({
          status: 'idle',
          paused: false,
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
          return Response.json({
            ok: true,
            workspaceId: null,
            baseBranch: null,
            valid: true,
            workspace: null,
          })
        }
        return Response.json({
          ok: true,
          workspaceId: 'ws-rw',
          baseBranch: 'release/v1',
          valid: true,
          workspace: null,
        })
      }
      if (url.includes('/learning/cycles')) {
        return Response.json({
          ok: true,
          cycles: [{ id: 'cyc1', kind: 'patching', status: 'ok', startedAt: 1, finishedAt: 2 }],
        })
      }
      if (url.endsWith('/engines/health')) {
        return Response.json({ ok: true, count: 1, health: {} })
      }
      if (url.endsWith('/engines/agent/benchmark')) {
        return Response.json({
          ok: true,
          id: 'agent',
          benchmark: { id: 'agent', version: '0.1.0', latencyMs: 5, successRate: 1, costDelta: 0 },
        })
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

    await api.triggerLearning('patching')
    await api.pauseLearning()
    await api.resumeLearning()
    const cycles = await api.listAutopilotCycles(10)
    expect(cycles).toHaveLength(1)
    await api.denyPatch('p1', { source: 'generation', reason: 'stale' })
    await api.allocateAgentWorkspace({ repositoryPath: '/tmp/repo' })
    await api.createMiraDevWorkspace({ branch: 'mira/dev-test', optIn: true })
    await api.renewWorkspaceLease('ws-1', 60_000)
    await api.renewL5Lease('ws-l5', 60_000)
    await api.getEnginesHealth()
    await api.benchmarkEngine('agent')
    await api.startCanary({ candidateId: 'agent', traffic: 5, duration: 60_000 })
    await api.promoteCanary('can-1')
    await api.rollbackCanary('can-1')

    expect(calls.some((c) => c.url.endsWith('/autopilot/workspace') && c.method === 'DELETE')).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/learning/trigger') && c.method === 'POST')).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/learning/pause') && c.method === 'POST')).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/learning/resume') && c.method === 'POST')).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/workspaces/mira-dev/ws-l5/renew'))).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/workspaces/agents/ws-1/renew'))).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/canary/start'))).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/canary/can-1/promote'))).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/canary/can-1/rollback'))).toBe(true)
  })
})

