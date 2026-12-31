/**
 * Mira Improvement Engine — Synthesize → Patch → Shadow-Test → Apply
 *
 * Direct descendant of Project Aether RCSI (`logic_evolve.py`):
 *   analyze_failures() → synthesize_patch() → verify_patch() → _apply_patch()
 *
 * Generalized for Mira:
 *   - Inputs: Online Insights + Usage Analysis + KnowledgeBase retrieval
 *   - Targets: agent prompts (AGENTS.md / .mira/instructions.md),
 *              tool implementations (src/tools/*.ts),
 *              engine config (src/config/index.ts, session/prompt.ts)
 *   - Verification: shadow testing (temp copy → run checks → compare)
 *   - Safety: NEVER applies without verification; appends improvement notes
 *             rather than rewriting logic for generic patches
 *
 * Shadow strategies (in priority order):
 *   1. Agent prompt → `bun test` or `tsc --noEmit` on patched file copy
 *   2. Tool/engine TS → `tsc --noEmit` + `bun test` (if tests exist)
 *   3. Fallback → syntax check (parse + py_compile-style tsc)
 */

import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Bus } from '../bus/index.js'
import type { Insight } from './online.js'
import type { UsageAnalysis, FailurePattern } from './usage.js'
import type { KnowledgeBase } from './knowledge.js'
import type { MiraDB } from '../storage/db.js'
import type { Gateway } from '../gateway/index.js'
import type { JsonValue } from '../types/index.js'
import { resolveMiraRepoRoot, resolveRepoTargetFile } from '../util/repo-root.js'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'
import { protectedWriteReason } from '../evolution/apply-guard.js'
import type { EvolutionCoordinator } from '../evolution/coordinator.js'
import type { WorkspaceContext } from '../workspace/context.js'
import { evaluateIsolationPolicy } from '../workspace/isolation-policy.js'
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { WorkspaceActor } from '../workspace/permissions.js'
import { resolveAutopilotWorkspaceTarget } from '../patching/autopilot.js'

// ── Types ────────────────────────────────────────────────────────────

export interface Improvement {
  id: string
  targetFile: string | null // relative to server root, null = no file target
  reason: string
  proposedChange: string // human-readable; also the appended note for generic patches
  kind: 'agent-prompt' | 'tool' | 'engine' | 'config' | 'skill'
  source: 'online' | 'usage' | 'hybrid'
  verification: string // command that verifies it (for logging)
  createdAt: number
}

export interface VerifyResult {
  verified: boolean
  reason: string
  shadowOutput?: string
}

export interface CycleResult {
  status: 'stable' | 'cycle_complete'
  analyzed: { insights: number; failures: number }
  synthesized: number
  /** verified improvements recorded as PROPOSALS (nothing is written to the repo) */
  proposed: number
  /** improvements actually written to the repo by this engine. Always 0: the engine is proposal-only. */
  promoted: number
  rejected: number
  improvements: Array<{ id: string; targetFile: string | null; verified: boolean }>
}

export interface ImprovementEngineConfig {
  /** repo root for file resolution (default process.cwd()) */
  rootDir?: string
  /** min relevance to synthesize from an insight (default 0.5) */
  minInsightRelevance?: number
  /** failure rate threshold (mirrors UsageLearner, default 0.3) */
  failureRateThreshold?: number
  /**
   * @deprecated Ignored. The engine is proposal-only: it NEVER writes to real files, whatever this
   * says. Source changes must go through the Evolution approval and promotion boundary.
   */
  dryRun?: boolean
  /** Optional assigned workspace ID for ImprovementEngine synthesis/verification. */
  workspaceId?: string
  /** Optional actor bound to the assigned workspace. */
  workspaceActor?: WorkspaceActor
}

export interface ImprovementEngineDeps {
  bus?: Bus
  db?: MiraDB
  knowledge?: KnowledgeBase
  gateway?: Gateway
  coordinator?: EvolutionCoordinator
  workspaceManager?: WorkspaceManager
}

// ── ImprovementEngine ────────────────────────────────────────────────

export class ImprovementEngine {
  private config: Required<
    Omit<ImprovementEngineConfig, 'workspaceId' | 'workspaceActor'>
  >
  private assignedWorkspaceId: string | null = null
  private assignedActor: WorkspaceActor | undefined

