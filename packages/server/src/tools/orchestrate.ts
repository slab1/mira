/**
 * Tool: orchestrate — Kilo K2 Orchestrator Mode v2 (H2-3)
 * Parent analyzes goal → spawns sub-agents as DAG waves in parallel.
 *
 * Spec (KILO_COVERAGE P1-1): { goal: string, tasks: [{id, prompt, agent?, dependsOn?}] }
 * v2 adds (H2-3):
 *   E1 — inferDAG planner: { inferDAG: true, context? } asks the cheap model
 *        (tools/orchestrate-planner.ts planDAG) for a bounded DAG, validated
 *        before execution. Fail-closed on planner errors.
 *   E2 — wave-context + jobs persistence: one jobs row per task (same pattern
 *        as task.ts), job.created/updated/cancelled Bus events per node, and
 *        upstream summaries forwarded along contextFrom (⊆ dependsOn) edges.
 *        Full texts stay in job rows; the parent sees 600-char previews.
 *   E3 — skill-synthesis hook: on wave failure, ImprovementEngine.synthesize()
 *        runs (hook only), the candidate is persisted to the findings table
 *        (source:tool), and a message.updated { waveFailed, skillCandidate }
 *        event is published on the Bus.
 *
 * Guards: tasks ≤12, budgetSteps ≤25 (cost blowup); unknown agent/dep →
 * reject; cycle → reject once then fail-closed; dense graph (>50% edges) →
 * single wave (tightly-coupled → single agent); failed nodes retry once,
 * then downstream dependents are skipped (targeted recovery).
 */
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import type { ToolDef } from './registry.js'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import { isKnownAgent } from '../agents/templates.js'
import { jobs, findings, fileSnapshots } from '../storage/schema.js'
import {
  buildHandoffEnvelope,
  formatHandoffContext,
  type OrchestrateHandoffEnvelope,
} from './orchestrate-handoff.js'
import { mergeResults, type NodeResult } from './orchestrate-merge.js'
import type { JsonValue } from '../types/index.js'
import { mergeStrategySchema, type MergeStrategy } from './orchestrate-planner.js'
import { cancelJob as cancelTaskJob, getJob as getTaskJob, jobAborts, settleJob } from './task.js'
import type { Job } from './task.js'
import {
  MissionBudget,
  getAmbientMission,
  withAmbientMission,
} from '../orchestration/mission-budget.js'
import { resolveRolePolicyForAgent, type WorkspaceContext } from '../workspace/context.js'
import { recordIsolationAudit } from '../workspace/isolation-audit.js'
import { assertDelegationIsolation } from '../workspace/delegation-guard.js'
import { WorkspaceAuthorizationError, WorkspaceLifecycleError } from '../workspace/permissions.js'
import { isMiraCoreRepository } from '../workspace/project-identity.js'
import {
  buildAgentProjectContext,
  getEffectiveIsolatedCwd,
  resolveProjectSelection,
} from '../workspace/project-context.js'
import { existsSync } from 'node:fs'

// Re-export the job board from task.ts so callers have one surface for
// polling/cancelling orchestrate-spawned jobs. Orchestrate rows live in the
// same `jobs` table, so getJob/listJobs cover them with no extra wiring.
export { getJob, listJobs, cancelJob } from './task.js'

export const orchestrateTaskSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9_-]+$/i, 'task id must be alphanumeric/_/-')
    .describe('Unique task id, used in dependsOn'),
  prompt: z.string().min(1).max(10000).describe('Full instructions for this subagent'),
  agent: z
    .string()
    .min(1)
    .max(40)
    .optional()
    .describe('Agent to use (code/ask/plan/debug/general, etc.)'),
  dependsOn: z
    .array(z.string().min(1).max(40))
    .optional()
    .describe('IDs that must complete before this task'),
  contextFrom: z
    .array(z.string().min(1).max(40))
    .optional()
    .describe("Subset of dependsOn whose summaries are forwarded into this task's prompt"),
  budgetSteps: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(10)
    .describe('Step budget for this node (1-25, default 10)'),
  title: z.string().max(200).optional().describe('Short title for job board'),
  projectId: z.string().optional().describe('Explicit target project ID for this subtask'),
  projectName: z
    .string()
    .optional()
    .describe('Explicit target project name for this subtask (e.g. "Reservatoo")'),
  targetFolder: z
    .string()
    .optional()
    .describe('Relative folder within the target project repository for this subtask'),
})
export type OrchestrateTask = z.infer<typeof orchestrateTaskSchema>

export const orchestrateSchema = z.object({
  goal: z
    .string()
    .min(1)
    .max(5000)
    .describe('Overall goal — parent analysis of why these subtasks exist'),
  tasks: z
    .array(orchestrateTaskSchema)
    .min(1)
    .max(12)
    .describe('Subtasks to orchestrate (max 12, kept bounded)')
    .optional(),
  inferDAG: z
    .boolean()
    .optional()
    .describe('Ask the cheap planner model to infer the task DAG from goal+context (E1)'),
  context: z.string().max(5000).optional().describe('Extra context for the inferDAG planner'),
  mergeStrategy: mergeStrategySchema
    .default('lead-synthesis')
    .describe('How to combine node summaries'),
  background: z
    .boolean()
    .optional()
    .describe('Return immediately with jobIDs; wave results arrive via Bus job.updated events'),
  projectId: z
    .string()
    .optional()
    .describe('Default target project ID for subtasks in this orchestration'),
  projectName: z
    .string()
    .optional()
    .describe('Default target project name for subtasks in this orchestration'),
  targetFolder: z
    .string()
    .optional()
    .describe('Default relative folder within target project repository'),
})
export type OrchestrateArgs = z.infer<typeof orchestrateSchema>

/** Max parallel subagents per wave (doom-loop / cost guard; default wave runs Promise.all capped here). */
export const ORCHESTRATE_CONCURRENCY_CAP = 8

/** Backwards-compatible alias; all job types share one cancellation registry. */
export const orchestrateJobAborts = jobAborts

type MaybeDB = MiraDB | null | undefined

/**
 * Compatibility wrapper for callers of the former orchestrate-only API.
 * The shared task cancellation function owns transition, abort, and event
 * semantics for both task and orchestrate jobs.
 */
