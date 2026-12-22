/**
 * Mira Self-Patching System — Main Engine
 *
 * Mira patches its own pain points automatically: latency, security,
 * over-eager, token cost, unpredictability, context overload, false
 * positives, debuggability, and eval risk.
 *
 * Extends the ImprovementEngine (learning/improvement.ts) — more comprehensive
 * for all 9 pain points, with dedicated latency + security pillars.
 *
 * Flow (RCSI-style, never unconditional):
 *   detect → patch → shadow-verify → apply
 *
 * Auto-patch:
 *  When thresholds exceeded, patch → verify → apply runs automatically.
 *  Latency and security are monitored continuously; blocking eval failures
 *  gate the apply step when evalReport is available.
 *
 * Usage:
 *   import { PatchingEngine, createPatchingSystem } from "./patching/index.js"
 *
 *   const patching = createPatchingSystem({ db, bus, knowledge, rootDir: process.cwd() })
 *   const report = await patching.runCycle({ feedback, evalReport })
 *
 *   // Manual: track latency + security outside the cycle
 *   patching.latency.record(1234)
 *   patching.security.scan({ text: userInput })
 *
 *   // Auto-patch on a timer:
 *   setInterval(() => patching.runCycle({}), 60*60*1000)
 */

import { Bus } from '../bus/index.js'
import type { UsageAnalysis } from '../learning/usage.js'
import type { KnowledgeBase } from '../learning/knowledge.js'
import type { EvalReport } from '../eval/index.js'
import {
  Detector,
  type PainPoint,
  type DetectorConfig,
  type FeedbackEntry,
  type DetectorInput,
} from './detector.js'
import { Patcher, type PatcherConfig } from './patcher.js'
import { Verifier, type VerifierConfig } from './verifier.js'
import { Applier, type ApplierConfig } from './applier.js'
import { LatencyTracker, type LatencyStats, type LatencyBudget } from './latency.js'
import { SecurityScanner, type SecurityScanResult, type SecurityScannerConfig } from './security.js'
import type { MiraDB } from '../storage/db.js'
import type { Gateway } from '../gateway/index.js'
import type { GovernanceGateLike } from './governance/index.js'
import type { JsonValue } from '../types/index.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import type { WorkspaceContext } from '../workspace/context.js'
import { recordIsolationAudit } from '../workspace/isolation-audit.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { assertWorkspaceAccess, type WorkspaceActor } from '../workspace/permissions.js'
import { resolveAutopilotWorkspaceTarget } from './autopilot.js'

// Re-exports for ergonomic imports
export * from './detector.js'
export * from './patcher.js'
export * from './verifier.js'
export * from './applier.js'
export * from './latency.js'
export * from './security.js'

// ── Types ──────────────────────────────────────────────────────────

export interface PatchingEngineConfig {
  rootDir?: string
  dryRun?: boolean
  autoPatch?: boolean
  /** Allow writing verified patches directly when no governance gate is configured.
   *  Default false (fail closed); MIRA_ALLOW_DIRECT_PATCH_APPLY=1 also enables it. */
  allowDirectApply?: boolean
  minSeverity?: DetectorConfig['autoPatchMinSeverity']
  detector?: Partial<DetectorConfig>
  patcher?: PatcherConfig
  verifier?: VerifierConfig
  applier?: ApplierConfig
  latencyBudget?: Partial<LatencyBudget>
  security?: SecurityScannerConfig
  /** Optional assigned workspace ID for Autopilot agent execution. */
  workspaceId?: string
  /** Optional actor bound to the assigned workspace for background cycle checks. */
  workspaceActor?: WorkspaceActor
  /** Optional PR base branch bound to the assigned workspace. */
  workspaceBaseBranch?: string
}

export interface PatchingEngineDeps {
  bus?: Bus
  db?: MiraDB
  knowledge?: KnowledgeBase
  gateway?: Gateway
  /** Governance gate — when set, verified patches become proposals instead
   *  of being applied directly (see patching/governance/index.ts). */
  governance?: GovernanceGateLike
  /** Optional WorkspaceManager used to validate and confine assigned workspaces. */
  workspaceManager?: WorkspaceManager
}

