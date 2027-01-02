import { createSignal, onCleanup, onMount, Show, createMemo } from 'solid-js'
import {
  api,
  createSocket,
  req,
  type EngineFailingCheck,
  type EngineHealthReport,
  type PatchProposal,
  type ProposalState,
} from '../api/client'
import { toast } from '../components/Toast'
import { ApprovalQueue } from '../components/ApprovalQueue'
import { InvestigationQueue } from '../components/InvestigationQueue'
import { RecursiveLineagePanel } from '../components/RecursiveLineagePanel'
import { AutopilotPanel } from '../components/AutopilotPanel'
import { EngineHealthPanel } from '../components/EngineHealthPanel'
import { RollbackModal } from './evolution/RollbackModal'
import { SafetyFooter } from './evolution/SafetyFooter'
import { ImprovementCandidateSection } from './evolution/ImprovementCandidateSection'
import { SystemHealthCard } from './evolution/SystemHealthCard'
import { ActiveExperimentsCard } from './evolution/ActiveExperimentsCard'
import { PendingApprovalCard } from './evolution/PendingApprovalCard'
import { PlaybookGovernanceCard } from './evolution/PlaybookGovernanceCard'
import { RecentImprovementsCard } from './evolution/RecentImprovementsCard'
import { ProposalsSection } from './evolution/ProposalsSection'
import { RunCycleSection } from './evolution/RunCycleSection'
import { deriveCandidate } from './evolution/candidate'
import type { CycleResult, EngineHealth, HealthSummary, LedgerEntry } from './evolution/types'
import { canAdvance } from './evolution/helpers'

const ENGINE_IDS = ['agent', 'memory', 'planning', 'evaluation', 'learning'] as const
// ── Proposals (GET /evolution/proposals) ─────────────────────────────

/** Pipeline order for the filter pills — mirrors server ProposalState. */
const PROPOSAL_STATE_ORDER: readonly ProposalState[] = [
  'PROPOSED',
  'BENCHMARK_PENDING',
  'BENCHMARK_PASSED',
  'BENCHMARK_FAILED',
  'SECURITY_PENDING',
  'SECURITY_PASSED',
  'SECURITY_FAILED',
  'CANARY_PENDING',
  'CANARY_PASSED',
  'CANARY_FAILED',
  'PROMOTED',
  'ROLLED_BACK',
  'REJECTED',
]