  constructor(
    private deps: ImprovementEngineDeps = {},
    config: ImprovementEngineConfig = {},
  ) {
    this.config = {
      rootDir: resolveMiraRepoRoot(config.rootDir),
      minInsightRelevance: config.minInsightRelevance ?? 0.5,
      failureRateThreshold: config.failureRateThreshold ?? 0.3,
      dryRun: true,
    }
    this.assignedWorkspaceId = config.workspaceId?.trim() || null
    this.assignedActor = config.workspaceActor
  }

  /**
   * Bind (or clear) the EvolutionCoordinator after bootstrap creates both subsystems.
   */
  setCoordinator(coordinator: EvolutionCoordinator | undefined): void {
    this.deps.coordinator = coordinator
  }

  /** Sync the assigned Autopilot workspace with ImprovementEngine. */
  setAssignedWorkspace(workspaceId: string | null, actor?: WorkspaceActor): void {
    this.assignedWorkspaceId = workspaceId?.trim() || null
    this.assignedActor = this.assignedWorkspaceId ? actor : undefined
  }

  private resolveEffectiveTarget():
    | { ok: true; rootDir: string; workspace?: WorkspaceContext }
    | { ok: false; reason: string } {
    if (!this.assignedWorkspaceId) {
      return { ok: true, rootDir: this.config.rootDir }
    }
    const resolved = resolveAutopilotWorkspaceTarget({
      workspaceId: this.assignedWorkspaceId,
      workspaceManager: this.deps.workspaceManager,
      actor: this.assignedActor,
    })
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason }
    }
    return {
      ok: true,
      rootDir: resolved.workspace.workingDirectory,
      workspace: resolved.workspace,
    }
  }

  // ── Synthesize ─────────────────────────────────────────────────────

  /**
   * Turn online insights + usage failures into concrete Improvements.
   * Each improvement targets a real file and carries a verification command.
   */
  synthesize(
    insights: Insight[],
    analysis: UsageAnalysis | null,
    rootDirOverride?: string,
  ): Improvement[] {
    const out: Improvement[] = []
    const rootDir = rootDirOverride ?? this.config.rootDir
    const isScopedWorkspace = Boolean(rootDirOverride && rootDirOverride !== this.config.rootDir)

    // From online insights (high-relevance only)
    for (const ins of insights) {
      if (ins.relevance < this.config.minInsightRelevance) continue
      const target = targetForInsight(ins, rootDir)
      if (isScopedWorkspace && (!target.file || !existsSync(join(rootDir, target.file)))) continue
      out.push({
        id: `imp_on_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 4)}`,
        targetFile: target.file,
        reason: `Online insight (${ins.category}): ${ins.summary.slice(0, 120)} — ${ins.source}`,
        proposedChange: ins.pattern,
        kind: target.kind,
        source: 'online',
        verification: target.verification,
        createdAt: Date.now(),
      })
    }

    // From usage failures
    if (analysis) {
      for (const f of analysis.failurePatterns) {
        const target = targetForFailure(f, rootDir)
        if (isScopedWorkspace && (!target.file || !existsSync(join(rootDir, target.file)))) continue
        // Skip if already covered by an online improvement for same file
        if (target.file && out.some((o) => o.targetFile === target.file)) continue
        out.push({
          id: `imp_us_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 4)}`,
          targetFile: target.file,
          reason: `Usage failure: ${f.key} — ${Math.round(f.errorRate * 100)}% over ${f.count} occurrences. ${f.suggestion}`,
          proposedChange: f.suggestion,
          kind: target.kind,
          source: 'usage',
          verification: target.verification,
          createdAt: Date.now(),
        })
      }
    }

    // Deduplicate by targetFile + kind
    const seen = new Set<string>()
    return out
      .filter((imp) => {
        const key = `${imp.targetFile ?? 'null'}:${imp.kind}:${imp.proposedChange.slice(0, 60)}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, 6) // cap per cycle
  }

  // ── Verify (shadow test) ───────────────────────────────────────────

  /**
   * Shadow-test an improvement: apply to a temp copy, run verification.
   * NEVER returns true unconditionally (RCSI principle).
   */
  async verify(
    imp: Improvement,
    rootDirOverride?: string,
    workspaceContext?: WorkspaceContext,
  ): Promise<VerifyResult> {
    if (!imp.targetFile) {
      return { verified: false, reason: 'no targetFile — cannot verify file-less improvement' }
    }
    const effectiveRoot = rootDirOverride ?? this.config.rootDir
    const abs = safeWorkspacePath(resolve(effectiveRoot, imp.targetFile), effectiveRoot)
    if (!abs) {
      return { verified: false, reason: `target outside repo root: ${imp.targetFile}` }
    }
    const protectedReason = protectedWriteReason(abs, effectiveRoot)
    if (protectedReason) return { verified: false, reason: protectedReason }
    const file = Bun.file(abs)
    if (!(await file.exists())) {
      return { verified: false, reason: `target not found: ${imp.targetFile}` }
    }

    const original = await file.text()
    // Apply proposed change (append improvement note — safe generic)
    const patched = applyChange(original, imp.proposedChange, imp.targetFile)
    const runsTests = process.env.MIRA_SHADOW_RUN_TESTS !== '0' && imp.targetFile.endsWith('.ts')

    // Code changes are checked inside an isolated git worktree that contains the
    // PATCHED file, so `tsc`/`bun test` exercise the candidate. (Previously the
    // tests ran in the real, unpatched repo and could not detect a bad patch.)
    // If an isolated copy cannot be made, fail closed rather than claim a pass.
    const evalRequested =
      imp.kind === 'engine' ||
      imp.kind === 'tool' ||
      imp.kind === 'config' ||
      process.env.MIRA_EVAL_GATE === '1'
    if (runsTests || evalRequested) {
      return this.verifyInWorktree(imp, patched, effectiveRoot, workspaceContext)
    }

    // Prompt/markdown/other: lightweight shadow in OS temp dir (never clutter repo root)
    const tmpDir = join(
      tmpdir(),
      `mira-imp-shadow-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    )
    try {
      mkdirSync(tmpDir, { recursive: true })
      const shadowPath = join(tmpDir, `shadow_${imp.targetFile.replace(/\//g, '_')}`)
      writeFileSync(shadowPath, patched, 'utf-8')
      return await this.runShadowChecks(
        shadowPath,
        imp,
        original,
        abs,
        effectiveRoot,
        workspaceContext,
      )
    } catch (err) {
      return { verified: false, reason: `shadow error: ${String(err)}` }
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true })
      } catch {}
    }
  }

  private async verifyInWorktree(
    imp: Improvement,
    patched: string,
    effectiveRoot = this.config.rootDir,
    workspaceContext?: WorkspaceContext,
  ): Promise<VerifyResult> {
    const root = effectiveRoot
    const wt = join(tmpdir(), `mira-imp-wt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    let created = false
    try {
      const add = Bun.spawnSync(['git', '-C', root, 'worktree', 'add', '--detach', wt, 'HEAD'], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (add.exitCode !== 0) {
        return {
          verified: false,
          reason: `cannot create isolated worktree to verify patch (fail closed): ${String(add.stderr).slice(0, 200)}`,
        }
      }
      created = true
      // Reuse installed dependencies without copying them.
      for (const rel of ['.', ...this.packageDirs(root)]) {
        const src = join(root, rel, 'node_modules')
        const dst = join(wt, rel, 'node_modules')
        if (existsSync(src) && !existsSync(dst)) {
          try {
            symlinkSync(src, dst, 'dir')
          } catch {}
        }
      }
      const target = join(wt, imp.targetFile!)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, patched, 'utf-8')
      return await this.runShadowChecks(target, imp, '', target, wt, workspaceContext)
    } catch (err) {
      return { verified: false, reason: `shadow error: ${String(err)}` }
    } finally {
      if (created) {
        Bun.spawnSync(['git', '-C', root, 'worktree', 'remove', '--force', wt], {
          stdout: 'ignore',
          stderr: 'ignore',
        })
        try {
          rmSync(wt, { recursive: true, force: true })
        } catch {}
      }
    }
  }

  private packageDirs(root: string): string[] {
    try {
      return readdirSync(join(root, 'packages')).map((d) => join('packages', d))
    } catch {
      return []
    }
  }

  private async runShadowChecks(
    shadowPath: string,
    imp: Improvement,
    _original: string,
    _abs: string,
    checkRoot: string,
    workspaceContext?: WorkspaceContext,
  ): Promise<VerifyResult> {
    const requiresSandbox = workspaceContext
      ? evaluateIsolationPolicy({
          executionProfile: workspaceContext.executionProfile,
          repositoryPath: workspaceContext.repositoryPath,
          trustClass: workspaceContext.trustClass,
          provenance: workspaceContext.provenance,
          isMiraCoreDev: workspaceContext.isMiraCoreDev,
          operation: 'shell',
        }).requiresOsBoundary
      : false

    // 1. For TS files: tsc --noEmit on the shadow (syntax + types), or sandbox-safe transpiler
    if (imp.targetFile!.endsWith('.ts') || imp.targetFile!.endsWith('.js')) {
      if (requiresSandbox) {
        const ok = await syntaxCheck(shadowPath)
        if (!ok) return { verified: false, reason: 'syntax check failed (sandbox-safe transpiler)' }
      } else {
        try {
          const proc = Bun.spawn(['npx', 'tsc', '--noEmit', '--skipLibCheck', shadowPath], {
            cwd: checkRoot,
            stdout: 'pipe',
            stderr: 'pipe',
          })
          const exit = await proc.exited
          const stderr = await new Response(proc.stderr).text().catch(() => '')
          if (exit !== 0) {
            return {
              verified: false,
              reason: `tsc failed (exit ${exit}): ${stderr.slice(0, 600)}`,
              shadowOutput: stderr,
            }
          }
        } catch (err) {
          // tsc not available → fall back to syntax check
          const ok = await syntaxCheck(shadowPath)
          if (!ok) return { verified: false, reason: `syntax check failed: ${String(err)}` }
        }
      }
    } else if (imp.targetFile!.endsWith('.md')) {
      // Markdown prompts: just ensure non-empty and not broken frontmatter
      const content = await Bun.file(shadowPath)
        .text()
        .catch(() => '')
      if (content.length < 10) return { verified: false, reason: 'shadow markdown empty' }
    }

    // 2. Targeted test run — runs by default (disable with MIRA_SHADOW_RUN_TESTS=0)
    // For TS engine/tool patches we run the relevant test suite; MD patches skip
    if (process.env.MIRA_SHADOW_RUN_TESTS !== '0' && imp.targetFile?.endsWith('.ts')) {
      if (workspaceContext && requiresSandbox) {
        try {
          const outcome = await ExecutionBoundary.runShell({
            command: 'bun test --timeout 15000',
            cwd: checkRoot,
            workspaceContext,
            writable: false,
            timeoutMs: 30_000,
          })
          if (outcome.exitCode !== 0) {
            return {
              verified: false,
              reason: `sandboxed bun test failed (exit ${outcome.exitCode}): ${outcome.stderr.slice(0, 600)}`,
            }
          }
        } catch (err) {
          return {
            verified: false,
            reason: `sandboxed test run blocked (fail closed): ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      } else {
        try {
          const { resolveBunBinary } = await import('../../../shared/src/utils/paths.js')
          const proc = Bun.spawn([resolveBunBinary(), 'test', '--timeout', '15000'], {
            cwd: checkRoot,
            stdout: 'pipe',
            stderr: 'pipe',
          })
          let timer: ReturnType<typeof setTimeout> | undefined
          const exit = (await Promise.race([
            proc.exited,
            new Promise<number>((_, rej) => {
              timer = setTimeout(() => {
                try {
                  proc.kill()
                } catch {}
                rej(new Error('test timeout'))
              }, 30_000)
            }),
          ]).finally(() => clearTimeout(timer))) as number
          if (exit !== 0) {
            const stderr = await new Response(proc.stderr).text().catch(() => '')
            return {
              verified: false,
              reason: `bun test failed (exit ${exit}): ${stderr.slice(0, 600)}`,
            }
          }
        } catch (err) {
          return { verified: false, reason: `test run error: ${String(err)}` }
        }
      }
    }

    // 3. Eval gate: mandatory for high-impact mutations (engine, tool, config)
    //    at the promotion boundary, and whenever MIRA_EVAL_GATE=1 is explicitly set.
    //    This enforces that code/system modifications execute behavioral verification,
    //    while prompt notes can run lightweight shadow verification. Fails CLOSED.
    const isMandatoryEval = imp.kind === 'engine' || imp.kind === 'tool' || imp.kind === 'config'
    const evalRequested = isMandatoryEval || process.env.MIRA_EVAL_GATE === '1'

    if (evalRequested) {
      try {
        const { runEval } = await import('../eval/index.js')
        // Evaluate the candidate tree (isolated worktree with the patch), not the live repo.
        const report = await runEval('pr', { cwd: checkRoot })
        if (!report.passed) {
          const failed = report.tiers
            .flatMap((t) => t.checks)
            .filter((c) => !c.passed)
            .map((c) => c.checkId + (c.message ? ` (${c.message.slice(0, 80)})` : ''))
          return {
            verified: false,
            reason: `eval gate rejected patch (${imp.kind}) — failing checks: ${failed.slice(0, 5).join('; ')}`,
          }
        }
      } catch (err) {
        return {
          verified: false,
          reason: `eval gate error (fail closed): ${String(err).slice(0, 300)}`,
        }
      }
    }

    return { verified: true, reason: 'shadow checks passed' }
  }

  // ── Apply ──────────────────────────────────────────────────────────

  /**
   * Record a verified improvement as a PROPOSAL. This never modifies a repo file: applying a source
   * change is the job of the Evolution approval and promotion boundary, not this engine.
   * Returns true when a proposal was recorded (the same safety checks as before still apply).
   */
  async propose(
    imp: Improvement,
    verifyResult?: VerifyResult,
    rootDirOverride?: string,
  ): Promise<boolean> {
    if (verifyResult && !verifyResult.verified) {
      console.log(`[learning:improvement] skip proposal — not verified: ${imp.id}`)
      return false
    }
    if (!imp.targetFile) return false
    const effectiveRoot = rootDirOverride ?? this.config.rootDir
    const abs = safeWorkspacePath(resolve(effectiveRoot, imp.targetFile), effectiveRoot)
    if (!abs) {
      console.log(`[learning:improvement] target outside repo root, skip: ${imp.targetFile}`)
      return false
    }
    const protectedReason = protectedWriteReason(abs, effectiveRoot)
    if (protectedReason) {
      console.log(`[learning:improvement] ${protectedReason} — skip ${imp.id}`)
      return false
    }
    console.log(
      `[learning:improvement] proposal only — ${imp.id} → ${imp.targetFile} (not written; needs Evolution approval)`,
    )

    if (this.deps.knowledge) {
      await this.deps.knowledge
        .store({
          tier: 'procedural',
          source: 'improvement',
          title: `Proposed (NOT applied): ${imp.proposedChange.slice(0, 110)} → ${imp.targetFile}`,
          content: `Reason: ${imp.reason}\nChange: ${imp.proposedChange}\nVerified: ${verifyResult?.reason ?? 'pre-verified'}\nStatus: proposal only, not applied to any file`,
          tags: ['improvement', 'proposal', imp.kind, imp.source],
          metadata: { improvementId: imp.id, targetFile: imp.targetFile, applied: false },
        })
        .catch(() => {})
    }

    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: {
        kind: 'learning.improvement.proposed',
        id: imp.id,
        file: imp.targetFile,
        applied: false,
      },
      timestamp: Date.now(),
    })

    if (this.deps.coordinator) {
      try {
        const cycle = await this.deps.coordinator.runCycle({
          failure: imp.reason,
          patch: imp.proposedChange,
          changedFiles: imp.targetFile ? [imp.targetFile] : undefined,
          repoRoot: effectiveRoot,
        })
        if (cycle) {
          this.deps.bus?.publish({
            type: 'learning.updated',
            payload: {
              kind: 'learning.improvement.forwarded',
              id: imp.id,
              file: imp.targetFile,
              cycleId: cycle.cycleId ?? null,
              proposalId: cycle.proposalId ?? null,
              state: cycle.state ?? null,
              applied: false,
            },
            timestamp: Date.now(),
          })
        }
      } catch (err) {
        console.warn(`[learning:improvement] coordinator runCycle failed for ${imp.id}:`, String(err))
      }
    }

    return true
  }

  /** @deprecated Never writes. Kept so existing callers keep working; identical to propose(). */
  async apply(imp: Improvement, verifyResult?: VerifyResult): Promise<boolean> {
    return this.propose(imp, verifyResult)
  }

  // ── Full cycle (RCSI loop) ─────────────────────────────────────────

  /**
   * Empirical RCSI loop: synthesize → shadow-verify → propose (proposal-only;
   * never promotes or mutates live source). Returns a CycleResult for observability.
   */
  async runCycle(insights: Insight[], analysis: UsageAnalysis | null): Promise<CycleResult> {
    const effective = this.resolveEffectiveTarget()
    if (!effective.ok) {
      console.warn(
        `[learning:improvement] assigned workspace ${this.assignedWorkspaceId} invalid — skipping cycle: ${effective.reason}`,
      )
      this.deps.bus?.publish({
        type: 'learning.updated',
        payload: {
          kind: 'autopilot.workspace.invalid',
          workspaceId: this.assignedWorkspaceId,
          reason: effective.reason,
        },
        timestamp: Date.now(),
      })
      return {
        status: 'stable',
        analyzed: { insights: insights.length, failures: analysis?.failurePatterns.length ?? 0 },
        synthesized: 0,
        proposed: 0,
        promoted: 0,
        rejected: 0,
        improvements: [],
      }
    }

    console.log(
      `[learning:improvement] cycle start — ${insights.length} insights, ${analysis?.failurePatterns.length ?? 0} failures`,
    )
    const improvements = this.synthesize(insights, analysis, effective.rootDir)
    if (improvements.length === 0) {
      console.log('[learning:improvement] no improvements synthesized — stable')
      return {
        status: 'stable',
        analyzed: { insights: insights.length, failures: analysis?.failurePatterns.length ?? 0 },
        synthesized: 0,
        proposed: 0,
        promoted: 0,
        rejected: 0,
        improvements: [],
      }
    }
    console.log(`[learning:improvement] synthesized ${improvements.length} improvements`)
    let proposed = 0,
      rejected = 0
    const results: CycleResult['improvements'] = []
    for (const imp of improvements) {
      console.log(`  → verifying ${imp.id} (${imp.kind} → ${imp.targetFile})`)
      const vr = await this.verify(imp, effective.rootDir, effective.workspace)
      console.log(`    ${vr.verified ? 'VERIFIED' : 'REJECTED'}: ${vr.reason}`)
      if (vr.verified) {
        const ok = await this.propose(imp, vr, effective.rootDir)
        if (ok) proposed++
        results.push({ id: imp.id, targetFile: imp.targetFile, verified: true })
      } else {
        rejected++
        results.push({ id: imp.id, targetFile: imp.targetFile, verified: false })
      }
    }
    console.log(
      `[learning:improvement] cycle complete — ${proposed} proposed (none applied), ${rejected} rejected`,
    )
    return {
      status: 'cycle_complete',
      analyzed: { insights: insights.length, failures: analysis?.failurePatterns.length ?? 0 },
      synthesized: improvements.length,
      proposed,
      promoted: 0,
      rejected,
      improvements: results,
    }
  }
}

