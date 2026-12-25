/**
 * Planning Engine — Phase 3 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — wraps plan tool + todowrite (orchestration)
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/planning.ts (PlanningEngine) |
 * | 2 | Public interfaces | Implemented | MiraEngine{id:planning, capabilities:[todowrite,plan,orchestration]} |
 * | 3 | Events | Implemented | health reflects tool availability |
 * | 4 | Configuration | Implemented | no nvidia change |
 * | 5 | Tests | Implemented | health healthy when todowrite module present |
 * | 6 | Security boundaries | Implemented | read-only probe |
 * | 7 | Operational procedures | Implemented | registered in index.ts |
 * | 8 | Migration strategy | Implemented | additive |
 * | 9 | Rollback strategy | Implemented | rollback() |
 * | 10 | Known limitations | Implemented | verified artifact upgrade; todowrite benchmark |
 */

import { runInternalTool } from '../tools/internal-call.js'
const BENCH_CTX = { sessionID: 'planning-bench', messageID: 'planning-bench' }
import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'

export class PlanningEngine implements MiraEngine {
  id = 'planning'
  version = '0.1.0'
  capabilities = ['todowrite', 'plan', 'orchestration']

  constructor(
    private deps?: {
      loadTodoModule?: () => Promise<Record<string, unknown>>
    },
  ) {}