export default function EvolutionPage() {
  const [engines, setEngines] = createSignal<EngineHealth[]>([])
  const [engineHealthMap, setEngineHealthMap] = createSignal<
    Record<string, EngineHealthReport> | undefined
  >(undefined)
  const [enginesLoading, setEnginesLoading] = createSignal(true)
  /** True when rows are placeholders rather than real per-engine health. */
  const [enginesSynthetic, setEnginesSynthetic] = createSignal(false)
  const [evolutionHealth, setEvolutionHealth] = createSignal<Record<string, unknown> | null>(null)
  const [ledger, setLedger] = createSignal<LedgerEntry[]>([])
  const [ledgerCount, setLedgerCount] = createSignal(0)
  const [shadowCount, setShadowCount] = createSignal(0)
  const [canaryCount, setCanaryCount] = createSignal(0)
  const [canaryRunning, setCanaryRunning] = createSignal(0)
  const [memoryEvolutionCount, setMemoryEvolutionCount] = createSignal(0)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal('')
  const [actionBusy, setActionBusy] = createSignal<string | null>(null)
  // ── Proposals (governance pipeline) ──────────────────────────────
  const [proposals, setProposals] = createSignal<PatchProposal[]>([])
  const [proposalsLoading, setProposalsLoading] = createSignal(true)
  const [proposalsUnavailable, setProposalsUnavailable] = createSignal(false)
  const [stateFilter, setStateFilter] = createSignal('')
  const [rollbackTarget, setRollbackTarget] = createSignal<PatchProposal | null>(null)
  const [rollbackReason, setRollbackReason] = createSignal('')
  const [playbookPendingCount, setPlaybookPendingCount] = createSignal(0)
  const [playbookProposalCount, setPlaybookProposalCount] = createSignal(0)
  const [roiSummary, setRoiSummary] = createSignal<{
    totalCycles: number
    promoted: number
    rolledBack: number
    successRate: number | null
    avgTimeToPromoteMs: number | null
  } | null>(null)
  const [pruningCount, setPruningCount] = createSignal(0)
  const [driftStatus, setDriftStatus] = createSignal<{ total: number; regressed: number } | null>(
    null,
  )
  const [opsNote, setOpsNote] = createSignal('')
  const [cycleFailure, setCycleFailure] = createSignal('')
  const [cycleTargetFile, setCycleTargetFile] = createSignal('')
  const [cycleResult, setCycleResult] = createSignal<CycleResult | null>(null)

  const summary = createMemo<HealthSummary>(() => {
    const healthy = engines().filter((e) => e.healthy).length
    const total = engines().length || 5
    // Pending approval from ledger verdicts. When the ledger is empty the honest
    // value is 0 — a mock "2 pending" reads as real queued work. The tiles below
    // badge themselves via `summarySynthetic`.
    const pending = ledger().filter((e) => String(e.verdict).includes('pending')).length
    const pendingDisplay = pending
    // Recent improvements = real ledger count only (no mock 7)
    const recent = ledgerCount() || ledger().length
    const active = shadowCount() + canaryCount()
    return {
      enginesHealthy: healthy,
      enginesTotal: total,
      activeExperiments: active,
      pendingApproval: pendingDisplay,
      recentImprovements: recent,
    }
  })

  const candidate = createMemo(() => deriveCandidate(proposals(), ledger()))

  /**
   * GET /evolution/proposals — tolerant by design: while the server lane is
   * undeployed (404, or the SPA fallback answering with HTML → parsed as {})
   * we degrade to a quiet inline "Proposals unavailable" note, never a page error.
   */
  const loadProposals = async () => {
    setProposalsLoading(true)
    try {
      const j = await api.listProposals()
      if (Array.isArray(j?.proposals)) {
        setProposals(j.proposals)
        setProposalsUnavailable(false)
      } else {
        setProposals([])
        setProposalsUnavailable(true)
      }
    } catch {
      setProposals([])
      setProposalsUnavailable(true)
    } finally {
      setProposalsLoading(false)
    }
  }

  /** Filter pills = states actually present in the data (plus the active one), in pipeline order. */
  const proposalStates = createMemo<ProposalState[]>(() => {
    const present = new Set<string>(proposals().map((p) => p.state))
    const active = stateFilter()
    const ordered = PROPOSAL_STATE_ORDER.filter((s) => present.has(s) || s === active)
    // forward-compat: a state added server-side later still gets a pill
    for (const s of present) {
      if (s !== active && !PROPOSAL_STATE_ORDER.includes(s as ProposalState))
        ordered.push(s as ProposalState)
    }
    return ordered
  })

  const visibleProposals = createMemo(() => {
    const f = stateFilter()
    const all = proposals()
    return f ? all.filter((p) => p.state === f) : all
  })

  let fetchAllInFlight = false
  const fetchAll = async () => {
    if (fetchAllInFlight) return
    fetchAllInFlight = true
    setLoading(true)
    setError('')
    try {
      // Parallel fetches, each tolerant
      const promises: Promise<unknown>[] = []

      promises.push(
        req<{ health?: Record<string, EngineHealthReport> } | Record<string, unknown>>(
          '/engines/health',
        )
          .then((j) => {
            const h =
              (j as { health?: Record<string, unknown> }).health ?? (j as Record<string, unknown>)
            if (h && typeof h === 'object') {
              setEngineHealthMap(h as Record<string, EngineHealthReport>)
            }
            const entries: EngineHealth[] = ENGINE_IDS.map((id) => {
              const raw = (h as Record<string, unknown>)[id] as
                | {
                    status?: string
                    healthy?: boolean
                    ok?: boolean
                    message?: string
                    failingChecks?: EngineFailingCheck[]
                    remediation?: string[]
                  }
                | undefined
              // fallback: if health is flat with engine ids, else mark healthy
              const healthy = raw
                ? (raw.healthy ??
                  raw.ok ??
                  (raw.status
                    ? String(raw.status).toLowerCase().includes('healthy') ||
                      String(raw.status) === 'ok'
                    : false))
                : false
              const status = raw?.status ? String(raw.status) : healthy ? 'Healthy' : 'Unknown'
              return {
                id,
                status,
                healthy: Boolean(healthy),
                message: raw?.message,
                failingChecks: Array.isArray(raw?.failingChecks) ? raw.failingChecks : [],
                remediation: Array.isArray(raw?.remediation) ? raw.remediation : [],
              }
            })
            // No per-engine data: report UNKNOWN, never "Healthy". Painting five
            // green rows when the backend said nothing is a false all-clear —
            // see the DataState doctrine in components/DataState.tsx.
            if (entries.length === 0) {
              setEnginesSynthetic(true)
              setEngines(ENGINE_IDS.map((id) => ({ id, status: 'Unknown', healthy: false })))
            } else {
              // If API returned healthy-ish but no per-engine breakdown, same rule.
              const hasAny = entries.some((e) => e.status)
              if (!hasAny) {
                setEnginesSynthetic(true)
                setEngines(ENGINE_IDS.map((id) => ({ id, status: 'Unknown', healthy: false })))
              } else {
                // Ensure we always show 5 rows; fill missing as Unknown, not Healthy
                const present = new Set(entries.map((e) => e.id))
                const missing = ENGINE_IDS.filter((id) => !present.has(id))
                for (const id of missing) entries.push({ id, status: 'Unknown', healthy: false })
                if (missing.length > 0) setEnginesSynthetic(true)
                else setEnginesSynthetic(false)
                setEngines(
                  entries.sort(
                    (a, b) =>
                      ENGINE_IDS.indexOf(a.id as (typeof ENGINE_IDS)[number]) -
                      ENGINE_IDS.indexOf(b.id as (typeof ENGINE_IDS)[number]),
                  ),
                )
              }
            }
          })
          .catch(() => {
            // Health endpoint unreachable: unknown, not healthy.
            setEnginesSynthetic(true)
            setEngines(ENGINE_IDS.map((id) => ({ id, status: 'Unknown', healthy: false })))
          })
          .finally(() => setEnginesLoading(false)),
      )

      promises.push(
        req<{
          ok?: boolean
          status?: string
          phase?: string
          ledger?: unknown
          observer?: unknown
        }>('/evolution/health')
          .then((j) => setEvolutionHealth(j as Record<string, unknown>))
          .catch(() => setEvolutionHealth(null)),
      )

      promises.push(
        req<{ ok?: boolean; count?: number; entries?: LedgerEntry[]; limit?: number }>(
          '/evolution/ledger?limit=50',
        )
          .then((j) => {
            const entries = Array.isArray(j.entries) ? j.entries : []
            setLedger(entries)
            setLedgerCount(typeof j.count === 'number' ? j.count : entries.length)
          })
          .catch(() => {
            setLedger([])
            setLedgerCount(0)
          }),
      )

      promises.push(
        req<{ ok?: boolean; count?: number; shadows?: unknown[] }>('/shadow/health')
          .then((j) =>
            setShadowCount(
              typeof j.count === 'number'
                ? j.count
                : Array.isArray((j as { shadows?: unknown[] }).shadows)
                  ? (j as { shadows?: unknown[] }).shadows!.length
                  : 0,
            ),
          )
          .catch(() =>
            req<{ ok?: boolean; count?: number; shadows?: unknown[] }>('/shadow')
              .then((j2) =>
                setShadowCount(
                  typeof (j2 as { count?: number }).count === 'number'
                    ? (j2 as { count?: number }).count!
                    : 0,
                ),
              )
              .catch(() => setShadowCount(0)),
          ),
      )

      promises.push(
        req<{ ok?: boolean; count?: number; running?: number }>('/canary/health')
          .then((j) => {
            setCanaryCount(typeof j.count === 'number' ? j.count : 0)
            setCanaryRunning(typeof j.running === 'number' ? j.running : 0)
          })
          .catch(() =>
            req<{ ok?: boolean; count?: number; canaries?: unknown[] }>('/canary')
              .then((j2) => {
                const c =
                  typeof (j2 as { count?: number }).count === 'number'
                    ? (j2 as { count?: number }).count!
                    : Array.isArray((j2 as { canaries?: unknown[] }).canaries)
                      ? (j2 as { canaries?: unknown[] }).canaries!.length
                      : 0
                setCanaryCount(c)
              })
              .catch(() => setCanaryCount(0)),
          ),
      )

      promises.push(
        req<{ ok?: boolean; count?: number; entries?: unknown[] }>('/memory/evolution?limit=5')
          .then((j) =>
            setMemoryEvolutionCount(
              typeof j.count === 'number'
                ? j.count
                : Array.isArray(j.entries)
                  ? j.entries.length
                  : 0,
            ),
          )
          .catch(() => setMemoryEvolutionCount(0)),
      )

      // Proposals — own signal + quiet "unavailable" fallback, never fails the page
      promises.push(loadProposals())

      promises.push(
        req<{ ok: boolean; pending: any[] }>('/playbooks/approvals/pending')
          .then((res) => {
            if (res?.ok && Array.isArray(res.pending)) setPlaybookPendingCount(res.pending.length)
          })
          .catch(() => setPlaybookPendingCount(0)),
      )
      promises.push(
        req<{ ok: boolean; proposals: any[] }>('/playbooks/proposals/list')
          .then((res) => {
            if (res?.ok && Array.isArray(res.proposals))
              setPlaybookProposalCount(res.proposals.length)
          })
          .catch(() => setPlaybookProposalCount(0)),
      )

      promises.push(
        api
          .getEvolutionRoi(30)
          .then((res) => {
            if (res?.ok && res.roi) setRoiSummary(res.roi)
          })
          .catch(() => {}),
      )
      promises.push(
        api
          .getEvolutionPruning(45)
          .then((res) => {
            if (res?.ok) setPruningCount(res.count ?? 0)
          })
          .catch(() => {}),
      )
      promises.push(
        api
          .getEvolutionDrift()
          .then((res) => {
            if (res?.ok) setDriftStatus({ total: res.total ?? 0, regressed: res.regressed ?? 0 })
          })
          .catch(() => {}),
      )

      await Promise.allSettled(promises)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      fetchAllInFlight = false
      setLoading(false)
    }
  }

  const handleReplayDrift = async (force = false) => {
    setActionBusy('drift-replay')
    setOpsNote('')
    setError('')
    try {
      const res = await api.replayEvolutionDrift({ force })
      setOpsNote(
        `Drift replay: ${res.report.drifted} checked (${res.report.clean} clean, ${res.report.regressed} regressed).`,
      )
      const driftRes = await api.getEvolutionDrift().catch(() => null)
      if (driftRes?.ok) {
        setDriftStatus({ total: driftRes.total ?? 0, regressed: driftRes.regressed ?? 0 })
      }
    } catch (e) {
      setError((e as Error).message || 'Drift replay failed')
    } finally {
      setActionBusy(null)
    }
  }

  const handleExportDpo = async () => {
    setActionBusy('dpo-export')
    setOpsNote('')
    setError('')
    try {
      const res = await api.exportDpoDataset(500)
      setOpsNote(`Exported ${res.exported} DPO preference pairs.`)
    } catch (e) {
      setError((e as Error).message || 'DPO export failed')
    } finally {
      setActionBusy(null)
    }
  }

  const navigateToPlaybooks = (tab: 'approvals' | 'proposals') => {
    window.location.hash = `/playbooks/${tab}`
    window.dispatchEvent(
      new CustomEvent('mira:navigate-workspace', {
        detail: { workspace: 'playbooks', hash: `/playbooks/${tab}` },
      }),
    )
  }

  onMount(() => {
    void fetchAll()
    const sock = createSocket({
      event: (ev) => {
        if (
          ev.type.startsWith('canary.') ||
          ev.type === 'engine.upgrade' ||
          ev.type === 'engine.rollback' ||
          ev.type === 'learning.updated'
        ) {
          void fetchAll()
        }
      },
    })
    sock.connect()
    onCleanup(() => sock.disconnect())
  })

  const c = () => candidate()

  async function runShadow() {
    setActionBusy('shadow')
    try {
      const active = c()
      const target = (
        active?.affectedEngine?.toLowerCase().replace(' engine', '') || 'planning'
      ).trim()
      const patchPayload =
        active?.targetFile && active?.diff
          ? { patch: { targetFile: active.targetFile, change: active.diff } }
          : {}
      const j = await req<{ ok?: boolean; error?: string; shadowId?: string }>('/shadow/start', {
        method: 'POST',
        body: JSON.stringify({ candidateEngineId: target, ...patchPayload }),
      })
      if (j.ok === false) throw new Error(j.error ?? 'shadow failed')
      toast.success(`Shadow started ${j.shadowId ?? target} — isolated run`)
      void fetchAll()
    } catch (e) {
      toast.error(`Shadow failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  async function approveCanary() {
    const active = c()
    if (!active) return
    const rawId = active.rawId
    const target = (
      active.affectedEngine?.toLowerCase().replace(' engine', '') || 'planning'
    ).trim()
    setActionBusy('canary')
    try {
      if (active.sourceKind === 'proposal') {
        if (canAdvance(active.status) && active.status !== 'CANARY_PENDING') {
          await api.advanceProposal(rawId)
        }
        const j2 = await api.startCanary({
          candidateId: target,
          traffic: 5,
          proposalId: rawId,
        })
        toast.success(`Canary ${j2.canaryId ?? target} at 5% for proposal ${rawId}`)
      } else {
        if (rawId && !active.settled) {
          const j = await req<{
            ok?: boolean
            approved?: boolean
            reason?: string
            error?: string
          }>(`/evolution/approve/${encodeURIComponent(rawId)}`, {
            method: 'POST',
            body: JSON.stringify({ approver: 'human' }),
          })
          if (j.ok === false || j.approved === false) {
            throw new Error(j.reason ?? j.error ?? `Approval failed for ${rawId}`)
          }
          toast.success(`Approved ${rawId} — starting canary`)
        }
        const j2 = await api.startCanary({ candidateId: target, traffic: 5 })
        toast.success(`Canary ${j2.canaryId ?? target} at 5% — monitoring`)
      }
      void fetchAll()
    } catch (e) {
      toast.error(`Canary failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  async function rollbackCandidate() {
    const active = c()
    if (!active) return
    const rawId = active.rawId
    setActionBusy('rollback')
    try {
      if (active.sourceKind === 'proposal') {
        await api.rollbackProposal(rawId, 'human triggered rollback via Evolution UI')
      } else {
        const j = await req<{ ok?: boolean; error?: string }>(
          `/evolution/rollback/${encodeURIComponent(rawId)}`,
          { method: 'POST' },
        )
        if (j.ok === false) throw new Error(j.error ?? `Rollback failed for ${rawId}`)
      }
      toast.success(`Rolled back ${rawId}`)
      void fetchAll()
    } catch (e) {
      toast.error(`Rollback failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  async function rejectCandidate() {
    const active = c()
    if (!active) return
    const rawId = active.rawId
    setActionBusy('reject')
    try {
      if (rawId) {
        if (active.sourceKind === 'proposal') {
          await api.rollbackProposal(rawId, 'human rejected via Evolution UI')
          toast.success(`Rejected ${rawId}`)
        } else {
          // Rollback is the authoritative reject action — let its failures surface
          // instead of being swallowed by a no-op catch.
          await req(`/evolution/rollback/${encodeURIComponent(rawId)}`, { method: 'POST' })
          // Memory recording is best-effort: a failure here must not mask the
          // (already successful) rollback, but it should still be visible.
          const remembered = await req('/memory/evolution/remember', {
            method: 'POST',
            body: JSON.stringify({
              type: 'rejected',
              proposal: { id: rawId, title: active.title },
              reason: 'human rejected via Evolution UI',
            }),
          })
            .then(() => true)
            .catch(() => false)
          if (remembered) {
            toast.success(`Rejected ${rawId} — rolled back and recorded in memory`)
          } else {
            toast.error(`Rejected ${rawId} and rolled back, but failed to record in memory`)
          }
        }
      }
      void fetchAll()
    } catch (e) {
      toast.error(`Reject failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  async function runCycle() {
    const failure = cycleFailure().trim()
    if (!failure) {
      toast.error('Describe the issue or improvement goal to run an evolution cycle')
      return
    }
    const target = cycleTargetFile().trim()
    setActionBusy('cycle')
    try {
      const res = await api.coordinateEvolution({
        failure,
        ...(target ? { changedFiles: [target] } : {}),
      })
      setCycleResult(res.cycle)
      toast.success(`Evolution cycle ${res.cycle.cycleId}: ${res.cycle.state}`)
      void fetchAll()
    } catch (e) {
      toast.error(`Evolution cycle failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  // ── Proposal actions — each re-fetches the list on settle ────────
  async function advanceOne(p: PatchProposal) {
    setActionBusy(`advance:${p.id}`)
    try {
      const j = await api.advanceProposal(p.id)
      const next = j?.proposal?.state
      toast.success(next ? `Advanced ${p.id} → ${next}` : `Advanced ${p.id}`)
      void loadProposals()
    } catch (e) {
      toast.error(`Advance failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  async function promoteOne(p: PatchProposal) {
    setActionBusy(`promote:${p.id}`)
    try {
      const j = await api.promoteProposal(p.id)
      if (j?.applied) toast.success(j.prUrl ? `Promoted ${p.id} — ${j.prUrl}` : `Promoted ${p.id}`)
      else toast.error(`Promote not applied for ${p.id}`)
      void loadProposals()
    } catch (e) {
      toast.error(`Promote failed: ${(e as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  function rollbackOne(p: PatchProposal) {
    setRollbackReason('')
    setRollbackTarget(p)
  }

  async function confirmRollback(e?: Event) {
    e?.preventDefault()
    const target = rollbackTarget()
    if (!target) return
    const trimmed = rollbackReason().trim()
    if (!trimmed) {
      toast.error('Rollback needs a reason')
      return
    }
    setRollbackTarget(null)
    setActionBusy(`rollback:${target.id}`)
    try {
      await api.rollbackProposal(target.id, trimmed)
      toast.success(`Rolled back ${target.id}`)
      void loadProposals()
    } catch (err) {
      toast.error(`Rollback failed: ${(err as Error).message}`)
    } finally {
      setActionBusy(null)
    }
  }

  return (
    <div
      data-slot="evolution-page"
      style={{
        flex: '1',
        display: 'flex',
        'flex-direction': 'column',
        overflow: 'auto',
        background: 'var(--bg-canvas)',
        'min-width': '0',
      }}
    >
      <div class="scroll" style={{ flex: '1', overflow: 'auto', padding: '18px 14px 28px' }}>
        <div
          style={{
            'max-width': '980px',
            margin: '0 auto',
            display: 'flex',
            'flex-direction': 'column',
            gap: '14px',
          }}
        >
          {/* Header */}
          <div
            class="card"
            style={{
              padding: '14px 16px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '10px',
              background: 'var(--bg-surface)',
            }}
          >
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '10px',
                'flex-wrap': 'wrap',
                'justify-content': 'space-between',
              }}
            >
              <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
                <div
                  style={{
                    width: '28px',
                    height: '28px',
                    'border-radius': '8px',
                    background: 'var(--grad-brand)',
                    display: 'grid',
                    'place-items': 'center',
                    color: 'var(--on-accent)',
                    'font-weight': '800',
                    'font-size': '14px',
                    flex: 'none',
                  }}
                  aria-hidden="true"
                >
                  ✦
                </div>
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-lg)',
                      'font-weight': '700',
                      'letter-spacing': '-0.02em',
                    }}
                  >
                    MIRA EVOLUTION
                  </div>
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-subtle)',
                      'line-height': '1.4',
                    }}
                  >
                    Two governed tracks: Proposals (code-patch PRs) &amp; Engine Canaries (shadow →
                    5% traffic gate) ·{' '}
                    <span style={{ color: 'var(--fg-faint)', 'font-family': 'var(--font-mono)' }}>
                      nvidia primary · colibri opportunistic
                    </span>
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '10px', 'align-items': 'center' }}>
                <span
                  style={{
                    'font-family': 'var(--font-mono)',
                    'font-size': 'var(--fs-2xs)',
                    color: loading() ? 'var(--warn)' : 'var(--fg-subtle)',
                  }}
                >
                  {loading() ? 'Syncing…' : 'Ready'}
                </span>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => void fetchAll()}
                  disabled={loading()}
                  aria-busy={loading() ? 'true' : 'false'}
                  style={{
                    padding: '6px 10px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    'min-height': '32px',
                  }}
                >
                  ↻ Refresh
                </button>
              </div>
            </div>
            <Show when={error()}>
              <div class="alert" role="alert" style={{ 'font-size': 'var(--fs-xs)' }}>
                ⚠ {error()}
              </div>
            </Show>
          </div>

          <section
            class="card"
            aria-label="Evolution ROI, drift replay, and DPO export"
            style={{
              padding: '12px 14px',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '12px',
              'flex-wrap': 'wrap',
            }}
          >
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
              <div style={{ 'font-size': 'var(--fs-sm)', 'font-weight': 600 }}>
                ROI, Drift Replay &amp; Training Export
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--ink-3)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                cycles:{roiSummary()?.totalCycles ?? 0} · promoted:{roiSummary()?.promoted ?? 0} ·
                rollback:{roiSummary()?.rolledBack ?? 0} · success:
                {roiSummary()?.successRate != null
                  ? `${Math.round(roiSummary()!.successRate! * 100)}%`
                  : '—'}{' '}
                · drift:{driftStatus()?.total ?? 0} ({driftStatus()?.regressed ?? 0} regressed) ·
                pruning:{pruningCount()}
              </div>
              <Show when={opsNote()}>
                <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--ok)' }}>{opsNote()}</div>
              </Show>
            </div>
            <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
              <button
                type="button"
                class="btn"
                disabled={actionBusy() === 'dpo-export'}
                onClick={() => void handleExportDpo()}
              >
                {actionBusy() === 'dpo-export' ? 'Exporting…' : 'Export DPO'}
              </button>
              <button
                type="button"
                class="btn"
                disabled={actionBusy() === 'drift-replay'}
                onClick={() => void handleReplayDrift(false)}
              >
                {actionBusy() === 'drift-replay' ? 'Replaying…' : 'Replay Drift'}
              </button>
            </div>
          </section>

          {/* Dashboard grid per spec: System Health, Active Experiments, Pending Approval, Recent Improvements */}
          <div
            style={{
              display: 'grid',
              'grid-template-columns': 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '12px',
            }}
          >
            {/* System Health */}
            <SystemHealthCard
              engines={engines}
              engineHealthMap={engineHealthMap}
              enginesLoading={enginesLoading}
              enginesSynthetic={enginesSynthetic}
              evolutionHealth={evolutionHealth}
              summary={summary}
            />

            {/* Active Experiments */}
            <ActiveExperimentsCard
              canaryCount={canaryCount}
              canaryRunning={canaryRunning}
              shadowCount={shadowCount}
              summary={summary}
            />

            {/* Pending Approval */}
            <PendingApprovalCard summary={summary} />

            {/* Operator Approval Queue — §18: the surface for the human
                approval authority. Renders the server's durable pending
                queue; approve/deny carry the session token server-side. */}
            <ApprovalQueue />

            {/* Playbook Operational Governance & Revisions Card */}
            <PlaybookGovernanceCard
              navigateToPlaybooks={navigateToPlaybooks}
              playbookPendingCount={playbookPendingCount}
              playbookProposalCount={playbookProposalCount}
            />

            {/* §24: open investigations — proposals with no honest fix yet,
                surfaced with what is needed to act on them. */}
            <InvestigationQueue />

            {/* Recent Improvements */}
            <RecentImprovementsCard
              ledgerCount={ledgerCount}
              memoryEvolutionCount={memoryEvolutionCount}
              summary={summary}
            />
          </div>

          {/* Improvement Candidate */}
          <ImprovementCandidateSection
            c={c}
            actionBusy={actionBusy}
            ledger={ledger}
            fetchAll={fetchAll}
            runShadow={runShadow}
            approveCanary={approveCanary}
            rollbackCandidate={rollbackCandidate}
            rejectCandidate={rejectCandidate}
          />

          {/* Run Evolution Cycle (Coordinator: Observe → Diagnose → Synthesize → Verify → Governance) */}
          <RunCycleSection
            actionBusy={actionBusy}
            cycleFailure={cycleFailure}
            setCycleFailure={setCycleFailure}
            cycleTargetFile={cycleTargetFile}
            setCycleTargetFile={setCycleTargetFile}
            cycleResult={cycleResult}
            runCycle={runCycle}
          />

          {/* AIDE² Recursive Self-Improvement Lineage Tree & Bandit Telemetry */}
          <RecursiveLineagePanel onMutated={() => void fetchAll()} />

          {/* Proposals — governance pipeline (GET /evolution/proposals) */}
          <ProposalsSection
            actionBusy={actionBusy}
            proposals={proposals}
            proposalsLoading={proposalsLoading}
            proposalsUnavailable={proposalsUnavailable}
            stateFilter={stateFilter}
            setStateFilter={setStateFilter}
            proposalStates={proposalStates}
            visibleProposals={visibleProposals}
            loadProposals={loadProposals}
            advanceOne={advanceOne}
            promoteOne={promoteOne}
            rollbackOne={rollbackOne}
          />

          {/* Autopilot & Canary Control Loop */}
          <AutopilotPanel />

          {/* All Modular Engine Diagnostics */}
          <EngineHealthPanel
            compact
            healthMap={engineHealthMap()}
            onRefresh={() => void fetchAll()}
          />

          {/* Safety footer */}
          <SafetyFooter />
        </div>
      </div>

      {/* Rollback Reason Modal */}
      <Show when={rollbackTarget()}>
        {(target) => (
          <RollbackModal
            target={target()}
            reason={rollbackReason()}
            onReason={setRollbackReason}
            onClose={() => setRollbackTarget(null)}
            onConfirm={confirmRollback}
          />
        )}
      </Show>
    </div>
  )
}