// ── Skill-synthesis lane (hook only, fail-closed) ────────────────────
//
// Orchestrate wave failures draft an UNVERIFIED skill scaffold + a staged
// mira.json patch object. NOTHING here writes files or config — the caller
// persists the draft (findings) and publishes it (Bus) for human review.
// Promotion requires the shadow-eval gate (verify()) to pass first; until
// then the scaffold stays UNVERIFIED-DO-NOT-USE (fail-closed).

/** Staged skill candidate: scaffold text + mira.json patch, never auto-applied. */
export interface SkillScaffold {
  /** Proposed skill name (kebab-case, derived from failure signature). */
  name: string
  /** Always UNVERIFIED-DO-NOT-USE until shadow eval + promotion. */
  status: 'UNVERIFIED-DO-NOT-USE'
  /** Draft SKILL.md body (frontmatter + instructions), human-review required. */
  scaffold: string
  /** Staged mira.json patch object — review-only, NEVER written by the hook. */
  miraPatch: JsonValue
  /** Shadow-eval gate state: pending until verify() passes (fail-closed). */
  evalGate: {
    required: boolean
    status: 'pending-shadow-eval' | 'verified' | 'rejected'
    command: string
    detail?: string
  }
}

const SKILL_SCAFFOLD_NAME_RE = /^[a-z0-9-]+$/