export async function cancelOrchestrateJob(
  db: MaybeDB,
  jobID: string,
  opts?: { bus?: Bus; sessionID?: string },
): Promise<Job | undefined> {
  return cancelTaskJob(db, jobID, opts)
}

/**
 * Cancel all running orchestrate jobs owned by a parent session (used on
 * session deletion/abort so background DAG waves do not outlive their parent).
 */
export async function cancelOrchestrateJobsForParent(
  db: MaybeDB,
  parentSessionID: string,
  bus?: Bus,
): Promise<number> {
  if (!db) return 0
  const rows = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.parentSessionID, parentSessionID), eq(jobs.status, 'running')))
  let count = 0
  for (const row of rows) {
    if (orchestrateJobAborts.has(row.id)) {
      orchestrateJobAborts.get(row.id)?.abort()
      orchestrateJobAborts.delete(row.id)
    }
    count++
  }
  if (rows.length > 0) {
    await db
      .update(jobs)
      .set({ status: 'cancelled', updatedAt: Date.now() })
      .where(and(eq(jobs.parentSessionID, parentSessionID), eq(jobs.status, 'running')))
    if (bus) {
      const ts = Date.now()
      for (const row of rows) {
        bus.publish({
          type: 'job.cancelled',
          sessionID: parentSessionID,
          payload: { jobID: row.id, taskID: row.id, status: 'cancelled' } as JsonValue,
          timestamp: ts,
        })
      }
    }
  }
  return count
}

export function topologicalWaves(tasks: OrchestrateTask[]): {
  waves: OrchestrateTask[][]
  error?: string
} {
  const byId = new Map(tasks.map((t) => [t.id, t] as const))
  // validate dependsOn + contextFrom ⊆ dependsOn
  for (const t of tasks) {
    for (const dep of t.dependsOn ?? []) {
      if (!byId.has(dep)) return { waves: [], error: `task "${t.id}" dependsOn unknown "${dep}"` }
      if (dep === t.id) return { waves: [], error: `task "${t.id}" self-dependency` }
    }
    for (const src of t.contextFrom ?? []) {
      if (!(t.dependsOn ?? []).includes(src)) {
        return {
          waves: [],
          error: `task "${t.id}" contextFrom "${src}" must be a subset of dependsOn`,
        }
      }
    }
  }
  // Kahn's with waves
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const t of tasks) {
    inDegree.set(t.id, t.dependsOn?.length ?? 0)
    adj.set(t.id, [])
  }
  for (const t of tasks) {
    for (const dep of t.dependsOn ?? []) {
      adj.get(dep)?.push(t.id)
    }
  }
  const waves: OrchestrateTask[][] = []
  const remaining = new Set(tasks.map((t) => t.id))
  let waveQueue = tasks.filter((t) => (t.dependsOn?.length ?? 0) === 0).map((t) => t.id)
  if (waveQueue.length === 0 && tasks.length > 0) {
    return { waves: [], error: 'cycle detected: no root task (all have dependencies)' }
  }
  const visited = new Set<string>()
  while (waveQueue.length > 0) {
    const waveIds = [...waveQueue]
    waveQueue = []
    waves.push(waveIds.map((id) => byId.get(id) as OrchestrateTask))
    for (const id of waveIds) {
      visited.add(id)
      remaining.delete(id)
      for (const nxt of adj.get(id) ?? []) {
        const deg = (inDegree.get(nxt) ?? 0) - 1
        inDegree.set(nxt, deg)
        if (deg === 0) waveQueue.push(nxt)
      }
    }
    // detect stuck (cycle) after each wave
    if (waveQueue.length === 0 && remaining.size > 0) {
      // collect remaining with inDegree>0 => cycle
      const stuck = [...remaining].join(', ')
      return { waves: [], error: `cycle detected among: ${stuck}` }
    }
  }
  return { waves }
}

/** Run mapper with at most `limit` in flight (wave-level concurrency cap). */
async function runWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i] as T)
    }
  })
  await Promise.all(workers)
  return out
}

export type { OrchestrateHandoffEnvelope, NodeResult }

/** Full skill-synthesis lane result (hook only — never auto-applies). */
export interface SkillLaneResult {
  skillCandidate: string | null
  skillName: string
  scaffold: string
  miraPatch: JsonValue
  evalGate: { required: boolean; status: string; command: string; detail?: string }
}

/**
 * E3 lane (hook only, fail-closed): on wave failure, run the improvement
 * engine's synthesize(), draft an UNVERIFIED skill scaffold
 * (draftSkillScaffold), stage a mira.json patch object (NEVER auto-applied),
 * run the shadow-eval gate hook (verify() — fail-closed), persist the draft
 * to the findings table (source:tool), and publish message.updated
 * { waveFailed, skillCandidate, skillName, scaffold, miraPatch, evalGate }.
 * Never throws the tool; never writes files or config.
 */
