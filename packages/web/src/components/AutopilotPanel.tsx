import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { api, createSocket } from '../api/client'
import type {
  AutopilotCycleRecord,
  AutopilotWorkspaceState,
  AutopilotWorkspaceSummary,
  BusEvent,
  CanarySummary,
  EngineInfo,
  EvalDelta,
  L5LeaseSummary,
  Patch,
  SchedulerStatus,
} from '../api/client'
import {
  deriveCanaryGateState,
  filterWritableAgentWorkspaces,
  formatCanaryAttribution,
  formatCanaryDelta,
  formatCycleDuration,
  formatLeaseCountdown,
  formatProposalFallbackMarkdown,
} from './autopilotHelpers'

const TTL_OPTIONS = [
  { label: '1 hour', ms: 60 * 60 * 1000 },
  { label: '4 hours', ms: 4 * 60 * 60 * 1000 },
  { label: '12 hours', ms: 12 * 60 * 60 * 1000 },
  { label: '24 hours', ms: 24 * 60 * 60 * 1000 },
]

function canaryToneColor(tone: 'ok' | 'warn' | 'danger' | 'muted'): string {
  if (tone === 'ok') return 'var(--ok)'
  if (tone === 'warn') return 'var(--warn)'
  if (tone === 'danger') return 'var(--danger)'
  return 'var(--fg-subtle)'
}