  private async loadTodoModule(): Promise<Record<string, unknown>> {
    if (this.deps?.loadTodoModule) return this.deps.loadTodoModule()
    return (await import('../tools/todowrite.js')) as unknown as Record<string, unknown>
  }

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let details: JsonValue = null
    let status: HealthReport['status'] = 'healthy'
    let message = 'planning ready (todowrite + plan)'
    try {
      const mod = await this.loadTodoModule()
      const candidate = (mod.tool ?? mod.default) as
        { schema?: { safeParse?: unknown }; execute?: unknown } | undefined
      const hasTool = !!candidate
      const executable = Boolean(
        candidate &&
        typeof candidate.execute === 'function' &&
        typeof candidate.schema?.safeParse === 'function',
      )
      details = { todowrite: hasTool, executable } as unknown as JsonValue
      if (!hasTool) {
        status = 'degraded'
        message = 'todowrite not found'
      } else if (!executable) {
        status = 'degraded'
        message = 'todowrite lacks executable schema/execute interface'
      }
    } catch (e) {
      status = 'degraded'
      message = String(e).slice(0, 200)
      details = { error: message } as unknown as JsonValue
    }
    return {
      id: this.id,
      version: this.version,
      status,
      latencyMs: Date.now() - t0,
      message,
      details,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const t0 = Date.now()
    let mod: Record<string, unknown>
    try {
      mod = await this.loadTodoModule()
    } catch (e) {
      return {
        id: this.id,
        version: this.version,
        latencyMs: 0,
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: {
          measured: false,
          unavailable: true,
          reason: String(e).slice(0, 200),
        } as unknown as JsonValue,
      }
    }

    const todoTool = (mod.tool ?? mod.default) as
      | {
          schema?: { safeParse?: (input: unknown) => { success: boolean; data?: unknown } }
          execute?: (
            args: { todos: Array<Record<string, unknown>> },
            ctx: Record<string, unknown>,
          ) => Promise<{ ok?: boolean; count?: number }>
        }
      | undefined

    if (
      !todoTool ||
      typeof todoTool.execute !== 'function' ||
      typeof todoTool.schema?.safeParse !== 'function'
    ) {
      return {
        id: this.id,
        version: this.version,
        latencyMs: 0,
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: {
          measured: false,
          unavailable: true,
          reason: 'todowrite tool missing executable planning interface',
        } as unknown as JsonValue,
      }
    }

    const iterations = 3
    const checksPerIteration = 3
    let passes = 0
    let decompositionPasses = 0
    let transitionPasses = 0
    let guardPasses = 0
    for (let i = 0; i < iterations; i++) {
      // 1. Validate & execute initial multi-step plan
      try {
        const planInput = {
          todos: [
            {
              id: `bench-${i}-1`,
              content: 'Analyze target',
              status: 'in_progress',
              priority: 'high',
            },
            {
              id: `bench-${i}-2`,
              content: 'Apply verification',
              status: 'pending',
              priority: 'medium',
            },
          ],
        }
        const parsed = todoTool.schema.safeParse(planInput)
        if (parsed.success) {
          const res = (await runInternalTool(
            todoTool as never,
            'todowrite',
            parsed.data as { todos: Array<Record<string, unknown>> },
            BENCH_CTX,
            'planning',
          )) as { ok?: boolean; count?: number }
          if (res?.ok === true && res.count === 2) {
            passes++
            decompositionPasses++
          }
        }
      } catch {}

      // 2. Validate & execute step transition
      try {
        const transitionInput = {
          todos: [
            {
              id: `bench-${i}-1`,
              content: 'Analyze target',
              status: 'completed',
              priority: 'high',
            },
            {
              id: `bench-${i}-2`,
              content: 'Apply verification',
              status: 'in_progress',
              priority: 'medium',
            },
          ],
        }
        const parsed = todoTool.schema.safeParse(transitionInput)
        if (parsed.success) {
          const res = (await runInternalTool(
            todoTool as never,
            'todowrite',
            parsed.data as { todos: Array<Record<string, unknown>> },
            BENCH_CTX,
            'planning',
          )) as { ok?: boolean; count?: number }
          if (res?.ok === true && res.count === 2) {
            passes++
            transitionPasses++
          }
        }
      } catch {}

      // 3. Verify invariant guard rejects multiple concurrent in_progress todos
      try {
        await runInternalTool(
          todoTool as never,
          'todowrite',
          {
            todos: [
              { id: `bench-${i}-a`, content: 'Task A', status: 'in_progress', priority: 'high' },
              { id: `bench-${i}-b`, content: 'Task B', status: 'in_progress', priority: 'medium' },
            ],
          },
          BENCH_CTX,
          'planning',
        )
      } catch {
        passes++
        guardPasses++
      }
    }

    const totalChecks = iterations * checksPerIteration
    const latencyMs = Math.max(1, Math.round((Date.now() - t0) / iterations))
    const successRate = Math.round((passes / totalChecks) * 1000) / 1000
    const checks = [
      {
        name: 'plan_decomposition',
        passed: decompositionPasses === iterations,
        detail: `${decompositionPasses}/${iterations} multi-step plan executions passed`,
      },
      {
        name: 'step_transition',
        passed: transitionPasses === iterations,
        detail: `${transitionPasses}/${iterations} active-step transitions passed`,
      },
      {
        name: 'concurrent_in_progress_guard',
        passed: guardPasses === iterations,
        detail: `${guardPasses}/${iterations} invariant guards rejected dual active tasks`,
      },
    ]
    return {
      id: this.id,
      version: this.version,
      latencyMs,
      successRate,
      costDelta: 0,
      timestamp: Date.now(),
      details: {
        measured: true,
        unavailable: false,
        iterations,
        checksCount: totalChecks,
        passes,
        checks,
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'planning',
    scope: ['packages/server/src/strategic/', 'packages/server/src/engines/planning.ts'],
  })

  /** Stage a verified candidate artifact (shape and scope checked) for the next upgrade(). */
  stageCandidate(artifact: CandidateArtifact): { staged: boolean; reason?: string } {
    return this.upgrader.stage(artifact)
  }

  /** Install the governance-backed verifier (see EngineRegistry.setArtifactVerifier). */
  setArtifactVerifier(v: ArtifactVerifier | undefined): void {
    this.upgrader.setVerifier(v)
  }

  async upgrade(candidate?: CandidateArtifact): Promise<UpgradeResult> {
    const r = await this.upgrader.upgrade(this.version, candidate)
    if (r.upgraded) this.version = r.toVersion
    return { id: this.id, ...r, timestamp: Date.now() }
  }
  async rollback(): Promise<void> {
    const prev = this.upgrader.rollback()
    if (prev) this.version = prev
  }
}