async function skillSynthesisHook(opts: {
  db: MaybeDB
  bus: import('../bus/index.js').Bus | undefined
  sessionID: string
  goal: string
  failed: NodeResult[]
}): Promise<SkillLaneResult> {
  const { db, bus, sessionID, goal, failed } = opts
  const summary = failed
    .map((f) => `${f.id}: ${(f.error ?? 'unknown error').slice(0, 200)}`)
    .join('; ')
  let skillCandidate: string | null = null
  try {
    const { ImprovementEngine } = await import('../learning/improvement.js')
    const engine = new ImprovementEngine({ bus, db: db ?? undefined })
    const improvements = engine.synthesize(
      [
        {
          id: `orch_wave_${Date.now().toString(36)}`,
          source: 'orchestrate',
          sourceTitle: 'orchestrate wave failure',
          category: 'tool',
          summary: `orchestrate wave failed for goal "${goal.slice(0, 120)}"`,
          pattern: `Failing nodes — ${summary}`.slice(0, 500),
          relevance: 0.8,
          tags: ['orchestrate', 'wave-failure'],
          rawExcerpt: summary.slice(0, 500),
          createdAt: Date.now(),
        },
      ],
      null,
    )
    skillCandidate =
      improvements[0]?.proposedChange.slice(0, 500) ??
      `orchestrate wave failure: ${summary}`.slice(0, 500)
  } catch {
    skillCandidate =
      failed
        .map((f) => `${f.id}: ${(f.error ?? 'unknown').slice(0, 160)}`)
        .join('; ')
        .slice(0, 500) || 'orchestrate wave failure'
  }
  // Draft UNVERIFIED scaffold + staged mira.json patch (never auto-applied).
  let lane: SkillLaneResult
  try {
    const { draftSkillScaffold, ImprovementEngine } = await import('../learning/improvement.js')
    const draft = draftSkillScaffold(summary || 'orchestrate wave failure', goal)
    // Shadow-eval gate hook (fail-closed): verify a skill-kind improvement.
    // targetFile is null for skills → verify() returns verified:false, which
    // keeps the gate pending/rejected (never promotes without human review).
    let gateStatus: SkillLaneResult['evalGate'] = {
      ...draft.evalGate,
      status: 'pending-shadow-eval',
    }
    try {
      const engine = new ImprovementEngine({ bus, db: db ?? undefined })
      const vr = await engine.verify({
        id: `skill_orch_${Date.now().toString(36)}`,
        targetFile: null,
        reason: `orchestrate wave failure → skill draft ${draft.name}`,
        proposedChange: draft.scaffold.slice(0, 500),
        kind: 'skill',
        source: 'online',
        verification: 'shadow eval gate (MIRA_EVAL_GATE=1)',
        createdAt: Date.now(),
      })
      gateStatus = {
        required: true,
        status: vr.verified ? 'verified' : 'pending-shadow-eval',
        command: draft.evalGate.command,
        detail: vr.reason.slice(0, 300),
      }
    } catch (e) {
      gateStatus = {
        required: true,
        status: 'pending-shadow-eval',
        command: draft.evalGate.command,
        detail: `gate error (fail-closed): ${String(e).slice(0, 200)}`,
      }
    }
    lane = {
      skillCandidate,
      skillName: draft.name,
      scaffold: draft.scaffold,
      miraPatch: draft.miraPatch,
      evalGate: gateStatus,
    }
  } catch {
    lane = {
      skillCandidate,
      skillName: 'orchestrate-recovery',
      scaffold: `UNVERIFIED-DO-NOT-USE: ${skillCandidate ?? summary}`.slice(0, 1000),
      miraPatch: { skills: {}, _note: 'STAGED ONLY — never auto-applied.' } as JsonValue,
      evalGate: {
        required: true,
        status: 'pending-shadow-eval',
        command: 'bun test + eval gate (MIRA_EVAL_GATE=1)',
        detail: 'draft fallback (fail-closed)',
      },
    }
  }
  // Persist draft via findings table (source:tool) — never throws the tool.
  try {
    if (db) {
      const now = Date.now()
      await db.insert(findings).values({
        id: crypto.randomUUID(),
        sessionID,
        source: 'tool',
        severity: 'minor',
        title: `orchestrate wave failure → skill candidate (${goal.slice(0, 80)})`,
        evidence:
          `UNVERIFIED-DO-NOT-USE [${lane.skillName}]\n${lane.skillCandidate ?? ''}\n--- scaffold ---\n${lane.scaffold.slice(0, 1500)}\n--- miraPatch (STAGED ONLY, never applied) ---\n${JSON.stringify(lane.miraPatch).slice(0, 800)}\n--- evalGate ---\n${lane.evalGate.status}: ${lane.evalGate.detail ?? lane.evalGate.command}`.slice(
            0,
            4000,
          ),
        status: 'open',
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
      })
    }
  } catch {}
  try {
    bus?.publish({
      type: 'message.updated',
      sessionID,
      payload: {
        waveFailed: failed.map((f) => f.id),
        skillCandidate: lane.skillCandidate,
        skillName: lane.skillName,
        scaffold: lane.scaffold.slice(0, 2000),
        miraPatch: lane.miraPatch,
        evalGate: lane.evalGate,
        note: 'Human Review Required — candidate is UNVERIFIED-DO-NOT-USE until shadow eval + promotion. Staged patch NEVER auto-applied.',
      } as JsonValue,
      timestamp: Date.now(),
    })
  } catch {}
  return lane
}