export interface CycleInput {
  analysis?: UsageAnalysis | null
  evalReport?: EvalReport | null
  feedback?: FeedbackEntry[]
  latencySamples?: Array<{ durationMs: number; route?: string }>
  securityText?: string
}

export interface CycleResult extends Record<string, JsonValue> {
  status: 'stable' | 'cycle_complete'
  detected: number
  active: number
  patches: number
  verified: number
  applied: number
  rejected: number
  painPoints: Array<{ id: string; severity: string; score: number }>
  patchesDetail: Array<{
    id: string
    targetFile: string | null
    verified: boolean
    applied: boolean
  }>
  latency: LatencyStats | null
  security: SecurityScanResult | null
}

// ── PatchingEngine ─────────────────────────────────────────────────

export class PatchingEngine {
  public readonly detector: Detector
  public readonly patcher: Patcher
  public readonly verifier: Verifier
  public readonly applier: Applier
  public readonly latency: LatencyTracker
  public readonly security: SecurityScanner

  private config: Required<
    Omit<
      PatchingEngineConfig,
      | 'detector'
      | 'patcher'
      | 'verifier'
      | 'applier'
      | 'latencyBudget'
      | 'security'
      | 'workspaceId'
      | 'workspaceActor'
      | 'workspaceBaseBranch'
    >
  >
  private patcherConfig: PatcherConfig
  private verifierConfig: VerifierConfig
  private assignedWorkspaceId: string | null = null
  private assignedActor: WorkspaceActor | undefined
  private assignedBaseBranch: string | undefined

  constructor(
    private deps: PatchingEngineDeps = {},
    config: PatchingEngineConfig = {},
  ) {
    const rootDir = resolveMiraRepoRoot(config.rootDir)
    this.config = {
      rootDir,
      dryRun: config.dryRun ?? false,
      autoPatch: config.autoPatch ?? true,
      allowDirectApply: config.allowDirectApply ?? false,
      minSeverity: config.minSeverity ?? 'high',
    }
    this.patcherConfig = config.patcher ?? {}
    this.verifierConfig = config.verifier ?? {}
    this.assignedWorkspaceId = config.workspaceId?.trim() || null
    this.assignedActor = config.workspaceActor
    this.assignedBaseBranch = config.workspaceBaseBranch?.trim() || undefined

    this.detector = new Detector({
      ...(config.detector ?? {}),
      autoPatchMinSeverity: config.minSeverity ?? 'high',
    })
    this.patcher = new Patcher({ rootDir, ...this.patcherConfig })
    this.verifier = new Verifier({ rootDir, ...this.verifierConfig })
    const allowDirectWrite =
      config.allowDirectApply === true || process.env.MIRA_ALLOW_DIRECT_PATCH_APPLY === '1'
    this.applier = new Applier(
      {
        bus: deps.bus,
        knowledge: deps.knowledge,
        db: deps.db,
        workspaceManager: deps.workspaceManager,
      },
      {
        rootDir,
        dryRun: config.dryRun ?? false,
        allowWrite: allowDirectWrite,
        workspaceManager: deps.workspaceManager,
        ...(config.applier ?? {}),
      },
    )
    this.latency = new LatencyTracker(config.latencyBudget)
    this.security = new SecurityScanner(config.security)
  }

