import { ProposalStore } from './proposal-store.js'
import { BenchmarkRunner } from './benchmark.js'
import { SecurityReview } from './security-review.js'
import { CanaryRunner } from './canary.js'
import { Promoter } from './promoter.js'
import { RollbackManager } from './rollback.js'
import { SecurityScanner } from '../security.js'
import {
  RegressionDetector,
  classifyAxis,
  type RegressionResult,
  type MetricPoint,
} from './regression.js'
import { UnavailableMeasurementSource, type MeasurementSource } from './measurement.js'
import type { PatchProposal, ProposalState, GovernanceOutcome } from './types.js'
import { outcomeOf } from './types.js'
import type { Patch } from '../patcher.js'
import type { VerifyResult } from '../verifier.js'
import type { MiraDB } from '../../storage/db.js'
import type { Bus } from '../../bus/index.js'
import { artifactHash } from '../../evolution/artifact-hash.js'
import {
  GeneralizationGate,
  detectRewardHacking,
  evaluateGeneralization,
} from '../../evolution/generalization.js'

import type { SystemRollbackManager } from '../../evolution/system-rollback.js'
import type { EvolutionCoordinator } from '../../evolution/coordinator.js'
import type { CanaryConfig } from './types.js'
import type { WorkspaceManager } from '../../workspace/manager.js'
import type { WorkspaceActor } from '../../workspace/permissions.js'

// ── Stage seams (structural — plain object stubs are assignable) ────

export type BenchmarkStage = Pick<BenchmarkRunner, 'run'>
export type SecurityStage = Pick<SecurityReview, 'review'>
export type CanaryStage = Pick<CanaryRunner, 'start'> &
  Partial<Pick<CanaryRunner, 'prepare' | 'teardown'>>
export type PromoteStage = Pick<Promoter, 'promote'>
export type RollbackStage = Pick<RollbackManager, 'rollback'>

export interface GovernanceGateDeps {
  db?: MiraDB
  bus?: Bus
  rootDir: string
  /** Optional WorkspaceManager forwarded to Promoter so assigned-workspace proposals promote cleanly. */
  workspaceManager?: WorkspaceManager
  /** Stage overrides — production leaves these unset; tests inject fakes
   *  to force a stage to pass/fail deterministically. */
  benchmark?: BenchmarkStage
  security?: SecurityStage
  canary?: CanaryStage
  promoter?: PromoteStage
  rollback?: RollbackStage
  /** Default canary SLO/traffic configuration applied when creating proposals. */
  defaultCanaryConfig?: CanaryConfig
  /** Optional system-level rollback manager for pre/post snapshot + readiness + restore. */
  systemRollback?: SystemRollbackManager
  /** Optional EvolutionCoordinator to mirror promotion/rollback lifecycle states. */
  coordinator?: EvolutionCoordinator
  /**
   * Produces the baseline/candidate snapshots the benchmark stage compares.
   * Defaults to a source that reports "unavailable", so the stage BLOCKS with
   * an actionable reason instead of advancing on nothing.
   */
  measurements?: MeasurementSource
  /** Called when a stage passes — used to stamp memories with elevated provenance. */
  onStagePass?: (proposalId: string, stage: 'benchmark' | 'security' | 'canary') => void
  /**
   * Authorizes promotion of a specific candidate. Promotion applies a real
   * change to the repository, so it must carry a human approval bound to the
   * exact artifact being shipped.
   *
   * Fail-closed: when this is not supplied, promote() refuses with
   * `approval_check_missing` rather than shipping unapproved changes. A gate
   * that cannot ask "was this approved?" must not answer "yes".
   */
  approvalCheck?: (proposal: PatchProposal) => { ok: boolean; reason?: string }
  /**
   * Called when a promotable proposal is created. This is where the proposal
   * must be put in front of the approval system: a proposal nobody can approve
   * can never be promoted, so the caller raises an approval request bound to
   * the proposal's exact artifact here.
   */
  onProposalCreated?: (proposal: PatchProposal) => void
  generalization?: GeneralizationGate
}

