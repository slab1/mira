import { createSignal, onCleanup, onMount, Show, For, createMemo } from 'solid-js'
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
import { DataStateBadge } from '../components/DataState'
import { safeHttpHref } from '../components/researchHelpers'
import { ApprovalQueue } from '../components/ApprovalQueue'
import { InvestigationQueue } from '../components/InvestigationQueue'
import { RecursiveLineagePanel } from '../components/RecursiveLineagePanel'
import { AutopilotPanel } from '../components/AutopilotPanel'
import { EngineHealthPanel } from '../components/EngineHealthPanel'

type EngineHealth = {
  id: string
  status: string
  healthy: boolean
  message?: string
  failingChecks?: EngineFailingCheck[]
  remediation?: string[]
}
type LedgerEntry = {
  id: string
  title?: string
  type?: string
  risk?: string
  priority?: string
  affectedEngine?: string
  verdict?: string
  evidence?: unknown
  createdAt?: number
}

type HealthSummary = {
  enginesHealthy: number
  enginesTotal: number
  activeExperiments: number
  pendingApproval: number
  recentImprovements: number
}

const ENGINE_IDS = ['agent', 'memory', 'planning', 'evaluation', 'learning'] as const
const ENGINE_LABELS: Record<string, string> = {
  agent: 'Agent Engine',
  memory: 'Memory Engine',
  planning: 'Planning Engine',
  evaluation: 'Evaluation Engine',
  learning: 'Learning Engine',
}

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

/**
 * Advance is only meaningful while a proposal is still moving through the
 * pipeline (PROPOSED → benchmark → security → canary). Terminal states
 * (PROMOTED / REJECTED / ROLLED_BACK) and *_FAILED gates cannot advance.
 * Maps the spec's PROPOSED/BENCHMARKED/SECURITY_APPROVED/CANARY_PASSED onto
 * the committed server union (…_PENDING / …_PASSED).
 */
const ADVANCEABLE_STATES: readonly ProposalState[] = [
  'PROPOSED',
  'BENCHMARK_PENDING',
  'BENCHMARK_PASSED',
  'SECURITY_PENDING',
  'SECURITY_PASSED',
  'CANARY_PENDING',
  'CANARY_PASSED',
]
const canAdvance = (state: string | undefined) =>
  ADVANCEABLE_STATES.includes((state ?? '') as ProposalState)

/** Semantic color for proposal pipeline state — rendered as unboxed text. */
function stateTextColor(state: string | undefined): string {
  const s = state ?? ''
  if (s === 'PROMOTED' || s.endsWith('_PASSED')) return 'var(--ok)'
  if (s === 'ROLLED_BACK' || s.endsWith('_FAILED')) return 'var(--danger)'
  if (s.endsWith('_PENDING')) return 'var(--warn)'
  if (s === 'PROPOSED') return 'var(--accent)'
  return 'var(--fg-subtle)'
}

/** Semantic color for proposal severity — rendered as unboxed text. */
function severityTextColor(severity: string | undefined): string {
  const s = (severity ?? '').toLowerCase()
  if (s === 'high' || s === 'critical') return 'var(--danger)'
  if (s === 'medium' || s === 'mid') return 'var(--warn)'
  if (s === 'low') return 'var(--ok)'
  return 'var(--fg-subtle)'
}

/** epoch ms (or s) → local timestamp; malformed values degrade to a dash. */
function fmtProposalTime(ts: number | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const ms = ts < 1e12 ? ts * 1000 : ts
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ts)
  }
}

