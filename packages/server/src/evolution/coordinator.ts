/**
 * Evolution Coordinator — durable end-to-end orchestrator connecting
 * Observer → Memory Lookup → Causal Diagnosis → Research → Candidate Synthesis →
 * Risk/Autonomy/Approval/Budget/Security → Isolated Materialization →
 * Verify → Measure → Evaluate → Shadow → Governance → Canary → Promote / Rollback.
 *
 * All verification, authorization, and measurement gates remain strictly fail-closed:
 *   - Every cycle persists its canonical identity chain (`cycleId`, `proposalId`,
 *     `governanceProposalId`, `generationId`, `shadowId`, `canaryId`,
 *     `rollbackPointId`, and `artifactHash`) to SQLite (`evolution_cycles`).
 *   - State transitions are recoverable across restarts via `recoverOnStartup()`.
 *   - Missing or non-appliable diffs stay investigations (never fabricated).
 *   - Materialization or verification failures block promotion.
 */

import type { Bus } from '../bus/index.js'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue } from '../types/index.js'
import type { ShadowMira } from '../shadow/shadow.js'
import type { CanaryManager } from '../canary/canary.js'
import type { GovernanceGateLike } from '../patching/governance/index.js'
import type { Patch } from '../patching/patcher.js'
import type { VerifyResult as PatchVerifyResult } from '../patching/verifier.js'
import { measureVariant } from '../shadow/variant-benchmark.js'
import { VariantWorkspace } from '../patching/governance/variant.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import type { EvolutionMemory, EvolutionMemoryEntry } from '../memory-evolution/evolution-memory.js'
import { artifactHash } from './artifact-hash.js'
import {
  EvolutionObserver,
  summarizeEvidenceWithCapability,
  type ObservedFailure,
} from './observer.js'
import {
  diagnoseWithCapability,
  investigate,
  type CausalDiagnosis,
  type DiagnosisGateway,
} from './diagnosis.js'
import {
  computeDriftFingerprint,
  computeRoutingConfigHash,
  FailureReplayRegistry,
} from './drift-replay.js'
import { getConfig } from '../config/index.js'
import { propose, type ImprovementProposal } from './proposal.js'
import { createExperiment } from './experiment.js'
import { buildCandidatePatch } from './candidate.js'
import { verify } from './verifier.js'
import { evaluate, defaultBaseline, type CandidateMetrics } from './evaluator.js'
import { ImprovementLedger, type LedgerVerdict } from './ledger.js'
import { RiskEngine } from './risk.js'
import { selectLevel, AutonomyLevels } from './autonomy.js'
import { ApprovalGate, type ApprovalResult } from './approval.js'
import { ResourceLimits } from './resources.js'
import { SecurityValidator } from './security.js'
import { RollbackManager } from './rollback.js'
import type { SystemRollbackManager } from './system-rollback.js'
import { ResearchGate } from './research.js'
import { LoopGuard } from './loop-guard.js'
import {
  checkSelfModificationGate,
  gateByConfidence,
  DEFAULT_CONFIDENCE_THRESHOLD,
} from './modification-gate.js'
import {
  synthesizePlaybookProposalFromProofFailures,
  type SynthesizedPlaybookProposal,
} from '../playbooks/evolution-adapter.js'

export type EvolutionCycleState =
  | 'OBSERVED'
  | 'DIAGNOSED'
  | 'CANDIDATE_CREATED'
  | 'VERIFIED'
  | 'APPROVAL_PENDING'
  | 'APPROVED'
  | 'CANARY_RUNNING'
  | 'PROMOTED'
  | 'BLOCKED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'ROLLBACK_PENDING'
  | 'ROLLED_BACK'
  | 'RECOVERY_REQUIRED'

export interface EvolutionCycleRecord {
  cycleId: string
  proposalId: string
  governanceProposalId: string | null
  generationId: string | null
  shadowId: string | null
  canaryId: string | null
  rollbackPointId: string | null
  candidateId: string
  targetFile: string | null
  patch: string | null
  artifactHash: string | null
  state: EvolutionCycleState
  verdict: string
  failure: string
  approvedBy: string | null
  failureReason: string | null
  createdAt: number
  updatedAt: number
}

export interface CandidateSynthesisContext {
  observed: ObservedFailure
  diagnosis: CausalDiagnosis
  proposal: ImprovementProposal
  priorFailures: EvolutionMemoryEntry[]
  usefulResearch: EvolutionMemoryEntry[]
  repoRoot: string
}

export interface SynthesizedCandidate {
  patch: string
  changedFiles: string[]
  rationale?: string
  /** Tier of the model that wrote the patch; local/offline are flagged for reviewers. */
  servingTier?: 'cloud' | 'local' | 'offline' | 'unknown'
}

export type CandidateSynthesizer = (
  ctx: CandidateSynthesisContext,
) => Promise<SynthesizedCandidate | null> | SynthesizedCandidate | null

export interface CoordinatorCycleInput {
  failure: string
  evidence?: JsonValue
  sessionID?: string
  changedFiles?: string[]
  patch?: string
  permissionScope?: string
  cost?: number
  callerIdentity?: string
  repoRoot?: string
  generationId?: string
  research?:
    | { source?: string; title?: string; content: string }
    | Array<{ source?: string; title?: string; content: string }>
}

export interface CoordinatorCycleResult {
  cycleId: string
  proposalId: string
  governanceProposalId?: string | null
  generationId?: string | null
  shadowId?: string | null
  canaryId?: string | null
  rollbackPointId?: string | null
  artifactHash?: string | null
  state: EvolutionCycleState
  verdict: string
  loopBlocked: boolean
  synthesized: boolean
  priorFailuresConsulted: number
  usefulResearchConsulted: number
  diagnosis: CausalDiagnosis | null
  hasCandidate: boolean
  variantMaterialized: boolean
  evaluationDecision: string | null
  error?: string
  completedAt: number
}

export interface CoordinatorRecoveryReport {
  recoveredCount: number
  reconciledCount: number
  recoveredIds: string[]
  timestamp: number
}

export interface PlaybookProposalInput {
  playbookId: string
  sessionID?: string
  createdBy: string
  actorRole?: string
  playbooksDir?: string
  submitForReview?: boolean
  limit?: number
}