export const orchestrateTool = {
  name: 'orchestrate',
  description:
    'Orchestrator Mode (Kilo K2) v2: run multiple subagents as a DAG in parallel waves. Provide goal + tasks [{id, prompt, agent?, dependsOn?, contextFrom?, budgetSteps?, title?}] or {inferDAG: true, context?} to plan the DAG with the cheap model. Each wave runs in parallel (cap 8), forwarding upstream summaries along contextFrom edges. Falls back to sequential for dense/cyclic graphs.',
  category: 'execution',
  metadata: {
    riskLevel: 'medium',
    sideEffect: 'write',
    isReadOnly: false,
    isIdempotent: false,
    timeoutMs: 1_800_000,
  },
  schema: orchestrateSchema,
  async execute(
    {
      goal,
      tasks: rawTasks,
      inferDAG,
      context,
      mergeStrategy,
      background,
      projectId,
      projectName,
      targetFolder,
    }: OrchestrateArgs,
    ctx: import('./registry.js').ToolContext,
  ): Promise<JsonValue> {
    const bus = ctx.bus
    const db = (ctx as { db?: MaybeDB }).db ?? null
    const runner = ctx.subagentRunner
    if (!runner) return { error: 'No subagentRunner wired — server misconfigured' } as JsonValue

    // ── Mission Budget (§8): get or create ambient budget for this mission tree ──
    const ambient = getAmbientMission()
    let mission: MissionBudget
    if (ambient) {
      mission = ambient
    } else {
      // Root orchestrate call: create mission budget with defaults
      mission = new MissionBudget({
        missionID: `mission_${ctx.sessionID.slice(0, 8)}_${Date.now().toString(36)}`,
        caps: {
          maxAgents: 48,
          maxDepth: 4,
          maxRetries: 12,
          maxWallClockMs: 30 * 60_000,
          maxCostUSD: 5,
          maxToolCalls: 500,
        },
        onCharge: (usage) => {
          bus?.publish({
            type: 'cost.warning',
            sessionID: ctx.sessionID,
            payload: { missionID: mission.missionID, usage } as unknown as JsonValue,
            timestamp: Date.now(),
          })
        },
      })
    }

    // Wrap entire execution in ambient mission so nested orchestrate calls inherit it
    return withAmbientMission(mission, async () => {
      // ── E1: inferDAG planner (H3-B: replan-once, then fail-closed) ────
      let tasks: OrchestrateTask[] | undefined = rawTasks
      if ((!tasks || tasks.length === 0) && inferDAG) {
        const gateway =
          (ctx as { gateway?: Pick<import('../gateway/index.js').Gateway, 'complete'> }).gateway ??
          null
        const { planDAG, isReplanable, formatIssues } = await import('./orchestrate-planner.js')
        let planned = await planDAG(goal, context, gateway)
        if ('error' in planned && isReplanable(planned.issues)) {
          // Exactly one replan: feed the structured validation error back so
          // the planner can fix its own JSON slip (doom-loop guard: no more).
          const feedback = formatIssues(planned.issues)
          planned = await planDAG(goal, context, gateway, undefined, feedback)
        }
        if ('error' in planned) {
          // Fail-closed: planner errors never silently run a guessed plan.
          // The error names the rule + task id so the caller can fix it.
          const ruleHint =
            'issues' in planned && planned.issues.length > 0
              ? ` (${formatIssues(planned.issues).slice(0, 300)})`
              : ''
          return {
            goal,
            error: `${planned.error}${ruleHint}`,
            hint: 'planner failed (fail-closed, replan exhausted) — pass tasks explicitly or fix the named rule/task and retry',
          } as JsonValue
        }
        tasks = planned.plan.tasks.map((t) => ({ ...t }))
        mergeStrategy = planned.plan.mergeStrategy
      }
      if (!tasks || tasks.length === 0) {
        return {
          goal,
          error: 'no tasks: pass tasks[] or set inferDAG:true with a wired gateway',
          hint: 'provide 1-12 tasks with [{id, prompt, agent?, dependsOn?}]',
        } as JsonValue
      }

      // Normalize agent mapping (same as task tool: explore/research → researcher)
      const normalizeAgent = (a?: string): string | undefined => {
        if (!a) return undefined
        if (a === 'explore' || a === 'research') return 'researcher'
        return isKnownAgent(a) ? a : undefined
      }

      // Reject unknown agents up front (fail-closed, one clear error)
      for (const t of tasks) {
        if (t.agent && t.agent !== 'explore' && t.agent !== 'research' && !isKnownAgent(t.agent)) {
          return {
            goal,
            error: `task "${t.id}" requests unknown agent "${t.agent}"`,
            hint: 'use an agent from the catalog (code/ask/plan/debug/general/…) or omit agent',
          } as JsonValue
        }
      }

      // Density heuristic: if >50% of possible edges present, run sequential for cleaner results (Kilo docs: tightly-coupled → single agent)
      const edgeCount = tasks.reduce((n, t) => n + (t.dependsOn?.length ?? 0), 0)
      const maxEdges = (tasks.length * (tasks.length - 1)) / 2
      const isDense = maxEdges > 0 && edgeCount / maxEdges > 0.5

      // Cycle check FIRST (fail-closed): a cyclic DAG is rejected even when dense.
      const topo = topologicalWaves(tasks)
      if (topo.error) {
        // Fail-closed on cycle: reject once, do NOT silently run sequentially.
        return {
          goal,
          error: topo.error,
          tasks: tasks.map((t) => t.id),
          hint: 'fix dependsOn or split into fewer interdependent tasks; running sequentially would be cleaner for tightly-coupled edits',
        } as JsonValue
      }
      // Density is diagnostic only: flattening a dense DAG violates dependsOn.
      const waves: OrchestrateTask[][] = topo.waves

      bus?.publish({
        type: 'message.created',
        sessionID: ctx.sessionID,
        payload: { orchestrate: goal, waves: waves.length, tasks: tasks.length } as JsonValue,
        timestamp: Date.now(),
      })

      // ── E2a: workspace + jobs persistence — one isolated workspace & row per task ──
      const jobIDs = new Map<string, string>()
      const taskWorkspaces = new Map<string, WorkspaceContext>()
      const taskSubpaths = new Map<string, string | undefined>()
      const parentWs = ctx.workspaceContext
      const baseRepo = parentWs?.repositoryPath ?? ctx.cwd
      const now = Date.now()
      // Validate isolation for every task up front so a refusal cannot leave a half-started mission.
      for (const t of tasks) {
        assertDelegationIsolation({
          hasWorkspaceManager: Boolean(ctx.workspaceManager),
          agent: normalizeAgent(t.agent) ?? t.agent,
          explicitTarget: Boolean(
            t.projectId?.trim() ||
            t.projectName?.trim() ||
            projectId?.trim() ||
            projectName?.trim(),
          ),
          label: `orchestrate task "${t.id}"`,
        })
      }
      for (const t of tasks) {
        const jobID = crypto.randomUUID()
        jobIDs.set(t.id, jobID)
        const normalizedAgent = normalizeAgent(t.agent) ?? t.agent
        let nodeWs: WorkspaceContext | undefined
        if (ctx.workspaceManager) {
          try {
            const { clampChildAutonomy, defaultAutonomyForPolicy } =
              await import('../workspace/agent-capabilities.js')
            const effectiveOwnerId = ctx.ownerId ?? parentWs?.ownerId ?? ctx.actor?.ownerId ?? null
            const effectiveOrgId = ctx.orgId ?? parentWs?.orgId ?? ctx.actor?.orgId ?? null
            const actorOwnerId = ctx.actor?.ownerId ?? ctx.ownerId ?? parentWs?.ownerId ?? null
            const actorOrgId = ctx.actor?.orgId ?? ctx.orgId ?? parentWs?.orgId ?? null
            const actor =
              ctx.actor ??
              (actorOwnerId
                ? { ownerId: actorOwnerId, orgId: actorOrgId, ownershipEnabled: true }
                : undefined)
            const requestedProjectId = t.projectId?.trim() || projectId?.trim() || undefined
            const requestedProjectName = t.projectName?.trim() || projectName?.trim() || undefined
            const effectiveProjectId =
              requestedProjectId ??
              (!requestedProjectName ? parentWs?.projectId || ctx.projectId : undefined)
            const hasExplicitTarget = Boolean(
              t.projectId || t.projectName || projectId || projectName,
            )
            const requestedFolder =
              t.targetFolder ??
              targetFolder ??
              (typeof parentWs?.metadata?.selectedSubpath === 'string' && !hasExplicitTarget
                ? parentWs.metadata.selectedSubpath
                : undefined)

            const resolved =
              effectiveProjectId || requestedProjectName
                ? resolveProjectSelection(ctx.workspaceManager, {
                    projectId: effectiveProjectId,
                    projectName: requestedProjectName,
                    targetFolder: requestedFolder,
                    allowMiraCore: Boolean(parentWs?.isMiraCoreDev),
                    actor,
                  })
                : baseRepo
                  ? resolveProjectSelection(ctx.workspaceManager, {
                      cwd: baseRepo,
                      targetFolder: requestedFolder,
                      actor,
                    })
                  : (() => {
                      throw new WorkspaceLifecycleError(
                        `Cannot orchestrate task "${t.id}": no projectId, projectName, or base repository path`,
                        400,
                      )
                    })()

            const isCrossProject = Boolean(
              parentWs?.projectId && resolved.project.id !== parentWs.projectId,
            )
            if (isCrossProject && isMiraCoreRepository(resolved.repositoryRoot)) {
              throw new WorkspaceAuthorizationError(
                `Cannot orchestrate cross-project task "${t.id}" into Mira Core repository without L5 maintainer authorization`,
              )
            }

            if (!existsSync(resolved.repositoryRoot)) {
              throw new WorkspaceLifecycleError(
                `Repository path not found for task "${t.id}": ${resolved.repositoryRoot}`,
                404,
              )
            }

            const parentLevel = parentWs
              ? (parentWs.autonomyLevel ??
                defaultAutonomyForPolicy(parentWs.rolePolicy, Boolean(parentWs.isMiraCoreDev)))
              : 'L2'
            const childLevel = clampChildAutonomy(parentLevel, normalizedAgent, {
              allowL5: !isCrossProject && Boolean(parentWs?.isMiraCoreDev),
            })
            const rawChildPolicy = resolveRolePolicyForAgent(normalizedAgent)
            const clampedPolicy =
              childLevel === 'L0'
                ? rawChildPolicy === 'review-snapshot'
                  ? 'review-snapshot'
                  : 'readonly'
                : rawChildPolicy

            nodeWs = ctx.workspaceManager.createWorkspace({
              projectId: resolved.project.id,
              projectName: resolved.project.name,
              repositoryPath: resolved.repositoryRoot,
              parentWorkspaceId: isCrossProject ? null : (parentWs?.workspaceId ?? null),
              parentSessionId: ctx.sessionID,
              agentId: normalizedAgent,
              missionId: mission.missionID,
              rolePolicy: clampedPolicy,
              autonomyLevel: childLevel,
              ownerId: effectiveOwnerId,
              orgId: effectiveOrgId,
              metadata: {
                selectedWorkingDirectory: resolved.selectedWorkingDirectory,
                ...(resolved.selectedSubpath ? { selectedSubpath: resolved.selectedSubpath } : {}),
              },
            })
            taskWorkspaces.set(t.id, nodeWs)
            taskSubpaths.set(t.id, resolved.selectedSubpath)
          } catch (err) {
            recordIsolationAudit({
              category: 'delegation',
              action: 'orchestrate_workspace_allocation_failed',
              allowed: false,
              sessionId: ctx.sessionID,
              projectId: t.projectId ?? projectId ?? parentWs?.projectId ?? ctx.projectId ?? null,
              agentId: normalizedAgent,
              reason: err instanceof Error ? err.message : String(err),
              metadata: { taskId: t.id },
            })
            throw err
          }
        }
        if (db) {
          try {
            await db.insert(jobs).values({
              id: jobID,
              parentSessionID: ctx.sessionID,
              workspaceId: nodeWs?.workspaceId ?? null,
              agent: normalizeAgent(t.agent),
              prompt: `[${goal} :: ${t.id}] ${t.prompt}`,
              status: 'running',
              createdAt: now,
              updatedAt: now,
            })
          } catch {}
        }
        bus?.publish({
          type: 'job.created',
          sessionID: ctx.sessionID,
          payload: {
            jobID,
            taskID: t.id,
            agent: normalizeAgent(t.agent),
            title: t.title ?? t.id,
            workspaceId: nodeWs?.workspaceId ?? null,
          } as JsonValue,
          timestamp: Date.now(),
        })
      }

      // ── E2b: wave execution with context forwarding + targeted recovery ──
      // Shared by foreground (await) and background (fire-and-forget via
      // setImmediate, mirroring tools/task.ts + orchestrateJobAborts pattern).
      const strategy: MergeStrategy = mergeStrategy ?? 'lead-synthesis'
      const sessionID = ctx.sessionID
      const runWaves = async (): Promise<NodeResult[]> => {
        const results: NodeResult[] = []
        const priorResults = new Map<string, string>() // id → full text (summaries forwarded, full kept in job rows)
        const priorHandoffs = new Map<string, OrchestrateHandoffEnvelope>()
        const failedIDs = new Set<string>()
        const skipTask = async (t: OrchestrateTask, error: string): Promise<void> => {
          const jobID = jobIDs.get(t.id)
          const updated = jobID
            ? await settleJob(
                db,
                jobID,
                { status: 'skipped', error },
                { bus, sessionID, taskID: t.id },
              )
            : undefined
          const current = updated ?? (db && jobID ? await getTaskJob(db, jobID) : undefined)
          const status: NodeResult['status'] =
            current && current.status !== 'running' ? current.status : 'skipped'
          const result: NodeResult = {
            id: t.id,
            agent: normalizeAgent(t.agent),
            jobID,
            status,
            sessionID: current?.childSessionID ?? undefined,
            text: current?.result ?? undefined,
            error: current?.error ?? error,
          }
          results.push(result)
          if (status !== 'completed') failedIDs.add(t.id)
          if (updated || !db) {
            bus?.publish({
              type: status === 'cancelled' ? 'job.cancelled' : 'job.updated',
              sessionID,
              payload: { jobID, taskID: t.id, status, error: result.error },
              timestamp: Date.now(),
            })
          }
        }
        for (let wi = 0; wi < waves.length; wi++) {
          const wave = waves[wi] as OrchestrateTask[]
          // Skip nodes whose dependencies failed (targeted recovery: don't run doomed work)
          const runnable = wave.filter((t) => !(t.dependsOn ?? []).some((d) => failedIDs.has(d)))
          const skipped = wave.filter((t) => (t.dependsOn ?? []).some((d) => failedIDs.has(d)))
          for (const t of skipped) {
            await skipTask(
              t,
              `skipped: upstream failed (${(t.dependsOn ?? []).filter((d) => failedIDs.has(d)).join(', ')})`,
            )
          }
          bus?.publish({
            type: 'message.updated',
            sessionID,
            payload: {
              wave: wi + 1,
              waveSize: wave.length,
              runnable: runnable.length,
              skipped: skipped.length,
              ids: wave.map((t) => t.id),
            } as JsonValue,
            timestamp: Date.now(),
          })

          if (runnable.length === 0) continue

          // Mission budget: admit agents for this wave (root depth + wave index + 1)
          const waveDepth = (mission.depth ?? 1) + wi + 1
          const admission = mission.admit(runnable.length, waveDepth)
          if (!admission.allowed) {
            // Budget denied: settle this and every not-yet-visited node so none
            // of the rows created up front remain stranded in `running`.
            const error = `mission budget exhausted: ${admission.detail}`
            for (const t of [...runnable, ...waves.slice(wi + 1).flat()]) {
              await skipTask(t, error)
            }
            bus?.publish({
              type: 'cost.warning',
              sessionID,
              payload: {
                missionID: mission.missionID,
                reason: admission.reason,
                detail: admission.detail,
              } as unknown as JsonValue,
              timestamp: Date.now(),
            })
            break
          }

          // Run wave in parallel (capped)
          const waveResults = await runWithLimit(
            runnable,
            ORCHESTRATE_CONCURRENCY_CAP,
            async (t): Promise<NodeResult> => {
              const agent = normalizeAgent(t.agent)
              const title = t.title ?? `${t.id}: ${t.prompt.slice(0, 40)}`
              const jobID = jobIDs.get(t.id)
              // Forward structured upstream handoff envelopes along contextFrom (⊆ dependsOn), else dependsOn edges.
              const depContext = formatHandoffContext(
                t.contextFrom ?? t.dependsOn ?? [],
                priorResults,
                priorHandoffs,
              )
              const fullPrompt = depContext
                ? `[${goal} :: ${t.id}] ${t.prompt}\n\nUpstream handoffs (structured):\n${depContext}`
                : `[${goal} :: ${t.id}] ${t.prompt}`
              const ac = new AbortController()
              if (jobID) orchestrateJobAborts.set(jobID, ac)
              const onParentAbort = () => ac.abort()
              if (!background && ctx.signal) {
                if (ctx.signal.aborted) ac.abort()
                else ctx.signal.addEventListener('abort', onParentAbort, { once: true })
              }
              let createdChildSessionID: string | undefined
              const nodeWs = taskWorkspaces.get(t.id)
              const onSessionCreated = async (childID: string) => {
                createdChildSessionID = childID
                if (nodeWs && ctx.workspaceManager) {
                  try {
                    ctx.workspaceManager.bindSession(nodeWs.workspaceId, childID)
                  } catch {}
                }
                if (db && jobID) {
                  try {
                    await db
                      .update(jobs)
                      .set({ childSessionID: childID, updatedAt: Date.now() })
                      .where(and(eq(jobs.id, jobID), eq(jobs.status, 'running')))
                  } catch {}
                }
                if (jobID) {
                  bus?.publish({
                    type: 'job.updated',
                    sessionID,
                    payload: {
                      jobID,
                      taskID: t.id,
                      status: 'running',
                      childSessionID: childID,
                      workspaceId: nodeWs?.workspaceId ?? null,
                    } as JsonValue,
                    timestamp: Date.now(),
                  })
                }
              }
              const chargedByChildSession = new Map<string, number>()
              const chargedToolCallsByChildSession = new Map<string, number>()
              const readChildSessionCost = async (childID: string): Promise<number> => {
                if (!db || !childID) return 0
                try {
                  const sqlite = (
                    db as unknown as {
                      sqlite?: {
                        prepare: (sql: string) => { get: (id: string) => { cost_usd?: number | null } | null }
                      }
                    }
                  ).sqlite
                  if (sqlite) {
                    const row = sqlite
                      .prepare('SELECT COALESCE(cost_usd, 0) AS cost_usd FROM sessions WHERE id = ?')
                      .get(childID)
                    const v = Number(row?.cost_usd ?? 0)
                    return Number.isFinite(v) && v > 0 ? v : 0
                  }
                } catch {}
                return 0
              }
              const readChildSessionToolCalls = async (childID: string): Promise<number> => {
                if (!db || !childID) return 0
                try {
                  const sqlite = (
                    db as unknown as {
                      sqlite?: {
                        prepare: (sql: string) => { get: (id: string) => { cnt?: number | null } | null }
                      }
                    }
                  ).sqlite
                  if (sqlite) {
                    const row = sqlite
                      .prepare(
                        "SELECT COUNT(*) AS cnt FROM parts WHERE session_id = ? AND type = 'tool-call'",
                      )
                      .get(childID)
                    const v = Number(row?.cnt ?? 0)
                    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
                  }
                } catch {}
                return 0
              }
              const reconcileChildSpend = async (
                childID: string | undefined,
                reportedCostUsd?: number,
              ): Promise<void> => {
                if (!childID) return
                const dbCost = await readChildSessionCost(childID)
                const reported =
                  typeof reportedCostUsd === 'number' &&
                  Number.isFinite(reportedCostUsd) &&
                  reportedCostUsd > 0
                    ? reportedCostUsd
                    : 0
                const measured = Math.max(dbCost, reported)
                const prev = chargedByChildSession.get(childID) ?? 0
                if (measured > prev) {
                  chargedByChildSession.set(childID, measured)
                  mission.chargeSpend(measured - prev)
                }
              }
              const reconcileChildToolCalls = async (
                childID: string | undefined,
                reportedToolCalls?: number,
              ): Promise<void> => {
                if (!childID) return
                const dbCount = await readChildSessionToolCalls(childID)
                const reported =
                  typeof reportedToolCalls === 'number' &&
                  Number.isFinite(reportedToolCalls) &&
                  reportedToolCalls > 0
                    ? Math.floor(reportedToolCalls)
                    : 0
                const measured = Math.max(dbCount, reported)
                const prev = chargedToolCallsByChildSession.get(childID) ?? 0
                if (measured > prev) {
                  chargedToolCallsByChildSession.set(childID, measured)
                  mission.chargeToolCalls(measured - prev)
                }
              }
              const attempt = async (): Promise<NodeResult> => {
                try {
                  const nodeSubpath = taskSubpaths.get(t.id)
                  const nodeProjectCtx = nodeWs
                    ? buildAgentProjectContext(nodeWs, {
                        project: ctx.workspaceManager?.getProject(nodeWs.projectId),
                        selectedSubpath: nodeSubpath,
                      })
                    : undefined
                  const nodeCwd = nodeProjectCtx
                    ? getEffectiveIsolatedCwd(nodeProjectCtx)
                    : (nodeWs?.workingDirectory ?? ctx.cwd)
                  const runnerResult = await runner({
                    prompt: fullPrompt,
                    parentID: sessionID,
                    agent,
                    title,
                    cwd: nodeCwd,
                    projectId: nodeWs?.projectId ?? t.projectId ?? projectId ?? ctx.projectId,
                    projectName: nodeWs?.projectName ?? t.projectName ?? projectName,
                    targetFolder: nodeSubpath ?? t.targetFolder ?? targetFolder,
                    workspaceId: nodeWs?.workspaceId,
                    signal: ac.signal,
                    onSessionCreated,
                  })
                  const { sessionID: childID, text, costUsd, toolCalls } = runnerResult
                  await reconcileChildSpend(childID, costUsd)
                  await reconcileChildToolCalls(childID, toolCalls)
                  return {
                    id: t.id,
                    agent,
                    jobID,
                    status: ac.signal.aborted ? 'cancelled' : 'completed',
                    sessionID: childID,
                    text,
                  }
                } catch (e) {
                  await reconcileChildSpend(createdChildSessionID)
                  await reconcileChildToolCalls(createdChildSessionID)
                  return {
                    id: t.id,
                    agent,
                    jobID,
                    status: ac.signal.aborted ? 'cancelled' : 'failed',
                    ...(createdChildSessionID ? { sessionID: createdChildSessionID } : {}),
                    error: String(e),
                  }
                }
              }
              let res: NodeResult
              let workspaceSettlementSource: NodeResult | undefined
              const coordTaskId = jobID ?? `${mission.missionID}:${t.id}`
              const coordOwner = `${sessionID}:${t.id}`
              let coordClaimToken: number | undefined
              if (ctx.coordination) {
                try {
                  const depIds = (t.dependsOn ?? [])
                    .map((d) => jobIDs.get(d))
                    .filter((v): v is string => Boolean(v))
                  const claim = ctx.coordination.claimTask({
                    taskId: coordTaskId,
                    owner: coordOwner,
                    deps: depIds,
                  })
                  if (claim.ok) coordClaimToken = claim.claim?.fencingToken
                } catch {}
              }
              try {
                res = await attempt()
                workspaceSettlementSource = res
                if (res.status === 'failed' && !ac.signal.aborted) {
                  const snap = mission.snapshot()
                  if (snap.blockedBy) {
                    return {
                      id: t.id,
                      agent,
                      jobID,
                      status: 'failed',
                      ...(res.sessionID ? { sessionID: res.sessionID } : {}),
                      error: `retry denied: mission budget exhausted (${snap.blockedBy})`,
                    }
                  }
                  // Retry once (doom-loop guard: exactly one retry, no replanning here)
                  // Charge retry against mission budget
                  const retryAdmission = mission.admitRetries(1)
                  if (!retryAdmission.allowed) {
                    return {
                      id: t.id,
                      agent,
                      jobID,
                      status: 'failed',
                      ...(res.sessionID ? { sessionID: res.sessionID } : {}),
                      error: `retry denied: ${retryAdmission.detail}`,
                    }
                  }
                  res = await attempt()
                  workspaceSettlementSource = res
                }
              } finally {
                if (ctx.coordination) {
                  try {
                    ctx.coordination.releaseTask(
                      coordTaskId,
                      coordOwner,
                      coordClaimToken !== undefined ? { fencingToken: coordClaimToken } : undefined,
                    )
                  } catch {}
                }
                if (!background && ctx.signal) {
                  ctx.signal.removeEventListener('abort', onParentAbort)
                }
                if (jobID) orchestrateJobAborts.delete(jobID)
                if (nodeWs && ctx.workspaceManager) {
                  try {
                    const targetStatus =
                      workspaceSettlementSource?.status === 'completed' ? 'completed' : 'failed'
                    ctx.workspaceManager.updateStatus(nodeWs.workspaceId, targetStatus, {
                      reason: workspaceSettlementSource?.error,
                    })
                  } catch {}
                }
              }
              // Stash full text in the job row; parent sees only the 600-char preview.
              // The shared terminal writer settles status and verification in one
              // guarded update, so cancellation cannot be overwritten by late work.
              let verification: { state: string; at?: number } | undefined
              let publishTerminal = true
              if (db && jobID) {
                try {
                  if (res.status === 'completed') {
                    const updated = await settleJob(
                      db,
                      jobID,
                      { status: 'completed', result: res.text, childSessionID: res.sessionID },
                      { bus, sessionID, taskID: t.id },
                    )
                    const current = updated ?? (await getTaskJob(db, jobID))
                    verification = current
                      ? {
                          state: current.verificationState,
                          at: current.verificationUpdatedAt ?? undefined,
                        }
                      : undefined
                    if (current?.status === 'cancelled') {
                      res = { ...res, status: 'cancelled', text: undefined, error: 'cancelled' }
                    }
                    if (!updated && current && current.status !== 'running') {
                      publishTerminal = false
                    }
                  } else {
                    const status = res.status === 'cancelled' ? 'cancelled' : 'failed'
                    const updated = await settleJob(
                      db,
                      jobID,
                      {
                        status,
                        error: res.error,
                        ...(createdChildSessionID ? { childSessionID: createdChildSessionID } : {}),
                      },
                      { bus, sessionID, taskID: t.id },
                    )
                    if (!updated) {
                      const current = await getTaskJob(db, jobID)
                      if (current?.status === 'cancelled') {
                        res = { ...res, status: 'cancelled', text: undefined }
                      } else if (current?.status === 'completed') {
                        res = {
                          ...res,
                          status: 'completed',
                          text: current.result ?? undefined,
                          error: undefined,
                          sessionID: current.childSessionID ?? undefined,
                        }
                      }
                      if (current && current.status !== 'running') {
                        publishTerminal = false
                      }
                    }
                  }
                } catch {}
              }
              // Collect verified changed files from file_snapshots for this child session
              let changedFiles: string[] = []
              if (db && res.sessionID) {
                try {
                  const snapRows = await db
                    .select({ path: fileSnapshots.path })
                    .from(fileSnapshots)
                    .where(eq(fileSnapshots.sessionID, res.sessionID))
                  changedFiles = [...new Set(snapRows.map((s) => s.path).filter(Boolean))].slice(0, 25)
                } catch {}
              }
              const handoff = buildHandoffEnvelope({
                taskId: t.id,
                agent,
                status: res.status,
                text: res.text,
                error: res.error,
                sessionID: res.sessionID,
                jobID,
                workspaceId: nodeWs?.workspaceId,
                changedFiles,
                verification,
              })
              res.handoff = handoff
              if (publishTerminal) {
                bus?.publish({
                  type: res.status === 'cancelled' ? 'job.cancelled' : 'job.updated',
                  sessionID,
                  payload: {
                    jobID,
                    taskID: t.id,
                    status: res.status,
                    childSessionID: res.sessionID,
                    preview: (res.text ?? res.error ?? '').slice(0, 600),
                    verification,
                    handoff: handoff as unknown as JsonValue,
                  } as JsonValue,
                  timestamp: Date.now(),
                })
              }
              return res
            },
          )
          results.push(...waveResults)
          for (const r of waveResults) {
            if (r.status === 'completed') {
              priorResults.set(r.id, r.text ?? '')
              if (r.handoff) priorHandoffs.set(r.id, r.handoff)
            } else {
              failedIDs.add(r.id)
            }
          }
          // E3: skill-synthesis lane on wave failure (hook only, fail-closed)
          const waveFailed = waveResults.filter((r) => r.status === 'failed')
          if (waveFailed.length > 0) {
            await skillSynthesisHook({ db, bus, sessionID, goal, failed: waveFailed })
          }
        }
        return results
      }

      const failUnsettledJobs = async (error: string): Promise<void> => {
        for (const [taskID, jobID] of jobIDs) {
          try {
            const row = await settleJob(
              db,
              jobID,
              { status: 'failed', error },
              { bus, sessionID, taskID },
            )
            if (row) {
              bus?.publish({
                type: 'job.updated',
                sessionID,
                payload: { jobID, taskID, status: 'failed', error },
                timestamp: Date.now(),
              })
            }
          } catch {}
        }
      }

      const summarize = (results: NodeResult[]): JsonValue => {
        const ok = results.filter((r) => r.status === 'completed').length
        const failed = results.filter((r) => r.status === 'failed').length
        const skippedCount = results.filter((r) => r.status === 'skipped').length
        const cancelled = results.filter((r) => r.status === 'cancelled').length
        const merged = mergeResults(goal, strategy, results)
        const budgetSnapshot = mission.snapshot()
        return {
          goal,
          waves: waves.length,
          total: tasks.length,
          completed: ok,
          failed,
          skipped: skippedCount,
          cancelled,
          denseFallback: false,
          denseGraph: isDense,
          mergeStrategy: strategy,
          merged,
          jobIDs: [...jobIDs.entries()].map(([taskID, jobID]) => ({ taskID, jobID })),
          results: results.map((r) => ({
            id: r.id,
            agent: r.agent,
            jobID: r.jobID,
            status: r.status,
            sessionID: r.sessionID,
            preview: (r.text ?? r.error ?? '').slice(0, 600),
            ...(r.handoff ? { handoff: r.handoff as unknown as JsonValue } : {}),
          })),
          missionBudget: budgetSnapshot as unknown as JsonValue,
        } as unknown as JsonValue
      }

      if (background) {
        // Fire-and-forget deferred wave runner (mirrors task.ts background):
        // acknowledge immediately; per-node job.updated/job.cancelled events +
        // a final message.updated { orchestrateComplete } arrive via Bus.
        // A per-job AbortController per node lets cancelJob terminate in-flight
        // work (orchestrateJobAborts map, same pattern as task.ts jobAborts).
        const ackJobIDs = [...jobIDs.entries()].map(([taskID, jobID]) => ({ taskID, jobID }))
        setImmediate(() => {
          runWaves()
            .then((results) => {
              const final = summarize(results) as {
                completed?: number
                failed?: number
                skipped?: number
                cancelled?: number
                merged?: string
              }
              bus?.publish({
                type: 'message.updated',
                sessionID,
                payload: {
                  orchestrateComplete: true,
                  goal,
                  completed: final.completed,
                  failed: final.failed,
                  skipped: final.skipped,
                  cancelled: final.cancelled,
                  merged: final.merged,
                } as JsonValue,
                timestamp: Date.now(),
              })
            })
            .catch(async (e) => {
              await failUnsettledJobs(String(e).slice(0, 500))
              bus?.publish({
                type: 'message.updated',
                sessionID,
                payload: {
                  orchestrateComplete: true,
                  goal,
                  error: String(e).slice(0, 500),
                } as JsonValue,
                timestamp: Date.now(),
              })
            })
        })
        return {
          goal,
          status: 'background',
          waves: waves.length,
          total: tasks.length,
          jobIDs: ackJobIDs,
          message:
            'Orchestrate DAG running in background — per-node completion arrives via Bus job.updated/job.cancelled events plus a final message.updated { orchestrateComplete }; poll getJob(jobID) for status/result.',
        } as JsonValue
      }

      try {
        const results = await runWaves()
        return summarize(results)
      } catch (e) {
        await failUnsettledJobs(String(e).slice(0, 500))
        throw e
      }
    })
  },
} satisfies ToolDef<typeof orchestrateSchema>

export default orchestrateTool
export const tools = [orchestrateTool]
export const tool = orchestrateTool
