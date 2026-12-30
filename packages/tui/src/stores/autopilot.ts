import { createSignal } from 'solid-js'
import {
  rpc,
  type AutopilotCycleRecord,
  type AutopilotWorkspaceState,
  type AutopilotWorkspaceSummary,
  type BusEvent,
  type CanaryMetricsSnapshot,
  type CanarySummary,
  type EngineBenchmarkReport,
  type EngineHealthReport,
  type EngineInfo,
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
      | 'getAutopilotWorkspace'
      | 'assignAutopilotWorkspace'
      | 'listAgentWorkspaces'
      | 'listWorkspaces'
      | 'allocateAgentWorkspace'
      | 'createMiraDevWorkspace'
      | 'renewWorkspaceLease'
      | 'renewL5Lease'
      | 'triggerLearning'
      | 'pauseLearning'
      | 'resumeLearning'
      | 'listAutopilotCycles'
      | 'listEngines'
      | 'getEnginesHealth'
      | 'getEngineHealth'
      | 'benchmarkEngine'
      | 'listCanaries'
      | 'getCanary'
      | 'startCanary'
      | 'promoteCanary'
      | 'rollbackCanary'
      | 'getEvolutionRoi'
      | 'getEvolutionPruning'
      | 'getEvolutionDrift'
      | 'replayEvolutionDrift'
      | 'exportDpoDataset'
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

export function formatLeaseCountdown(expiresAt?: number | null, now = Date.now()): string {
  if (!expiresAt || !Number.isFinite(expiresAt)) return '—'
  const diff = expiresAt - now
  if (diff <= 0) return 'Expired'
  const totalSec = Math.floor(diff / 1000)
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h left`
  if (hours > 0) return `${hours}h ${mins}m left`
  if (mins > 0) return `${mins}m left`
  return `${Math.max(1, totalSec)}s left`
}

export function formatCycleDuration(durationMs?: number | null): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  const sec = durationMs / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const mins = Math.floor(sec / 60)
  const remSec = Math.floor(sec % 60)
  return `${mins}m ${String(remSec).padStart(2, '0')}s`
}

export function formatCanaryDelta(
  baseline?: CanaryMetricsSnapshot | null,
  latest?: CanaryMetricsSnapshot | null,
): {
  successPp: string
  latencyPct: string
  regressionPp: string
  errorDelta: string
} {
  if (!baseline || !latest) {
    return {
      successPp: '—',
      latencyPct: '—',
      regressionPp: '—',
      errorDelta: '—',
    }
  }
  const baseSucc = baseline.success ?? baseline.successRate ?? 0
  const curSucc = latest.success ?? latest.successRate ?? 0
  const baseReg = baseline.regression ?? baseline.regressionRate ?? 0
  const curReg = latest.regression ?? latest.regressionRate ?? 0
  const baseLat = Math.max(1, baseline.latency ?? baseline.p95LatencyMs ?? baseline.avgLatencyMs ?? 1)
  const curLat = latest.latency ?? latest.p95LatencyMs ?? latest.avgLatencyMs ?? 0

  const dSuccess = (curSucc - baseSucc) * 100
  const dReg = (curReg - baseReg) * 100
  const dLatPct = ((curLat - baseLat) / baseLat) * 100
  const signed = (v: number, unit: string, digits = 1) =>
    `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${unit}`

  const errorDelta =
    latest.errors !== undefined || baseline.errors !== undefined
      ? `${(latest.errors ?? 0) - (baseline.errors ?? 0) >= 0 ? '+' : ''}${(latest.errors ?? 0) - (baseline.errors ?? 0)}`
      : signed(((latest.errorRate ?? 0) - (baseline.errorRate ?? 0)) * 100, 'pp')

  return {
    successPp: signed(dSuccess, 'pp'),
    latencyPct: signed(dLatPct, '%', 0),
    regressionPp: signed(dReg, 'pp'),
    errorDelta,
  }
}

export function formatCanaryAttribution(
  attr?: CanarySummary['attribution'] | null,
): string | null {
  if (!attr) return null
  const c = attr.recorded?.canary ?? attr.routed?.canary ?? attr.canarySamples ?? 0
  const d = attr.recorded?.default ?? attr.routed?.default ?? attr.defaultSamples ?? 0
  return `samples canary:${c}/default:${d}`
}

export function deriveCanaryGateState(canary: CanarySummary): {
  label: string
  tone: 'ok' | 'warn' | 'danger' | 'muted'
  autoRollbackTriggered: boolean
} {
  const verdict = canary.evaluation?.decision ?? canary.evaluation?.recommendation
  const autoRollbackTriggered =
    canary.status === 'rolledback' &&
    (canary.health === 'failed' ||
      String(canary.evaluation?.reason ?? '').toLowerCase().includes('rollback') ||
      verdict === 'rollback')

  if (canary.status === 'promoted') {
    return { label: 'PROMOTED', tone: 'ok', autoRollbackTriggered: false }
  }
  if (canary.status === 'rolledback') {
    return {
      label: autoRollbackTriggered ? 'AUTO-ROLLED BACK' : 'ROLLED BACK',
      tone: 'danger',
      autoRollbackTriggered,
    }
  }
  if (canary.status === 'expired') {
    return { label: 'EXPIRED', tone: 'muted', autoRollbackTriggered: false }
  }
  if (canary.health === 'failed' || verdict === 'rollback') {
    return { label: 'GATE BREACHED', tone: 'danger', autoRollbackTriggered: false }
  }
  if (canary.health === 'degraded' || verdict === 'hold') {
    return { label: 'HOLD / DEGRADED', tone: 'warn', autoRollbackTriggered: false }
  }
  return { label: 'HEALTHY', tone: 'ok', autoRollbackTriggered: false }
}

const ENGINE_STATUS_PRIORITY: Record<string, number> = {
  unhealthy: 0,
  degraded: 1,
  unknown: 2,
  healthy: 3,
}

export function normalizeEngineHealthList(
  healthMap: Record<string, EngineHealthReport | undefined> | null | undefined,
  engines?: EngineInfo[],
): EngineHealthReport[] {
  const raw = healthMap && typeof healthMap === 'object' ? healthMap : {}
  const seen = new Set<string>()
  const out: EngineHealthReport[] = []

  const add = (id: string, rep?: EngineHealthReport) => {
    if (!id || id === 'registry' || seen.has(id)) return
    seen.add(id)
    if (rep) {
      out.push({
        ...rep,
        id: rep.id || id,
        checks: Array.isArray(rep.checks) ? rep.checks : [],
        failingChecks: Array.isArray(rep.failingChecks) ? rep.failingChecks : [],
        remediation: Array.isArray(rep.remediation) ? rep.remediation : [],
      })
    } else {
      out.push({
        id,
        version: '0.0.0',
        status: 'degraded',
        latencyMs: 0,
        message: 'Health report unavailable',
        timestamp: Date.now(),
        checks: [],
        failingChecks: [
          {
            name: 'health_probe',
            detail: 'No health response reported for engine',
            remediation: `Inspect engine ${id} initialization.`,
          },
        ],
        remediation: [`Inspect engine ${id} initialization.`],
      })
    }
  }

  for (const e of engines ?? []) add(e.id, raw[e.id])
  for (const [id, rep] of Object.entries(raw)) add(id, rep)

  out.sort((a, b) => {
    const pa = ENGINE_STATUS_PRIORITY[a.status] ?? 2
    const pb = ENGINE_STATUS_PRIORITY[b.status] ?? 2
    if (pa !== pb) return pa - pb
    return a.id.localeCompare(b.id)
  })
  return out
}

export function deriveAutopilotStatusLabel(status: SchedulerStatus | null): string {
  if (!status) return 'idle'
  if (status.paused) return 'paused'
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
  const [cycles, setCycles] = createSignal<AutopilotCycleRecord[]>([])
  const [patches, setPatches] = createSignal<Patch[]>([])
  const [leases, setLeases] = createSignal<L5LeaseSummary[]>([])
  const [canaries, setCanaries] = createSignal<CanarySummary[]>([])
  const [engines, setEngines] = createSignal<EngineInfo[]>([])
  const [engineHealthMap, setEngineHealthMap] = createSignal<Record<string, EngineHealthReport>>({})
  const [engineBenchmarks, setEngineBenchmarks] = createSignal<Record<string, EngineBenchmarkReport>>({})
  const [assignedWorkspace, setAssignedWorkspace] = createSignal<AutopilotWorkspaceState>({
    workspaceId: null,
    baseBranch: null,
    valid: true,
    workspace: null,
  })
  const [availableWorkspaces, setAvailableWorkspaces] = createSignal<AutopilotWorkspaceSummary[]>(
    [],
  )
  const [repoPaths, setRepoPaths] = createSignal<string[]>([])
  const [assigningWorkspace, setAssigningWorkspace] = createSignal(false)
  const [creatingWorkspace, setCreatingWorkspace] = createSignal(false)
  const [renewingId, setRenewingId] = createSignal<string | null>(null)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [notice, setNotice] = createSignal<string | null>(null)
  const [approving, setApproving] = createSignal<string | null>(null)
  const [denying, setDenying] = createSignal<string | null>(null)
  const [revoking, setRevoking] = createSignal<string | null>(null)
  const [triggering, setTriggering] = createSignal(false)
  const [togglingPause, setTogglingPause] = createSignal(false)
  const [canaryBusyId, setCanaryBusyId] = createSignal<string | null>(null)
  const [startingCanary, setStartingCanary] = createSignal(false)
  const [benchmarkingId, setBenchmarkingId] = createSignal<string | null>(null)

  const [evolutionRoi, setEvolutionRoi] = createSignal<{
    totalCycles: number
    promoted: number
    rolledBack: number
    successRate: number | null
  } | null>(null)
  const [pruningCount, setPruningCount] = createSignal(0)
  const [driftStatus, setDriftStatus] = createSignal<{ total: number; regressed: number } | null>(null)
  const [replayingDrift, setReplayingDrift] = createSignal(false)
  const [exportingDpo, setExportingDpo] = createSignal(false)

  const load = async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true)
    setError(null)
    try {
      const [
        s,
        d,
        cList,
        p,
        l,
        aw,
        wlist,
        canList,
        engList,
        healthRes,
        rootWs,
        roiRes,
        pruneRes,
        driftRes,
      ] = await Promise.all([
        client.getLearningSchedulerStatus().catch(() => ({ status: 'idle' }) as SchedulerStatus),
        client.getLearningLastEvalDelta().catch(() => ({ delta: 0, sessionID: '' }) as EvalDelta),
        client.listAutopilotCycles
          ? client.listAutopilotCycles(15).catch(() => [] as AutopilotCycleRecord[])
          : Promise.resolve([] as AutopilotCycleRecord[]),
        client.listPendingPatches().catch(() => [] as Patch[]),
        client.listL5Leases(false).catch(() => [] as L5LeaseSummary[]),
        client.getAutopilotWorkspace
          ? client
              .getAutopilotWorkspace()
              .catch(() => ({ workspaceId: null, baseBranch: null, valid: true, workspace: null }))
          : Promise.resolve({ workspaceId: null, baseBranch: null, valid: true, workspace: null }),
        client.listAgentWorkspaces
          ? client.listAgentWorkspaces().catch(() => [] as AutopilotWorkspaceSummary[])
          : Promise.resolve([] as AutopilotWorkspaceSummary[]),
        client.listCanaries
          ? client.listCanaries().catch(() => [] as CanarySummary[])
          : Promise.resolve([] as CanarySummary[]),
        client.listEngines
          ? client.listEngines().catch(() => [] as EngineInfo[])
          : Promise.resolve([] as EngineInfo[]),
        client.getEnginesHealth
          ? client
              .getEnginesHealth()
              .catch(() => ({ ok: false, count: 0, health: {} as Record<string, EngineHealthReport> }))
          : Promise.resolve({ ok: false, count: 0, health: {} as Record<string, EngineHealthReport> }),
        client.listWorkspaces
          ? client.listWorkspaces().catch(() => [] as Array<{ id: string; path: string; name?: string }>)
          : Promise.resolve([] as Array<{ id: string; path: string; name?: string }>),
        client.getEvolutionRoi ? client.getEvolutionRoi(30).catch(() => null) : Promise.resolve(null),
        client.getEvolutionPruning
          ? client.getEvolutionPruning(45).catch(() => null)
          : Promise.resolve(null),
        client.getEvolutionDrift ? client.getEvolutionDrift().catch(() => null) : Promise.resolve(null),
      ])
      if (roiRes?.roi) setEvolutionRoi(roiRes.roi)
      if (pruneRes) setPruningCount(pruneRes.count ?? 0)
      if (driftRes) setDriftStatus({ total: driftRes.total ?? 0, regressed: driftRes.regressed ?? 0 })
      setStatus(s)
      setDelta(d)
      setCycles(cList.length > 0 ? cList : (s.cycleHistory ?? []))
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
      setCanaries(canList)
      setEngines(engList)
      setEngineHealthMap(healthRes.health ?? {})
      setRepoPaths(
        rootWs
          .map((w) => w.path)
          .filter((v): v is string => typeof v === 'string' && v.length > 0),
      )
    } catch (e) {
      setError((e as Error).message ?? 'Failed to load autopilot')
    } finally {
      if (!opts?.silent) setLoading(false)
    }
  }

  const triggerCycle = async (
    kind: 'online' | 'consolidation' | 'maintenance' | 'patching' = 'patching',
  ) => {
    if (!client.triggerLearning) return
    setTriggering(true)
    setError(null)
    setNotice(null)
    try {
      await client.triggerLearning(kind)
      setNotice(`Triggered ${kind} cycle`)
      await load({ silent: true })
    } catch (e) {
      setError((e as Error).message ?? 'Failed to trigger learning cycle')
    } finally {
      setTriggering(false)
    }
  }

  const togglePause = async () => {
    const paused = Boolean(status()?.paused || status()?.status === 'paused')
    const fn = paused ? client.resumeLearning : client.pauseLearning
    if (!fn) return
    setTogglingPause(true)
    setError(null)
    setNotice(null)
    try {
      await fn()
      setNotice(paused ? 'Scheduler resumed' : 'Scheduler paused')
      await load({ silent: true })
    } catch (e) {
      setError((e as Error).message ?? 'Failed to toggle scheduler pause')
    } finally {
      setTogglingPause(false)
    }
  }

  const approve = async (patch: Patch) => {
    setApproving(patch.id)
    setError(null)
    setNotice(null)
    try {
      await client.approvePatch(patch.id, {
        expectedHash: patch.expectedHash,
        source: patch.source,
      })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
      setNotice(`Approved ${patch.id}`)
    } catch (e) {
      setError((e as Error).message ?? 'Failed to approve patch')
    } finally {
      setApproving(null)
    }
  }

  const deny = async (patch: Patch, reason?: string) => {
    setDenying(patch.id)
    setError(null)
    setNotice(null)
    try {
      await client.denyPatch(patch.id, { source: patch.source, reason })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
      setNotice(`Denied ${patch.id}`)
    } catch (e) {
      setError((e as Error).message ?? 'Failed to deny patch')
    } finally {
      setDenying(null)
    }
  }

  const renewLease = async (lease: L5LeaseSummary, ttlMs?: number) => {
    if (!client.renewL5Lease) return
    const targetId = lease.workspaceId || lease.leaseId
    setRenewingId(lease.leaseId)
    setError(null)
    setNotice(null)
    try {
      await client.renewL5Lease(targetId, ttlMs)
      setNotice(`Renewed lease ${lease.leaseId}`)
      await load({ silent: true })
    } catch (e) {
      setError((e as Error).message ?? 'Failed to renew L5 lease')
    } finally {
      setRenewingId(null)
    }
  }

  const revokeLease = async (lease: L5LeaseSummary, reason?: string) => {
    const targetId = lease.workspaceId || lease.leaseId
    setRevoking(lease.leaseId)
    setError(null)
    setNotice(null)
    try {
      await client.revokeL5Lease(targetId, reason)
      setLeases((ls) => ls.filter((item) => item.leaseId !== lease.leaseId))
      setNotice(`Revoked lease ${lease.leaseId}`)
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
    setNotice(null)
    try {
      const next = await client.assignAutopilotWorkspace(workspaceId, opts)
      setAssignedWorkspace(next)
      setNotice(workspaceId ? `Assigned ${workspaceId}` : 'Cleared assigned workspace')
    } catch (e) {
      setError((e as Error).message ?? 'Failed to update assigned workspace')
    } finally {
      setAssigningWorkspace(false)
    }
  }

  const createWorkspace = async (input: {
    repositoryPath: string
    ttlMs?: number
    baseBranch?: string | null
  }) => {
    if (!client.allocateAgentWorkspace) return null
    setCreatingWorkspace(true)
    setError(null)
    setNotice(null)
    try {
      const ws = await client.allocateAgentWorkspace({
        repositoryPath: input.repositoryPath,
        agentId: 'autopilot',
        isolationMode: 'worktree',
        rolePolicy: 'writable',
        ttlMs: input.ttlMs,
      })
      if (client.assignAutopilotWorkspace) {
        await client.assignAutopilotWorkspace(ws.workspaceId, {
          baseBranch: input.baseBranch ?? null,
        })
      }
      setNotice(`Created and assigned workspace ${ws.workspaceId}`)
      await load({ silent: true })
      return ws
    } catch (e) {
      setError((e as Error).message ?? 'Failed to allocate workspace')
      return null
    } finally {
      setCreatingWorkspace(false)
    }
  }

  const createMiraDevWorkspace = async (input: {
    branch: string
    optIn: boolean
    ttlMs?: number
    baseBranch?: string | null
  }) => {
    if (!client.createMiraDevWorkspace) return null
    setCreatingWorkspace(true)
    setError(null)
    setNotice(null)
    try {
      const res = await client.createMiraDevWorkspace({
        branch: input.branch,
        optIn: input.optIn,
        ttlMs: input.ttlMs,
      })
      if (client.assignAutopilotWorkspace && res.workspace?.workspaceId) {
        await client.assignAutopilotWorkspace(res.workspace.workspaceId, {
          baseBranch: input.baseBranch ?? null,
        })
      }
      setNotice(`Issued L5 lease ${res.lease.leaseId} and assigned workspace`)
      await load({ silent: true })
      return res
    } catch (e) {
      setError((e as Error).message ?? 'Failed to create L5 mira-dev workspace')
      return null
    } finally {
      setCreatingWorkspace(false)
    }
  }

  const renewWorkspace = async (workspaceId: string, ttlMs?: number) => {
    if (!client.renewWorkspaceLease) return
    setRenewingId(workspaceId)
    setError(null)
    setNotice(null)
    try {
      await client.renewWorkspaceLease(workspaceId, ttlMs)
      setNotice(`Renewed workspace ${workspaceId}`)
      await load({ silent: true })
    } catch (e) {
      setError((e as Error).message ?? 'Failed to renew workspace lease')
    } finally {
      setRenewingId(null)
    }
  }

  const startCanary = async (input: { candidateId: string; traffic?: number; duration?: number }) => {
    if (!client.startCanary) return null
    setStartingCanary(true)
    setError(null)
    setNotice(null)
    try {
      const res = await client.startCanary(input)
      setNotice(`Started canary ${res.canaryId} for ${res.candidateId} at ${res.traffic}%`)
      await load({ silent: true })
      return res
    } catch (e) {
      setError((e as Error).message ?? 'Failed to start canary')
      return null
    } finally {
      setStartingCanary(false)
    }
  }

  const promoteCanary = async (id: string) => {
    if (!client.promoteCanary) return
    setCanaryBusyId(id)
    setError(null)
    setNotice(null)
    try {
      await client.promoteCanary(id)
      setNotice(`Promoted canary ${id}`)
      await load({ silent: true })
    } catch (e) {
      setError((e as Error).message ?? 'Failed to promote canary')
    } finally {
      setCanaryBusyId(null)
    }
  }

  const rollbackCanary = async (id: string) => {
    if (!client.rollbackCanary) return
    setCanaryBusyId(id)
    setError(null)
    setNotice(null)
    try {
      await client.rollbackCanary(id)
      setNotice(`Rolled back canary ${id}`)
      await load({ silent: true })
    } catch (e) {
      setError((e as Error).message ?? 'Failed to rollback canary')
    } finally {
      setCanaryBusyId(null)
    }
  }

  const benchmarkEngine = async (id: string) => {
    if (!client.benchmarkEngine) return null
    setBenchmarkingId(id)
    setError(null)
    setNotice(null)
    try {
      const res = await client.benchmarkEngine(id)
      if (res?.benchmark) {
        setEngineBenchmarks((cur) => ({ ...cur, [id]: res.benchmark }))
      }
      if (client.getEngineHealth) {
        const single = await client.getEngineHealth(id).catch(() => null)
        if (single?.health) {
          setEngineHealthMap((cur) => ({ ...cur, [id]: single.health }))
        }
      }
      setNotice(`Benchmarked ${id}: ${res.benchmark?.passed ? 'PASSED' : 'FAILED'}`)
      return res.benchmark
    } catch (e) {
      setError((e as Error).message ?? `Failed to benchmark ${id}`)
      return null
    } finally {
      setBenchmarkingId(null)
    }
  }

  const handleBusEvent = (ev: BusEvent) => {
    if (!ev?.type) return
    if (ev.type === 'engine.health') {
      const payload = ev.payload as unknown as EngineHealthReport | undefined
      if (payload && typeof payload.id === 'string' && payload.id !== 'registry') {
        setEngineHealthMap((cur) => ({ ...cur, [payload.id]: payload }))
        return
      }
      void load({ silent: true })
      return
    }
    if (ev.type === 'engine.benchmark') {
      const payload = ev.payload as unknown as EngineBenchmarkReport | undefined
      if (payload && typeof payload.id === 'string') {
        setEngineBenchmarks((cur) => ({ ...cur, [payload.id]: payload }))
      }
      return
    }
    if (
      ev.type === 'learning.updated' ||
      ev.type.startsWith('canary.') ||
      ev.type === 'engine.upgrade' ||
      ev.type === 'engine.rollback'
    ) {
      void load({ silent: true })
    }
  }

  return {
    status,
    delta,
    cycles,
    patches,
    leases,
    canaries,
    engines,
    engineHealthMap,
    engineReports: () => normalizeEngineHealthList(engineHealthMap(), engines()),
    engineBenchmarks,
    assignedWorkspace,
    availableWorkspaces,
    repoPaths,
    assigningWorkspace,
    creatingWorkspace,
    renewingId,
    loading,
    error,
    notice,
    approving,
    denying,
    revoking,
    triggering,
    togglingPause,
    canaryBusyId,
    startingCanary,
    benchmarkingId,
    evolutionRoi,
    pruningCount,
    driftStatus,
    replayingDrift,
    exportingDpo,
    load,
    triggerCycle,
    togglePause,
    approve,
    deny,
    renewLease,
    revokeLease,
    assignWorkspace,
    createWorkspace,
    createMiraDevWorkspace,
    renewWorkspace,
    startCanary,
    promoteCanary,
    rollbackCanary,
    benchmarkEngine,
    replayDrift: async (force = false) => {
      if (!client.replayEvolutionDrift) return null
      setReplayingDrift(true)
      setError(null)
      setNotice(null)
      try {
        const res = await client.replayEvolutionDrift({ force })
        setNotice(
          `Drift replay: ${res.report.drifted} checked (${res.report.clean} clean, ${res.report.regressed} regressed)`,
        )
        await load({ silent: true })
        return res.report
      } catch (e) {
        setError((e as Error).message ?? 'Failed to replay drift checks')
        return null
      } finally {
        setReplayingDrift(false)
      }
    },
    exportDpo: async (limit = 500) => {
      if (!client.exportDpoDataset) return null
      setExportingDpo(true)
      setError(null)
      setNotice(null)
      try {
        const res = await client.exportDpoDataset(limit)
        if (typeof document !== 'undefined' && typeof URL?.createObjectURL === 'function') {
          const blob = new Blob([res.content], { type: 'application/x-ndjson' })
          const url = URL.createObjectURL(blob)
          try {
            const a = document.createElement('a')
            a.href = url
            a.download = `mira-dpo-pairs-${Date.now()}.ndjson`
            document.body.appendChild(a)
            a.click()
            a.remove()
          } finally {
            URL.revokeObjectURL(url)
          }
        }
        setNotice(`Exported ${res.exported} DPO preference pairs`)
        return res
      } catch (e) {
        setError((e as Error).message ?? 'Failed to export DPO dataset')
        return null
      } finally {
        setExportingDpo(false)
      }
    },
    handleBusEvent,
    statusLabel: () => deriveAutopilotStatusLabel(status()),
    isPaused: () => Boolean(status()?.paused || status()?.status === 'paused'),
    isRunning: () => deriveAutopilotStatusLabel(status()) === 'running',
    nextRun: () => deriveNextRunAt(status()),
    lastRun: () => deriveLastRunAt(status()),
  }
}