export interface EvolutionCoordinatorDeps {
  db: MiraDB
  bus: Bus
  observer: EvolutionObserver
  ledger: ImprovementLedger
  riskEngine?: RiskEngine
  approvalGate?: ApprovalGate
  resourceLimits?: ResourceLimits
  securityValidator?: SecurityValidator
  rollbackManager?: RollbackManager
  systemRollback: SystemRollbackManager
  loopGuard?: LoopGuard
  researchGate?: ResearchGate
  evolutionMemory?: EvolutionMemory
  shadowMira?: ShadowMira
  governance?: GovernanceGateLike
  canaryManager?: CanaryManager
  workspaceManager?: WorkspaceManager
  repoRoot?: string
  candidateSynthesizer?: CandidateSynthesizer
  gateway?: DiagnosisGateway | null
}

interface RawCycleRow {
  cycle_id: string
  proposal_id: string
  governance_proposal_id: string | null
  generation_id: string | null
  shadow_id: string | null
  canary_id: string | null
  rollback_point_id: string | null
  candidate_id: string
  target_file: string | null
  patch: string | null
  artifact_hash: string | null
  state: string
  verdict: string
  failure: string
  approved_by: string | null
  failure_reason: string | null
  created_at: number
  updated_at: number
}

function rowToCycleRecord(r: RawCycleRow): EvolutionCycleRecord {
  return {
    cycleId: r.cycle_id,
    proposalId: r.proposal_id,
    governanceProposalId: r.governance_proposal_id,
    generationId: r.generation_id,
    shadowId: r.shadow_id,
    canaryId: r.canary_id,
    rollbackPointId: r.rollback_point_id,
    candidateId: r.candidate_id,
    targetFile: r.target_file,
    patch: r.patch,
    artifactHash: r.artifact_hash,
    state: r.state as EvolutionCycleState,
    verdict: r.verdict,
    failure: r.failure,
    approvedBy: r.approved_by,
    failureReason: r.failure_reason,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export class EvolutionCoordinator {
  private deps: EvolutionCoordinatorDeps & {
    riskEngine: RiskEngine
    approvalGate: ApprovalGate
    resourceLimits: ResourceLimits
    securityValidator: SecurityValidator
    rollbackManager: RollbackManager
    loopGuard: LoopGuard
  }
  private researchGate: ResearchGate
  private synthesizer?: CandidateSynthesizer
  private unsubObserver: (() => void) | null = null
  private cycles: CoordinatorCycleResult[] = []
  private cycleRecords = new Map<string, EvolutionCycleRecord>()
  private maxCycles = 200
  private inFlight = new Set<string>()

  constructor(deps: EvolutionCoordinatorDeps) {
    const loopGuard = deps.loopGuard ?? new LoopGuard()
    this.deps = {
      ...deps,
      riskEngine: deps.riskEngine ?? new RiskEngine(),
      approvalGate: deps.approvalGate ?? new ApprovalGate({ bus: deps.bus }),
      resourceLimits: deps.resourceLimits ?? new ResourceLimits({ db: deps.db, bus: deps.bus }),
      securityValidator: deps.securityValidator ?? new SecurityValidator(),
      loopGuard,
      rollbackManager:
        deps.rollbackManager ??
        new RollbackManager({
          workspaceRoot: resolveMiraRepoRoot(deps.repoRoot),
          db: deps.db,
          bus: deps.bus,
          ledger: deps.ledger,
          loopGuard,
          systemRollback: deps.systemRollback,
        }),
    }
    this.researchGate = deps.researchGate ?? new ResearchGate()
    this.synthesizer = deps.candidateSynthesizer
    this.ensureTable()
    this.loadPersistedSync()
  }

  private ensureTable(): void {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS evolution_cycles (
        cycle_id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        governance_proposal_id TEXT,
        generation_id TEXT,
        shadow_id TEXT,
        canary_id TEXT,
        rollback_point_id TEXT,
        candidate_id TEXT NOT NULL DEFAULT 'agent',
        target_file TEXT,
        patch TEXT,
        artifact_hash TEXT,
        state TEXT NOT NULL,
        verdict TEXT NOT NULL DEFAULT 'pending',
        failure TEXT NOT NULL DEFAULT '',
        approved_by TEXT,
        failure_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evolution_cycles_proposal_idx ON evolution_cycles(proposal_id);
      CREATE INDEX IF NOT EXISTS evolution_cycles_gov_idx ON evolution_cycles(governance_proposal_id);
      CREATE INDEX IF NOT EXISTS evolution_cycles_canary_idx ON evolution_cycles(canary_id);
      CREATE INDEX IF NOT EXISTS evolution_cycles_hash_idx ON evolution_cycles(artifact_hash);
      CREATE INDEX IF NOT EXISTS evolution_cycles_state_idx ON evolution_cycles(state);
    `)
  }

  private loadPersistedSync(): void {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    try {
      const rows = sqlite
        .prepare(`SELECT * FROM evolution_cycles ORDER BY created_at DESC LIMIT ?`)
        .all(this.maxCycles) as RawCycleRow[]
      for (const row of rows) {
        const rec = rowToCycleRecord(row)
        this.cycleRecords.set(rec.cycleId, rec)
      }
    } catch {}
  }

  private saveCycle(rec: EvolutionCycleRecord): EvolutionCycleRecord {
    this.cycleRecords.set(rec.cycleId, rec)
    const sqlite = this.deps.db?.sqlite
    if (sqlite) {
      this.ensureTable()
      sqlite
        .prepare(
          `INSERT INTO evolution_cycles (
            cycle_id, proposal_id, governance_proposal_id, generation_id,
            shadow_id, canary_id, rollback_point_id, candidate_id,
            target_file, patch, artifact_hash, state, verdict,
            failure, approved_by, failure_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(cycle_id) DO UPDATE SET
            proposal_id = excluded.proposal_id,
            governance_proposal_id = COALESCE(excluded.governance_proposal_id, evolution_cycles.governance_proposal_id),
            generation_id = COALESCE(excluded.generation_id, evolution_cycles.generation_id),
            shadow_id = COALESCE(excluded.shadow_id, evolution_cycles.shadow_id),
            canary_id = COALESCE(excluded.canary_id, evolution_cycles.canary_id),
            rollback_point_id = COALESCE(excluded.rollback_point_id, evolution_cycles.rollback_point_id),
            candidate_id = excluded.candidate_id,
            target_file = COALESCE(excluded.target_file, evolution_cycles.target_file),
            patch = COALESCE(excluded.patch, evolution_cycles.patch),
            artifact_hash = COALESCE(excluded.artifact_hash, evolution_cycles.artifact_hash),
            state = excluded.state,
            verdict = excluded.verdict,
            failure = excluded.failure,
            approved_by = COALESCE(excluded.approved_by, evolution_cycles.approved_by),
            failure_reason = excluded.failure_reason,
            updated_at = excluded.updated_at`,
        )
        .run(
          rec.cycleId,
          rec.proposalId,
          rec.governanceProposalId ?? null,
          rec.generationId ?? null,
          rec.shadowId ?? null,
          rec.canaryId ?? null,
          rec.rollbackPointId ?? null,
          rec.candidateId ?? 'agent',
          rec.targetFile ?? null,
          rec.patch ?? null,
          rec.artifactHash ?? null,
          rec.state,
          rec.verdict,
          rec.failure,
          rec.approvedBy ?? null,
          rec.failureReason ?? null,
          rec.createdAt,
          rec.updatedAt,
        )
    }
    return rec
  }

  /** Reconcile persisted interrupted states across process restarts. */
  async recoverOnStartup(): Promise<CoordinatorRecoveryReport> {
    this.ensureTable()
    const loaded: EvolutionCycleRecord[] = []
    const sqlite = this.deps.db?.sqlite
    if (sqlite) {
      const rows = sqlite
        .prepare(`SELECT * FROM evolution_cycles ORDER BY created_at DESC LIMIT ?`)
        .all(this.maxCycles) as RawCycleRow[]
      for (const row of rows) {
        const rec = rowToCycleRecord(row)
        this.cycleRecords.set(rec.cycleId, rec)
        loaded.push(rec)
      }
    } else {
      loaded.push(...this.cycleRecords.values())
    }

    let reconciledCount = 0
    for (const rec of loaded) {
      if (rec.state === 'CANARY_RUNNING' && rec.canaryId && this.deps.canaryManager) {
        const c = this.deps.canaryManager.get(rec.canaryId)
        if (c?.status === 'promoted') {
          this.saveCycle({
            ...rec,
            state: 'PROMOTED',
            verdict: 'promoted',
            updatedAt: Date.now(),
          })
          reconciledCount++
        } else if (c?.status === 'rolledback' || c?.status === 'failed') {
          this.saveCycle({
            ...rec,
            state: 'ROLLED_BACK',
            verdict: 'rolledback',
            failureReason: 'canary did not survive restart',
            updatedAt: Date.now(),
          })
          reconciledCount++
        }
      } else if (rec.state === 'ROLLBACK_PENDING') {
        try {
          const rb = await this.deps.rollbackManager.rollback(rec.proposalId, { verify: false })
          this.saveCycle({
            ...rec,
            state: rb.success ? 'ROLLED_BACK' : 'RECOVERY_REQUIRED',
            verdict: rb.success ? 'rolledback' : rec.verdict,
            failureReason: rb.success
              ? rec.failureReason
              : `interrupted rollback requires recovery: ${rb.verification.errors.join('; ')}`,
            updatedAt: Date.now(),
          })
          reconciledCount++
        } catch (err) {
          this.saveCycle({
            ...rec,
            state: 'RECOVERY_REQUIRED',
            failureReason: String(err).slice(0, 300),
            updatedAt: Date.now(),
          })
          reconciledCount++
        }
      }
    }

    return {
      recoveredCount: loaded.length,
      reconciledCount,
      recoveredIds: loaded.map((r) => r.cycleId),
      timestamp: Date.now(),
    }
  }

  /** Lookup cycle by cycleId, proposalId, governanceProposalId, canaryId, or generationId. */
  getCycle(identifier: string): EvolutionCycleRecord | null {
    const direct = this.cycleRecords.get(identifier)
    if (direct) return direct
    for (const rec of this.cycleRecords.values()) {
      if (
        rec.proposalId === identifier ||
        rec.governanceProposalId === identifier ||
        rec.canaryId === identifier ||
        rec.generationId === identifier
      ) {
        return rec
      }
    }
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return null
    try {
      const row = sqlite
        .prepare(
          `SELECT * FROM evolution_cycles
           WHERE cycle_id = ? OR proposal_id = ? OR governance_proposal_id = ? OR canary_id = ? OR generation_id = ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(identifier, identifier, identifier, identifier, identifier) as RawCycleRow | undefined
      if (!row) return null
      const rec = rowToCycleRecord(row)
      this.cycleRecords.set(rec.cycleId, rec)
      return rec
    } catch {
      return null
    }
  }

  listCycles(limit = 50, state?: EvolutionCycleState): EvolutionCycleRecord[] {
    const sqlite = this.deps.db?.sqlite
    if (sqlite) {
      try {
        const rows = state
          ? (sqlite
              .prepare(
                `SELECT * FROM evolution_cycles WHERE state = ? ORDER BY updated_at DESC LIMIT ?`,
              )
              .all(state, limit) as RawCycleRow[])
          : (sqlite
              .prepare(`SELECT * FROM evolution_cycles ORDER BY updated_at DESC LIMIT ?`)
              .all(limit) as RawCycleRow[])
        return rows.map(rowToCycleRecord)
      } catch {}
    }
    const arr = [...this.cycleRecords.values()]
    const filtered = state ? arr.filter((r) => r.state === state) : arr
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
  }

  /** Register or update a cycle executed via `/evolution/observe`. */
  recordObserveCycle(params: {
    proposal: ImprovementProposal
    failure: string
    targetFile?: string | null
    patch?: string | null
    artifactHash?: string | null
    shadowId?: string | null
    rollbackPointId?: string | null
    state: EvolutionCycleState
    verdict: string
    approvedBy?: string | null
    failureReason?: string | null
    governanceProposalId?: string | null
  }): EvolutionCycleRecord {
    const now = Date.now()
    const existing = this.getCycle(params.proposal.id)
    const rec: EvolutionCycleRecord = {
      cycleId:
        existing?.cycleId ?? `cyc_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      proposalId: params.proposal.id,
      governanceProposalId: params.governanceProposalId ?? existing?.governanceProposalId ?? null,
      generationId: existing?.generationId ?? null,
      shadowId: params.shadowId ?? existing?.shadowId ?? null,
      canaryId: existing?.canaryId ?? null,
      rollbackPointId: params.rollbackPointId ?? existing?.rollbackPointId ?? params.proposal.id,
      candidateId: params.proposal.affectedEngine || 'agent',
      targetFile: params.targetFile ?? existing?.targetFile ?? null,
      patch: params.patch ?? existing?.patch ?? null,
      artifactHash:
        params.artifactHash ??
        existing?.artifactHash ??
        (params.patch !== undefined && params.patch !== null
          ? artifactHash({ targetFile: params.targetFile ?? null, change: params.patch })
          : null),
      state: params.state,
      verdict: params.verdict,
      failure: params.failure.slice(0, 500),
      approvedBy: params.approvedBy ?? existing?.approvedBy ?? null,
      failureReason: params.failureReason ?? existing?.failureReason ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    return this.saveCycle(rec)
  }

  recordApproval(
    identifier: string,
    opts: { approved: boolean; approver?: string; artifactHash?: string; pending?: boolean },
  ): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    const nextState: EvolutionCycleState = opts.approved
      ? 'APPROVED'
      : opts.pending
        ? 'APPROVAL_PENDING'
        : 'REJECTED'
    const updated = this.saveCycle({
      ...rec,
      state: nextState,
      verdict: opts.approved ? 'verified' : opts.pending ? 'pending_approval' : 'rejected',
      approvedBy: opts.approver ?? rec.approvedBy,
      artifactHash: opts.artifactHash ?? rec.artifactHash,
      updatedAt: Date.now(),
    })
    return updated
  }

  linkGovernanceProposal(
    identifier: string,
    governanceProposalId: string,
  ): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    return this.saveCycle({
      ...rec,
      governanceProposalId,
      updatedAt: Date.now(),
    })
  }

  linkGeneration(
    identifier: string,
    generationId: string,
    hash?: string | null,
  ): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    return this.saveCycle({
      ...rec,
      generationId,
      artifactHash: hash ?? rec.artifactHash,
      updatedAt: Date.now(),
    })
  }

  linkCanary(
    identifier: string,
    canaryId: string,
    state: EvolutionCycleState = 'CANARY_RUNNING',
  ): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    return this.saveCycle({
      ...rec,
      canaryId,
      state,
      updatedAt: Date.now(),
    })
  }

  markPromoted(
    identifier: string,
    opts?: { canaryId?: string; rollbackPointId?: string; approver?: string },
  ): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    const updated = this.saveCycle({
      ...rec,
      state: 'PROMOTED',
      verdict: 'promoted',
      canaryId: opts?.canaryId ?? rec.canaryId,
      rollbackPointId: opts?.rollbackPointId ?? rec.rollbackPointId,
      approvedBy: opts?.approver ?? rec.approvedBy,
      updatedAt: Date.now(),
    })
    if (this.deps.evolutionMemory) {
      try {
        this.deps.evolutionMemory.rememberSuccessful(
          {
            id: updated.proposalId,
            title: updated.failure || updated.proposalId,
            affectedEngine: updated.candidateId,
            cause: updated.failure,
          } as unknown as ImprovementProposal,
          {
            cycleId: updated.cycleId,
            governanceProposalId: updated.governanceProposalId,
            canaryId: updated.canaryId,
            artifactHash: updated.artifactHash,
          } as unknown as JsonValue,
        )
      } catch {}
    }
    if (this.deps.db) {
      try {
        const registry = new FailureReplayRegistry(this.deps.db)
        const configHash = (() => {
          try {
            return computeRoutingConfigHash(getConfig()?.routing)
          } catch {
            return ''
          }
        })()
        registry.recordResolved({
          failure: updated.failure || updated.proposalId,
          targetFile: updated.targetFile,
          baselineFingerprint: computeDriftFingerprint({
            model: process.env.MIRA_EVOLUTION_MODEL?.trim() || 'auto',
            configHash,
            version: process.env.MIRA_VERSION?.trim() || '0.0.0',
          }),
        })
      } catch {}
    }
    return updated
  }

  markRollingBack(identifier: string): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    return this.saveCycle({
      ...rec,
      state: 'ROLLBACK_PENDING',
      updatedAt: Date.now(),
    })
  }

  markRolledBack(identifier: string, reason?: string): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    const updated = this.saveCycle({
      ...rec,
      state: 'ROLLED_BACK',
      verdict: 'rolledback',
      failureReason: reason ?? rec.failureReason,
      updatedAt: Date.now(),
    })
    if (this.deps.evolutionMemory) {
      try {
        this.deps.evolutionMemory.rememberFailed(
          {
            id: updated.proposalId,
            title: updated.failure || updated.proposalId,
            affectedEngine: updated.candidateId,
            cause: updated.failure,
          } as unknown as ImprovementProposal,
          reason ?? 'rolled back',
        )
      } catch {}
    }
    return updated
  }

  markRecoveryRequired(identifier: string, reason: string): EvolutionCycleRecord | null {
    const rec = this.getCycle(identifier)
    if (!rec) return null
    return this.saveCycle({
      ...rec,
      state: 'RECOVERY_REQUIRED',
      failureReason: reason.slice(0, 500),
      updatedAt: Date.now(),
    })
  }

  /** Register or replace the candidate diff synthesizer. */
  setCandidateSynthesizer(fn: CandidateSynthesizer | undefined): void {
    this.synthesizer = fn
  }

  /** Retrieve the currently registered candidate diff synthesizer. */
  getCandidateSynthesizer(): CandidateSynthesizer | undefined {
    return this.synthesizer
  }

  /** Automatically invoke the autonomous loop when EvolutionObserver emits observations. */
  attachObserver(observer: EvolutionObserver = this.deps.observer): () => void {
    this.detachObserver()
    this.unsubObserver = observer.onObserved((entry) => {
      // Avoid feedback loop if coordinator itself triggered observe
      if (entry.source === 'coordinator') return
      const key = `${entry.failure.slice(0, 120)}:${entry.sessionID ?? ''}`
      if (this.inFlight.has(key)) return
      this.inFlight.add(key)
      queueMicrotask(() => {
        void this.runCycle({
          failure: entry.failure,
          evidence: entry.evidence,
          sessionID: entry.sessionID,
          callerIdentity: 'autonomous:observer',
        })
          .catch((err) => {
            console.error('coordinator runCycle error:', err)
          })
          .finally(() => {
            this.inFlight.delete(key)
          })
      })
    })
    return () => this.detachObserver()
  }

  detachObserver(): void {
    if (this.unsubObserver) {
      try {
        this.unsubObserver()
      } catch {}
      this.unsubObserver = null
    }
  }

  /**
   * Forward a verified candidate from Path A (coordinator/observe) into Path B
   * (GovernanceGate) while preserving exact `targetFile`, `change`, and `artifactHash`.
   */
  async submitCandidateToGovernance(params: {
    cycleId: string
    proposal: ImprovementProposal
    targetFile: string | null
    patch: string
    verification: Awaited<ReturnType<typeof verify>>
  }): Promise<string | null> {
    if (!this.deps.governance) return null
    const patchPayload: Patch = {
      id: params.proposal.id,
      painPointId: params.proposal.id as never,
      kind: (params.proposal.affectedEngine || 'agent') as never,
      targetFile: params.targetFile,
      reason: params.proposal.cause || params.proposal.title,
      change: params.patch,
      severity: (params.proposal.risk || 'medium') as never,
      score: params.proposal.confidence ?? 0.5,
      verification: 'bun test',
      createdAt: Date.now(),
    }
    const vrPayload = {
      patchId: params.proposal.id,
      verified: params.verification.verified,
      reason: params.verification.verified ? 'verified' : 'verification_failed',
      diffClean: !params.verification.regression,
      syntaxOk: params.verification.static.passed,
      tscOk: params.verification.static.passed,
      checks: [
        { name: 'static', passed: params.verification.static.passed },
        { name: 'security', passed: params.verification.security.passed },
        { name: 'behavioral', passed: params.verification.behavioral.passed },
      ],
    } as unknown as PatchVerifyResult
    const govProp = await this.deps.governance.createProposal(patchPayload, vrPayload)
    const cycle = this.getCycle(params.cycleId)
    if (cycle) {
      this.saveCycle({
        ...cycle,
        governanceProposalId: govProp.id,
        artifactHash:
          govProp.metadata.artifactHash ??
          artifactHash({ targetFile: params.targetFile, change: params.patch }),
        updatedAt: Date.now(),
      })
    }
    return govProp.id
  }

  /**
   * Synthesize a narrow-only, schema-validated playbook revision proposal from
   * persisted failed `mission_proof_bundles` and record it in evolution's
   * durable cycle table, ledger, and event bus. Never modifies approved YAML
   * on disk and never self-approves or promotes without human review.
   */
  async proposePlaybookFromFailedProofs(
    input: PlaybookProposalInput,
  ): Promise<SynthesizedPlaybookProposal> {
    const result = await synthesizePlaybookProposalFromProofFailures(this.deps.db, {
      playbookId: input.playbookId,
      sessionID: input.sessionID,
      createdBy: input.createdBy,
      actorRole: input.actorRole,
      playbooksDir: input.playbooksDir,
      submitForReview: input.submitForReview ?? true,
      limit: input.limit,
    })

    const now = Date.now()
    const cycleId = `cyc_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    const cycleState: EvolutionCycleState =
      result.revision.state === 'under_review' ? 'APPROVAL_PENDING' : 'CANDIDATE_CREATED'
    const summary = `playbook ${input.playbookId}@${result.parentVersion} -> ${result.revision.version}: ${result.evidence.failedChecks.join(', ') || 'proof failure'}`

    this.saveCycle({
      cycleId,
      proposalId: result.revision.id,
      governanceProposalId: null,
      generationId: null,
      shadowId: null,
      canaryId: null,
      rollbackPointId: result.parentVersion,
      candidateId: 'playbook',
      targetFile: `${input.playbookId}@${result.revision.version}`,
      patch: result.revision.yamlContent,
      artifactHash: result.revision.artifactHash,
      state: cycleState,
      verdict: 'pending_approval',
      failure: summary.slice(0, 500),
      approvedBy: null,
      failureReason: 'awaiting human approval',
      createdAt: now,
      updatedAt: now,
    })

    const ledgerProposal: ImprovementProposal = {
      id: result.revision.id,
      title: `Playbook hardening: ${input.playbookId}@${result.revision.version}`,
      type: 'improve',
      risk: 'medium',
      priority: 'P1',
      affectedEngine: 'playbook',
      evidence: result.evidence as unknown as JsonValue,
      expectedImpact: result.suggestedChanges.join('; '),
      cause: `Failed proof checks: ${result.evidence.failedChecks.join(', ') || 'unspecified'}`,
      confidence: 0.85,
      createdBy: input.createdBy,
      rollbackPlan: {
        strategy: 'snapshot',
        steps: [
          `Restore ${input.playbookId}@${result.parentVersion} via playbook revision restore`,
        ],
        lossless: true,
      },
      ...(input.sessionID ? { sessionID: input.sessionID } : {}),
      createdAt: now,
    }

    this.deps.ledger.remember({
      id: result.revision.id,
      proposal: ledgerProposal,
      verdict: 'pending_approval' as LedgerVerdict,
      actor: input.createdBy,
      artifactHash: result.revision.artifactHash,
      evidence: {
        coordinatorCycleId: cycleId,
        playbookId: input.playbookId,
        parentVersion: result.parentVersion,
        proposedVersion: result.revision.version,
        revisionState: result.revision.state,
        ...result.evidence,
      } as unknown as JsonValue,
    })

    try {
      this.deps.bus.publish({
        type: 'evolution.playbook_proposal_created' as unknown as import('../types/index.js').BusEventType,
        payload: {
          cycleId,
          proposalId: result.revision.id,
          playbookId: input.playbookId,
          parentVersion: result.parentVersion,
          version: result.revision.version,
          state: result.revision.state,
          artifactHash: result.revision.artifactHash,
          failedChecks: result.evidence.failedChecks,
          proofBundleIds: result.evidence.proofBundleIds,
        } as unknown as JsonValue,
        timestamp: now,
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    return result
  }

  /** Execute one complete Observe → Research/Memory → Causal Diagnose → Synthesize → Verify → Evaluate → Governance → Ledger/Memory cycle. */
  async runCycle(input: CoordinatorCycleInput): Promise<CoordinatorCycleResult> {
    const cycleId = `cyc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    const now = Date.now()
    const failure = String(input.failure ?? '').slice(0, 500)
    const rawEvidence = (input.evidence ?? null) as JsonValue
    const evidence = await summarizeEvidenceWithCapability(rawEvidence, this.deps.gateway)
    const sessionID = input.sessionID ? String(input.sessionID).slice(0, 100) : undefined
    const repoRoot = resolveMiraRepoRoot(input.repoRoot ?? this.deps.repoRoot)
    const observed: ObservedFailure = {
      failure,
      evidence,
      sessionID,
      timestamp: now,
      source: 'coordinator',
    }

    // 1. Loop Guard
    const loop = this.deps.loopGuard.check(failure, evidence)
    if (!loop.allowed) {
      const verdict = loop.escalated ? 'loop_escalated' : 'loop_blocked'
      const proposalId = `loop_${loop.fingerprint}`
      this.saveCycle({
        cycleId,
        proposalId,
        governanceProposalId: null,
        generationId: input.generationId ?? null,
        shadowId: null,
        canaryId: null,
        rollbackPointId: null,
        candidateId: 'agent',
        targetFile: null,
        patch: null,
        artifactHash: null,
        state: 'BLOCKED',
        verdict,
        failure,
        approvedBy: null,
        failureReason: loop.reason,
        createdAt: now,
        updatedAt: Date.now(),
      })
      const res: CoordinatorCycleResult = {
        cycleId,
        proposalId,
        state: 'BLOCKED',
        verdict,
        loopBlocked: true,
        synthesized: false,
        priorFailuresConsulted: 0,
        usefulResearchConsulted: 0,
        diagnosis: null,
        hasCandidate: false,
        variantMaterialized: false,
        evaluationDecision: null,
        completedAt: Date.now(),
      }
      this.recordCycle(res)
      return res
    }

    // 2. Consult EvolutionMemory prior failures & useful research
    const priorFailures = this.deps.evolutionMemory
      ? this.deps.evolutionMemory.findPriorFailures(failure, 5)
      : []
    const usefulResearch = this.deps.evolutionMemory
      ? this.deps.evolutionMemory.getUsefulResearch(failure, 5)
      : []

    // 3. Causal Diagnosis & Proposal (heuristic first, classify slot when low confidence)
    const baseDiagnosis = await diagnoseWithCapability(observed, {
      gateway: this.deps.gateway,
    })
    const diagnosis = investigate(observed, {
      priorFailures,
      candidateFiles: input.changedFiles,
      baseDiagnosis,
    })
    const proposal = propose(diagnosis, input.callerIdentity ?? 'coordinator')

    this.saveCycle({
      cycleId,
      proposalId: proposal.id,
      governanceProposalId: null,
      generationId: input.generationId ?? null,
      shadowId: null,
      canaryId: null,
      rollbackPointId: null,
      candidateId: proposal.affectedEngine || 'agent',
      targetFile: null,
      patch: null,
      artifactHash: null,
      state: 'DIAGNOSED',
      verdict: 'pending',
      failure,
      approvedBy: null,
      failureReason: null,
      createdAt: now,
      updatedAt: Date.now(),
    })

    // 4. Optional untrusted research validation (§10 advisory boundary)
    let researchEvidence: JsonValue | null = null
    const researchInputs = Array.isArray(input.research)
      ? input.research.slice(0, 5)
      : input.research
        ? [input.research]
        : []
    if (researchInputs.length > 0) {
      try {
        const items = researchInputs
          .filter((r) => r && typeof r.content === 'string')
          .map((r) =>
            this.researchGate.ingest({
              source: String(r.source ?? 'unknown').slice(0, 200),
              title: typeof r.title === 'string' ? r.title.slice(0, 200) : undefined,
              content: r.content,
            }),
          )
        const knowledge =
          items.length >= 2
            ? this.researchGate.corroborate(items, diagnosis)
            : items.flatMap((item) => this.researchGate.validate(item, diagnosis))
        const hints = this.researchGate.toProposalHints(knowledge)
        researchEvidence = {
          items: items.map((i) => ({ id: i.id, source: i.source, untrusted: i.untrusted })),
          hints,
          validatedCount: knowledge.filter((k) => k.validated).length,
          boundary: '§10 advisory-only',
        } as unknown as JsonValue
      } catch {}
    }

    // 5. Candidate diff acquisition (explicit or synthesized via registered synthesizer)
    let patch = typeof input.patch === 'string' ? input.patch.slice(0, 10000) : undefined
    let changedFiles = input.changedFiles?.slice(0, 20)
    let synthesized = false
    let synthesizedTier: SynthesizedCandidate['servingTier'] | null = null

    if (patch === undefined && this.synthesizer) {
      try {
        const synth = await this.synthesizer({
          observed,
          diagnosis,
          proposal,
          priorFailures,
          usefulResearch,
          repoRoot,
        })
        if (synth && typeof synth.patch === 'string' && synth.patch.trim().length > 0) {
          patch = synth.patch.slice(0, 10000)
          changedFiles = synth.changedFiles?.slice(0, 20) ?? diagnosis.suspectedFiles
          synthesized = true
          synthesizedTier = synth.servingTier ?? null
          if (synthesizedTier && synthesizedTier !== 'cloud') {
            const tierTag = `[model tier: ${synthesizedTier}]`
            if (!`${proposal.title ?? ''} ${proposal.cause ?? ''}`.includes(tierTag)) {
              proposal.cause = proposal.cause ? `${proposal.cause} ${tierTag}` : tierTag
            }
          }
        }
      } catch {}
    }

    const candidate =
      patch !== undefined
        ? buildCandidatePatch({
            proposal,
            change: patch,
            claimedFiles: changedFiles,
            repoRoot,
          })
        : null

    const candHash = candidate
      ? artifactHash({ targetFile: candidate.targetFile, change: candidate.patch.change })
      : null

    if (candidate) {
      this.saveCycle({
        cycleId,
        proposalId: proposal.id,
        governanceProposalId: null,
        generationId: input.generationId ?? null,
        shadowId: null,
        canaryId: null,
        rollbackPointId: null,
        candidateId: proposal.affectedEngine || 'agent',
        targetFile: candidate.targetFile,
        patch: candidate.patch
          ? typeof candidate.patch === 'string'
            ? candidate.patch
            : candidate.patch.change
          : null,
        artifactHash: candHash,
        state: 'CANDIDATE_CREATED',
        verdict: 'pending',
        failure,
        approvedBy: null,
        failureReason: null,
        createdAt: now,
        updatedAt: Date.now(),
      })
    }

    const experiment = createExperiment(
      proposal,
      candidate ? patch : undefined,
      candidate ? { targetFile: candidate.targetFile, appliable: true } : undefined,
    )

    let variantWorkspace: VariantWorkspace | null = null
    let variantDir: string | undefined
    let materializationError: string | null = null

    try {
      if (candidate) {
        try {
          variantWorkspace = new VariantWorkspace({
            rootDir: repoRoot,
            db: this.deps.db,
            workspaceManager: this.deps.workspaceManager,
          })
          const mat = await variantWorkspace.materialize(proposal.id, candidate.patch)
          if (mat.candidate) {
            variantDir = mat.candidate.dir
          } else {
            materializationError = mat.reason || 'candidate materialization failed'
          }
        } catch (err) {
          materializationError = String(err).slice(0, 300)
        }
      }

      // 6. Safety Gates: Risk → Autonomy → Confidence → Budget → Security → (Materialize/Verify) → Approval
      const risk = this.deps.riskEngine.assess({
        ...proposal,
        changedFiles: changedFiles ?? (experiment.virtualDiff ? [experiment.virtualDiff.file] : []),
        patch: patch ?? experiment.patch,
        permissionScope: input.permissionScope ?? proposal.affectedEngine,
        cost: input.cost ?? 0.05,
      })
      const level = selectLevel(risk, proposal)
      const confidenceGate = gateByConfidence(diagnosis.confidence, DEFAULT_CONFIDENCE_THRESHOLD)
      const effectiveLevel =
        !confidenceGate.passed && level > AutonomyLevels.Suggest ? AutonomyLevels.Suggest : level
      const budget = this.deps.resourceLimits.checkBudget(
        proposal as unknown as Parameters<ResourceLimits['checkBudget']>[0],
        input.cost ?? 0.05,
        proposal.id,
      )
      const securityPre = this.deps.securityValidator.validate(
        patch ?? experiment.patch,
        changedFiles ?? (experiment.virtualDiff ? [experiment.virtualDiff.file] : undefined),
      )

      const rollbackPoint = this.deps.rollbackManager.createRollbackPoint(proposal.id, [
        proposal.id,
      ])
      let systemBefore: ReturnType<SystemRollbackManager['capture']> | null = null
      try {
        systemBefore = this.deps.systemRollback.capture()
        this.deps.systemRollback.recordCandidate(proposal.id, systemBefore)
      } catch {}

      let blocked = false
      let blockedBy: string | null = null
      if (!securityPre.passed) {
        blocked = true
        blockedBy = 'security'
      } else if (!budget.allowed) {
        blocked = true
        blockedBy = 'budget'
      } else if (candidate && materializationError) {
        blocked = true
        blockedBy = 'materialization'
      }

      let approval: ApprovalResult | null = null
      let verdict = 'investigation'
      let verification: Awaited<ReturnType<typeof verify>> | null = null
      let evaluation: ReturnType<typeof evaluate> | null = null
      let shadowId: string | null = null
      let governanceProposalId: string | null = null
      let cycleState: EvolutionCycleState = 'OBSERVED'
      let governanceSubmitError: string | null = null

      if (blocked) {
        verdict =
          blockedBy === 'materialization'
            ? 'materialization_blocked'
            : blockedBy === 'budget'
              ? 'budget_blocked'
              : 'security_blocked'
        cycleState = 'BLOCKED'
      } else if (!candidate || !variantDir) {
        verification = await verify(experiment, {
          runStatic: false,
          category: proposal.affectedEngine,
        })
        evaluation = evaluate(verification)
        verdict = 'investigation'
        cycleState = 'DIAGNOSED'
      } else {
        // Run isolated sandbox verification + shadow benchmark BEFORE requesting human approval,
        // so operators review real test/tsc/shadow evidence rather than unverified diffs.
        verification = await verify(experiment, {
          runStatic: true,
          category: proposal.affectedEngine,
          treeDir: variantDir,
        })
        const measuredVariant = await measureVariant({
          dir: variantDir,
          version: experiment.simulationId,
          profile: proposal.affectedEngine,
        })
        const baseline = defaultBaseline()
        const candMetrics: Partial<CandidateMetrics> | undefined = measuredVariant
          ? {
              successRate:
                measuredVariant.profilePassed === false
                  ? Math.min(
                      measuredVariant.successRate,
                      measuredVariant.behavioralScore ?? 0.5,
                      0.5,
                    )
                  : measuredVariant.successRate,
              latencyMs: measuredVariant.latencyMs,
              costPerTask: baseline.costPerTask,
              regressionRate: verification.regression ? 0.12 : 0.04,
              securityViolations: verification.security.passed ? 0 : 1,
              verified: verification.verified,
              measured: true,
              provenance: 'measured',
              // Honest provenance: cost is copied from the baseline (not measured) and
              // regression is derived from a boolean flag. Surfaced via gatesNotMeasured.
              metricProvenance: {
                successRate: 'measured',
                latencyMs: 'measured',
                costPerTask: 'unavailable',
                regressionRate: 'derived',
                securityViolations: 'derived',
              },
            }
          : undefined
        evaluation = evaluate(verification, baseline, candMetrics)

        let shadowErrored = false
        if (this.deps.shadowMira && evaluation.decision === 'accept' && measuredVariant) {
          try {
            const shadowRun = await this.deps.shadowMira.startShadow(
              proposal.affectedEngine === 'gateway' ? 'model' : proposal.affectedEngine,
              {
                versionSuffix: experiment.simulationId,
                latencyMs: measuredVariant.latencyMs,
                successRate: candMetrics?.successRate ?? measuredVariant.successRate,
                costDelta: measuredVariant.costDelta,
                provenance: 'measured',
                profile: proposal.affectedEngine,
                variantDir,
                proposalId: proposal.id,
                artifactHash: candHash ?? undefined,
              },
            )
            shadowId = shadowRun.shadowId
            if (shadowRun.result.verdict === 'worse') {
              evaluation = {
                ...evaluation,
                decision: 'reject',
                reason: `${evaluation.reason} — shadow: ${shadowRun.result.reasoning}`,
              }
            }
          } catch {
            shadowErrored = true
          }
        }

        if (evaluation.decision === 'blocked') {
          verdict = 'blocked'
          cycleState = 'BLOCKED'
        } else if (evaluation.decision !== 'accept' || shadowErrored) {
          verdict = shadowErrored ? 'gated' : 'rejected'
          cycleState = shadowErrored ? 'BLOCKED' : 'REJECTED'
        } else {
          approval = this.deps.approvalGate.requestApproval(proposal, effectiveLevel, risk, {
            targetFile: candidate.targetFile,
            change: patch,
          })
          const fullGate = checkSelfModificationGate(
            {
              confidence: diagnosis.confidence,
              validationPassed: evaluation.decision === 'accept',
              rollbackAvailable: !!rollbackPoint,
              riskLevel: risk.level,
              protectedControlPlane: Boolean(risk.protectedControlPlane),
              humanAuthorized: Boolean(approval.approved && approval.authoritative),
            },
            DEFAULT_CONFIDENCE_THRESHOLD,
          )

          if (fullGate.allowed) {
            verdict = 'verified'
            cycleState = 'VERIFIED'
          } else {
            verdict = approval.pending ? 'pending_approval' : 'gated'
            cycleState = approval.pending ? 'APPROVAL_PENDING' : 'BLOCKED'
          }

          // Unified Path A → Path B linkage: submit verified/approved candidate with canonical hash to GovernanceGate
          if (
            this.deps.governance &&
            verification.verified &&
            evaluation.decision === 'accept' &&
            !shadowErrored &&
            approval.approved &&
            approval.authoritative
          ) {
            try {
              governanceProposalId = await this.submitCandidateToGovernance({
                cycleId,
                proposal,
                targetFile: candidate.targetFile,
                patch: candidate.patch.change,
                verification,
              })
            } catch (err) {
              governanceSubmitError = `governance submission failed: ${String(err).slice(0, 300)}`
              console.warn(`[evolution:coordinator] ${governanceSubmitError} (cycle ${cycleId})`)
            }
          }
        }
      }

      // Capture post-change system snapshot for before/after diff metadata
      try {
        if (systemBefore) {
          const systemAfter = this.deps.systemRollback.capture()
          this.deps.systemRollback.recordCandidate(proposal.id, systemBefore, systemAfter)
        }
      } catch {}

      this.saveCycle({
        cycleId,
        proposalId: proposal.id,
        governanceProposalId,
        generationId: input.generationId ?? null,
        shadowId,
        canaryId: null,
        rollbackPointId: rollbackPoint ? proposal.id : null,
        candidateId: proposal.affectedEngine || 'agent',
        targetFile: candidate?.targetFile ?? null,
        patch: candidate?.patch
          ? typeof candidate.patch === 'string'
            ? candidate.patch
            : candidate.patch.change
          : null,
        artifactHash: candHash,
        state: cycleState,
        verdict,
        failure,
        approvedBy: approval?.approved ? (approval.approver ?? null) : null,
        failureReason: governanceSubmitError ?? evaluation?.reason ?? materializationError ?? null,
        createdAt: now,
        updatedAt: Date.now(),
      })

      this.deps.ledger.remember({
        id: proposal.id,
        proposal,
        verdict: verdict as LedgerVerdict,
        actor: input.callerIdentity ?? 'coordinator',
        artifactHash: candHash ?? undefined,
        evidence: {
          coordinatorCycleId: cycleId,
          governanceProposalId,
          generationId: input.generationId ?? null,
          shadowId,
          artifactHash: candHash,
          cycleState,
          observed,
          diagnosis,
          priorFailuresConsulted: priorFailures.map((f) => ({ id: f.id, type: f.type })),
          usefulResearchConsulted: usefulResearch.map((r) => ({ id: r.id, type: r.type })),
          synthesized,
          synthesizedTier,
          approval,
          experiment: {
            id: experiment.simulationId,
            sandboxPath: experiment.sandboxPath,
            appliable: experiment.appliable,
            ...(experiment.targetFile ? { targetFile: experiment.targetFile } : {}),
          },
          research: researchEvidence,
          verification,
          evaluation,
          systemRollbackMetadata: this.deps.systemRollback.metadata(proposal.id) ?? null,
        } as unknown as JsonValue,
      })

      if (this.deps.evolutionMemory) {
        try {
          if (verdict === 'verified' || verdict === 'promoted') {
            this.deps.evolutionMemory.rememberSuccessful(proposal, {
              verdict,
              cycleId,
              artifactHash: candHash,
            } as unknown as JsonValue)
          } else if (
            verdict === 'rejected' ||
            verdict === 'materialization_blocked' ||
            verdict === 'security_blocked'
          ) {
            this.deps.evolutionMemory.rememberFailed(
              proposal,
              evaluation?.reason ?? materializationError ?? `coordinator verdict=${verdict}`,
            )
          }
        } catch {}
      }

      const result: CoordinatorCycleResult = {
        cycleId,
        proposalId: proposal.id,
        governanceProposalId,
        generationId: input.generationId ?? null,
        shadowId,
        canaryId: null,
        rollbackPointId: rollbackPoint ? proposal.id : null,
        artifactHash: candHash,
        state: cycleState,
        verdict,
        loopBlocked: false,
        synthesized,
        priorFailuresConsulted: priorFailures.length,
        usefulResearchConsulted: usefulResearch.length,
        diagnosis,
        hasCandidate: Boolean(candidate),
        variantMaterialized: Boolean(variantDir),
        evaluationDecision: evaluation?.decision ?? null,
        completedAt: Date.now(),
      }
      this.recordCycle(result)

      try {
        this.deps.bus.publish({
          type: 'evolution.cycle_completed' as unknown as import('../types/index.js').BusEventType,
          payload: {
            cycleId,
            proposalId: proposal.id,
            governanceProposalId,
            artifactHash: candHash,
            state: cycleState,
            verdict,
            synthesized,
            priorFailuresConsulted: priorFailures.length,
          } as unknown as JsonValue,
          timestamp: Date.now(),
        } as unknown as import('../types/index.js').BusEvent)
      } catch {}

      return result
    } finally {
      try {
        variantWorkspace?.disposeAll()
      } catch {}
    }
  }

  private recordCycle(c: CoordinatorCycleResult): void {
    this.cycles.push(c)
    if (this.cycles.length > this.maxCycles) this.cycles.shift()
  }

  recentCycles(limit = 20): CoordinatorCycleResult[] {
    return this.cycles.slice(-limit).reverse()
  }

  health(): {
    attachedToObserver: boolean
    hasSynthesizer: boolean
    cyclesRecorded: number
    persistedCycles: number
  } {
    return {
      attachedToObserver: this.unsubObserver !== null,
      hasSynthesizer: typeof this.synthesizer === 'function',
      cyclesRecorded: this.cycles.length,
      persistedCycles: this.cycleRecords.size,
    }
  }
}