/**
 * Draft an UNVERIFIED skill scaffold from a wave-failure summary.
 * Pure function (no I/O): fail-closed by construction — status is always
 * UNVERIFIED-DO-NOT-USE and evalGate starts pending-shadow-eval.
 */
export function draftSkillScaffold(failingSummary: string, goal: string): SkillScaffold {
  const slugBase =
    failingSummary
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'orchestrate-recovery'
  const name = `orchestrate-${slugBase}`.slice(0, 40).replace(/-+$/g, '') || 'orchestrate-recovery'
  const safeName = SKILL_SCAFFOLD_NAME_RE.test(name) ? name : 'orchestrate-recovery'
  const shortGoal = goal.slice(0, 200)
  const shortSummary = failingSummary.slice(0, 800)
  const scaffold = [
    '---',
    `name: ${safeName}`,
    'status: UNVERIFIED-DO-NOT-USE',
    'description: Draft skill from orchestrate wave failure — human review + shadow eval required before use.',
    '---',
    '',
    `# ${safeName} (UNVERIFIED — DO NOT USE)`,
    '',
    `Goal that failed: ${shortGoal}`,
    '',
    '## Failing signature',
    '',
    shortSummary,
    '',
    '## Recovery checklist (draft — verify each step)',
    '',
    '- [ ] Reproduce the failing node prompt in isolation',
    '- [ ] Confirm retry-once + skip-downstream behaved as expected',
    '- [ ] Narrow contextFrom to the minimal upstream summaries',
    '- [ ] Split tightly-coupled nodes into one task',
    '',
    '> Human Review Required — candidate is UNVERIFIED-DO-NOT-USE until shadow eval + promotion.',
    '',
  ].join('\n')
  const miraPatch: JsonValue = {
    skills: {
      [safeName]: {
        description: `Draft from orchestrate wave failure (${shortGoal.slice(0, 80)}) — UNVERIFIED-DO-NOT-USE`,
        status: 'UNVERIFIED-DO-NOT-USE',
      },
    },
    _note: 'STAGED ONLY — never auto-applied by the hook. Apply manually after shadow eval passes.',
  }
  return {
    name: safeName,
    status: 'UNVERIFIED-DO-NOT-USE',
    scaffold,
    miraPatch,
    evalGate: {
      required: true,
      status: 'pending-shadow-eval',
      command: 'bun test + eval gate (MIRA_EVAL_GATE=1)',
    },
  }
}