/**
 * Structural contract of the governance gate — the DI shape consumed by
 * `PatchingEngineDeps.governance` (patching/index.ts) and the
 * `/evolution/proposals*` route handlers (routes/evolution.ts).
 * `GovernanceGate` implements it.
 */
export interface GovernanceGateLike {
  init(): Promise<void>
  createProposal(
    patch: Patch,
    verifyResult: VerifyResult,
    canaryConfig?: CanaryConfig,
    opts?: {
      workspaceId?: string
      projectId?: string
      baseBranch?: string
      assignedActor?: WorkspaceActor
    },
  ): Promise<PatchProposal>
  /** Run the NEXT pipeline stage once; null if the proposal does not exist. */
  advance(proposalId: string): Promise<PatchProposal | null>
  promote(
    proposalId: string,
  ): Promise<{ applied: boolean; prUrl?: string; regressionBlocked?: boolean; reason?: string }>
  rollback(proposalId: string, reason: string): Promise<void>
  list(state?: ProposalState): Promise<PatchProposal[]>
  get(id: string): Promise<PatchProposal | null>
}

export class GovernanceGate implements GovernanceGateLike {
  public readonly store: ProposalStore
  private readonly bus?: Bus
  private benchmark: BenchmarkStage
  private security: SecurityStage
  private canary: CanaryStage
  private promoter: PromoteStage
  private rollbackManager: RollbackStage
  private regression: RegressionDetector
  private readonly measurements: MeasurementSource
  private generalizationGate: GeneralizationGate
  private onStagePass?: GovernanceGateDeps['onStagePass']
  private approvalCheck?: GovernanceGateDeps['approvalCheck']
  private onProposalCreated?: GovernanceGateDeps['onProposalCreated']
  private defaultCanaryConfig?: CanaryConfig
  private systemRollback?: SystemRollbackManager
  private coordinator?: EvolutionCoordinator

  constructor(deps: GovernanceGateDeps) {
    this.store = new ProposalStore(deps.db)
    this.bus = deps.bus
    this.benchmark = deps.benchmark ?? new BenchmarkRunner() // Fail-closed: scan the proposed change for critical issues (injection,
    // command injection) instead of passing unreviewed.
    this.security = deps.security ?? new SecurityReview(new SecurityScanner())
    this.canary = deps.canary ?? new CanaryRunner()
    this.promoter =
      deps.promoter ?? new Promoter(deps.rootDir, { workspaceManager: deps.workspaceManager })
    this.rollbackManager = deps.rollback ?? new RollbackManager({ bus: deps.bus })
    this.regression = new RegressionDetector()
    this.measurements = deps.measurements ?? new UnavailableMeasurementSource()
    this.generalizationGate = deps.generalization ?? new GeneralizationGate()
    this.onStagePass = deps.onStagePass
    this.approvalCheck = deps.approvalCheck
    this.onProposalCreated = deps.onProposalCreated
    this.defaultCanaryConfig = deps.defaultCanaryConfig
    this.systemRollback = deps.systemRollback
    this.coordinator = deps.coordinator
  }

  /** Attach late-bound runtime collaborators after bootstrap construction. */
  setCollaborators(opts: {
    systemRollback?: SystemRollbackManager
    coordinator?: EvolutionCoordinator
  }): void {
    if (opts.systemRollback) this.systemRollback = opts.systemRollback
    if (opts.coordinator) this.coordinator = opts.coordinator
  }

  async init(): Promise<void> {
    this.store.init()
  }