export function AutopilotPanel() {
  const [status, setStatus] = createSignal<SchedulerStatus | null>(null)
  const [delta, setDelta] = createSignal<EvalDelta | null>(null)
  const [cycles, setCycles] = createSignal<AutopilotCycleRecord[]>([])
  const [patches, setPatches] = createSignal<Patch[]>([])
  const [leases, setLeases] = createSignal<L5LeaseSummary[]>([])
  const [canaries, setCanaries] = createSignal<CanarySummary[]>([])
  const [engines, setEngines] = createSignal<EngineInfo[]>([])
  const [assignedWs, setAssignedWs] = createSignal<AutopilotWorkspaceState>({
    workspaceId: null,
    baseBranch: null,
    valid: true,
    workspace: null,
  })
  const [workspaces, setWorkspaces] = createSignal<AutopilotWorkspaceSummary[]>([])
  const [repoPaths, setRepoPaths] = createSignal<string[]>([])
  const [selectedWsId, setSelectedWsId] = createSignal('')
  const [baseBranch, setBaseBranch] = createSignal('')

  // Busy & UI flags
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [notice, setNotice] = createSignal<string | null>(null)
  const [schedulerBusy, setSchedulerBusy] = createSignal<'trigger' | 'pause' | null>(null)
  const [savingWs, setSavingWs] = createSignal(false)
  const [renewingWs, setRenewingWs] = createSignal(false)
  const [approving, setApproving] = createSignal<string | null>(null)
  const [denying, setDenying] = createSignal<string | null>(null)
  const [denyTargetId, setDenyTargetId] = createSignal<string | null>(null)
  const [denyReason, setDenyReason] = createSignal('')
  const [expandedDiffId, setExpandedDiffId] = createSignal<string | null>(null)
  const [leaseBusyId, setLeaseBusyId] = createSignal<string | null>(null)
  const [canaryBusyId, setCanaryBusyId] = createSignal<string | null>(null)

  // Inline create workspace state
  const [createOpen, setCreateOpen] = createSignal(false)
  const [createMode, setCreateMode] = createSignal<'worktree' | 'l5'>('worktree')
  const [repoPathInput, setRepoPathInput] = createSignal('')
  const [l5BranchInput, setL5BranchInput] = createSignal('autopilot/self-improve')
  const [l5OptIn, setL5OptIn] = createSignal(false)
  const [createTtlMs, setCreateTtlMs] = createSignal(4 * 60 * 60 * 1000)
  const [creatingWs, setCreatingWs] = createSignal(false)

  // Inline start canary state
  const [canaryCandidateId, setCanaryCandidateId] = createSignal('planning')
  const [canaryTraffic, setCanaryTraffic] = createSignal('5')
  const [startingCanary, setStartingCanary] = createSignal(false)

  const load = async () => {
    setError(null)
    try {
      const [s, d, cList, p, aw, wlist, lList, canList, engList, rootWs] = await Promise.all([
        api.getLearningSchedulerStatus(),
        api.getLearningLastEvalDelta().catch(() => ({ delta: 0, sessionID: '' }) as EvalDelta),
        api.listAutopilotCycles(12).catch(() => [] as AutopilotCycleRecord[]),
        api.listPendingPatches().catch(() => [] as Patch[]),
        api
          .getAutopilotWorkspace()
          .catch(() => ({ workspaceId: null, baseBranch: null, valid: true, workspace: null })),
        api.listAgentWorkspaces().catch(() => [] as AutopilotWorkspaceSummary[]),
        api.listL5Leases(false).catch(() => [] as L5LeaseSummary[]),
        api.listCanaries().catch(() => [] as CanarySummary[]),
        api.listEngines().catch(() => [] as EngineInfo[]),
        api.listWorkspaces().catch(() => [] as Array<{ path?: string }>),
      ])
      setStatus(s)
      setDelta(d)
      setCycles(cList.length > 0 ? cList : (s.cycleHistory ?? []))
      setPatches(p)
      setAssignedWs(aw)
      setSelectedWsId(aw.workspaceId ?? '')
      setBaseBranch(aw.baseBranch ?? '')
      setWorkspaces(filterWritableAgentWorkspaces(wlist))
      setLeases(lList)
      setCanaries(canList)
      setEngines(engList)
      const paths = (rootWs ?? [])
        .map((w) => w.path)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
      setRepoPaths(paths)
      if (!repoPathInput() && paths.length > 0) {
        setRepoPathInput(paths[0])
      }
      if (engList.length > 0 && !engList.some((e) => e.id === canaryCandidateId())) {
        setCanaryCandidateId(engList[0].id)
      }
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to load autopilot')
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void load()
    const sock = createSocket({
      event: (ev: BusEvent) => {
        if (
          ev.type === 'learning.updated' ||
          ev.type.startsWith('canary.') ||
          ev.type === 'engine.upgrade' ||
          ev.type === 'engine.rollback'
        ) {
          void load()
        }
      },
    })
    sock.connect()
    onCleanup(() => {
      sock.disconnect()
    })
  })

  const isPaused = createMemo(() => Boolean(status()?.paused || status()?.status === 'paused'))
  const statusText = createMemo(() => {
    if (isPaused()) return 'PAUSED'
    return (status()?.status ?? 'idle').toUpperCase()
  })

  const runCycleNow = async () => {
    setSchedulerBusy('trigger')
    setError(null)
    setNotice(null)
    try {
      await api.triggerLearning('patching')
      setNotice('Triggered patching cycle')
      await load()
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to trigger learning cycle')
    } finally {
      setSchedulerBusy(null)
    }
  }

  const togglePause = async () => {
    setSchedulerBusy('pause')
    setError(null)
    setNotice(null)
    try {
      if (isPaused()) {
        await api.resumeLearning()
        setNotice('Scheduler resumed')
      } else {
        await api.pauseLearning()
        setNotice('Scheduler paused')
      }
      await load()
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to update scheduler state')
    } finally {
      setSchedulerBusy(null)
    }
  }

  const assignWorkspace = async (targetId: string | null) => {
    setSavingWs(true)
    setError(null)
    setNotice(null)
    try {
      const next = await api.assignAutopilotWorkspace(
        targetId,
        targetId ? { baseBranch: baseBranch().trim() || null } : undefined,
      )
      setAssignedWs(next)
      setSelectedWsId(next.workspaceId ?? '')
      setBaseBranch(next.baseBranch ?? '')
      setNotice(targetId ? `Assigned workspace ${targetId}` : 'Cleared workspace assignment')
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to update assigned workspace')
    } finally {
      setSavingWs(false)
    }
  }

  const renewAssignedWorkspace = async (workspaceId: string) => {
    setRenewingWs(true)
    setError(null)
    setNotice(null)
    try {
      await api.renewWorkspaceLease(workspaceId, createTtlMs())
      setNotice(`Renewed workspace lease for ${workspaceId}`)
      await load()
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to renew workspace lease')
    } finally {
      setRenewingWs(false)
    }
  }

  const createWorkspace = async (e: Event) => {
    e.preventDefault()
    setCreatingWs(true)
    setError(null)
    setNotice(null)
    try {
      let createdId = ''
      if (createMode() === 'l5') {
        if (!l5OptIn()) {
          throw new Error('Explicit maintainer opt-in required to allocate L5 mira-dev workspace')
        }
        const branch = l5BranchInput().trim()
        if (!branch) throw new Error('Branch name is required for L5 workspace')
        const out = await api.createMiraDevWorkspace({
          branch,
          optIn: true,
          ttlMs: createTtlMs(),
        })
        createdId = out.workspace?.workspaceId ?? ''
      } else {
        const repositoryPath = repoPathInput().trim()
        if (!repositoryPath) throw new Error('Repository path is required')
        const ws = await api.allocateAgentWorkspace({
          repositoryPath,
          agentId: 'autopilot',
          isolationMode: 'worktree',
          rolePolicy: 'writable',
          ttlMs: createTtlMs(),
        })
        createdId = ws.workspaceId
      }
      if (createdId) {
        await api.assignAutopilotWorkspace(createdId, {
          baseBranch: baseBranch().trim() || null,
        })
        setNotice(`Created and assigned workspace ${createdId}`)
      }
      setCreateOpen(false)
      setL5OptIn(false)
      await load()
    } catch (err) {
      setError((err as Error)?.message ?? 'Failed to create workspace')
    } finally {
      setCreatingWs(false)
    }
  }

  const approve = async (patch: Patch) => {
    setApproving(patch.id)
    setError(null)
    setNotice(null)
    try {
      await api.approvePatch(patch.id, {
        expectedHash: patch.expectedHash,
        source: patch.source,
      })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
      setNotice(`Approved ${patch.id}`)
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to approve patch')
    } finally {
      setApproving(null)
    }
  }

  const confirmDeny = async (patch: Patch) => {
    setDenying(patch.id)
    setError(null)
    setNotice(null)
    try {
      await api.denyPatch(patch.id, {
        source: patch.source,
        reason: denyReason().trim() || 'Denied by human operator',
      })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
      setDenyTargetId(null)
      setDenyReason('')
      setNotice(`Denied ${patch.id}`)
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to deny patch')
    } finally {
      setDenying(null)
    }
  }

  const copyProposalMd = async (patch: Patch) => {
    let text = ''
    try {
      if (patch.source !== 'generation') {
        text = await api.exportProposalMarkdown(patch.id)
      }
    } catch {}
    if (!text) {
      text = formatProposalFallbackMarkdown(patch)
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text)
        setNotice(`Copied markdown for ${patch.id}`)
      }
    } catch {
      setNotice(`Prepared markdown for ${patch.id}`)
    }
  }

  const renewLease = async (lease: L5LeaseSummary) => {
    const targetId = lease.workspaceId || lease.leaseId
    setLeaseBusyId(lease.leaseId)
    setError(null)
    setNotice(null)
    try {
      await api.renewL5Lease(targetId, createTtlMs())
      setNotice(`Renewed lease ${lease.leaseId}`)
      await load()
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to renew L5 lease')
    } finally {
      setLeaseBusyId(null)
    }
  }

  const revokeLease = async (lease: L5LeaseSummary) => {
    const targetId = lease.workspaceId || lease.leaseId
    setLeaseBusyId(lease.leaseId)
    setError(null)
    setNotice(null)
    try {
      await api.revokeL5Lease(targetId, 'Revoked via Autopilot UI')
      setLeases((ls) => ls.filter((item) => item.leaseId !== lease.leaseId))
      setNotice(`Revoked lease ${lease.leaseId}`)
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to revoke L5 lease')
    } finally {
      setLeaseBusyId(null)
    }
  }

  const startCanary = async (e: Event) => {
    e.preventDefault()
    setStartingCanary(true)
    setError(null)
    setNotice(null)
    try {
      const candidateId = canaryCandidateId().trim()
      if (!candidateId) throw new Error('Candidate engine ID is required')
      const traffic = Number(canaryTraffic())
      const res = await api.startCanary({
        candidateId,
        traffic: Number.isFinite(traffic) ? traffic : 5,
      })
      setNotice(`Started canary ${res.canaryId} for ${candidateId} at ${res.traffic}%`)
      await load()
    } catch (err) {
      setError((err as Error)?.message ?? 'Failed to start canary')
    } finally {
      setStartingCanary(false)
    }
  }

  const promoteCanary = async (id: string) => {
    setCanaryBusyId(id)
    setError(null)
    setNotice(null)
    try {
      await api.promoteCanary(id)
      setNotice(`Promoted canary ${id}`)
      await load()
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to promote canary')
    } finally {
      setCanaryBusyId(null)
    }
  }

  const rollbackCanary = async (id: string) => {
    setCanaryBusyId(id)
    setError(null)
    setNotice(null)
    try {
      await api.rollbackCanary(id)
      setNotice(`Rolled back canary ${id}`)
      await load()
    } catch (e) {
      setError((e as Error)?.message ?? 'Failed to rollback canary')
    } finally {
      setCanaryBusyId(null)
    }
  }

  const fmt = (iso?: string | number | null) =>
    iso != null && iso !== '' ? new Date(iso).toLocaleString() : '—'

  return (
    <section
      class="card"
      aria-labelledby="autopilot-title"
      style={{
        padding: '16px',
        display: 'flex',
        'flex-direction': 'column',
        gap: '14px',
        border: '1px solid var(--border)',
      }}
    >
      {/* Header */}
      <header
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '10px',
          'flex-wrap': 'wrap',
          'padding-bottom': '10px',
          'border-bottom': '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
          <h2
            id="autopilot-title"
            style={{
              margin: '0',
              'font-size': 'var(--fs-md)',
              'font-weight': '700',
              color: 'var(--fg)',
            }}
          >
            Autopilot
          </h2>
          <span
            style={{
              'font-family': 'var(--font-mono)',
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              color: isPaused()
                ? 'var(--warn)'
                : status()?.status === 'running'
                  ? 'var(--ok)'
                  : 'var(--fg-subtle)',
            }}
          >
            {statusText()}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center' }}>
          <button
            type="button"
            class="btn btn-outline"
            disabled={schedulerBusy() !== null}
            onClick={() => void runCycleNow()}
            style={{ padding: '5px 10px', 'font-size': 'var(--fs-xs)' }}
          >
            {schedulerBusy() === 'trigger' ? 'Running…' : 'Run cycle'}
          </button>
          <button
            type="button"
            class="btn btn-ghost"
            disabled={schedulerBusy() !== null}
            onClick={() => void togglePause()}
            style={{
              padding: '5px 10px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
            }}
          >
            {schedulerBusy() === 'pause' ? 'Updating…' : isPaused() ? 'Resume' : 'Pause'}
          </button>
          <button
            type="button"
            class="btn btn-ghost"
            disabled={loading()}
            onClick={() => void load()}
            style={{
              padding: '5px 10px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
            }}
          >
            ↻ Refresh
          </button>
        </div>
      </header>

      <Show when={loading()}>
        <div class="skeleton" aria-live="polite" style={{ height: '48px' }}>
          Loading autopilot…
        </div>
      </Show>

      <Show when={notice()}>
        <div
          role="status"
          style={{
            padding: '8px 10px',
            border: '1px solid var(--ok-border)',
            'border-radius': 'var(--r-sm)',
            color: 'var(--ok)',
            'font-size': 'var(--fs-xs)',
          }}
        >
          {notice()}
        </div>
      </Show>

      <Show when={error()}>
        <div
          role="alert"
          style={{
            padding: '8px 10px',
            border: '1px solid var(--danger-border)',
            'border-radius': 'var(--r-sm)',
            color: 'var(--danger)',
            'font-size': 'var(--fs-xs)',
          }}
        >
          {error()}
        </div>
      </Show>

      <Show when={!loading()}>
        {/* Schedule + Eval Delta */}
        <div
          style={{
            display: 'grid',
            'grid-template-columns': 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '12px',
          }}
        >
          <div
            style={{
              padding: '12px',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              display: 'flex',
              'flex-direction': 'column',
              gap: '6px',
            }}
          >
            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                'font-weight': '700',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
                color: 'var(--fg-muted)',
              }}
            >
              Schedule
            </div>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'font-size': 'var(--fs-xs)',
                'font-variant-numeric': 'tabular-nums',
              }}
            >
              <span style={{ color: 'var(--fg-subtle)' }}>Next run</span>
              <span class="mono">{fmt(status()?.nextRunAt)}</span>
            </div>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'font-size': 'var(--fs-xs)',
                'font-variant-numeric': 'tabular-nums',
              }}
            >
              <span style={{ color: 'var(--fg-subtle)' }}>Last run</span>
              <span class="mono">{fmt(status()?.lastRunAt)}</span>
            </div>
          </div>

          <div
            style={{
              padding: '12px',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              display: 'flex',
              'flex-direction': 'column',
              gap: '6px',
            }}
          >
            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                'font-weight': '700',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
                color: 'var(--fg-muted)',
              }}
            >
              Last eval delta
            </div>
            <Show
              when={delta()}
              fallback={
                <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                  No eval data yet
                </div>
              }
            >
              {(d) => (
                <div style={{ 'font-variant-numeric': 'tabular-nums' }}>
                  <div
                    class="mono"
                    style={{
                      'font-size': 'var(--fs-lg)',
                      'font-weight': '700',
                      color: d().delta >= 0 ? 'var(--ok)' : 'var(--danger)',
                    }}
                  >
                    {d().delta >= 0 ? '+' : ''}
                    {d().delta.toFixed(2)}
                  </div>
                  <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)' }}>
                    Session {d().sessionID || '—'}
                  </div>
                </div>
              )}
            </Show>
          </div>
        </div>

        {/* Assigned Workspace + Inline Workspace Creation */}
        <div
          style={{
            padding: '12px',
            border: '1px solid var(--border)',
            'border-radius': 'var(--r-md)',
            display: 'flex',
            'flex-direction': 'column',
            gap: '10px',
          }}
        >
          <div
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              gap: '8px',
              'flex-wrap': 'wrap',
            }}
          >
            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
              <span
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'text-transform': 'uppercase',
                  'letter-spacing': '0.04em',
                  color: 'var(--fg-muted)',
                }}
              >
                Assigned workspace
              </span>
              <Show when={assignedWs().workspaceId}>
                <span
                  style={{
                    'font-family': 'var(--font-mono)',
                    'font-size': 'var(--fs-2xs)',
                    'font-weight': '700',
                    color: assignedWs().valid ? 'var(--ok)' : 'var(--danger)',
                  }}
                >
                  {assignedWs().valid ? 'ACTIVE' : 'UNAVAILABLE'}
                </span>
              </Show>
            </div>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setCreateOpen((v) => !v)}
              style={{
                padding: '4px 8px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
              }}
            >
              {createOpen() ? 'Close create' : '+ New workspace'}
            </button>
          </div>

          <Show when={assignedWs().workspaceId && !assignedWs().valid}>
            <div
              role="alert"
              style={{
                padding: '6px 8px',
                border: '1px solid var(--danger-border)',
                color: 'var(--danger)',
                'font-size': 'var(--fs-xs)',
              }}
            >
              {`Assigned workspace ${assignedWs().workspaceId} unavailable: ${assignedWs().reason ?? 'invalid'}`}
            </div>
          </Show>

          <Show
            when={assignedWs().workspace}
            fallback={
              <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                Default repository root (no isolated workspace assigned)
              </div>
            }
          >
            {(ws) => (
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'font-size': 'var(--fs-xs)',
                }}
              >
                <div class="mono" style={{ color: 'var(--fg)' }}>
                  {ws().projectName || ws().projectId} · {ws().workspaceId} · {ws().branch} ·{' '}
                  {ws().autonomyLevel ?? 'L2'} ({ws().isolationMode})
                  {assignedWs().baseBranch ? ` · base:${assignedWs().baseBranch}` : ''}
                  {ws().expiresAt ? ` · ${formatLeaseCountdown(ws().expiresAt)}` : ''}
                </div>
                <Show when={ws().expiresAt && !ws().isMiraCoreDev}>
                  <button
                    type="button"
                    class="btn btn-outline"
                    disabled={renewingWs()}
                    onClick={() => void renewAssignedWorkspace(ws().workspaceId)}
                    style={{ padding: '4px 8px', 'font-size': 'var(--fs-2xs)' }}
                  >
                    {renewingWs() ? 'Renewing…' : 'Renew lease'}
                  </button>
                </Show>
              </div>
            )}
          </Show>

          <div
            style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' }}
          >
            <select
              class="input"
              aria-label="Select workspace for Autopilot"
              value={selectedWsId()}
              onChange={(e) => setSelectedWsId(e.currentTarget.value)}
              style={{ flex: '1', 'min-width': '180px' }}
            >
              <option value="">Choose writable workspace…</option>
              <For each={workspaces()}>
                {(ws) => (
                  <option value={ws.workspaceId}>
                    {ws.projectName || ws.projectId} · {ws.branch} ({ws.autonomyLevel ?? 'L2'})
                  </option>
                )}
              </For>
            </select>
            <input
              type="text"
              class="input"
              aria-label="PR base branch"
              placeholder="PR base branch (default main)"
              value={baseBranch()}
              onInput={(e) => setBaseBranch(e.currentTarget.value)}
              style={{ width: '190px' }}
            />
            <button
              type="button"
              class="btn btn-primary"
              disabled={savingWs() || !selectedWsId()}
              onClick={() => void assignWorkspace(selectedWsId() || null)}
              style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
            >
              {savingWs() ? 'Saving…' : 'Assign'}
            </button>
            <Show when={assignedWs().workspaceId}>
              <button
                type="button"
                class="btn btn-ghost"
                disabled={savingWs()}
                onClick={() => void assignWorkspace(null)}
                style={{
                  padding: '6px 10px',
                  'font-size': 'var(--fs-xs)',
                  border: '1px solid var(--border)',
                }}
              >
                Clear
              </button>
            </Show>
          </div>

          <Show when={createOpen()}>
            <form
              onSubmit={(e) => void createWorkspace(e)}
              style={{
                padding: '10px',
                background: 'var(--bg-app)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                <button
                  type="button"
                  class={createMode() === 'worktree' ? 'btn btn-outline' : 'btn btn-ghost'}
                  onClick={() => setCreateMode('worktree')}
                  style={{ padding: '4px 10px', 'font-size': 'var(--fs-xs)' }}
                >
                  Worktree (L2)
                </button>
                <button
                  type="button"
                  class={createMode() === 'l5' ? 'btn btn-outline' : 'btn btn-ghost'}
                  onClick={() => setCreateMode('l5')}
                  style={{ padding: '4px 10px', 'font-size': 'var(--fs-xs)' }}
                >
                  Opt-in L5 mira-dev
                </button>
                <select
                  class="input"
                  aria-label="Workspace lease TTL"
                  value={String(createTtlMs())}
                  onChange={(e) => setCreateTtlMs(Number(e.currentTarget.value))}
                  style={{ width: '120px', 'margin-left': 'auto' }}
                >
                  <For each={TTL_OPTIONS}>
                    {(opt) => <option value={String(opt.ms)}>{opt.label}</option>}
                  </For>
                </select>
              </div>

              <Show
                when={createMode() === 'l5'}
                fallback={
                  <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                    <input
                      type="text"
                      class="input"
                      aria-label="Repository path"
                      list="autopilot-repo-paths"
                      placeholder="/path/to/git/repo"
                      value={repoPathInput()}
                      onInput={(e) => setRepoPathInput(e.currentTarget.value)}
                      style={{ flex: '1', 'min-width': '220px' }}
                    />
                    <datalist id="autopilot-repo-paths">
                      <For each={repoPaths()}>{(p) => <option value={p} />}</For>
                    </datalist>
                    <button
                      type="submit"
                      class="btn btn-primary"
                      disabled={creatingWs()}
                      style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
                    >
                      {creatingWs() ? 'Allocating…' : 'Create & Assign'}
                    </button>
                  </div>
                }
              >
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                    <input
                      type="text"
                      class="input"
                      aria-label="L5 mira-dev branch"
                      placeholder="autopilot/self-improve"
                      value={l5BranchInput()}
                      onInput={(e) => setL5BranchInput(e.currentTarget.value)}
                      style={{ flex: '1', 'min-width': '200px' }}
                    />
                    <button
                      type="submit"
                      class="btn btn-primary"
                      disabled={creatingWs() || !l5OptIn()}
                      style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
                    >
                      {creatingWs() ? 'Issuing lease…' : 'Issue L5 & Assign'}
                    </button>
                  </div>
                  <label
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--warn)',
                    }}
                  >
                    <input
                      type="checkbox"
                      aria-label="Explicit opt-in: grant timed L5 mira-dev self-modification lease"
                      checked={l5OptIn()}
                      onChange={(e) => setL5OptIn(e.currentTarget.checked)}
                    />
                    <span>Explicit opt-in: grant timed L5 mira-dev self-modification lease</span>
                  </label>
                </div>
              </Show>
            </form>
          </Show>
        </div>

        {/* Active L5 Leases */}
        <Show when={leases().length > 0}>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
                color: 'var(--fg-muted)',
              }}
            >
              Active L5 Maintainer Leases
            </div>
            <For each={leases()}>
              {(lease) => (
                <div
                  style={{
                    padding: '8px 10px',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-sm)',
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
                    gap: '10px',
                    'flex-wrap': 'wrap',
                    'font-size': 'var(--fs-xs)',
                  }}
                >
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                    <span class="mono" style={{ color: 'var(--fg)' }}>
                      {lease.branch} · {lease.workspaceId ?? lease.leaseId}
                    </span>
                    <span
                      style={{
                        color: 'var(--fg-subtle)',
                        'font-variant-numeric': 'tabular-nums',
                      }}
                    >
                      actor:{lease.actorId} · {formatLeaseCountdown(lease.expiresAt)} · expires{' '}
                      {fmt(lease.expiresAt)}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button
                      type="button"
                      class="btn btn-outline"
                      disabled={leaseBusyId() === lease.leaseId}
                      onClick={() => void renewLease(lease)}
                      style={{ padding: '4px 8px', 'font-size': 'var(--fs-2xs)' }}
                    >
                      Renew
                    </button>
                    <button
                      type="button"
                      class="btn btn-danger-ghost"
                      disabled={leaseBusyId() === lease.leaseId}
                      onClick={() => void revokeLease(lease)}
                      style={{
                        padding: '4px 8px',
                        'font-size': 'var(--fs-2xs)',
                        border: '1px solid var(--danger-border)',
                      }}
                    >
                      Revoke
                    </button>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>

        {/* Pending Self-Improvement Patches */}
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <div
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              'text-transform': 'uppercase',
              'letter-spacing': '0.04em',
              color: 'var(--fg-muted)',
            }}
          >
            Pending self-improvement patches ({patches().length})
          </div>
          <Show when={patches().length === 0}>
            <div
              style={{
                padding: '12px',
                border: '1px dashed var(--border)',
                'border-radius': 'var(--r-sm)',
                color: 'var(--fg-subtle)',
                'font-size': 'var(--fs-xs)',
              }}
            >
              No pending patches
            </div>
          </Show>
          <For each={patches()}>
            {(p) => {
              const isExpanded = () => expandedDiffId() === p.id
              const isDenyingThis = () => denyTargetId() === p.id
              return (
                <div
                  style={{
                    padding: '10px 12px',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'justify-content': 'space-between',
                      'align-items': 'flex-start',
                      gap: '10px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <div style={{ flex: '1', 'min-width': '220px' }}>
                      <div
                        class="meta-inline mono"
                        style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)' }}
                      >
                        <strong style={{ color: 'var(--accent)' }}>{p.painPointId}</strong>
                        <Show when={p.targetFile}>
                          <span aria-hidden="true">·</span>
                          <span style={{ color: 'var(--fg)' }}>{p.targetFile}</span>
                        </Show>
                        <Show when={p.expectedHash}>
                          <span aria-hidden="true">·</span>
                          <span>hash:{p.expectedHash!.slice(0, 12)}</span>
                        </Show>
                      </div>
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg)',
                          'margin-top': '4px',
                        }}
                      >
                        {p.reason}
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={() => setExpandedDiffId((cur) => (cur === p.id ? null : p.id))}
                        style={{
                          padding: '5px 8px',
                          'font-size': 'var(--fs-xs)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        {isExpanded() ? 'Hide diff' : 'Full diff'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-primary"
                        disabled={approving() === p.id || denying() === p.id}
                        aria-busy={approving() === p.id}
                        onClick={() => void approve(p)}
                        style={{ padding: '5px 10px', 'font-size': 'var(--fs-xs)' }}
                      >
                        {approving() === p.id ? 'Approving…' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-danger-ghost"
                        disabled={approving() === p.id || denying() === p.id}
                        onClick={() => {
                          setDenyTargetId((cur) => (cur === p.id ? null : p.id))
                          setDenyReason('')
                        }}
                        style={{
                          padding: '5px 10px',
                          'font-size': 'var(--fs-xs)',
                          border: '1px solid var(--danger-border)',
                        }}
                      >
                        Deny
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={() => void copyProposalMd(p)}
                        style={{
                          padding: '5px 8px',
                          'font-size': 'var(--fs-xs)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        Copy PR MD
                      </button>
                    </div>
                  </div>

                  <pre
                    class="mono"
                    style={{
                      margin: '0',
                      padding: '8px',
                      background: 'var(--bg-app)',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-sm)',
                      'font-size': 'var(--fs-2xs)',
                      'white-space': 'pre-wrap',
                      'word-break': 'break-word',
                      'max-height': isExpanded() ? '320px' : '90px',
                      overflow: 'auto',
                    }}
                  >
                    {isExpanded() ? p.change : p.change.slice(0, 300)}
                  </pre>

                  <Show when={isDenyingThis()}>
                    <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                      <input
                        type="text"
                        class="input"
                        aria-label={`Deny reason for ${p.id}`}
                        placeholder="Reason for rejecting patch…"
                        value={denyReason()}
                        onInput={(e) => setDenyReason(e.currentTarget.value)}
                        style={{ flex: '1' }}
                      />
                      <button
                        type="button"
                        class="btn btn-danger-ghost"
                        disabled={denying() === p.id}
                        onClick={() => void confirmDeny(p)}
                        style={{
                          padding: '5px 10px',
                          'font-size': 'var(--fs-xs)',
                          border: '1px solid var(--danger-border)',
                        }}
                      >
                        {denying() === p.id ? 'Denying…' : 'Confirm Deny'}
                      </button>
                    </div>
                  </Show>
                </div>
              )
            }}
          </For>
        </div>

        {/* Canary Rollouts & Gate Loop */}
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <div
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              'flex-wrap': 'wrap',
              gap: '8px',
            }}
          >
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
                color: 'var(--fg-muted)',
              }}
            >
              Canary Rollouts & Gate Evaluation
            </div>
            <form
              onSubmit={(e) => void startCanary(e)}
              style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}
            >
              <select
                class="input"
                aria-label="Canary candidate engine"
                value={canaryCandidateId()}
                onChange={(e) => setCanaryCandidateId(e.currentTarget.value)}
                style={{ width: '130px' }}
              >
                <For
                  each={
                    engines().length > 0
                      ? engines().map((e) => e.id)
                      : ['planning', 'agent', 'memory', 'evaluation', 'learning']
                  }
                >
                  {(id) => <option value={id}>{id}</option>}
                </For>
              </select>
              <input
                type="number"
                class="input"
                aria-label="Canary traffic percent"
                min="1"
                max="100"
                value={canaryTraffic()}
                onInput={(e) => setCanaryTraffic(e.currentTarget.value)}
                style={{ width: '68px' }}
              />
              <button
                type="submit"
                class="btn btn-outline"
                disabled={startingCanary()}
                style={{ padding: '4px 10px', 'font-size': 'var(--fs-xs)' }}
              >
                {startingCanary() ? 'Starting…' : 'Start canary'}
              </button>
            </form>
          </div>

          <Show when={canaries().length === 0}>
            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
              No active or recent canaries recorded.
            </div>
          </Show>

          <For each={canaries()}>
            {(c) => {
              const gate = () => deriveCanaryGateState(c)
              const d = () => formatCanaryDelta(c.baseline, c.metrics)
              return (
                <div
                  style={{
                    padding: '10px 12px',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                    'font-variant-numeric': 'tabular-nums',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'justify-content': 'space-between',
                      'align-items': 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <div class="meta-inline" style={{ 'font-size': 'var(--fs-xs)' }}>
                      <strong class="mono">{c.canaryId}</strong>
                      <span aria-hidden="true">·</span>
                      <span>
                        {c.candidateId} ({c.parentVersion} → {c.candidateVersion})
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{c.traffic}% traffic</span>
                      <span aria-hidden="true">·</span>
                      <span
                        class="mono"
                        style={{ color: canaryToneColor(gate().tone), 'font-weight': '700' }}
                      >
                        {gate().label}
                      </span>
                    </div>
                    <Show when={c.status === 'running'}>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          class="btn btn-primary"
                          disabled={canaryBusyId() === c.canaryId}
                          onClick={() => void promoteCanary(c.canaryId)}
                          style={{ padding: '4px 9px', 'font-size': 'var(--fs-2xs)' }}
                        >
                          Promote
                        </button>
                        <button
                          type="button"
                          class="btn btn-danger-ghost"
                          disabled={canaryBusyId() === c.canaryId}
                          onClick={() => void rollbackCanary(c.canaryId)}
                          style={{
                            padding: '4px 9px',
                            'font-size': 'var(--fs-2xs)',
                            border: '1px solid var(--danger-border)',
                          }}
                        >
                          Rollback
                        </button>
                      </div>
                    </Show>
                  </div>

                  <div
                    class="meta-inline mono"
                    style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)' }}
                  >
                    <span>success {d().successPp}</span>
                    <span aria-hidden="true">·</span>
                    <span>p95 latency {d().latencyPct}</span>
                    <span aria-hidden="true">·</span>
                    <span>regression {d().regressionPp}</span>
                    <Show when={formatCanaryAttribution(c.attribution)}>
                      {(samples) => (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{samples()}</span>
                        </>
                      )}
                    </Show>
                  </div>

                  <Show when={c.evaluation}>
                    {(ev) => (
                      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)' }}>
                        {c.status === 'running' ? 'Gate decision:' : 'Recorded decision:'}{' '}
                        <strong style={{ color: 'var(--fg)' }}>
                          {ev().decision ?? ev().recommendation ?? 'hold'}
                        </strong>{' '}
                        — {ev().reason}
                      </div>
                    )}
                  </Show>
                </div>
              )
            }}
          </For>
        </div>

        {/* Cycle History Feed */}
        <Show when={cycles().length > 0}>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
                color: 'var(--fg-muted)',
              }}
            >
              Recent Cycle History
            </div>
            <For each={cycles()}>
              {(cyc) => (
                <div
                  style={{
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
                    gap: '8px',
                    'border-bottom': '1px solid var(--border)',
                    padding: '5px 0',
                    'font-size': 'var(--fs-xs)',
                    'font-variant-numeric': 'tabular-nums',
                  }}
                >
                  <div class="meta-inline">
                    <span
                      class="mono"
                      style={{
                        'font-weight': '700',
                        color:
                          cyc.status === 'completed'
                            ? 'var(--ok)'
                            : cyc.status === 'failed'
                              ? 'var(--danger)'
                              : 'var(--warn)',
                      }}
                    >
                      {cyc.status.toUpperCase()}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span class="mono">{cyc.kind}</span>
                    <span aria-hidden="true">·</span>
                    <span style={{ color: 'var(--fg-subtle)' }}>
                      {cyc.error ? cyc.error : cyc.summary}
                    </span>
                  </div>
                  <span
                    class="mono"
                    style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}
                  >
                    {formatCycleDuration(cyc.durationMs)} · {fmt(cyc.finishedAt)}
                  </span>
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </section>
  )
}
