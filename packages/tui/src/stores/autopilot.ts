import { createSignal } from 'solid-js'
import {
  rpc,
  type AutopilotWorkspaceState,
  type AutopilotWorkspaceSummary,
  type EvalDelta,
  type L5LeaseSummary,
  type Patch,
  type SchedulerStatus,
} from '../rpc/client'

export type AutopilotRpc = Pick<
  typeof rpc,
  | 'getLearningSchedulerStatus'
  | 'getLearningLastEvalDelta'
  | 'listPendingPatches'
  | 'approvePatch'
  | 'denyPatch'
  | 'listL5Leases'
  | 'revokeL5Lease'
> &
  Partial<
    Pick<
      typeof rpc,
      'getAutopilotWorkspace' | 'assignAutopilotWorkspace' | 'listAgentWorkspaces'
    >
  >

export function formatAutopilotTime(iso?: string | number | null): string {
  if (iso == null || iso === '') return '—'
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return String(iso)
  }
}

export function deriveAutopilotStatusLabel(status: SchedulerStatus | null): string {
  if (!status) return 'idle'
  if (typeof status.status === 'string') return status.status
  if (status.started) return status.running && status.running.length ? 'running' : 'idle'
  return 'idle'
}

export function deriveNextRunAt(status: SchedulerStatus | null): string | number | null {
  if (!status) return null
  if (status.nextRunAt) return status.nextRunAt
  if (status.lastRun && typeof status.lastRun === 'object') {
    const record = status.lastRun as Record<string, number | null>
    const last = record.patching ?? record.improvement ?? null
    const interval = status.intervals?.patchingMs ?? status.intervals?.improvementMs ?? null
    if (last && interval) return new Date(last + interval).toISOString()
  }
  return null
}

export function deriveLastRunAt(status: SchedulerStatus | null): string | number | null {
  if (!status) return null
  if (status.lastRunAt) return status.lastRunAt
  if (status.lastRun && typeof status.lastRun === 'object') {
    const vals = Object.values(status.lastRun as Record<string, number | null>).filter(
      (v): v is number => typeof v === 'number' && v > 0,
    )
    if (vals.length) return Math.max(...vals)
  }
  return null
}

export function createAutopilotController(client: AutopilotRpc = rpc) {
  const [status, setStatus] = createSignal<SchedulerStatus | null>(null)
  const [delta, setDelta] = createSignal<EvalDelta | null>(null)
  const [patches, setPatches] = createSignal<Patch[]>([])
  const [leases, setLeases] = createSignal<L5LeaseSummary[]>([])
  const [assignedWorkspace, setAssignedWorkspace] = createSignal<AutopilotWorkspaceState>({
    workspaceId: null,
    valid: true,
    workspace: null,
  })
  const [availableWorkspaces, setAvailableWorkspaces] = createSignal<AutopilotWorkspaceSummary[]>(
    [],
  )
  const [assigningWorkspace, setAssigningWorkspace] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [approving, setApproving] = createSignal<string | null>(null)
  const [denying, setDenying] = createSignal<string | null>(null)
  const [revoking, setRevoking] = createSignal<string | null>(null)

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const [s, d, p, l, aw, wlist] = await Promise.all([
        client.getLearningSchedulerStatus().catch(() => ({ status: 'idle' }) as SchedulerStatus),
        client.getLearningLastEvalDelta().catch(() => ({ delta: 0, sessionID: '' }) as EvalDelta),
        client.listPendingPatches().catch(() => [] as Patch[]),
        client.listL5Leases(false).catch(() => [] as L5LeaseSummary[]),
        client.getAutopilotWorkspace
          ? client
              .getAutopilotWorkspace()
              .catch(() => ({ workspaceId: null, valid: true, workspace: null }))
          : Promise.resolve({ workspaceId: null, valid: true, workspace: null }),
        client.listAgentWorkspaces
          ? client.listAgentWorkspaces().catch(() => [] as AutopilotWorkspaceSummary[])
          : Promise.resolve([] as AutopilotWorkspaceSummary[]),
      ])
      setStatus(s)
      setDelta(d)
      setPatches(p)
      setLeases(l)
      setAssignedWorkspace(aw)
      setAvailableWorkspaces(
        wlist.filter(
          (w) =>
            w.rolePolicy !== 'readonly' &&
            w.rolePolicy !== 'review-snapshot' &&
            w.autonomyLevel !== 'L0' &&
            !(w.expiresAt && Date.now() > w.expiresAt) &&
            (w.status === 'allocated' || w.status === 'active' || w.status === 'paused'),
        ),
      )
    } catch (e) {
      setError((e as Error).message ?? 'Failed to load autopilot')
    } finally {
      setLoading(false)
    }
  }

  const approve = async (patch: Patch) => {
    setApproving(patch.id)
    setError(null)
    try {
      await client.approvePatch(patch.id, {
        expectedHash: patch.expectedHash,
        source: patch.source,
      })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
    } catch (e) {
      setError((e as Error).message ?? 'Failed to approve patch')
    } finally {
      setApproving(null)
    }
  }

  const deny = async (patch: Patch, reason?: string) => {
    setDenying(patch.id)
    setError(null)
    try {
      await client.denyPatch(patch.id, { source: patch.source, reason })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
    } catch (e) {
      setError((e as Error).message ?? 'Failed to deny patch')
    } finally {
      setDenying(null)
    }
  }

  const revokeLease = async (lease: L5LeaseSummary, reason?: string) => {
    const targetId = lease.workspaceId || lease.leaseId
    setRevoking(lease.leaseId)
    setError(null)
    try {
      await client.revokeL5Lease(targetId, reason)
      setLeases((ls) => ls.filter((item) => item.leaseId !== lease.leaseId))
    } catch (e) {
      setError((e as Error).message ?? 'Failed to revoke L5 lease')
    } finally {
      setRevoking(null)
    }
  }

  const assignWorkspace = async (
    workspaceId: string | null,
    opts?: { baseBranch?: string | null },
  ) => {
    if (!client.assignAutopilotWorkspace) return
    setAssigningWorkspace(true)
    setError(null)
    try {
      const next = await client.assignAutopilotWorkspace(workspaceId, opts)
      setAssignedWorkspace(next)
    } catch (e) {
      setError((e as Error).message ?? 'Failed to update assigned workspace')
    } finally {
      setAssigningWorkspace(false)
    }
  }

  return {
    status,
    delta,
    patches,
    leases,
    assignedWorkspace,
    availableWorkspaces,
    assigningWorkspace,
    loading,
    error,
    approving,
    denying,
    revoking,
    load,
    approve,
    deny,
    revokeLease,
    assignWorkspace,
    statusLabel: () => deriveAutopilotStatusLabel(status()),
    isRunning: () => deriveAutopilotStatusLabel(status()) === 'running',
    nextRun: () => deriveNextRunAt(status()),
    lastRun: () => deriveLastRunAt(status()),
  }
}