  async createProposal(
    patch: Patch,
    verifyResult: VerifyResult,
    canaryConfig?: CanaryConfig,
    opts?: {
      workspaceId?: string
      projectId?: string
      baseBranch?: string
      assignedActor?: WorkspaceActor
    },
  ): Promise<PatchProposal> {
    const id = `proposal_${patch.id}_${Date.now()}`
    const hash = artifactHash({ targetFile: patch.targetFile, change: patch.change })
    const effectiveCanaryConfig = canaryConfig ?? this.defaultCanaryConfig
    const proposal: PatchProposal = {
      id,
      patchId: patch.id,
      painPointId: patch.painPointId,
      kind: patch.kind,
      targetFile: patch.targetFile,
      reason: patch.reason ?? '',
      change: patch.change ?? '',
      severity: String(patch.severity ?? 'medium'),
      score: patch.score ?? 0,
      state: 'PROPOSED',
      metadata: { verifyResult, artifactHash: hash },
      ...(effectiveCanaryConfig ? { canaryConfig: { ...effectiveCanaryConfig } } : {}),
      ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      ...(opts?.projectId ? { projectId: opts.projectId } : {}),
      ...(opts?.baseBranch ? { baseBranch: opts.baseBranch } : {}),
      ...(opts?.assignedActor ? { assignedActor: opts.assignedActor } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    await this.store.create(proposal)
    // Put it in front of the approval system before anything can promote it.
    try {
      this.onProposalCreated?.(proposal)
    } catch {}
    return proposal
  }

  /**
   * State machine — runs exactly ONE stage per call (granular contract:
   * the web client enables Advance on PROPOSED / *_PENDING / *_PASSED):
   *
   *   PROPOSED           --benchmark--> BENCHMARK_PASSED   | REJECTED
   *   BENCHMARK_PASSED   --security---> SECURITY_PASSED    | REJECTED
   *   SECURITY_PASSED    --canary-----> CANARY_PASSED      | REJECTED
   *   CANARY_PASSED      --promote----> PROMOTED   (separate promote() call)
   *   PROMOTED           --rollback---> ROLLED_BACK        (separate rollback() call)
   *
   *   BENCHMARK_PENDING / SECURITY_PENDING / CANARY_PENDING resume their
   *   own stage (same runner, same *_PASSED outcome) so a proposal parked
   *   mid-stage by an older build still moves forward.
   *
   * Every stage result is stored in `proposal.metadata[stage]`, the new state
   * is persisted through ProposalStore, and a `learning.updated` Bus event
   * describes the transition (BusEventType is a closed union — no new types).
   * Terminal states (CANARY_PASSED awaiting promote / *_FAILED / PROMOTED /
   * REJECTED / ROLLED_BACK) are a no-op: the proposal is returned unchanged,
   * nothing is persisted and no event is emitted.
   */
  async advance(proposalId: string): Promise<PatchProposal | null> {
    const proposal = await this.store.get(proposalId)
    if (!proposal) return null

    const from = proposal.state
    if (
      (from === 'PROPOSED' ||
        from === 'BENCHMARK_PENDING' ||
        from === 'BENCHMARK_PASSED' ||
        from === 'SECURITY_PENDING' ||
        from === 'SECURITY_PASSED' ||
        from === 'CANARY_PENDING') &&
      proposal.metadata.artifactHash &&
      proposal.metadata.artifactHash !==
        artifactHash({ targetFile: proposal.targetFile, change: proposal.change })
    ) {
      proposal.state = 'REJECTED'
      proposal.updatedAt = Date.now()
      await this.store.update(proposalId, {
        ...proposal,
        state: 'REJECTED',
        updatedAt: proposal.updatedAt,
      })
      this.bus?.publish({
        type: 'learning.updated',
        payload: {
          kind: 'governance.transition',
          proposalId: proposal.id,
          stage: 'integrity',
          from,
          to: 'REJECTED',
          passed: false,
          outcome: 'FAILED',
          advanced: true,
          reason: 'artifact_hash_mismatch',
        },
        timestamp: proposal.updatedAt,
      })
      return proposal
    }

    let stage: 'benchmark' | 'security' | 'canary'
    let next: ProposalState
    let outcome: GovernanceOutcome
    let passed: boolean
    let reason: string

    if (from === 'PROPOSED' || from === 'BENCHMARK_PENDING') {
      stage = 'benchmark'
      // Capture a real baseline/candidate pair. run() used to be called with
      // NO arguments at all, so it could only ever return the vacuous
      // "skipped" pass. The measurement source is a seam: when no independent
      // candidate measurement exists it reports that, rather than inventing one.
      const observed = (await this.measurements?.measure(proposal)) ?? undefined
      const result = await this.benchmark.run(observed?.before, observed?.after)
      proposal.metadata = { ...proposal.metadata, benchmark: result }
      outcome = outcomeOf(result)
      passed = outcome === 'PASSED'
      reason = result.reason
      next = passed ? 'BENCHMARK_PASSED' : outcome === 'FAILED' ? 'REJECTED' : from
    } else if (from === 'BENCHMARK_PASSED' || from === 'SECURITY_PENDING') {
      stage = 'security'
      const result = await this.security.review(proposal.change, proposal.targetFile)
      const hackScan = detectRewardHacking(proposal.change)
      if (outcomeOf(result) === 'PASSED' && hackScan.blocked) {
        const hackReason = `Security/anti-reward-hacking blocked: ${hackScan.findings.map((f) => f.category).join(', ')}`
        proposal.metadata = {
          ...proposal.metadata,
          security: { passed: false, reason: hackReason, at: Date.now() },
        }
        outcome = 'FAILED'
        passed = false
        reason = hackReason
        next = 'REJECTED'
      } else {
        proposal.metadata = { ...proposal.metadata, security: { ...result, at: Date.now() } }
        outcome = outcomeOf(result)
        passed = outcome === 'PASSED'
        reason = result.reason
        next = passed ? 'SECURITY_PASSED' : outcome === 'FAILED' ? 'REJECTED' : from
      }
    } else if (from === 'SECURITY_PASSED' || from === 'CANARY_PENDING') {
      stage = 'canary'
      const effectiveConfig = proposal.canaryConfig ?? this.defaultCanaryConfig
      if (effectiveConfig && !proposal.canaryConfig) {
        proposal.canaryConfig = { ...effectiveConfig }
      }
      let prepOk = true
      if (typeof this.canary.prepare === 'function') {
        try {
          const patchForCanary: Patch = {
            id: proposal.patchId,
            painPointId: proposal.painPointId as never,
            kind: proposal.kind as never,
            targetFile: proposal.targetFile,
            reason: proposal.reason,
            change: proposal.change,
            severity: proposal.severity as never,
            score: proposal.score,
            verification: 'bun test',
            createdAt: Date.now(),
          }
          prepOk = await this.canary.prepare(
            proposal.id,
            patchForCanary,
            { trafficPct: effectiveConfig?.trafficPct ?? 5 },
            proposal.metadata.verifyResult,
          )
        } catch {
          prepOk = false
        }
      }
      if (!prepOk) {
        const result = {
          passed: false,
          outcome: 'BLOCKED' as const,
          reason: 'canary blocked — candidate variant preparation failed',
        }
        proposal.metadata = { ...proposal.metadata, canary: result }
        outcome = 'BLOCKED'
        passed = false
        reason = result.reason
        next = from
      } else {
        let result: Awaited<ReturnType<CanaryStage['start']>>
        try {
          result = await this.canary.start(proposal.id, effectiveConfig)
        } finally {
          if (typeof this.canary.teardown === 'function') {
            try {
              await this.canary.teardown(proposal.id)
            } catch {}
          }
        }
        outcome = outcomeOf(result)
        if (outcome === 'PASSED') {
          const gen = this.generalizationGate.evaluate({
            proposalId: proposal.id,
            patch: proposal.change,
            targetFile: proposal.targetFile,
            verificationPassed: Boolean(
              (proposal.metadata.verifyResult as any)?.verified ??
              (proposal.metadata.verifyResult as any)?.passed ??
              true,
            ),
          })
          proposal.metadata = { ...proposal.metadata, canary: result, generalization: gen }
          if (!gen.passed) {
            outcome = 'FAILED'
            passed = false
            reason = gen.reason
            next = 'REJECTED'
          } else {
            passed = true
            reason = result.reason
            next = 'CANARY_PASSED'
          }
        } else {
          proposal.metadata = { ...proposal.metadata, canary: result }
          passed = false
          reason = result.reason
          next = outcome === 'FAILED' ? 'REJECTED' : from
        }
      }
    } else {
      // CANARY_PASSED (awaiting promote), *_FAILED, PROMOTED, REJECTED and
      // ROLLED_BACK: no next stage — leave the proposal untouched.
      return proposal
    }

    // BLOCKED / SKIPPED: the stage could not produce evidence, so the proposal
    // stays where it was. It is NOT rejected — a missing instrument is not a
    // finding about the candidate, and the stage can be re-run once the
    // dependency exists. What it must never do is advance on no evidence.
    const advanced = next !== from
    proposal.state = next
    proposal.updatedAt = Date.now()
    await this.store.update(proposalId, {
      ...proposal,
      state: proposal.state,
      metadata: proposal.metadata,
      updatedAt: proposal.updatedAt,
    })

    this.bus?.publish({
      type: 'learning.updated',
      payload: {
        kind: 'governance.transition',
        proposalId: proposal.id,
        stage,
        from,
        to: next,
        passed,
        outcome,
        advanced,
        reason,
      },
      timestamp: proposal.updatedAt,
    })

    // Notify on stage pass — used to stamp memories with elevated provenance
    if (passed) {
      this.onStagePass?.(proposal.id, stage)
    }

    return proposal
  }

  /** Run regression detection — blocks promotion if baseline metrics regressed. */
  checkRegression(
    baseline: Record<string, MetricPoint>,
    candidate: Record<string, MetricPoint>,
    tolerances?: Parameters<RegressionDetector['detect']>[0]['tolerances'],
  ): RegressionResult {
    return this.regression.detect({ baseline, candidate, tolerances })
  }

  /**
   * Derive regression evidence from the stage metadata advance() persisted
   * (never from the caller):
   *   baseline  ← metadata.benchmark.before (fallback .after — both are the
   *               benchmark stage's measurement of the change)
   *   candidate ← metadata.canary.metrics (numeric entries only)
   * Returns null unless at least one axis-classifiable metric exists on BOTH
   * sides — an uncomparable pair proves nothing, so it counts as no evidence.
   */
  private deriveMetrics(
    proposal: PatchProposal,
  ): { baseline: Record<string, MetricPoint>; candidate: Record<string, MetricPoint> } | null {
    const before = proposal.metadata.benchmark?.before
    const after = proposal.metadata.benchmark?.after
    const snapshot = before && Object.keys(before).length > 0 ? before : after
    const toPoints = (src: Record<string, unknown> | undefined): Record<string, MetricPoint> => {
      const out: Record<string, MetricPoint> = {}
      for (const [k, v] of Object.entries(src ?? {})) {
        if (typeof v === 'number' && Number.isFinite(v)) out[k] = { value: v, unit: 'raw' }
      }
      return out
    }
    const baseline = toPoints(snapshot)
    const candidate = toPoints(proposal.metadata.canary?.metrics)
    const comparable = Object.keys(candidate).some((k) => k in baseline && classifyAxis(k) !== null)
    return comparable ? { baseline, candidate } : null
  }

  /**
   * Promotion gate — ENFORCED and fail-closed. Two checks run before the
   * promoter is ever invoked:
   *
   * 1. STATE GUARD: only CANARY_PASSED may promote. Any other state returns
   *    { applied:false, reason:'invalid_state:<state>' } — there is no
   *    PROPOSED → PROMOTED skip through the API.
   *
   * 2. REGRESSION GATE (auto-derived): baseline/candidate come from the
   *    stage metadata advance() persisted — never trusted from the caller:
   *      baseline  ← metadata.benchmark.before (fallback .after)
   *      candidate ← metadata.canary.metrics
   *    * regressed past tolerance → rollback + { regressionBlocked:true, reason }
   *    * metrics present and pass → promote proceeds
   *    * metrics ABSENT (no comparable baseline/candidate pair) → conservative
   *      deny { applied:false, reason:'metrics_missing' }.
   *      POLICY: unevidenced changes must not promote. The placeholder
   *      runners record no numbers, so a proposal measured by nothing has no
   *      proof it is safe — fail closed until instrumented stages exist.
   *
   * opts.baseline/candidate stays a deliberate override for tests/manual runs:
   * explicit operator-supplied evidence bypasses derivation (but never the
   * state guard).
   */
  async promote(
    proposalId: string,
    opts?: { baseline?: Record<string, MetricPoint>; candidate?: Record<string, MetricPoint> },
  ): Promise<{
    /** true = handed off as a PR (see outcome); NOT merged or live */
    applied: boolean
    outcome?: 'pr-opened' | 'not-promoted'
    prUrl?: string
    regressionBlocked?: boolean
    reason?: string
  }> {
    const proposal = await this.store.get(proposalId)
    if (!proposal) return { applied: false }

    // 1) State guard — only a proposal that cleared every stage may promote.
    if (proposal.state !== 'CANARY_PASSED') {
      return { applied: false, reason: `invalid_state:${proposal.state}` }
    }

    // 1b) Artifact integrity guard — block promotion if targetFile/change mutated post-creation.
    if (
      proposal.metadata.artifactHash &&
      proposal.metadata.artifactHash !==
        artifactHash({ targetFile: proposal.targetFile, change: proposal.change })
    ) {
      return { applied: false, reason: 'artifact_hash_mismatch' }
    }

    // 1c) Initial verification check — fail closed if verifier rejected candidate.
    if (proposal.metadata.verifyResult?.verified === false) {
      return { applied: false, reason: 'verification_failed' }
    }

    // 2) Stage re-validation. A row can reach CANARY_PASSED via a legacy
    //    writer, an older build whose stages fail-opened, or a direct store
    //    write — so the state alone is not proof that the stages measured
    //    anything. Re-check every recorded outcome before the metrics gate.
    const recorded: Array<[string, { passed: boolean; outcome?: GovernanceOutcome } | undefined]> =
      [
        ['benchmark', proposal.metadata.benchmark],
        ['security', proposal.metadata.security],
        ['canary', proposal.metadata.canary],
      ]
    for (const [name, result] of recorded) {
      if (!result) return { applied: false, reason: `stage_missing:${name}` }
      const stageOutcome = outcomeOf(result)
      if (stageOutcome !== 'PASSED') {
        return { applied: false, reason: `stage_not_passed:${name}:${stageOutcome}` }
      }
    }

    // 2b) Canary candidate-execution & traffic-floor check when reported by runner.
    const canaryMetrics = proposal.metadata.canary?.metrics
    if (canaryMetrics?.executesCandidate === false) {
      return { applied: false, reason: 'canary_not_executed' }
    }
    const minSamples = proposal.canaryConfig?.minSamples ?? 1
    if (typeof canaryMetrics?.count === 'number' && canaryMetrics.count < minSamples) {
      return { applied: false, reason: 'canary_insufficient_traffic' }
    }

    // 2c) Held-out generalization & anti-reward-hacking check before promotion.
    if (proposal.metadata.generalization && !proposal.metadata.generalization.passed) {
      return {
        applied: false,
        reason: `generalization_failed:${proposal.metadata.generalization.reason}`,
      }
    }
    const genCheck = evaluateGeneralization({
      proposalId: proposal.id,
      patch: proposal.change,
      targetFile: proposal.targetFile,
      verificationPassed: Boolean(
        (proposal.metadata.verifyResult as any)?.verified ??
        (proposal.metadata.verifyResult as any)?.passed ??
        true,
      ),
    })
    if (!genCheck.passed) {
      return { applied: false, reason: `generalization_failed:${genCheck.reason}` }
    }

    // 3) Regression gate — explicit override, else metrics derived from metadata.
    let baseline = opts?.baseline
    let candidate = opts?.candidate
    if (!baseline || !candidate) {
      const derived = this.deriveMetrics(proposal)
      if (!derived) return { applied: false, reason: 'metrics_missing' }
      baseline = derived.baseline
      candidate = derived.candidate
    }
    const rr = this.checkRegression(baseline, candidate)
    if (!rr.passed) {
      const reason = `regression: ${rr.findings.map((f) => `${f.axis}/${f.metric} +${(f.deltaPct * 100).toFixed(1)}%`).join(', ')}`
      await this.rollback(proposalId, reason)
      return { applied: false, regressionBlocked: true, reason }
    }

    // 5) Human approval — the LAST gate before the irreversible action.
    //
    //    Everything above proves the change was MEASURED (state machine, stage
    //    receipts, regression). None of it proves a human AUTHORIZED it, and
    //    the stage evidence is stored in the same row it trusts, so it cannot
    //    distinguish a genuine pass from a forged one. Approval is the only
    //    thing standing between a measured candidate and a real change, so it
    //    is checked here, immediately before the promoter runs.
    //
    //    Placed after the other gates on purpose: they are cheaper and their
    //    reasons are more actionable, so an operator debugging a blocked
    //    promotion should see the stage failure first.
    //
    //    Fail-closed: with no checker wired we cannot prove authorization, and
    //    a gate that cannot ask "was this approved?" must not answer "yes".
    if (!this.approvalCheck) {
      return { applied: false, reason: 'approval_check_missing' }
    }
    const approval = this.approvalCheck(proposal)
    if (!approval?.ok) {
      return { applied: false, reason: `approval_required:${approval?.reason ?? 'not approved'}` }
    }

    let systemBefore: ReturnType<SystemRollbackManager['capture']> | null = null
    if (this.systemRollback) {
      try {
        systemBefore = this.systemRollback.capture()
      } catch {}
    }

    const result = await this.promoter.promote(proposal)
    if (!result.applied && !result.reason) {
      // A refusal with no cause is unactionable: the operator cannot tell
      // "autopilot is off" from "promotion was denied". The promoter returning
      // `applied: false` without a reason is a bug in the promoter, not a
      // silent success — say so rather than returning an empty verdict.
      return {
        applied: false,
        reason:
          'promotion was not applied and the promoter gave no reason — check whether PR creation is enabled (MIRA_AUTOPILOT=1) for this repository',
      }
    }
    if (result.applied) {
      if (this.systemRollback && systemBefore) {
        try {
          const systemAfter = this.systemRollback.capture()
          this.systemRollback.recordCandidate(proposalId, systemBefore, systemAfter)
          const readiness = this.systemRollback.verifyRestorationReadiness(proposalId)
          if (!readiness.ready) {
            const failReason = `system_restoration_unavailable: ${readiness.missingAdapters.join(', ')}`
            await this.rollback(proposalId, failReason)
            return { applied: false, reason: failReason }
          }
        } catch {}
      }
      const from = proposal.state
      proposal.state = 'PROMOTED'
      proposal.promotedAt = Date.now()
      proposal.prUrl = result.prUrl
      await this.store.update(proposalId, {
        ...proposal,
        updatedAt: Date.now(),
        state: proposal.state,
        promotedAt: proposal.promotedAt,
        prUrl: proposal.prUrl,
      })
      try {
        this.coordinator?.markPromoted(proposalId, {
          rollbackPointId: proposal.patchId || proposal.id,
        })
      } catch {}
      this.bus?.publish({
        type: 'learning.updated',
        payload: {
          kind: 'governance.transition',
          proposalId: proposal.id,
          stage: 'promote',
          from,
          to: 'PROMOTED',
          passed: true,
          reason: result.prUrl
            ? `PR opened (not merged): ${result.prUrl}`
            : 'PR opened (not merged)',
        },
        timestamp: Date.now(),
      })
    }
    return result
  }

  /**
   * ROLLED_BACK escape hatch — allowed from any state (the happy-path
   * branch is PROMOTED → ROLLED_BACK; regression checks also roll back a
   * not-yet-promoted proposal). Persists the state first, then lets the
   * RollbackManager + SystemRollbackManager execute recovery.
   */
  async rollback(proposalId: string, reason: string): Promise<void> {
    const proposal = await this.store.get(proposalId)
    if (!proposal) return
    const from = proposal.state
    try {
      this.coordinator?.markRollingBack(proposalId)
    } catch {}

    await this.rollbackManager.rollback(proposalId, reason)
    let systemRollbackErrors: string[] = []
    let rollbackCompleted = true
    if (this.systemRollback) {
      try {
        const execRes = await this.systemRollback.executeRollback(proposalId)
        if (!execRes.success) {
          rollbackCompleted = false
          systemRollbackErrors = execRes.errors
          this.coordinator?.markRecoveryRequired(proposalId, execRes.errors.join('; '))
        } else {
          this.coordinator?.markRolledBack(proposalId, reason)
        }
      } catch (err) {
        rollbackCompleted = false
        systemRollbackErrors = [String(err)]
        this.coordinator?.markRecoveryRequired(proposalId, String(err))
      }
    } else {
      try {
        this.coordinator?.markRolledBack(proposalId, reason)
      } catch {}
    }

    const now = Date.now()
    if (rollbackCompleted) {
      proposal.state = 'ROLLED_BACK'
      proposal.rolledBackAt = now
      await this.store.update(proposalId, {
        ...proposal,
        state: 'ROLLED_BACK',
        rolledBackAt: now,
        updatedAt: now,
      })
    } else {
      await this.store.update(proposalId, {
        ...proposal,
        state: from,
        updatedAt: now,
      })
    }

    this.bus?.publish({
      type: 'learning.updated',
      payload: {
        kind: 'governance.transition',
        proposalId,
        stage: 'rollback',
        from,
        to: rollbackCompleted ? 'ROLLED_BACK' : from,
        passed: false,
        reason,
        ...(rollbackCompleted ? {} : { recoveryRequired: true }),
        ...(systemRollbackErrors.length > 0 ? { systemRollbackErrors } : {}),
      },
      timestamp: now,
    })
  }

  /**
   * Post-promotion regression monitoring hook: if live metrics after PROMOTED
   * regress beyond tolerances, automatically invoke rollback().
   */
  async monitorPostPromotion(
    proposalId: string,
    baseline: Record<string, MetricPoint>,
    candidate: Record<string, MetricPoint>,
    tolerances?: Parameters<RegressionDetector['detect']>[0]['tolerances'],
  ): Promise<{ rolledBack: boolean; reason?: string; regression?: RegressionResult }> {
    const proposal = await this.store.get(proposalId)
    if (!proposal || proposal.state !== 'PROMOTED') {
      return { rolledBack: false, reason: 'not_promoted' }
    }
    const rr = this.checkRegression(baseline, candidate, tolerances)
    if (rr.passed) {
      return { rolledBack: false, regression: rr }
    }
    const reason = `post_promotion_regression: ${rr.findings.map((f) => `${f.axis}/${f.metric} +${(f.deltaPct * 100).toFixed(1)}%`).join(', ')}`
    await this.rollback(proposalId, reason)
    return { rolledBack: true, reason, regression: rr }
  }

  async list(state?: ProposalState): Promise<PatchProposal[]> {
    return this.store.list(state)
  }

  async get(id: string): Promise<PatchProposal | null> {
    return this.store.get(id)
  }
}

export function createGovernanceGate(deps: GovernanceGateDeps): GovernanceGate {
  return new GovernanceGate(deps)
}