// ── Helpers ──────────────────────────────────────────────────────────

function targetForInsight(
  ins: Insight,
  rootDir: string,
): {
  file: string | null
  kind: Improvement['kind']
  verification: string
} {
  const cat = ins.category
  const text = `${ins.summary} ${ins.pattern}`.toLowerCase()
  // Route by category + content signals
  if (cat === 'agent-technique' || text.includes('prompt') || text.includes('instruction')) {
    return { file: 'AGENTS.md', kind: 'agent-prompt', verification: 'markdown non-empty' }
  }
  if (cat === 'tool' || text.includes('tool') || text.includes('mcp')) {
    if (text.includes('websearch') || text.includes('webfetch')) {
      return {
        file: resolveRepoTargetFile(
          rootDir,
          'packages/server/src/tools/websearch.ts',
          'src/tools/websearch.ts',
        ),
        kind: 'tool',
        verification: 'tsc --noEmit',
      }
    }
    if (text.includes('memory') || text.includes('retrieval')) {
      return {
        file: resolveRepoTargetFile(
          rootDir,
          'packages/server/src/learning/knowledge.ts',
          'src/learning/knowledge.ts',
        ),
        kind: 'tool',
        verification: 'tsc --noEmit',
      }
    }
    return {
      file: resolveRepoTargetFile(
        rootDir,
        'packages/server/src/tools/registry.ts',
        'src/tools/registry.ts',
      ),
      kind: 'tool',
      verification: 'tsc --noEmit',
    }
  }
  if (cat === 'eval-method' || text.includes('eval')) {
    return {
      file: resolveRepoTargetFile(
        rootDir,
        'packages/server/src/learning/usage.ts',
        'src/learning/usage.ts',
      ),
      kind: 'engine',
      verification: 'tsc --noEmit',
    }
  }
  if (text.includes('memory') || text.includes('knowledge') || text.includes('retrieval')) {
    return {
      file: resolveRepoTargetFile(
        rootDir,
        'packages/server/src/learning/knowledge.ts',
        'src/learning/knowledge.ts',
      ),
      kind: 'engine',
      verification: 'tsc --noEmit',
    }
  }
  return { file: 'AGENTS.md', kind: 'agent-prompt', verification: 'markdown non-empty' }
}