function Dot(props: { healthy: boolean | null; label?: string }) {
  const color = () =>
    props.healthy === true
      ? 'var(--ok)'
      : props.healthy === false
        ? 'var(--danger)'
        : 'var(--fg-faint)'
  return (
    <span
      style={{
        display: 'inline-block',
        width: '8px',
        height: '8px',
        'border-radius': '50%',
        background: color(),
        'box-shadow': props.healthy === true ? '0 0 0 4px var(--ok-soft)' : 'none',
        flex: 'none',
      }}
      aria-hidden="true"
    />
  )
}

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
  const [evidenceOpen, setEvidenceOpen] = createSignal(false)
  const [diffOpen, setDiffOpen] = createSignal(false)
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
  const [driftStatus, setDriftStatus] = createSignal<{ total: number; regressed: number } | null>(null)
  const [opsNote, setOpsNote] = createSignal('')
  const [cycleFailure, setCycleFailure] = createSignal('')
  const [cycleTargetFile, setCycleTargetFile] = createSignal('')
  const [cycleResult, setCycleResult] = createSignal<{
    cycleId: string
    state: string
    verdict?: string
    synthesized?: boolean
    hasCandidate?: boolean
    variantMaterialized?: boolean
    governanceProposalId?: string
    shadowId?: string
    error?: string
  } | null>(null)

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

  const candidate = createMemo(() => {
    // 1. Check proposals from the governance pipeline
    const activeProposal =
      proposals().find(
        (p) => canAdvance(p.state) || p.state === 'PROPOSED' || p.state.endsWith('_PENDING'),
      ) || (proposals().length > 0 ? proposals()[0] : null)
    if (activeProposal) {
      const bench = activeProposal.metadata?.benchmark as
        { summary?: string; deltaPct?: number; passed?: boolean } | undefined
      const sec = activeProposal.metadata?.security as { passed?: boolean } | undefined
      const statusStr = String(activeProposal.state ?? 'PROPOSED')
      const settled =
        statusStr === 'PROMOTED' || statusStr === 'ROLLED_BACK' || statusStr === 'REJECTED'
      return {
        sourceKind: 'proposal' as const,
        rawId: String(activeProposal.id),
        id: String(activeProposal.id).replace(/^#?/, '#'),
        title: activeProposal.reason || `Proposal ${activeProposal.id}`,
        type: activeProposal.kind || 'Quality',
        evidence: activeProposal.reason || 'Proposal submitted for evaluation',
        affectedEngine: activeProposal.kind
          ? `${activeProposal.kind.charAt(0).toUpperCase() + activeProposal.kind.slice(1)} Engine`
          : 'Core Engine',
        targetFile: activeProposal.targetFile ?? null,
        risk: activeProposal.severity || 'Medium',
        expectedImpact: activeProposal.targetFile
          ? `Target: ${activeProposal.targetFile}`
          : activeProposal.reason || 'Evaluation in progress',
        status: statusStr,
        settled,
        benchmark: bench?.summary
          ? bench.summary
          : typeof bench?.deltaPct === 'number'
            ? `${bench.deltaPct >= 0 ? '+' : ''}${bench.deltaPct.toFixed(1)}%`
            : '—',
        regression: 0,
        security: sec?.passed === false ? 'Failed' : 'Passed',
        diff: activeProposal.change || null,
        isMock: false,
      }
    }

    // 2. Check real ledger entries
    if (ledger().length > 0) {
      const top = ledger()[0]
      const evObj =
        top.evidence && typeof top.evidence === 'object' && !Array.isArray(top.evidence)
          ? (top.evidence as Record<string, unknown>)
          : null
      const extractedDiff =
        typeof evObj?.patch === 'string'
          ? evObj.patch
          : typeof (evObj?.candidate as { patch?: unknown } | undefined)?.patch === 'string'
            ? String((evObj?.candidate as { patch: string }).patch)
            : null
      const extractedFile =
        typeof evObj?.targetFile === 'string'
          ? evObj.targetFile
          : typeof (evObj?.candidate as { targetFile?: unknown } | undefined)?.targetFile ===
              'string'
            ? String((evObj?.candidate as { targetFile: string }).targetFile)
            : null
      const statusStr = String(top.verdict ?? 'Verified')
      const lower = statusStr.toLowerCase()
      const settled =
        lower.includes('promot') || lower.includes('rollback') || lower.includes('reject')
      return {
        sourceKind: 'ledger' as const,
        rawId: String(top.id),
        id: String(top.id).replace(/^#?/, '#'),
        title: String(top.title ?? `Candidate ${top.id}`),
        type: String(top.type ?? 'Quality'),
        evidence:
          typeof top.evidence === 'string'
            ? top.evidence
            : top.evidence
              ? JSON.stringify(top.evidence)
              : 'Ledger record',
        affectedEngine: String(top.affectedEngine ?? 'Planning Engine'),
        targetFile: extractedFile,
        risk: String(top.risk ?? 'Low'),
        expectedImpact: 'Ledger verified change',
        status: statusStr,
        settled,
        benchmark: '—',
        regression: 0,
        security: 'Passed',
        diff: extractedDiff,
        isMock: false,
      }
    }

    return null
  })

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

  const displayCandidate = () => c()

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
              <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--ink-3)', 'font-family': 'var(--font-mono)' }}>
                cycles:{roiSummary()?.totalCycles ?? 0} · promoted:{roiSummary()?.promoted ?? 0} · rollback:{roiSummary()?.rolledBack ?? 0} · success:{roiSummary()?.successRate != null ? `${Math.round(roiSummary()!.successRate! * 100)}%` : '—'} · drift:{driftStatus()?.total ?? 0} ({driftStatus()?.regressed ?? 0} regressed) · pruning:{pruningCount()}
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
            <section
              class="card"
              aria-labelledby="evolution-health-title"
              style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                }}
              >
                <div
                  id="evolution-health-title"
                  style={{
                    'font-size': 'var(--fs-xs)',
                    'font-weight': '700',
                    'letter-spacing': '0.04em',
                    'text-transform': 'uppercase',
                    color: 'var(--fg-muted)',
                  }}
                >
                  System Health
                </div>
                <Show when={enginesSynthetic()}>
                  <DataStateBadge state="demo" />
                </Show>
              </div>
              <Show when={enginesLoading()}>
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <div class="skeleton" style={{ height: '14px', width: '80%' }} />
                  <div class="skeleton" style={{ height: '14px', width: '70%' }} />
                  <div class="skeleton" style={{ height: '14px', width: '60%' }} />
                </div>
              </Show>
              <Show when={!enginesLoading()}>
                <div
                  style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}
                  role="list"
                  aria-label="Engine health"
                >
                  <For each={engines()}>
                    {(e) => (
                      <div
                        role="listitem"
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '4px',
                          padding: '6px 8px',
                          'border-radius': 'var(--r-md)',
                          background: e.healthy ? 'var(--ok-soft)' : 'var(--bg-app)',
                          border: `1px solid ${e.healthy ? 'var(--ok-border)' : 'var(--border)'}`,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
                          }}
                        >
                          <span
                            style={{
                              'font-size': 'var(--fs-sm)',
                              'font-weight': '600',
                              color: 'var(--fg)',
                            }}
                          >
                            {ENGINE_LABELS[e.id] ?? e.id}
                          </span>
                          <span
                            style={{
                              display: 'inline-flex',
                              'align-items': 'center',
                              gap: '6px',
                              'font-size': 'var(--fs-xs)',
                              'font-weight': '600',
                              color: e.healthy ? 'var(--ok)' : 'var(--warn)',
                              'font-family': 'var(--font-mono)',
                            }}
                          >
                            <Dot healthy={e.healthy} /> {e.status}
                          </span>
                        </div>
                        <Show when={!e.healthy && (e.failingChecks?.length ?? 0) > 0}>
                          <div
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              color: 'var(--warn)',
                              'line-height': '1.4',
                            }}
                          >
                            {e.failingChecks![0].name}: {e.failingChecks![0].detail} — Fix:{' '}
                            {e.failingChecks![0].remediation}
                          </div>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                  'font-variant-numeric': 'tabular-nums',
                }}
              >
                {summary().enginesHealthy}/{summary().enginesTotal} core healthy
                <Show when={engineHealthMap()}>
                  {(hm) => {
                    const modEntries = () => Object.entries(hm()).filter(([k]) => k !== 'registry')
                    const modOk = () =>
                      modEntries().filter(([, v]) => v?.status === 'healthy').length
                    return (
                      <>
                        {' '}
                        · {modOk()}/{modEntries().length} modular
                      </>
                    )
                  }}
                </Show>{' '}
                ·{' '}
                <span style={{ color: 'var(--fg-subtle)' }}>
                  {evolutionHealth()
                    ? String((evolutionHealth() as { phase?: string }).phase ?? 'Phase 2 Safety')
                    : 'nvidia primary'}
                </span>
              </div>
            </section>

            {/* Active Experiments */}
            <section
              class="card"
              aria-labelledby="evolution-active-title"
              style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}
            >
              <div
                id="evolution-active-title"
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-muted)',
                }}
              >
                Active Experiments
              </div>
              <div
                style={{
                  'font-size': '32px',
                  'font-weight': '800',
                  'letter-spacing': '-0.03em',
                  color: 'var(--fg)',
                  'line-height': '1',
                  'font-variant-numeric': 'tabular-nums',
                }}
              >
                {summary().activeExperiments}
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'line-height': '1.5',
                  'font-variant-numeric': 'tabular-nums',
                }}
              >
                Shadow {shadowCount()} · Canary {canaryCount()}{' '}
                {canaryRunning() ? `(${canaryRunning()} running)` : ''} · Experiments isolated — no
                prod side-effects
              </div>
              <div class="meta-inline" style={{ 'margin-top': '2px' }}>
                <span>Shadow isolated</span>
                <span aria-hidden="true">·</span>
                <span>Canary 5% traffic gate</span>
              </div>
            </section>

            {/* Pending Approval */}
            <section
              class="card"
              aria-labelledby="evolution-pending-title"
              style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}
            >
              <div
                id="evolution-pending-title"
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-muted)',
                }}
              >
                Pending Approval
              </div>
              <div
                style={{
                  'font-size': '32px',
                  'font-weight': '800',
                  'letter-spacing': '-0.03em',
                  color: 'var(--warn)',
                  'line-height': '1',
                  'font-variant-numeric': 'tabular-nums',
                }}
              >
                {summary().pendingApproval}
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'line-height': '1.5',
                }}
              >
                High-risk changes require human approval — autonomy L0–5, fail-closed guardrails
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                MIRA_STRICT_AUTH gate for promote/canary · ledger verdicts pending_approval
              </div>
            </section>

            {/* Operator Approval Queue — §18: the surface for the human
                approval authority. Renders the server's durable pending
                queue; approve/deny carry the session token server-side. */}
            <ApprovalQueue />

            {/* Playbook Operational Governance & Revisions Card */}
            <section
              class="card"
              aria-labelledby="evolution-playbook-governance-title"
              style={{
                padding: '16px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '12px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '10px',
                  'flex-wrap': 'wrap',
                }}
              >
                <div>
                  <div
                    id="evolution-playbook-governance-title"
                    style={{
                      'font-size': 'var(--fs-sm)',
                      'font-weight': '700',
                      'letter-spacing': '-0.01em',
                      color: 'var(--fg)',
                    }}
                  >
                    Playbook Governance & Evolution
                  </div>
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-subtle)',
                      'margin-top': '2px',
                    }}
                  >
                    Version-controlled YAML procedures, 2-person approval gates, and HMAC-SHA256
                    audit receipts.
                  </div>
                </div>
                <div
                  style={{
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-muted)',
                    'font-family': 'var(--font-mono)',
                    'font-variant-numeric': 'tabular-nums',
                  }}
                >
                  <span>{playbookPendingCount()} pending review</span>
                  <span style={{ margin: '0 6px', color: 'var(--fg-faint)' }}>·</span>
                  <span>{playbookProposalCount()} proposals</span>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                <button
                  type="button"
                  class="btn btn-primary"
                  onClick={() => navigateToPlaybooks('approvals')}
                  style={{
                    padding: '8px 14px',
                    'font-size': 'var(--fs-xs)',
                    'font-weight': '600',
                  }}
                >
                  Review Playbook Revisions →
                </button>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => navigateToPlaybooks('proposals')}
                  style={{
                    padding: '8px 14px',
                    'font-size': 'var(--fs-xs)',
                    'font-weight': '600',
                    border: '1px solid var(--border)',
                  }}
                >
                  Evolution Proposals →
                </button>
              </div>
            </section>

            {/* §24: open investigations — proposals with no honest fix yet,
                surfaced with what is needed to act on them. */}
            <InvestigationQueue />

            {/* Recent Improvements */}
            <section
              class="card"
              aria-labelledby="evolution-recent-title"
              style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}
            >
              <div
                id="evolution-recent-title"
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-muted)',
                }}
              >
                Recent Improvements
              </div>
              <div
                style={{
                  'font-size': '32px',
                  'font-weight': '800',
                  'letter-spacing': '-0.03em',
                  color: 'var(--accent)',
                  'line-height': '1',
                  'font-variant-numeric': 'tabular-nums',
                }}
              >
                {summary().recentImprovements}
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'line-height': '1.5',
                }}
              >
                Ledger entries · Verify → Shadow → Canary → Promote · Rollback visible
              </div>
              <div class="meta-inline" style={{ 'margin-top': '2px' }}>
                <span>
                  Ledger <strong style={{ color: 'var(--fg)' }}>{ledgerCount()}</strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  Memory <strong style={{ color: 'var(--fg)' }}>{memoryEvolutionCount()}</strong>
                </span>
              </div>
            </section>
          </div>

          {/* Improvement Candidate */}
          <Show
            when={c()}
            fallback={
              <section
                class="card"
                style={{
                  padding: '24px',
                  display: 'flex',
                  'flex-direction': 'column',
                  'align-items': 'center',
                  gap: '12px',
                  border: '1px solid var(--border)',
                  background: 'var(--bg-surface)',
                  'text-align': 'center',
                }}
              >
                <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                  <DataStateBadge state="live" />
                  <span
                    style={{
                      'font-size': 'var(--fs-sm)',
                      'font-weight': '700',
                      color: 'var(--fg)',
                      'font-family': 'var(--font-mono)',
                      'letter-spacing': '0.04em',
                    }}
                  >
                    NO ACTIVE EXPERIMENT UNDER EVALUATION
                  </span>
                </div>
                <p
                  style={{
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-subtle)',
                    'max-width': '480px',
                    margin: '0',
                    'line-height': '1.6',
                  }}
                >
                  Mira's self-evolution engine requires empirical verification before mutating core
                  capabilities. No proposals or shadow benchmarks are currently running. Run a
                  shadow benchmark to evaluate candidate improvements.
                </p>
                <div
                  style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '4px' }}
                >
                  <button
                    type="button"
                    class="btn btn-primary"
                    onClick={() => void runShadow()}
                    disabled={actionBusy() !== null}
                    style={{ padding: '8px 16px', 'font-size': 'var(--fs-xs)' }}
                  >
                    {actionBusy() === 'shadow' ? 'Running Shadow...' : 'Run Planning Benchmark'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => void fetchAll()}
                    style={{ padding: '8px 14px', 'font-size': 'var(--fs-xs)' }}
                  >
                    Refresh Status
                  </button>
                </div>
              </section>
            }
          >
            <section
              class="card"
              aria-labelledby="improvement-candidate-title"
              style={{
                padding: '16px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '12px',
                border: '1px solid var(--accent-border)',
                'box-shadow': '0 0 0 4px var(--accent-soft)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'flex-start',
                  'justify-content': 'space-between',
                  gap: '12px',
                  'flex-wrap': 'wrap',
                }}
              >
                <div>
                  <div
                    id="improvement-candidate-title"
                    style={{
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '800',
                      'letter-spacing': '0.06em',
                      'text-transform': 'uppercase',
                      color: 'var(--accent)',
                      'font-family': 'var(--font-mono)',
                    }}
                  >
                    IMPROVEMENT {c()!.id}
                  </div>
                  <div
                    style={{
                      'font-size': 'var(--fs-lg)',
                      'font-weight': '700',
                      'letter-spacing': '-0.02em',
                      color: 'var(--fg)',
                      'margin-top': '4px',
                    }}
                  >
                    {c()!.title}
                  </div>
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-subtle)',
                      'margin-top': '2px',
                      'font-family': 'var(--font-mono)',
                    }}
                  >
                    Type: {c()!.type} · Evidence: {c()!.evidence} · Engine: {c()!.affectedEngine}
                  </div>
                </div>
                <span
                  style={{
                    'font-family': 'var(--font-mono)',
                    'font-size': 'var(--fs-xs)',
                    'font-weight': '700',
                    color:
                      c()!.status.toLowerCase().includes('verif') ||
                      c()!.status.toLowerCase().includes('pass')
                        ? 'var(--ok)'
                        : c()!.status.toLowerCase().includes('pend')
                          ? 'var(--warn)'
                          : 'var(--fg-muted)',
                    'white-space': 'nowrap',
                  }}
                  aria-label={`Status ${c()!.status}`}
                >
                  {c()!.status}
                </span>
              </div>

              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(auto-fit, minmax(160px, 1fr))',
                  gap: '12px',
                  padding: '10px 12px',
                  background: 'var(--bg-app)',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                  'font-size': 'var(--fs-sm)',
                }}
              >
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-faint)',
                    }}
                  >
                    Risk
                  </div>
                  <div
                    style={{
                      'font-weight': '600',
                      color: c()!.risk === 'Medium' ? 'var(--warn)' : 'var(--fg)',
                      'margin-top': '2px',
                    }}
                  >
                    {c()!.risk}
                  </div>
                </div>
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-faint)',
                    }}
                  >
                    Expected impact
                  </div>
                  <div
                    style={{
                      'font-weight': '500',
                      color: 'var(--fg-muted)',
                      'margin-top': '2px',
                      'font-size': 'var(--fs-xs)',
                      'line-height': '1.5',
                    }}
                  >
                    {c()!.expectedImpact}
                  </div>
                </div>
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-faint)',
                    }}
                  >
                    Benchmark
                  </div>
                  <div
                    style={{
                      'font-weight': '700',
                      color: 'var(--ok)',
                      'font-family': 'var(--font-mono)',
                      'font-variant-numeric': 'tabular-nums',
                      'margin-top': '2px',
                    }}
                  >
                    {c()!.benchmark}
                  </div>
                </div>
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-faint)',
                    }}
                  >
                    Regression / Security
                  </div>
                  <div
                    class="meta-inline"
                    style={{
                      'margin-top': '2px',
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '600',
                      color: 'var(--ok)',
                    }}
                  >
                    <span>reg {c()!.regression}</span>
                    <span aria-hidden="true" style={{ color: 'var(--fg-faint)' }}>
                      ·
                    </span>
                    <span>{c()!.security}</span>
                  </div>
                </div>
              </div>

              {/* Actions per spec: View Evidence / View Diff / Run Shadow / Approve Canary / Reject */}
              <div
                role="group"
                aria-label="Improvement actions"
                style={{
                  display: 'flex',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'align-items': 'center',
                  'border-top': '1px solid var(--border)',
                  'margin-top': '2px',
                  'padding-top': '10px',
                }}
              >
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => setEvidenceOpen(!evidenceOpen())}
                  aria-expanded={evidenceOpen() ? 'true' : 'false'}
                  aria-controls="evidence-panel"
                  style={{
                    padding: '7px 12px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    'min-height': '36px',
                  }}
                >
                  {evidenceOpen() ? 'Hide Evidence' : 'View Evidence'}
                </button>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => setDiffOpen(!diffOpen())}
                  aria-expanded={diffOpen() ? 'true' : 'false'}
                  aria-controls="diff-panel"
                  style={{
                    padding: '7px 12px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    'min-height': '36px',
                  }}
                >
                  {diffOpen() ? 'Hide Diff' : 'View Diff'}
                </button>
                <button
                  type="button"
                  class="btn btn-outline"
                  onClick={() => void runShadow()}
                  disabled={actionBusy() === 'shadow'}
                  aria-busy={actionBusy() === 'shadow' ? 'true' : 'false'}
                  style={{ padding: '7px 12px', 'font-size': 'var(--fs-xs)', 'min-height': '36px' }}
                  title="POST /shadow/start {candidateEngineId:'planning'} — isolated shadow DB, Bus isolated"
                >
                  {actionBusy() === 'shadow' ? 'Starting…' : 'Run Shadow'}
                </button>
                <Show
                  when={!c()!.settled}
                  fallback={
                    <Show when={c()!.status.toLowerCase().includes('promot')}>
                      <button
                        type="button"
                        class="btn btn-outline"
                        onClick={() => void rollbackCandidate()}
                        disabled={actionBusy() === 'rollback'}
                        aria-busy={actionBusy() === 'rollback' ? 'true' : 'false'}
                        style={{
                          padding: '7px 12px',
                          'font-size': 'var(--fs-xs)',
                          'min-height': '36px',
                        }}
                      >
                        {actionBusy() === 'rollback' ? 'Rolling back…' : 'Rollback'}
                      </button>
                    </Show>
                  }
                >
                  <button
                    type="button"
                    class="btn btn-solid"
                    onClick={() => void approveCanary()}
                    disabled={actionBusy() === 'canary'}
                    aria-busy={actionBusy() === 'canary' ? 'true' : 'false'}
                    style={{
                      padding: '7px 14px',
                      'font-size': 'var(--fs-xs)',
                      'min-height': '36px',
                    }}
                    title="Approve candidate and start a 5% canary rollout"
                  >
                    {actionBusy() === 'canary' ? 'Starting…' : 'Start Canary (5%)'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger-ghost"
                    onClick={() => void rejectCandidate()}
                    disabled={actionBusy() === 'reject'}
                    aria-busy={actionBusy() === 'reject' ? 'true' : 'false'}
                    style={{
                      padding: '7px 12px',
                      'font-size': 'var(--fs-xs)',
                      'min-height': '36px',
                      border: '1px solid var(--danger-border)',
                    }}
                  >
                    {actionBusy() === 'reject' ? 'Rejecting…' : 'Reject'}
                  </button>
                </Show>
                <span
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                    'font-family': 'var(--font-mono)',
                    'margin-left': '4px',
                  }}
                >
                  nvidia primary · colibri opportunistic · 5% canary
                </span>
              </div>

              <Show when={evidenceOpen()}>
                <div
                  id="evidence-panel"
                  role="region"
                  aria-label="Evidence"
                  style={{
                    padding: '12px',
                    background: 'var(--bg-app)',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-muted)',
                    }}
                  >
                    Evidence Chain
                  </div>
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
                    <div>
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '700',
                          color: 'var(--fg-muted)',
                          'margin-bottom': '4px',
                        }}
                      >
                        Hypothesis
                      </div>
                      <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                        {displayCandidate()?.title ?? '—'}
                      </div>
                    </div>
                    <div>
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '700',
                          color: 'var(--fg-muted)',
                          'margin-bottom': '4px',
                        }}
                      >
                        Evidence
                      </div>
                      <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                        {displayCandidate()?.evidence ?? 'No evidence recorded.'}
                      </div>
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-faint)',
                          'margin-top': '4px',
                        }}
                      >
                        Sources: Repository evidence · Test failures · Technical documentation ·
                        Research papers · Benchmarks
                      </div>
                    </div>
                    {(() => {
                      const cand = displayCandidate()
                      if (!cand) return null
                      const statusLower = String(cand.status ?? '').toLowerCase()
                      const parsedReason = (() => {
                        try {
                          const obj = JSON.parse(String(cand.evidence ?? '')) as {
                            evaluation?: { decision?: string; reason?: string }
                          }
                          return typeof obj?.evaluation?.reason === 'string'
                            ? obj.evaluation.reason
                            : ''
                        } catch {
                          return ''
                        }
                      })()
                      const benchmarkText =
                        cand.benchmark && cand.benchmark !== '—'
                          ? cand.benchmark
                          : parsedReason.match(/success\s+[^\)]+/i)?.[0] || 'No benchmark recorded'
                      const experimentText = parsedReason
                        ? /no shadow/i.test(parsedReason)
                          ? 'No shadow run (direct canary promotion)'
                          : parsedReason.match(/shadow\s+[a-z]+/i)?.[0] ||
                            'Recorded via canary evaluation'
                        : 'No shadow run recorded'
                      const approvalText = statusLower.includes('promoted')
                        ? 'Approved / promoted'
                        : statusLower.includes('rollback') || statusLower.includes('rolledback')
                          ? 'Rolled back'
                          : statusLower.includes('pending')
                            ? 'Pending human approval'
                            : cand.status || 'Unknown'
                      const deploymentText = statusLower.includes('promoted')
                        ? 'Promoted to active traffic'
                        : statusLower.includes('rollback') || statusLower.includes('rolledback')
                          ? 'Rolled back — not deployed'
                          : statusLower.includes('canary')
                            ? 'In canary evaluation'
                            : 'Not deployed — awaiting canary'
                      const rollbackText =
                        statusLower.includes('rollback') || statusLower.includes('rolledback')
                          ? 'Already rolled back'
                          : 'Available — one-click rollback'
                      return (
                        <>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Benchmark
                            </div>
                            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg)' }}>
                              {benchmarkText}
                            </div>
                          </div>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Security Review
                            </div>
                            <div
                              style={{
                                'font-size': 'var(--fs-sm)',
                                color:
                                  cand.security === 'Passed' ? 'var(--ok)' : 'var(--fg-subtle)',
                              }}
                            >
                              {cand.security || 'Not recorded'}
                            </div>
                          </div>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Experiment
                            </div>
                            <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                              {experimentText}
                            </div>
                          </div>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Regression Checks
                            </div>
                            <div
                              style={{
                                'font-size': 'var(--fs-sm)',
                                color: cand.regression === 0 ? 'var(--ok)' : 'var(--warn)',
                              }}
                            >
                              {cand.regression} regression{cand.regression === 1 ? '' : 's'}
                            </div>
                          </div>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Approval
                            </div>
                            <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}>
                              {approvalText}
                            </div>
                          </div>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Deployment
                            </div>
                            <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}>
                              {deploymentText}
                            </div>
                          </div>
                          <div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                'font-weight': '700',
                                color: 'var(--fg-muted)',
                                'margin-bottom': '4px',
                              }}
                            >
                              Rollback
                            </div>
                            <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}>
                              {rollbackText}
                            </div>
                          </div>
                        </>
                      )
                    })()}
                  </div>
                </div>
              </Show>

              <Show when={diffOpen()}>
                <div
                  id="diff-panel"
                  role="region"
                  aria-label="Diff"
                  style={{
                    padding: '12px',
                    background: 'var(--bg-app)',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-muted)',
                    }}
                  >
                    Virtual Diff
                  </div>
                  <pre
                    style={{
                      margin: '0',
                      padding: '10px 12px',
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-sm)',
                      'font-family': 'var(--font-mono)',
                      'font-size': 'var(--fs-xs)',
                      'line-height': '1.6',
                      color: 'var(--fg-muted)',
                      overflow: 'auto',
                      'white-space': 'pre',
                    }}
                  >
                    {c()?.diff || 'No unified diff attached to this candidate or proposal.'}
                  </pre>
                  <div
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      color: 'var(--fg-faint)',
                      'line-height': '1.5',
                    }}
                  >
                    Snapshot before mutation — rewind via{' '}
                    <code style={{ 'font-family': 'var(--font-mono)' }}>
                      POST /evolution/rollback/:id
                    </code>{' '}
                    or timeline.
                  </div>
                </div>
              </Show>

              {/* Evolution History mini per spec §9 */}
              <div
                style={{
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '6px',
                  'padding-top': '8px',
                  'border-top': '1px dashed var(--border)',
                }}
              >
                <div
                  style={{
                    'font-size': 'var(--fs-xs)',
                    'font-weight': '700',
                    'letter-spacing': '0.04em',
                    'text-transform': 'uppercase',
                    color: 'var(--fg-muted)',
                  }}
                >
                  Evolution History
                </div>
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '4px',
                    'font-size': 'var(--fs-xs)',
                    'font-family': 'var(--font-mono)',
                    color: 'var(--fg-subtle)',
                  }}
                >
                  <Show
                    when={ledger().length > 0}
                    fallback={
                      <div
                        style={{
                          padding: '10px 12px',
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-subtle)',
                          'text-align': 'center',
                          background: 'var(--bg-app)',
                          'border-radius': 'var(--r-sm)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        No evolution records in ledger yet.
                      </div>
                    }
                  >
                    <For
                      each={ledger()
                        .slice(0, 4)
                        .map((e) => ({
                          label: `${e.id}  ${String((e as { title?: string }).title ?? e.id).slice(0, 32)}`,
                          verdict: String(e.verdict),
                        }))}
                    >
                      {(row) => (
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            gap: '8px',
                            padding: '6px 8px',
                            'border-radius': 'var(--r-sm)',
                            background: 'var(--bg-app)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <span style={{ color: 'var(--fg)', 'font-weight': '600' }}>
                            {row.label}
                          </span>
                          <span
                            style={{
                              color: row.verdict.toLowerCase().includes('promot')
                                ? 'var(--ok)'
                                : row.verdict.toLowerCase().includes('rollback')
                                  ? 'var(--danger)'
                                  : row.verdict.toLowerCase().includes('reject')
                                    ? 'var(--fg-faint)'
                                    : 'var(--warn)',
                              'font-weight': '600',
                            }}
                          >
                            {row.verdict}
                          </span>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
                <div
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                    'line-height': '1.5',
                  }}
                >
                  Failed improvements remain visible — failure memory is knowledge.
                </div>
              </div>
            </section>
          </Show>

          {/* Run Evolution Cycle (Coordinator: Observe → Diagnose → Synthesize → Verify → Governance) */}
          <section
            class="card"
            aria-labelledby="evolution-cycle-title"
            style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
          >
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'baseline',
                gap: '8px',
                'flex-wrap': 'wrap',
              }}
            >
              <div
                id="evolution-cycle-title"
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-muted)',
                }}
              >
                Run Evolution Cycle
              </div>
              <span
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                Observe → Diagnose → Synthesize → Verify → Governance
              </span>
            </div>
            <div
              style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' }}
            >
              <input
                type="text"
                aria-label="Failure or optimization goal"
                placeholder="Describe failure or improvement target..."
                value={cycleFailure()}
                onInput={(e) => setCycleFailure(e.currentTarget.value)}
                style={{
                  flex: '2 1 240px',
                  padding: '7px 10px',
                  'font-size': 'var(--fs-xs)',
                  background: 'var(--bg-app)',
                  color: 'var(--fg)',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                  'min-height': '36px',
                }}
              />
              <input
                type="text"
                aria-label="Suspected file path (optional)"
                placeholder="Suspected file (optional, e.g. packages/server/src/...)"
                value={cycleTargetFile()}
                onInput={(e) => setCycleTargetFile(e.currentTarget.value)}
                style={{
                  flex: '1 1 200px',
                  padding: '7px 10px',
                  'font-size': 'var(--fs-xs)',
                  'font-family': 'var(--font-mono)',
                  background: 'var(--bg-app)',
                  color: 'var(--fg)',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                  'min-height': '36px',
                }}
              />
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => void runCycle()}
                disabled={actionBusy() === 'cycle'}
                aria-busy={actionBusy() === 'cycle' ? 'true' : 'false'}
                style={{
                  padding: '7px 14px',
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '600',
                  'min-height': '36px',
                }}
              >
                {actionBusy() === 'cycle' ? 'Running Cycle…' : 'Run Cycle'}
              </button>
            </div>
            <Show when={cycleResult()}>
              {(cr) => (
                <div
                  role="status"
                  style={{
                    padding: '8px 10px',
                    background: 'var(--bg-app)',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-sm)',
                    'font-size': 'var(--fs-xs)',
                    'font-family': 'var(--font-mono)',
                    color: 'var(--fg-muted)',
                    display: 'flex',
                    'flex-wrap': 'wrap',
                    gap: '8px',
                  }}
                >
                  <strong style={{ color: 'var(--fg)' }}>{cr().cycleId}</strong>
                  <span>state: {cr().state}</span>
                  {cr().verdict ? <span>· verdict: {cr().verdict}</span> : null}
                  {cr().synthesized ? <span>· synthesized</span> : null}
                  {cr().governanceProposalId ? (
                    <span>· proposal: {cr().governanceProposalId}</span>
                  ) : null}
                  {cr().shadowId ? <span>· shadow: {cr().shadowId}</span> : null}
                  {cr().error ? <span style={{ color: 'var(--warn)' }}>· {cr().error}</span> : null}
                </div>
              )}
            </Show>
          </section>

          {/* AIDE² Recursive Self-Improvement Lineage Tree & Bandit Telemetry */}
          <RecursiveLineagePanel onMutated={() => void fetchAll()} />

          {/* Proposals — governance pipeline (GET /evolution/proposals) */}
          <section
            class="card"
            aria-labelledby="proposals-title"
            style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}
          >
            <div
              style={{
                display: 'flex',
                'align-items': 'flex-start',
                'justify-content': 'space-between',
                gap: '10px',
                'flex-wrap': 'wrap',
              }}
            >
              <div>
                <div
                  id="proposals-title"
                  style={{
                    'font-size': 'var(--fs-xs)',
                    'font-weight': '700',
                    'letter-spacing': '0.04em',
                    'text-transform': 'uppercase',
                    color: 'var(--fg-muted)',
                  }}
                >
                  Proposals
                </div>
                <div
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                    'line-height': '1.5',
                    'margin-top': '2px',
                  }}
                >
                  Code-patch PRs: Propose → Benchmark → Security → Canary → Promote (opens PR) ·
                  rollback always available
                </div>
              </div>
              <button
                type="button"
                class="btn btn-ghost"
                onClick={() => void loadProposals()}
                disabled={proposalsLoading()}
                aria-busy={proposalsLoading() ? 'true' : 'false'}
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

            <Show when={!proposalsUnavailable()}>
              {/* State filter — pill tabs; only states present get a pill (no dead tabs) */}
              <Show when={!proposalsLoading() || proposals().length > 0}>
                <div
                  role="group"
                  aria-label="Filter proposals by state"
                  style={{
                    display: 'flex',
                    gap: '6px',
                    'flex-wrap': 'wrap',
                    'align-items': 'center',
                  }}
                >
                  <button
                    type="button"
                    class={`pill pill-btn ${stateFilter() === '' ? 'pill-accent' : ''}`}
                    aria-pressed={stateFilter() === '' ? 'true' : 'false'}
                    onClick={() => setStateFilter('')}
                    style={{ 'font-size': 'var(--fs-2xs)' }}
                  >
                    All{' '}
                    <span style={{ 'font-family': 'var(--font-mono)' }}>{proposals().length}</span>
                  </button>
                  <For each={proposalStates()}>
                    {(s) => (
                      <button
                        type="button"
                        class={`pill pill-btn ${stateFilter() === s ? 'pill-accent' : ''}`}
                        aria-pressed={stateFilter() === s ? 'true' : 'false'}
                        onClick={() => setStateFilter(stateFilter() === s ? '' : s)}
                        style={{ 'font-size': 'var(--fs-2xs)' }}
                      >
                        {s}{' '}
                        <span style={{ 'font-family': 'var(--font-mono)' }}>
                          {proposals().filter((p) => p.state === s).length}
                        </span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              {/* Loading — skeleton only before first data, rows stay put on refresh */}
              <Show when={proposalsLoading() && proposals().length === 0}>
                <div
                  style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}
                  aria-hidden="true"
                >
                  <div class="skeleton" style={{ height: '64px' }} />
                  <div class="skeleton" style={{ height: '64px' }} />
                </div>
              </Show>

              {/* Empty state */}
              <Show when={!proposalsLoading() && visibleProposals().length === 0}>
                <div
                  style={{
                    padding: '16px 12px',
                    'text-align': 'center',
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-faint)',
                    background: 'var(--bg-app)',
                    border: '1px dashed var(--border)',
                    'border-radius': 'var(--r-md)',
                  }}
                >
                  {stateFilter() ? `No proposals in ${stateFilter()}` : 'No proposals yet'}
                </div>
              </Show>

              <div
                style={{
                  display: 'flex',
                  'flex-direction': 'column',
                  'border-top': '1px solid var(--border)',
                  'min-height': '48px',
                }}
                role="list"
                aria-label="Patch proposals"
              >
                <For each={visibleProposals()}>
                  {(p) => {
                    const anyBusy = () => actionBusy() !== null
                    const mine = (k: string) => actionBusy() === `${k}:${p.id}`
                    return (
                      <div
                        role="listitem"
                        class="flat-row"
                        style={{
                          padding: '10px 2px',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '6px',
                          'min-height': '56px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            'flex-wrap': 'wrap',
                            'justify-content': 'space-between',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              'flex-direction': 'column',
                              gap: '3px',
                              'min-width': '0',
                              flex: '1',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                'align-items': 'center',
                                gap: '8px',
                                'flex-wrap': 'wrap',
                                'min-width': '0',
                              }}
                            >
                              <span
                                style={{
                                  'font-family': 'var(--font-mono)',
                                  'font-size': 'var(--fs-xs)',
                                  'font-weight': '700',
                                  color: 'var(--fg)',
                                }}
                              >
                                {p.id}
                              </span>
                              <span
                                title={p.targetFile ?? 'no target file'}
                                style={{
                                  'font-family': 'var(--font-mono)',
                                  'font-size': 'var(--fs-2xs)',
                                  color: 'var(--fg-subtle)',
                                  'max-width': '300px',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                  'white-space': 'nowrap',
                                }}
                              >
                                {p.targetFile ?? '—'}
                              </span>
                            </div>
                            <div class="meta-inline">
                              <span
                                style={{
                                  color: severityTextColor(p.severity),
                                  'font-weight': '600',
                                }}
                              >
                                {p.severity || '—'}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>score {Number.isFinite(p.score) ? p.score : '—'}</span>
                              <span aria-hidden="true">·</span>
                              <span
                                style={{
                                  color: stateTextColor(p.state),
                                  'font-weight': '600',
                                }}
                                aria-label={`State ${p.state ?? 'unknown'}`}
                              >
                                {p.state ?? 'UNKNOWN'}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>{fmtProposalTime(p.createdAt)}</span>
                            </div>
                          </div>
                          <div
                            role="group"
                            aria-label={`Actions for proposal ${p.id}`}
                            style={{
                              display: 'flex',
                              gap: '6px',
                              'flex-wrap': 'wrap',
                              'align-items': 'center',
                            }}
                          >
                            <button
                              type="button"
                              class="btn btn-outline"
                              onClick={() => void advanceOne(p)}
                              disabled={anyBusy() || !canAdvance(p.state)}
                              aria-busy={mine('advance') ? 'true' : 'false'}
                              title={
                                canAdvance(p.state)
                                  ? `POST /evolution/proposals/${p.id}/advance`
                                  : `Cannot advance from ${p.state}`
                              }
                              style={{
                                padding: '7px 12px',
                                'font-size': 'var(--fs-xs)',
                                'min-height': '36px',
                              }}
                            >
                              {mine('advance') ? 'Advancing…' : 'Advance'}
                            </button>
                            <Show when={p.state === 'CANARY_PASSED'}>
                              <button
                                type="button"
                                class="btn btn-solid"
                                onClick={() => void promoteOne(p)}
                                disabled={anyBusy()}
                                aria-busy={mine('promote') ? 'true' : 'false'}
                                title={`POST /evolution/proposals/${p.id}/promote`}
                                style={{
                                  padding: '7px 12px',
                                  'font-size': 'var(--fs-xs)',
                                  'min-height': '36px',
                                }}
                              >
                                {mine('promote') ? 'Promoting…' : 'Promote'}
                              </button>
                            </Show>
                            <Show when={p.state === 'PROMOTED'}>
                              <button
                                type="button"
                                class="btn btn-danger-ghost"
                                onClick={() => void rollbackOne(p)}
                                disabled={anyBusy()}
                                aria-busy={mine('rollback') ? 'true' : 'false'}
                                title={`POST /evolution/proposals/${p.id}/rollback — prompts for a reason`}
                                style={{
                                  padding: '7px 12px',
                                  'font-size': 'var(--fs-xs)',
                                  'min-height': '36px',
                                }}
                              >
                                {mine('rollback') ? 'Rolling back…' : 'Rollback'}
                              </button>
                            </Show>
                          </div>
                        </div>
                        <Show when={Boolean(p.reason)}>
                          <div
                            title={p.reason}
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              color: 'var(--fg-muted)',
                              'line-height': '1.5',
                              overflow: 'hidden',
                              'text-overflow': 'ellipsis',
                              'white-space': 'nowrap',
                            }}
                          >
                            {p.reason}
                          </div>
                        </Show>
                        <Show when={safeHttpHref(p.prUrl)}>
                          {(href) => (
                            <a
                              href={href()}
                              target="_blank"
                              rel="noreferrer noopener"
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                color: 'var(--accent)',
                                'font-family': 'var(--font-mono)',
                              }}
                            >
                              {p.prUrl}
                            </a>
                          )}
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </div>
            </Show>

            {/* Graceful degradation — server lane not deployed / 404 / SPA fallback */}
            <Show when={proposalsUnavailable()}>
              <div
                role="status"
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                  'min-height': '32px',
                }}
              >
                <span>Proposals unavailable</span>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => void loadProposals()}
                  disabled={proposalsLoading()}
                  aria-busy={proposalsLoading() ? 'true' : 'false'}
                  style={{
                    padding: '4px 8px',
                    'font-size': 'var(--fs-2xs)',
                    'min-height': '28px',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                  }}
                >
                  ↻ Retry
                </button>
              </div>
            </Show>
          </section>

          {/* Autopilot & Canary Control Loop */}
          <AutopilotPanel />

          {/* All Modular Engine Diagnostics */}
          <EngineHealthPanel
            compact
            healthMap={engineHealthMap()}
            onRefresh={() => void fetchAll()}
          />

          {/* Safety footer */}
          <div
            class="card"
            style={{
              padding: '10px 12px',
              display: 'flex',
              'align-items': 'center',
              gap: '8px',
              'flex-wrap': 'wrap',
              background: 'var(--bg-app)',
              border: '1px dashed var(--border-strong)',
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg-subtle)',
              'line-height': '1.5',
            }}
          >
            <span style={{ 'font-weight': '700', color: 'var(--fg-muted)' }}>Safety:</span>{' '}
            Proposals: Risk → Benchmark → Security → Canary → PR · Engine Canaries: Shadow (verdict
            better required) → Canary (5%) → Promote. Rollback always available.
            <span
              style={{
                'margin-left': 'auto',
                'font-family': 'var(--font-mono)',
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
              }}
            >
              autonomy L0–L5 by risk (low ≤ L5 · med ≤ L3 · high ≤ L1)
            </span>
          </div>
        </div>
      </div>

      {/* Rollback Reason Modal */}
      <Show when={rollbackTarget()}>
        {(target) => (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="rollback-modal-title"
            onClick={() => setRollbackTarget(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setRollbackTarget(null)
            }}
            style={{
              position: 'fixed',
              inset: '0',
              background: 'rgba(7, 9, 14, 0.82)',
              'backdrop-filter': 'blur(4px)',
              display: 'grid',
              'place-items': 'center',
              padding: '16px',
              'z-index': 'var(--z-modal)',
            }}
          >
            <form
              onSubmit={(e) => void confirmRollback(e)}
              onClick={(e) => e.stopPropagation()}
              style={{
                width: 'min(440px, calc(100vw - 32px))',
                background: 'var(--bg-surface)',
                border: '1px solid var(--danger-border)',
                'border-radius': 'var(--r-lg)',
                padding: '20px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '12px',
                'box-shadow': 'var(--shadow-pop)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                }}
              >
                <div
                  id="rollback-modal-title"
                  style={{ 'font-size': 'var(--fs-md)', 'font-weight': '700', color: 'var(--fg)' }}
                >
                  Rollback Proposal{' '}
                  <span style={{ color: 'var(--accent)', 'font-family': 'var(--font-mono)' }}>
                    {target().id}
                  </span>
                </div>
                <button
                  type="button"
                  class="btn btn-ghost"
                  aria-label="Close rollback dialog"
                  onClick={() => setRollbackTarget(null)}
                  style={{ width: '32px', height: '32px', padding: '0' }}
                >
                  ✕
                </button>
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'line-height': '1.5',
                }}
              >
                Provide a recorded reason for rolling back this promoted proposal. This is written
                to the evolution audit ledger.
              </div>
              <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                {['Benchmark regression', 'Elevated error rate', 'Operator precaution'].map(
                  (preset) => (
                    <button
                      type="button"
                      class="chip"
                      onClick={() => setRollbackReason(preset)}
                      style={{ 'font-size': 'var(--fs-2xs)' }}
                    >
                      {preset}
                    </button>
                  ),
                )}
              </div>
              <input
                type="text"
                autofocus
                required
                value={rollbackReason()}
                onInput={(e) => setRollbackReason(e.currentTarget.value)}
                placeholder="Reason for rollback…"
                aria-label="Rollback reason"
                class="input"
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  'border-radius': 'var(--r-md)',
                  border: '1px solid var(--border-strong)',
                  background: 'var(--bg-app)',
                  color: 'var(--fg)',
                  'font-size': 'var(--fs-sm)',
                }}
              />
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'flex-end',
                  gap: '8px',
                  'margin-top': '4px',
                }}
              >
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => setRollbackTarget(null)}
                  style={{ padding: '7px 14px', 'font-size': 'var(--fs-xs)' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  class="btn btn-danger-ghost"
                  disabled={!rollbackReason().trim()}
                  style={{ padding: '7px 14px', 'font-size': 'var(--fs-xs)', 'font-weight': '700' }}
                >
                  Confirm Rollback
                </button>
              </div>
            </form>
          </div>
        )}
      </Show>
    </div>
  )
}