  /**
   * Assign (or clear with `null`) the workspace that Autopilot's patching agent
   * operates inside. Fails closed if the workspace is missing, unauthorized,
   * expired, readonly/review-snapshot, L0, or lacks an active L5 lease for Mira core.
   */
  assignWorkspace(
    workspaceId: string | null,
    actor?: WorkspaceActor,
    opts?: { baseBranch?: string },
  ): {
    ok: boolean
    workspaceId: string | null
    workspace: WorkspaceContext | null
    baseBranch?: string | null
    reason?: string
  } {
    if (workspaceId === null || workspaceId.trim() === '') {
      const prev = this.assignedWorkspaceId
      if (prev && actor && actor.role !== 'admin') {
        const ws = this.deps.workspaceManager?.getWorkspace(prev)
        if (ws) {
          try {
            assertWorkspaceAccess(ws, actor, 'workspace')
          } catch (err) {
            return {
              ok: false,
              workspaceId: prev,
              workspace: null,
              reason: err instanceof Error ? err.message : String(err),
            }
          }
        } else if (
          this.assignedActor?.ownerId &&
          actor.ownerId &&
          this.assignedActor.ownerId !== actor.ownerId &&
          (!this.assignedActor.orgId || this.assignedActor.orgId !== actor.orgId)
        ) {
          return {
            ok: false,
            workspaceId: prev,
            workspace: null,
            reason: 'Access denied: assigned workspace belongs to another owner',
          }
        }
      }
      this.assignedWorkspaceId = null
      this.assignedActor = undefined
      this.assignedBaseBranch = undefined
      recordIsolationAudit({
        category: 'workspace-lifecycle',
        action: 'autopilot_workspace_cleared',
        allowed: true,
        workspaceId: prev,
        reason: 'Autopilot assigned workspace cleared',
      })
      this.deps.bus?.publish({
        type: 'learning.updated',
        payload: { kind: 'autopilot.workspace.updated', workspaceId: null },
        timestamp: Date.now(),
      })
      return { ok: true, workspaceId: null, workspace: null, baseBranch: null }
    }
    const rawBranch = opts?.baseBranch?.trim()
    if (
      rawBranch !== undefined &&
      rawBranch !== '' &&
      (rawBranch.startsWith('-') ||
        rawBranch.includes('..') ||
        !/^[A-Za-z0-9._/-]+$/.test(rawBranch))
    ) {
      return {
        ok: false,
        workspaceId: workspaceId.trim(),
        workspace: null,
        reason: `invalid PR base branch: ${rawBranch}`,
      }
    }
    const id = workspaceId.trim()
    const resolved = resolveAutopilotWorkspaceTarget({
      workspaceId: id,
      workspaceManager: this.deps.workspaceManager,
      actor,
    })
    if (!resolved.ok) {
      recordIsolationAudit({
        category: 'workspace-lifecycle',
        action: 'autopilot_workspace_assign_denied',
        allowed: false,
        workspaceId: id,
        reason: resolved.reason,
      })
      return { ok: false, workspaceId: id, workspace: null, reason: resolved.reason }
    }
    this.assignedWorkspaceId = resolved.workspace.workspaceId
    this.assignedActor = actor
    this.assignedBaseBranch = rawBranch || undefined
    recordIsolationAudit({
      category: 'workspace-lifecycle',
      action: 'autopilot_workspace_assigned',
      allowed: true,
      workspaceId: resolved.workspace.workspaceId,
      projectId: resolved.workspace.projectId,
      sessionId: resolved.workspace.sessionId,
      agentId: resolved.workspace.agentId,
      autonomyLevel: resolved.workspace.autonomyLevel,
      reason: `Autopilot assigned to workspace ${resolved.workspace.workspaceId}`,
    })
    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: {
        kind: 'autopilot.workspace.updated',
        workspaceId: resolved.workspace.workspaceId,
        projectId: resolved.workspace.projectId,
        baseBranch: this.assignedBaseBranch ?? null,
      },
      timestamp: Date.now(),
    })
    return {
      ok: true,
      workspaceId: resolved.workspace.workspaceId,
      workspace: resolved.workspace,
      baseBranch: this.assignedBaseBranch ?? null,
    }
  }

  /** Return the internal assigned actor/baseBranch metadata (for persistence/isolation checks). */
  getAssignedBinding(): {
    workspaceId: string | null
    actor?: WorkspaceActor
    baseBranch?: string
  } {
    return {
      workspaceId: this.assignedWorkspaceId,
      actor: this.assignedActor,
      baseBranch: this.assignedBaseBranch,
    }
  }

  /** Return the currently assigned Autopilot workspace and its live validity. */
  getAssignedWorkspace(actor?: WorkspaceActor): {
    workspaceId: string | null
    workspace: WorkspaceContext | null
    baseBranch?: string | null
    valid: boolean
    reason?: string
  } {
    if (!this.assignedWorkspaceId) {
      return { workspaceId: null, workspace: null, baseBranch: null, valid: true }
    }
    const resolved = resolveAutopilotWorkspaceTarget({
      workspaceId: this.assignedWorkspaceId,
      workspaceManager: this.deps.workspaceManager,
      actor: actor ?? this.assignedActor,
    })
    if (!resolved.ok) {
      return {
        workspaceId: this.assignedWorkspaceId,
        workspace: null,
        baseBranch: this.assignedBaseBranch ?? null,
        valid: false,
        reason: resolved.reason,
      }
    }
    return {
      workspaceId: resolved.workspace.workspaceId,
      workspace: resolved.workspace,
      baseBranch: this.assignedBaseBranch ?? null,
      valid: true,
    }
  }

  // ── Detect ───────────────────────────────────────────────────────

  /**
   * Detect pain points from current signals.
   * Latency + security are auto-collected from trackers if not supplied.
   */
  detect(input: CycleInput = {}): {
    painPoints: PainPoint[]
    latency: LatencyStats | null
    securityResult: SecurityScanResult | null
  } {
    // Ingest ad-hoc latency samples
    if (input.latencySamples) {
      for (const s of input.latencySamples) this.latency.record(s.durationMs, s.route)
    }

    const latencyStats = this.latency.size() > 0 ? this.latency.stats() : null

    let securityResult: SecurityScanResult | null = null
    if (input.securityText) {
      securityResult = this.security.scan({ text: input.securityText })
    }

    const detectorInput: DetectorInput = {
      analysis: input.analysis ?? null,
      evalReport: input.evalReport ?? null,
      feedback: input.feedback ?? [],
      latency: latencyStats,
      security: securityResult,
    }

    const painPoints = this.detector.detectAll(detectorInput)
    return { painPoints, latency: latencyStats, securityResult }
  }

  // ── Full cycle (RCSI loop for all 9 pain points) ─────────────────

  async runCycle(input: CycleInput = {}): Promise<CycleResult> {
    let activeWorkspace: WorkspaceContext | undefined
    if (this.assignedWorkspaceId) {
      const resolvedWs = resolveAutopilotWorkspaceTarget({
        workspaceId: this.assignedWorkspaceId,
        workspaceManager: this.deps.workspaceManager,
        actor: this.assignedActor,
      })
      if (!resolvedWs.ok) {
        console.warn(
          `[patching] assigned workspace ${this.assignedWorkspaceId} invalid — refusing cycle: ${resolvedWs.reason}`,
        )
        recordIsolationAudit({
          category: 'workspace-lifecycle',
          action: 'autopilot_cycle_blocked_invalid_workspace',
          allowed: false,
          workspaceId: this.assignedWorkspaceId,
          reason: resolvedWs.reason,
        })
        this.deps.bus?.publish({
          type: 'learning.updated',
          payload: {
            kind: 'autopilot.workspace.invalid',
            workspaceId: this.assignedWorkspaceId,
            reason: resolvedWs.reason,
          },
          timestamp: Date.now(),
        })
        return {
          status: 'stable',
          detected: 0,
          active: 0,
          patches: 0,
          verified: 0,
          applied: 0,
          rejected: 0,
          painPoints: [],
          patchesDetail: [],
          latency: null,
          security: null,
          workspaceBlocked: {
            workspaceId: this.assignedWorkspaceId,
            reason: resolvedWs.reason,
          },
        }
      }
      activeWorkspace = resolvedWs.workspace
    }
    const effectiveRoot = activeWorkspace ? activeWorkspace.workingDirectory : this.config.rootDir
    const cyclePatcher = activeWorkspace
      ? new Patcher({ rootDir: effectiveRoot, ...this.patcherConfig })
      : this.patcher
    const cycleVerifier = activeWorkspace
      ? new Verifier({
          rootDir: effectiveRoot,
          workspaceContext: activeWorkspace,
          ...this.verifierConfig,
        })
      : this.verifier

    console.log(
      `[patching] cycle start — root ${effectiveRoot}${activeWorkspace ? ` (workspace=${activeWorkspace.workspaceId})` : ''}`,
    )

    const { painPoints, latency, securityResult } = this.detect(input)
    const active = this.detector.active(painPoints)

    console.log(
      `[patching] detected ${painPoints.length} pain points, ${active.length} active (≥ threshold)`,
    )
    for (const p of painPoints) {
      console.log(
        `  ${active.includes(p) ? '●' : '○'} ${p.id} [${p.severity} ${p.score}] — ${p.evidence[0] ?? ''}`,
      )
    }

    if (active.length === 0) {
      return {
        status: 'stable',
        detected: painPoints.length,
        active: 0,
        patches: 0,
        verified: 0,
        applied: 0,
        rejected: 0,
        painPoints: painPoints.map((p) => ({ id: p.id, severity: p.severity, score: p.score })),
        patchesDetail: [],
        latency,
        security: securityResult,
      }
    }

    // Gate: if eval risk is critical and eval failed, don't auto-apply — report only
    const evalRisk = painPoints.find(
      (p) => p.id === 'eval-risk' && p.severity === 'critical' && p.score >= 0.7,
    )
    if (evalRisk && input.evalReport && !input.evalReport.passed && this.config.autoPatch) {
      console.log(
        `[patching] eval-risk critical + eval FAILED — patches will be verified but NOT applied (gate)`,
      )
    }

    // Generate patches
    const patches = cyclePatcher.generate(active)
    console.log(`[patching] generated ${patches.length} patches`)
    if (patches.length === 0) {
      return {
        status: 'stable',
        detected: painPoints.length,
        active: active.length,
        patches: 0,
        verified: 0,
        applied: 0,
        rejected: 0,
        painPoints: painPoints.map((p) => ({ id: p.id, severity: p.severity, score: p.score })),
        patchesDetail: [],
        latency,
        security: securityResult,
      }
    }

    // Shadow verify each
    let verified = 0,
      rejected = 0,
      applied = 0
    const details: CycleResult['patchesDetail'] = []

    for (const patch of patches) {
      console.log(`  → verifying ${patch.id} (${patch.kind} → ${patch.targetFile})`)
      const vr = await cycleVerifier.verify(patch)
      console.log(`    ${vr.verified ? 'VERIFIED' : 'REJECTED'}: ${vr.reason}`)

      if (!vr.verified) {
        rejected++
        details.push({
          id: patch.id,
          targetFile: patch.targetFile,
          verified: false,
          applied: false,
        })
        continue
      }
      verified++

      // Eval gate: block apply if eval-risk critical and eval failed
      if (evalRisk && input.evalReport && !input.evalReport.passed) {
        console.log(`    GATED: not applying due to eval-risk`)
        details.push({ id: patch.id, targetFile: patch.targetFile, verified: true, applied: false })
        continue
      }

      // Auto-patch decision: only create proposal if severity qualifies
      const pp = painPoints.find((p) => p.id === patch.painPointId)
      const shouldPropose = this.config.autoPatch && pp ? pp.autoPatch : false
      if (!shouldPropose) {
        console.log(`    verified but below auto-patch severity — not proposing`)
        details.push({ id: patch.id, targetFile: patch.targetFile, verified: true, applied: false })
        continue
      }

      // Governance: create proposal instead of direct apply
      if (this.deps.governance) {
        const proposal = await this.deps.governance.createProposal(
          patch,
          vr,
          undefined,
          activeWorkspace
            ? {
                workspaceId: activeWorkspace.workspaceId,
                projectId: activeWorkspace.projectId,
                ...(this.assignedBaseBranch ? { baseBranch: this.assignedBaseBranch } : {}),
                ...(this.assignedActor ? { assignedActor: this.assignedActor } : {}),
              }
            : undefined,
        )
        console.log(`    proposal created ${proposal.id} — governance gated`)
        details.push({ id: patch.id, targetFile: patch.targetFile, verified: true, applied: false })
        continue
      }

      const directApplyAllowed =
        this.config.dryRun ||
        this.config.allowDirectApply === true ||
        process.env.MIRA_ALLOW_DIRECT_PATCH_APPLY === '1'
      if (!directApplyAllowed) {
        console.log(
          `    verified but no governance gate configured — refusing direct apply (fail closed)`,
        )
        details.push({ id: patch.id, targetFile: patch.targetFile, verified: true, applied: false })
        continue
      }

      const ar = await this.applier.apply(
        patch,
        vr,
        activeWorkspace
          ? {
              workspaceId: activeWorkspace.workspaceId,
              actor: this.assignedActor,
              baseBranch: this.assignedBaseBranch,
            }
          : undefined,
      )
      if (ar.applied) applied++
      details.push({
        id: patch.id,
        targetFile: patch.targetFile,
        verified: true,
        applied: ar.applied,
      })
    }

    const result: CycleResult = {
      status: 'cycle_complete',
      detected: painPoints.length,
      active: active.length,
      patches: patches.length,
      verified,
      applied,
      rejected,
      painPoints: painPoints.map((p) => ({ id: p.id, severity: p.severity, score: p.score })),
      patchesDetail: details,
      latency,
      security: securityResult,
    }

    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: { kind: 'patching.cycle', result },
      timestamp: Date.now(),
    })

    console.log(
      `[patching] cycle complete — ${applied} applied, ${rejected} rejected, ${verified - applied} gated`,
    )
    return result
  }

  /** Convenience: run with analysis loaded from UsageLearner */
  async runWithLearners(
    opts: {
      analysis?: UsageAnalysis | null
      evalReport?: EvalReport | null
      feedback?: FeedbackEntry[]
    } = {},
  ): Promise<CycleResult> {
    return this.runCycle({
      analysis: opts.analysis ?? null,
      evalReport: opts.evalReport ?? null,
      feedback: opts.feedback ?? [],
    })
  }

  /** Direct latency tracking passthrough */
  recordLatency(ms: number, route?: string): void {
    this.latency.record(ms, route)
  }
  getLatencyStats(windowMs?: number): LatencyStats {
    return this.latency.stats(windowMs)
  }

  /** Direct security scan passthrough */
  scanSecurity(input: Parameters<SecurityScanner['scan']>[0]): SecurityScanResult {
    return this.security.scan(input)
  }

  /** Quick health snapshot */
  status(): Record<string, import('../types/index.js').JsonValue> {
    const toJson = (v: object): import('../types/index.js').JsonValue =>
      JSON.parse(JSON.stringify(v)) as import('../types/index.js').JsonValue
    return {
      rootDir: this.config.rootDir,
      assignedWorkspaceId: this.assignedWorkspaceId,
      assignedBaseBranch: this.assignedBaseBranch ?? null,
      dryRun: this.config.dryRun,
      autoPatch: this.config.autoPatch,
      latency: this.latency.size() ? toJson(this.latency.stats()) : null,
      budget: toJson(this.latency.getBudget()),
    } as Record<string, import('../types/index.js').JsonValue>
  }
}

// ── Factory ────────────────────────────────────────────────────────

export function createPatchingSystem(
  deps: PatchingEngineDeps = {},
  config: PatchingEngineConfig = {},
): PatchingEngine {
  return new PatchingEngine(deps, config)
}

// Default singleton (lazy) — for server startup wiring
let _default: PatchingEngine | null = null
export function getPatchingEngine(
  deps: PatchingEngineDeps = {},
  config: PatchingEngineConfig = {},
): PatchingEngine {
  if (!_default) _default = new PatchingEngine(deps, config)
  return _default
}