function targetForFailure(
  f: FailurePattern,
  rootDir: string,
): {
  file: string | null
  kind: Improvement['kind']
  verification: string
} {
  const key = f.key.toLowerCase()
  const strippedKey = key.startsWith('tool:') ? key.slice('tool:'.length) : key
  if (
    strippedKey.startsWith('bash') ||
    strippedKey.startsWith('edit') ||
    strippedKey.startsWith('read') ||
    strippedKey.startsWith('write')
  ) {
    const tool = strippedKey.split(':')[0]
    const mono = `packages/server/src/tools/${tool}.ts`
    const legacy = `src/tools/${tool}.ts`
    const resolved =
      existsSync(join(rootDir, mono)) || existsSync(join(rootDir, legacy))
        ? resolveRepoTargetFile(rootDir, mono, legacy)
        : resolveRepoTargetFile(
            rootDir,
            'packages/server/src/tools/registry.ts',
            'src/tools/registry.ts',
          )
    return { file: resolved, kind: 'tool', verification: 'tsc --noEmit' }
  }
  if (key.includes('webfetch') || key.includes('websearch')) {
    return {
      file: resolveRepoTargetFile(
        rootDir,
        'packages/server/src/tools/websearch.ts',
        'src/tools/websearch.ts',
      ),
      kind: 'tool',
      verification: 'tsc --noEmit',
    }
  }
  if (key.includes('doom')) {
    return {
      file: resolveRepoTargetFile(
        rootDir,
        'packages/server/src/session/prompt.ts',
        'src/session/prompt.ts',
      ),
      kind: 'engine',
      verification: 'tsc --noEmit',
    }
  }
  if (key.includes('feedback') || key.includes('workflow')) {
    return { file: 'AGENTS.md', kind: 'agent-prompt', verification: 'markdown non-empty' }
  }
  return {
    file: resolveRepoTargetFile(
      rootDir,
      'packages/server/src/session/prompt.ts',
      'src/session/prompt.ts',
    ),
    kind: 'engine',
    verification: 'tsc --noEmit',
  }
}

function applyChange(original: string, change: string, targetFile: string): string {
  // Safe generic: append improvement note (RCSI pattern — never rewrites logic)
  const isMD = targetFile.endsWith('.md')
  const note = isMD
    ? `\n\n<!-- Mira Improvement (${new Date().toISOString().slice(0, 10)}): ${change.slice(0, 300)} -->\n`
    : `\n\n// Mira Improvement (${new Date().toISOString().slice(0, 10)}): ${change.slice(0, 300)}\n`
  // Avoid duplicating identical note
  if (original.includes(change.slice(0, 80))) return original
  return original + note
}

async function syntaxCheck(path: string): Promise<boolean> {
  try {
    const content = await Bun.file(path).text()
    if (content.length < 1) return false
    // For TS/JS: use Bun's transpiler for syntax validation (safe, no code execution)
    if (path.endsWith('.ts') || path.endsWith('.js')) {
      const t = new Bun.Transpiler({ loader: path.endsWith('.ts') ? 'ts' : 'js' })
      t.transformSync(content)
    }
    return true
  } catch {
    return false
  }
}
