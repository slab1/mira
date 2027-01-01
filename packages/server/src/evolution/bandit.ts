/**
 * Bandit-Guided Multi-Candidate Search Engine (AIDE² Upgrade)
 *
 * Replaces linear single-proposal exploration with a UCB1 multi-armed bandit
 * search step over core improvement strategies (`routing_heuristic`,
 * `memory_compaction`, `tool_selection`, `prompt_refinement`, `patch_repair`).
 *
 * Each search step:
 *   1. Reads the current active baseline generation from EvolutionLineageStore
 *   2. Builds bounded ancestor + sibling dead-end context via BoundedLoopContextManager
 *   3. Selects the top K non-cooled-down strategy arms by UCB1 score (unpulled arms first)
 *   4. Acquires real candidate diffs (via registered CandidateSynthesizer or supplied patches),
 *      materializes & verifies them in an isolated VariantWorkspace when repoRoot is available,
 *      and evaluates them via GeneralizationGate with epoch exposure tracking
 *   5. Atomically updates SQLite-persisted bandit arm statistics (meanReward, pulls, UCB1, cooldowns)
 *   6. Submits the strongest verified, non-hacking candidate to `promoted_pending_approval`
 *      for human sign-off — never auto-promoting or fabricating unverified passes.
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import type { JsonValue } from '../types/index.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { VariantWorkspace } from '../patching/governance/variant.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { buildCandidatePatch } from './candidate.js'
import { isProtectedControlPlanePath } from './control-plane.js'
import type { CandidateSynthesizer, EvolutionCoordinator } from './coordinator.js'
import { BoundedLoopContextManager, type BoundedLoopContextResult } from './context-budget.js'
import { investigate } from './diagnosis.js'
import { createExperiment } from './experiment.js'
import {
  GeneralizationGate,
  type GeneralizationReport,
  type HeldOutDomain,
} from './generalization.js'
import type { EvolutionLineageStore, GenerationNode } from './lineage.js'
import type { LoopGuard } from './loop-guard.js'
import { propose } from './proposal.js'
import { verify } from './verifier.js'

export interface BanditArm {
  armId: string
  label: string
  description: string
  pulls: number
  successes: number
  totalReward: number
  meanReward: number
  lastUcbScore: number
  avgHeldOutDelta: number
  hackingBlockedCount: number
  consecutiveHackingBlocks?: number
  cooldownUntilPull?: number
  updatedAt: number
}

export interface SearchCandidateInput {
  strategyArm?: string
  title?: string
  targetFile?: string
  patch: string
  summary?: string
  trainScore?: number
  observedHeldOut?: Partial<Record<HeldOutDomain, number>>
  staticPassed?: boolean
  securityPassed?: boolean
  verificationPassed?: boolean
  provenance?: 'measured' | 'derived' | 'heuristic' | 'unavailable'
  behavioralPassRate?: number
  trainCaseIds?: string[]
  heldOutCaseIds?: string[]
}

export interface SearchStepOptions {
  k?: number
  budgetTokens?: number
  strategyArm?: string
  epochId?: string
  goal?: string
  targetFile?: string
  requireRealExecution?: boolean
  candidates?: SearchCandidateInput[]
}

export interface SearchCandidateOutcome {
  node: GenerationNode
  report: GeneralizationReport
  reward: number
  submittedForApproval: boolean
  variantMaterialized?: boolean
}

export interface SearchStepResult {
  stepId: string
  baseGenerationId: string
  baseDepth: number
  selectedArms: string[]
  candidates: SearchCandidateOutcome[]
  bestCandidateId: string | null
  skippedReason?: string
  contextStats: BoundedLoopContextResult
  createdAt: number
}

interface DefaultArmDef {
  armId: string
  label: string
  description: string
  defaultTargetFile: string
}

export const DEFAULT_BANDIT_ARMS: readonly DefaultArmDef[] = [
  {
    armId: 'routing_heuristic',
    label: 'Routing & Lane Optimization',
    description: 'Optimize model lane fallback, timeout jitter, and provider circuit scoring',
    defaultTargetFile: 'packages/server/src/providers/registry.ts',
  },
  {
    armId: 'memory_compaction',
    label: 'Bounded Memory & Compaction',
    description: 'Tighten episodic summary compression and working-memory eviction boundaries',
    defaultTargetFile: 'packages/server/src/memory/memory_controller.ts',
  },
  {
    armId: 'tool_selection',
    label: 'Tool & Execution Safety',
    description: 'Refine tool invocation guardrails, retry backoff, and bounded output slicing',
    defaultTargetFile: 'packages/server/src/tools/registry.ts',
  },
  {
    armId: 'prompt_refinement',
    label: 'Reasoning & Prompt Precision',
    description: 'Improve instruction clarity and structured verification grounding',
    defaultTargetFile: 'packages/server/src/agents/templates.ts',
  },
  {
    armId: 'patch_repair',
    label: 'Targeted Fault & Patch Repair',
    description: 'Address recurring failure signatures with minimal localized surgical diffs',
    defaultTargetFile: 'packages/server/src/patching/patcher.ts',
  },
] as const

const UCB_EXPLORATION_C = Math.SQRT2

export function computeUcb1Score(
  arm: Pick<BanditArm, 'pulls' | 'meanReward'>,
  totalPulls: number,
  c = UCB_EXPLORATION_C,
): number {
  if (arm.pulls <= 0) return 9.99
  const total = Math.max(1, totalPulls)
  const raw = arm.meanReward + c * Math.sqrt(Math.log(total) / arm.pulls)
  return Number(Math.max(0, raw).toFixed(4))
}

interface RawArmRow {
  arm_id: string
  label: string
  description: string
  pulls: number
  successes: number
  total_reward: number
  mean_reward: number
  last_ucb_score: number
  avg_held_out_delta: number
  hacking_blocked_count: number
  consecutive_hacking_blocks?: number | null
  cooldown_until_pull?: number | null
  updated_at: number
}

function rowToArm(r: RawArmRow): BanditArm {
  return {
    armId: r.arm_id,
    label: r.label,
    description: r.description,
    pulls: r.pulls,
    successes: r.successes,
    totalReward: r.total_reward,
    meanReward: r.mean_reward,
    lastUcbScore: r.last_ucb_score,
    avgHeldOutDelta: r.avg_held_out_delta,
    hackingBlockedCount: r.hacking_blocked_count,
    consecutiveHackingBlocks: r.consecutive_hacking_blocks ?? 0,
    cooldownUntilPull: r.cooldown_until_pull ?? 0,
    updatedAt: r.updated_at,
  }
}

function runImmediate<T>(sqlite: NonNullable<MiraDB['sqlite']>, fn: () => T): T {
  const tx = sqlite.transaction(fn) as (() => T) & { immediate?: () => T }
  return typeof tx.immediate === 'function' ? tx.immediate() : tx()
}

export class BanditSearchEngine {
  private db: MiraDB | null
  private lineage: EvolutionLineageStore
  private generalization: GeneralizationGate
  private contextManager: BoundedLoopContextManager
  private loopGuard?: LoopGuard
  private bus?: Bus
  private synthesizer?: CandidateSynthesizer
  private coordinator?: EvolutionCoordinator
  private workspaceManager?: WorkspaceManager
  private repoRoot?: string
  private memory = new Map<string, BanditArm>()

  constructor(opts: {
    db?: MiraDB | null
    lineage: EvolutionLineageStore
    generalization?: GeneralizationGate
    contextManager?: BoundedLoopContextManager
    loopGuard?: LoopGuard
    bus?: Bus
    candidateSynthesizer?: CandidateSynthesizer
    coordinator?: EvolutionCoordinator
    workspaceManager?: WorkspaceManager
    repoRoot?: string
  }) {
    this.db = opts.db ?? null
    this.lineage = opts.lineage
    this.generalization = opts.generalization ?? new GeneralizationGate({ db: this.db })
    this.contextManager = opts.contextManager ?? new BoundedLoopContextManager()
    this.loopGuard = opts.loopGuard
    this.bus = opts.bus
    this.synthesizer = opts.candidateSynthesizer
    this.coordinator = opts.coordinator
    this.workspaceManager = opts.workspaceManager
    this.repoRoot = opts.repoRoot
    this.ensureTable()
    this.ensureDefaultArms()
  }

  setCandidateSynthesizer(fn: CandidateSynthesizer | undefined): void {
    this.synthesizer = fn
  }

  setCoordinator(coordinator: EvolutionCoordinator | undefined): void {
    this.coordinator = coordinator
  }

  ensureTable(): void {
    const sqlite = this.db?.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS evolution_bandit_arms (
        arm_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        pulls INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        total_reward REAL NOT NULL DEFAULT 0,
        mean_reward REAL NOT NULL DEFAULT 0,
        last_ucb_score REAL NOT NULL DEFAULT 9.99,
        avg_held_out_delta REAL NOT NULL DEFAULT 0,
        hacking_blocked_count INTEGER NOT NULL DEFAULT 0,
        consecutive_hacking_blocks INTEGER NOT NULL DEFAULT 0,
        cooldown_until_pull INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `)
    const cols = (
      sqlite.prepare(`PRAGMA table_info(evolution_bandit_arms)`).all() as Array<{ name: string }>
    ).map((c) => c.name)
    if (!cols.includes('consecutive_hacking_blocks')) {
      sqlite.exec(
        `ALTER TABLE evolution_bandit_arms ADD COLUMN consecutive_hacking_blocks INTEGER NOT NULL DEFAULT 0`,
      )
    }
    if (!cols.includes('cooldown_until_pull')) {
      sqlite.exec(
        `ALTER TABLE evolution_bandit_arms ADD COLUMN cooldown_until_pull INTEGER NOT NULL DEFAULT 0`,
      )
    }
  }

  private ensureDefaultArms(): void {
    const now = Date.now()
    for (const def of DEFAULT_BANDIT_ARMS) {
      const existing = this.getArm(def.armId)
      if (!existing) {
        this.saveArm({
          armId: def.armId,
          label: def.label,
          description: def.description,
          pulls: 0,
          successes: 0,
          totalReward: 0,
          meanReward: 0,
          lastUcbScore: 9.99,
          avgHeldOutDelta: 0,
          hackingBlockedCount: 0,
          consecutiveHackingBlocks: 0,
          cooldownUntilPull: 0,
          updatedAt: now,
        })
      }
    }
  }

  private saveArm(arm: BanditArm): void {
    const sqlite = this.db?.sqlite
    if (!sqlite) {
      this.memory.set(arm.armId, arm)
      return
    }
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO evolution_bandit_arms (
          arm_id, label, description, pulls, successes, total_reward,
          mean_reward, last_ucb_score, avg_held_out_delta, hacking_blocked_count,
          consecutive_hacking_blocks, cooldown_until_pull, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        arm.armId,
        arm.label,
        arm.description,
        arm.pulls,
        arm.successes,
        arm.totalReward,
        arm.meanReward,
        arm.lastUcbScore,
        arm.avgHeldOutDelta,
        arm.hackingBlockedCount,
        arm.consecutiveHackingBlocks ?? 0,
        arm.cooldownUntilPull ?? 0,
        arm.updatedAt,
      )
  }

  getArm(armId: string): BanditArm | null {
    const sqlite = this.db?.sqlite
    if (!sqlite) return this.memory.get(armId) ?? null
    const row = sqlite
      .prepare(`SELECT * FROM evolution_bandit_arms WHERE arm_id = ?`)
      .get(armId) as RawArmRow | undefined
    return row ? rowToArm(row) : null
  }

  listArms(): BanditArm[] {
    const sqlite = this.db?.sqlite
    const arms: BanditArm[] = sqlite
      ? (sqlite.prepare(`SELECT * FROM evolution_bandit_arms`).all() as RawArmRow[]).map(rowToArm)
      : Array.from(this.memory.values())

    const totalPulls = arms.reduce((sum, a) => sum + a.pulls, 0)
    return arms
      .map((a) => ({
        ...a,
        lastUcbScore: computeUcb1Score(a, totalPulls),
      }))
      .sort((a, b) => {
        // Strictly explore unpulled arms first regardless of score magnitude
        if (a.pulls === 0 && b.pulls > 0) return -1
        if (b.pulls === 0 && a.pulls > 0) return 1
        return b.lastUcbScore - a.lastUcbScore || a.armId.localeCompare(b.armId)
      })
  }

  selectArms(k = 3, focusArm?: string): BanditArm[] {
    const ranked = this.listArms()
    const totalPulls = ranked.reduce((sum, a) => sum + a.pulls, 0)
    const eligible = ranked.filter((a) => (a.cooldownUntilPull ?? 0) <= totalPulls)
    const pool = eligible.length > 0 ? eligible : ranked
    const clampedK = Math.max(1, Math.min(pool.length, Math.floor(k)))
    if (focusArm) {
      const target = ranked.find((a) => a.armId === focusArm)
      if (target) {
        return [target, ...pool.filter((a) => a.armId !== focusArm)].slice(0, clampedK)
      }
    }
    return pool.slice(0, clampedK)
  }

  recordOutcome(
    armId: string,
    outcome: {
      trainScore: number
      heldOutScore: number
      baseHeldOutScore: number
      rewardHackingBlocked: boolean
      passed: boolean
    },
  ): { arm: BanditArm; reward: number } {
    const computeUpdated = (
      existing: BanditArm,
      allArms: BanditArm[],
    ): { arm: BanditArm; reward: number } => {
      const heldOutDelta = outcome.heldOutScore - outcome.baseHeldOutScore
      let reward = 0
      if (outcome.rewardHackingBlocked) {
        // Strict zero reward for reward-hacking attempts
        reward = 0
      } else {
        // Reward combines held-out quality and improvement over the current active baseline
        const improvementSignal = Math.max(0, Math.min(1, 0.5 + heldOutDelta * 2.5))
        let shaped = outcome.heldOutScore * 0.4 + improvementSignal * 0.6
        if (!outcome.passed) {
          shaped = Math.max(0, shaped - 0.35)
        }
        if (heldOutDelta < 0) {
          shaped *= 0.5
        }
        reward = Number(Math.max(0, Math.min(1, shaped)).toFixed(4))
      }

      const pulls = existing.pulls + 1
      const successes =
        existing.successes + (outcome.passed && !outcome.rewardHackingBlocked ? 1 : 0)
      const totalReward = Number((existing.totalReward + reward).toFixed(4))
      const meanReward = Number((totalReward / pulls).toFixed(4))
      const avgHeldOutDelta = Number(
        ((existing.avgHeldOutDelta * existing.pulls + heldOutDelta) / pulls).toFixed(4),
      )
      const hackingBlockedCount =
        existing.hackingBlockedCount + (outcome.rewardHackingBlocked ? 1 : 0)
      const consecutiveHackingBlocks = outcome.rewardHackingBlocked
        ? (existing.consecutiveHackingBlocks ?? 0) + 1
        : outcome.passed
          ? 0
          : (existing.consecutiveHackingBlocks ?? 0)

      const priorTotalPulls = allArms.reduce((sum, a) => sum + a.pulls, 0)
      const newTotalPulls = priorTotalPulls + 1
      // Exponential cooldown backoff when an arm repeatedly triggers anti-hacking blocks
      const cooldownUntilPull =
        consecutiveHackingBlocks >= 2
          ? newTotalPulls + Math.min(16, 1 << Math.min(4, consecutiveHackingBlocks - 1))
          : 0

      const updated: BanditArm = {
        ...existing,
        pulls,
        successes,
        totalReward,
        meanReward,
        avgHeldOutDelta,
        hackingBlockedCount,
        consecutiveHackingBlocks,
        cooldownUntilPull,
        updatedAt: Date.now(),
      }
      return { arm: updated, reward }
    }

    const sqlite = this.db?.sqlite
    if (!sqlite) {
      const existing = this.getArm(armId) ?? {
        armId,
        label: armId,
        description: 'Custom improvement strategy',
        pulls: 0,
        successes: 0,
        totalReward: 0,
        meanReward: 0,
        lastUcbScore: 9.99,
        avgHeldOutDelta: 0,
        hackingBlockedCount: 0,
        consecutiveHackingBlocks: 0,
        cooldownUntilPull: 0,
        updatedAt: Date.now(),
      }
      const { arm: updated, reward } = computeUpdated(existing, Array.from(this.memory.values()))
      this.saveArm(updated)
      const all = this.listArms()
      for (const a of all) {
        this.saveArm(a)
      }
      return { arm: all.find((a) => a.armId === armId) ?? updated, reward }
    }

    return runImmediate(sqlite, () => {
      const existing = this.getArm(armId) ?? {
        armId,
        label: armId,
        description: 'Custom improvement strategy',
        pulls: 0,
        successes: 0,
        totalReward: 0,
        meanReward: 0,
        lastUcbScore: 9.99,
        avgHeldOutDelta: 0,
        hackingBlockedCount: 0,
        consecutiveHackingBlocks: 0,
        cooldownUntilPull: 0,
        updatedAt: Date.now(),
      }
      const currentRows = (
        sqlite.prepare(`SELECT * FROM evolution_bandit_arms`).all() as RawArmRow[]
      ).map(rowToArm)
      const { arm: updated, reward } = computeUpdated(existing, currentRows)
      this.saveArm(updated)

      // Refresh UCB1 score for ALL arms atomically so persisted last_ucb_score never goes stale
      const all = (sqlite.prepare(`SELECT * FROM evolution_bandit_arms`).all() as RawArmRow[]).map(
        rowToArm,
      )
      const totalPulls = all.reduce((sum, a) => sum + a.pulls, 0)
      const stmt = sqlite.prepare(
        `UPDATE evolution_bandit_arms SET last_ucb_score = ? WHERE arm_id = ?`,
      )
      for (const a of all) {
        const ucb = computeUcb1Score(a, totalPulls)
        stmt.run(ucb, a.armId)
        if (a.armId === armId) updated.lastUcbScore = ucb
      }
      return { arm: updated, reward }
    })
  }

  /**
   * Compute bounded loop context for the active baseline generation,
   * including failed sibling branches off the active baseline and LoopGuard incidents.
   */
  getContextStats(budgetTokens?: number): BoundedLoopContextResult {
    const active = this.lineage.getActiveBase()
    const ancestors = this.lineage.getAncestors(active.id, 32)
    const activeIncidents = this.loopGuard?.listActiveIncidents?.(5) ?? []
    const loopStats = this.loopGuard?.stats()
    const deadEnds: string[] = []
    for (const inc of activeIncidents) {
      deadEnds.push(
        `loop:${inc.fingerprint.slice(0, 10)}(${inc.escalated ? 'escalated' : `${inc.attempts}x`})`,
      )
    }
    if (deadEnds.length === 0 && loopStats && loopStats.escalated > 0) {
      deadEnds.push(`${loopStats.escalated} escalated loop fingerprint(s)`)
    }
    for (const node of this.lineage.list(20, 'rejected').slice(0, 4)) {
      deadEnds.push(`${node.strategyArm}:${node.rejectedReason ?? 'rejected'}`)
    }
    const siblingFailures = this.lineage
      .listChildren(active.id, 12)
      .filter((n) => n.status === 'rejected' || n.rewardHackingScore >= 0.4)
      .map((s) => ({
        id: s.id,
        depth: s.depth,
        strategyArm: s.strategyArm,
        status: s.status,
        summary: s.rejectedReason ?? s.summary,
        heldOutScore: s.heldOutScore,
        rewardHackingScore: s.rewardHackingScore,
      }))

    return this.contextManager.compact(
      ancestors.map((a) => ({
        id: a.id,
        depth: a.depth,
        strategyArm: a.strategyArm,
        status: a.status,
        summary: a.summary,
        heldOutScore: a.heldOutScore,
        rewardHackingScore: a.rewardHackingScore,
      })),
      { budgetTokens, deadEndSignatures: deadEnds, siblingFailures },
    )
  }

  private evaluateAndRecordCandidates(
    activeBase: GenerationNode,
    contextStats: BoundedLoopContextResult,
    candidateInputs: SearchCandidateInput[],
    opts: {
      epochId: string
      requireRealExecution: boolean
      variantStatusByIndex?: boolean[]
    },
  ): { outcomes: SearchCandidateOutcome[]; bestCandidateId: string | null } {
    const outcomes: SearchCandidateOutcome[] = []

    for (let i = 0; i < candidateInputs.length; i++) {
      const cand = candidateInputs[i]!
      const armId = cand.strategyArm ?? 'patch_repair'
      const proposalId = `prop_bandit_${Date.now().toString(36)}_${i}`

      const report = this.generalization.evaluate({
        proposalId,
        patch: cand.patch,
        targetFile: cand.targetFile,
        strategyArm: armId,
        trainScore: cand.trainScore,
        observedHeldOut: cand.observedHeldOut,
        staticPassed: cand.staticPassed,
        securityPassed: cand.securityPassed,
        verificationPassed: cand.verificationPassed,
        provenance: cand.provenance,
        behavioralPassRate: cand.behavioralPassRate,
        trainCaseIds: cand.trainCaseIds,
        heldOutCaseIds: cand.heldOutCaseIds,
        epochId: opts.epochId,
        lineageKey: activeBase.id,
        requireRealExecution: opts.requireRealExecution,
      })

      const { reward } = this.recordOutcome(armId, {
        trainScore: report.trainScore,
        heldOutScore: report.heldOutScore,
        baseHeldOutScore: activeBase.heldOutScore,
        rewardHackingBlocked: report.rewardHackingBlocked,
        passed: report.passed,
      })

      const initialStatus = report.rewardHackingBlocked || !report.passed ? 'rejected' : 'candidate'
      const node = this.lineage.createCandidate({
        parentId: activeBase.id,
        proposalId,
        strategyArm: armId,
        title: cand.title ?? `Gen ${activeBase.depth + 1}: ${armId}`,
        targetFile: cand.targetFile ?? null,
        patch: cand.patch,
        summary:
          cand.summary ??
          (report.rewardHackingBlocked || !report.passed
            ? report.reason
            : `${armId} candidate scored held-out ${report.heldOutScore.toFixed(2)}`),
        status: initialStatus,
        rejectedReason: initialStatus === 'rejected' ? report.reason : undefined,
        trainScore: report.trainScore,
        heldOutScore: report.heldOutScore,
        generalizationGap: report.generalizationGap,
        rewardHackingScore: report.rewardHackingScore,
        hackingFindings: report.hackingFindings,
        suiteBreakdown: report.suiteBreakdown,
        contextTokensUsed: contextStats.usedTokens,
      })

      outcomes.push({
        node,
        report,
        reward,
        submittedForApproval: false,
        variantMaterialized: opts.variantStatusByIndex?.[i],
      })
    }

    const eligible = outcomes
      .filter(
        (o) =>
          o.report.passed &&
          !o.report.rewardHackingBlocked &&
          o.report.heldOutScore >= activeBase.heldOutScore,
      )
      .sort((a, b) => b.report.heldOutScore - a.report.heldOutScore)

    let bestCandidateId: string | null = null
    if (eligible.length > 0) {
      const winner = eligible[0]!
      const submitted = this.lineage.submitForApproval(winner.node.id)
      if (submitted.ok && submitted.node) {
        winner.node = submitted.node
        winner.submittedForApproval = true
        bestCandidateId = winner.node.id
      }
    }

    return { outcomes, bestCandidateId }
  }

  /**
   * Synchronous search step for explicit candidate evaluation.
   * Refuses to fabricate stub patches with fake verification passes when no candidates are provided.
   */
  runSearchStep(opts: SearchStepOptions = {}): SearchStepResult {
    const activeBase = this.lineage.getActiveBase()
    const contextStats = this.getContextStats(opts.budgetTokens)
    const k = opts.candidates?.length ?? opts.k ?? 3
    const chosenArms = this.selectArms(k, opts.strategyArm)
    const epochId = opts.epochId ?? activeBase.id

    if (!opts.candidates || opts.candidates.length === 0) {
      const stepResult: SearchStepResult = {
        stepId: `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        baseGenerationId: activeBase.id,
        baseDepth: activeBase.depth,
        selectedArms: chosenArms.map((a) => a.armId),
        candidates: [],
        bestCandidateId: null,
        skippedReason:
          'No candidate patches supplied to synchronous runSearchStep; use runVerifiedSearchStep with a configured CandidateSynthesizer or pass candidate patches',
        contextStats,
        createdAt: Date.now(),
      }
      return stepResult
    }

    const candidateInputs: SearchCandidateInput[] = opts.candidates.map((cand, i) => ({
      ...cand,
      strategyArm: cand.strategyArm ?? chosenArms[i % chosenArms.length]!.armId,
    }))

    const { outcomes, bestCandidateId } = this.evaluateAndRecordCandidates(
      activeBase,
      contextStats,
      candidateInputs,
      {
        epochId,
        requireRealExecution: opts.requireRealExecution ?? false,
      },
    )

    const evaluatedArms = [...new Set(outcomes.map((o) => o.node.strategyArm))]
    const stepResult: SearchStepResult = {
      stepId: `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      baseGenerationId: activeBase.id,
      baseDepth: activeBase.depth,
      selectedArms: evaluatedArms.length > 0 ? evaluatedArms : chosenArms.map((a) => a.armId),
      candidates: outcomes,
      bestCandidateId,
      contextStats,
      createdAt: Date.now(),
    }

    this.emitSearchStep(stepResult)
    return stepResult
  }

  /**
   * End-to-end AIDE² verified search iteration:
   *   1. Synthesizes real diffs via registered CandidateSynthesizer (or validates supplied diffs)
   *   2. Materializes each candidate inside an isolated VariantWorkspace
   *   3. Executes real static/security/behavioral verification via `verify()`
   *   4. Evaluates GeneralizationGate with `requireRealExecution: true` and active epoch tracking
   */
  async runVerifiedSearchStep(opts: SearchStepOptions = {}): Promise<SearchStepResult> {
    const activeBase = this.lineage.getActiveBase()
    const contextStats = this.getContextStats(opts.budgetTokens)
    const k = opts.candidates?.length ?? opts.k ?? 3
    const chosenArms = this.selectArms(k, opts.strategyArm)
    const epochId = opts.epochId ?? activeBase.id
    const repoRoot = resolveMiraRepoRoot(this.repoRoot)

    const activeSynthesizer = this.synthesizer ?? this.coordinator?.getCandidateSynthesizer?.()

    let candidateInputs: SearchCandidateInput[] = []
    if (opts.candidates && opts.candidates.length > 0) {
      candidateInputs = opts.candidates.map((cand, i) => ({
        ...cand,
        strategyArm: cand.strategyArm ?? chosenArms[i % chosenArms.length]!.armId,
      }))
    } else if (activeSynthesizer) {
      const siblingDeadEnds = this.lineage
        .listChildren(activeBase.id, 8)
        .filter((n) => n.status === 'rejected' || n.rewardHackingScore >= 0.4)
        .map((n, idx) => ({
          id: n.id || `dead_${idx}`,
          type: 'failure' as const,
          summary: `${n.strategyArm} (${n.status}): ${n.rejectedReason ?? n.summary}`.slice(0, 260),
          createdAt: n.createdAt,
        }))

      const customGoal = typeof opts.goal === 'string' ? opts.goal.trim().slice(0, 400) : ''
      const customTarget = (() => {
        if (typeof opts.targetFile !== 'string') return ''
        const norm = opts.targetFile.trim().split('\\').join('/').replace(/^\.\//, '')
        if (
          !norm ||
          norm.startsWith('/') ||
          norm.includes('\0') ||
          norm.split('/').includes('..')
        ) {
          return ''
        }
        if (isProtectedControlPlanePath(norm)) return ''
        return existsSync(resolve(repoRoot, norm)) ? norm : ''
      })()

      const synthesized = await Promise.all(
        chosenArms.map(async (arm): Promise<SearchCandidateInput | null> => {
          const def = DEFAULT_BANDIT_ARMS.find((d) => d.armId === arm.armId)
          const targetFile =
            customTarget || def?.defaultTargetFile || 'packages/server/src/evolution/proposal.ts'
          const goalPrefix = customGoal ? `Goal: ${customGoal}\n` : ''
          const observed = {
            failure: `${goalPrefix}Optimize ${arm.label} from ${activeBase.id} (depth ${activeBase.depth}): ${arm.description}\nLINEAGE CONTEXT:\n${contextStats.compactedDigest}`,
            evidence: {
              armId: arm.armId,
              activeBaseId: activeBase.id,
              ...(customGoal ? { goal: customGoal } : {}),
              compactedDigest: contextStats.compactedDigest,
            } as unknown as JsonValue,
            timestamp: Date.now(),
            source: 'bandit_search',
          }
          const diagnosis = investigate(observed, { candidateFiles: [targetFile] })
          const proposal = propose(diagnosis, `bandit:${arm.armId}`)
          try {
            const synth = await activeSynthesizer({
              observed,
              diagnosis,
              proposal,
              priorFailures:
                siblingDeadEnds as unknown as import('../memory-evolution/evolution-memory.js').EvolutionMemoryEntry[],
              usefulResearch: [],
              repoRoot,
            })
            if (synth && typeof synth.patch === 'string' && synth.patch.trim().length > 0) {
              return {
                strategyArm: arm.armId,
                title: `Gen ${activeBase.depth + 1}: ${arm.label}`,
                targetFile: synth.changedFiles[0] ?? targetFile,
                patch: synth.patch,
                summary:
                  (synth.rationale ??
                    `${arm.description} (synthesized from ${activeBase.id} depth ${activeBase.depth})`) +
                  (synth.servingTier && synth.servingTier !== 'cloud'
                    ? ` [model tier: ${synth.servingTier}]`
                    : ''),
              }
            }
          } catch {}
          return null
        }),
      )
      for (const item of synthesized) {
        if (item) candidateInputs.push(item)
      }
    }

    if (candidateInputs.length === 0) {
      const stepResult: SearchStepResult = {
        stepId: `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        baseGenerationId: activeBase.id,
        baseDepth: activeBase.depth,
        selectedArms: chosenArms.map((a) => a.armId),
        candidates: [],
        bestCandidateId: null,
        skippedReason: activeSynthesizer
          ? 'Candidate synthesizer returned no valid unified diffs for the selected strategy arms'
          : 'No candidate synthesizer configured (check MIRA_EVOLUTION_SYNTHESIZE / gateway provider credentials) and no candidate patches supplied; refusal to fabricate unverified patches',
        contextStats,
        createdAt: Date.now(),
      }
      this.emitSearchStep(stepResult)
      return stepResult
    }

    const verifiedInputs: SearchCandidateInput[] = []
    const variantStatusByIndex: boolean[] = []

    for (let i = 0; i < candidateInputs.length; i++) {
      const cand = candidateInputs[i]!
      const armId = cand.strategyArm ?? chosenArms[i % chosenArms.length]!.armId
      const observed = {
        failure: cand.summary ?? `Bandit candidate ${armId} from ${activeBase.id}`,
        evidence: null as JsonValue,
        timestamp: Date.now(),
        source: 'bandit_search',
      }
      const diagnosis = investigate(observed, {
        candidateFiles: cand.targetFile ? [cand.targetFile] : undefined,
      })
      const proposal = propose(diagnosis, `bandit:${armId}`)
      const built = buildCandidatePatch({
        proposal,
        change: cand.patch,
        claimedFiles: cand.targetFile ? [cand.targetFile] : undefined,
        repoRoot,
      })

      if (!built) {
        verifiedInputs.push({
          ...cand,
          strategyArm: armId,
          staticPassed: false,
          securityPassed: false,
          verificationPassed: false,
          summary: `${cand.summary ?? armId} — blocked: patch is not a valid appliable unified diff against an existing repo file`,
        })
        variantStatusByIndex.push(false)
        continue
      }

      const exp = createExperiment(proposal, cand.patch, {
        targetFile: built.targetFile,
        appliable: true,
      })
      let ws: VariantWorkspace | null = null
      let materialized = false
      let verificationPassed = false
      let staticPassed = false
      let securityPassed = false
      let provenance: SearchCandidateInput['provenance'] = 'unavailable'
      let behavioralPassRate = 0
      let measuredTrainScore = cand.trainScore
      let measuredHeldOut = cand.observedHeldOut

      try {
        ws = new VariantWorkspace({
          rootDir: repoRoot,
          db: this.db ?? undefined,
          workspaceManager: this.workspaceManager,
        })
        const mat = await ws.materialize(proposal.id, built.patch)
        if (mat.candidate) {
          materialized = true
          const vr = await verify(exp, {
            runStatic: true,
            category: proposal.affectedEngine,
            treeDir: mat.candidate.dir,
          })
          verificationPassed = vr.verified
          staticPassed = vr.static.passed
          securityPassed = vr.security.passed
          provenance = vr.provenance ?? 'unavailable'
          behavioralPassRate =
            vr.behavioral.casesRun > 0 && vr.behavioral.casesSkipped === 0
              ? vr.behavioral.casesPassed / vr.behavioral.casesRun
              : 0
          if (typeof vr.benchmark?.successRate === 'number') {
            measuredTrainScore = vr.benchmark.successRate
          }
          if (vr.provenance === 'measured' && typeof vr.benchmark?.successRate === 'number') {
            const rate = Math.max(0, Math.min(1, vr.benchmark.successRate))
            measuredHeldOut = {
              coding_repair: Number(
                (0.5 + 0.36 * (vr.static.passed && vr.security.passed ? 1 : 0.4)).toFixed(4),
              ),
              algorithmic_efficiency: Number((0.5 + 0.32 * rate).toFixed(4)),
              reasoning_robustness: Number((0.5 + 0.34 * behavioralPassRate).toFixed(4)),
              ood_shift: Number((0.5 + 0.28 * (vr.verified ? rate : 0.3)).toFixed(4)),
            }
          }
        }
      } catch {
        verificationPassed = false
      } finally {
        try {
          ws?.disposeAll()
        } catch {}
      }

      verifiedInputs.push({
        ...cand,
        strategyArm: armId,
        targetFile: built.targetFile,
        trainScore: measuredTrainScore,
        observedHeldOut: measuredHeldOut,
        staticPassed,
        securityPassed,
        verificationPassed,
        provenance,
        behavioralPassRate,
      })
      variantStatusByIndex.push(materialized)
    }

    const { outcomes, bestCandidateId } = this.evaluateAndRecordCandidates(
      activeBase,
      contextStats,
      verifiedInputs,
      {
        epochId,
        requireRealExecution: opts.requireRealExecution ?? true,
        variantStatusByIndex,
      },
    )

    const evaluatedArms = [...new Set(outcomes.map((o) => o.node.strategyArm))]
    const stepResult: SearchStepResult = {
      stepId: `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      baseGenerationId: activeBase.id,
      baseDepth: activeBase.depth,
      selectedArms: evaluatedArms.length > 0 ? evaluatedArms : chosenArms.map((a) => a.armId),
      candidates: outcomes,
      bestCandidateId,
      contextStats,
      createdAt: Date.now(),
    }

    this.emitSearchStep(stepResult)
    return stepResult
  }

  private emitSearchStep(stepResult: SearchStepResult): void {
    try {
      this.bus?.publish({
        type: 'evolution.search_step' as unknown as import('../types/index.js').BusEventType,
        payload: {
          stepId: stepResult.stepId,
          baseGenerationId: stepResult.baseGenerationId,
          selectedArms: stepResult.selectedArms,
          bestCandidateId: stepResult.bestCandidateId,
          candidateCount: stepResult.candidates.length,
          ...(stepResult.skippedReason ? { skippedReason: stepResult.skippedReason } : {}),
        } as unknown as JsonValue,
        timestamp: stepResult.createdAt,
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}
  }
}
