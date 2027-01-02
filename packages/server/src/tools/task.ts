/**
 * Tool: task — Delegate to subagent (like Mira's Task tool)
 * Spawns a focused subagent with its own context, returns aggregated result.
 * Supports background mode for parallel delegation.
 *
 * Every spawn is persisted as a row in the `jobs` table (status: running),
 * updated to completed/failed when the subagent settles. Background jobs can
 * be polled by jobID via getJob()/listJobs()/cancelJob() below.
 */
import { z } from 'zod'
import { and, desc, eq } from 'drizzle-orm'
import { toolError, type ToolDef } from './registry.js'
import { summarizeLargeToolOutput } from './output-summarizer.js'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import { isKnownAgent } from '../agents/templates.js'
import { jobs } from '../storage/schema.js'
import { buildVerificationPatch } from '../verification.js'
import { linkTaskGoal, recordTaskOutcome } from '../agents/layers.js'
import { resolveRolePolicyForAgent, type WorkspaceContext } from '../workspace/context.js'
import { recordIsolationAudit } from '../workspace/isolation-audit.js'
import { assertDelegationIsolation } from '../workspace/delegation-guard.js'
import {
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from '../workspace/permissions.js'
import { isMiraCoreRepository } from '../workspace/project-identity.js'
import {
  buildAgentProjectContext,
  getEffectiveIsolatedCwd,
  resolveProjectSelection,
} from '../workspace/project-context.js'
import { existsSync } from 'node:fs'
import * as path from 'node:path'

export type Job = typeof jobs.$inferSelect
type JobStatus = Job['status']

/** DB may be absent in degraded/embedded contexts — handlers degrade gracefully. */
type MaybeDB = MiraDB | null | undefined

/** Response shape of the task tool (spawn acknowledgement or final result). */
export const taskResponseSchema = z.object({
  taskID: z.string(),
  jobID: z.string().optional(),
  status: z.enum(['background', 'completed', 'failed', 'error']),
  description: z.string().optional(),
  subagent_type: z.string().optional(),
  childSessionID: z.string().optional(),
  result: z.string().optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  // Task Verification States (design §6): parent sees *verified*, not prose.
  verification: z
    .object({
      state: z.enum(['UNVERIFIED', 'PARTIALLY_VERIFIED', 'VERIFIED', 'FAILED_VERIFICATION']),
      at: z.number().optional(),
    })
    .optional(),
})
export type TaskResponse = z.infer<typeof taskResponseSchema>

/** Job row → additive `verification` view for responses/payloads (§6). */
function verificationView(row: Job | undefined) {
  return row
    ? { state: row.verificationState, at: row.verificationUpdatedAt ?? undefined }
    : undefined
}

const taskSchema = z.object({
  description: z.string().describe('Short task label (3-5 words)'),
  prompt: z.string().describe('Full task instructions for subagent'),
  subagent_type: z
    .string()
    .optional()
    .describe('Agent type: explore, plan, general, etc. (default general)'),
  background: z.boolean().optional().describe('Run in background (return immediately)'),
  goalId: z
    .string()
    .optional()
    .describe(
      'Strategic goal this task advances (id from goal_write) — links execution outcomes back to the goal in the learning ledger',
    ),
  projectId: z
    .string()
    .optional()
    .describe('Explicit target project ID for delegation (defaults to parent session project)'),
  projectName: z
    .string()
    .optional()
    .describe('Explicit target project name for delegation (e.g. "Reservatoo")'),
  workspaceId: z
    .string()
    .optional()
    .describe('Explicit authorized workspace ID to bind/delegate into'),
  targetFolder: z
    .string()
    .optional()
    .describe('Relative folder within the target project repository for this subtask'),
})

// ── Job board handlers (for REST/tool layers) ──────────────────────

/**
 * Live abort controllers for in-flight background subagent jobs.
 * `cancelJob` aborts the matching controller so the subagent's runLoop stops
 * promptly (signal is threaded to gateway.stream + checked between steps),
 * instead of only flipping the DB row while the agent keeps running.
 */
export const jobAborts = new Map<string, AbortController>()

/** Fetch a single job by ID (undefined if not found). */
export async function getJob(db: MaybeDB, jobID: string): Promise<Job | undefined> {
  if (!db) return undefined
  const rows = await db.select().from(jobs).where(eq(jobs.id, jobID)).limit(1)
  return rows[0]
}

/** List jobs, newest first; optionally scoped to a parent session. */
export async function listJobs(db: MaybeDB, parentSessionID?: string): Promise<Job[]> {
  if (!db) return []
  const q = db.select().from(jobs).$dynamic()
  if (parentSessionID) q.where(eq(jobs.parentSessionID, parentSessionID))
  return q.orderBy(desc(jobs.createdAt))
}

/**
 * Cancel a job. Flipping the DB row to 'cancelled' AND signalling the live
 * AbortController so the in-flight subagent actually terminates (rather than
 * running to completion). Terminal updates guard on status='running' and will
 * not overwrite 'cancelled' (cancelled-on-poll).
 */
export async function cancelJob(
  db: MaybeDB,
  jobID: string,
  opts?: { bus?: Bus; sessionID?: string },
): Promise<Job | undefined> {
  if (!db) {
    // In-memory/embedded callers may not persist jobs, but can still stop work.
    jobAborts.get(jobID)?.abort()
    jobAborts.delete(jobID)
    return undefined
  }
  const changed = await db
    .update(jobs)
    .set({ status: 'cancelled' as JobStatus, updatedAt: Date.now() })
    .where(and(eq(jobs.id, jobID), eq(jobs.status, 'running')))
    .returning()
  const row = changed[0] ?? (await getJob(db, jobID))
  // Only abort and publish when this call actually won the running→cancelled
  // transition. A completed/failed job must not receive a late abort signal.
  if (changed[0]) {
    jobAborts.get(jobID)?.abort()
    jobAborts.delete(jobID)
    opts?.bus?.publish({
      type: 'job.cancelled',
      sessionID: opts.sessionID ?? row?.parentSessionID ?? '',
      payload: { jobID, taskID: jobID, status: 'cancelled' },
      timestamp: Date.now(),
    })
  }
  return row
}

/**
 * Cancel all running task jobs owned by a parent session (used on session
 * delete/abort so orphaned background subagents do not keep running).
 */
export async function cancelJobsForParent(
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
    jobAborts.get(row.id)?.abort()
    jobAborts.delete(row.id)
    count++
  }
  if (rows.length > 0) {
    await db
      .update(jobs)
      .set({ status: 'cancelled' as JobStatus, updatedAt: Date.now() })
      .where(and(eq(jobs.parentSessionID, parentSessionID), eq(jobs.status, 'running')))
    if (bus) {
      const ts = Date.now()
      for (const row of rows) {
        bus.publish({
          type: 'job.cancelled',
          sessionID: parentSessionID,
          payload: { jobID: row.id },
          timestamp: ts,
        })
      }
    }
  }
  return count
}

/**
 * Terminal transition — only applies while the job is still 'running'.
 *
 * Verification settle (docs/VERIFICATION_STATES_DESIGN.md §5 chokepoint 1):
 * compute the evidence-based state from the child session's parts and merge
 * it into THIS SAME single UPDATE → status + verification land atomically and
 * settle exactly once (`WHERE status='running'`). No childSessionID (failure
 * paths) → no patch → row keeps its honest `UNVERIFIED` default.
 * Publishes the discriminated `job.updated` / `kind:'verification.state'`
 * event only when the settle produced evidence (state ≠ UNVERIFIED, §6).
 */
async function finishJob(
  db: MaybeDB,
  jobID: string,
  patch: {
    status: Exclude<JobStatus, 'running'>
    result?: string
    error?: string
    childSessionID?: string
  },
  publish?: { bus?: Bus; sessionID?: string; taskID?: string },
): Promise<Job | undefined> {
  if (!db) return undefined
  const verification = await buildVerificationPatch(db, patch.childSessionID)
  const rows = await db
    .update(jobs)
    .set({ ...patch, ...verification, updatedAt: Date.now() })
    .where(and(eq(jobs.id, jobID), eq(jobs.status, 'running')))
    .returning()
  const row = rows[0]
  if (row && verification && verification.verificationState !== 'UNVERIFIED' && publish?.bus) {
    publish.bus.publish({
      type: 'job.updated',
      sessionID: publish.sessionID,
      payload: {
        jobID,
        taskID: publish.taskID,
        kind: 'verification.state',
        verification: verificationView(row),
      },
      timestamp: Date.now(),
    })
  }
  // Auto-rollback (P3.6 groundwork, opt-in): a run whose verification settled
  // FAILED gets its file edits reverted. Runs after the atomic settle so the job
  // row always records the failure, and only when `row` exists — i.e. exactly
  // once per job. Files only; messages are preserved.
  if (row && verification?.verificationState === 'FAILED_VERIFICATION' && patch.childSessionID) {
    const { autoRollbackEnabled, rollbackSessionMutations } = await import('../compliance/index.js')
    if (autoRollbackEnabled()) {
      const res = await rollbackSessionMutations(db as never, patch.childSessionID)
      if (res.files.length || res.deleted.length) {
        console.warn(
          `[tasks] auto-rollback: restored ${res.files.length} file(s), removed ${res.deleted.length} created file(s) after failed verification (job ${jobID})`,
        )
        publish?.bus?.publish({
          type: 'job.updated',
          sessionID: publish?.sessionID,
          payload: {
            jobID,
            taskID: publish?.taskID,
            kind: 'auto-rollback',
            restored: res.files,
            removed: res.deleted,
            reason: 'verification failed',
          },
          timestamp: Date.now(),
        })
      }
    }
  }
  return row
}

export { finishJob as settleJob }

// ── Tool ───────────────────────────────────────────────────────────

export const taskTool = {
  name: 'task',
  description:
    'Delegate a task to a subagent (explore, plan, general, etc.). Subagent has isolated context and returns a summary. Use for parallel independent work. Background spawns are persisted and pollable via the returned jobID.',
  category: 'execution',
  metadata: {
    riskLevel: 'medium',
    sideEffect: 'write',
    isReadOnly: false,
    isIdempotent: false,
    timeoutMs: 600_000,
  },
  schema: taskSchema,
  async execute(
    {
      description,
      prompt,
      subagent_type = 'general',
      background,
      goalId,
      projectId,
      projectName,
      workspaceId,
      targetFolder,
    },
    ctx,
  ): Promise<TaskResponse> {
    const taskID = `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const bus = ctx.bus
    const db = ctx.db

    // STRATEGIC → EXECUTION (P2.5): link this task to its goal so the
    // learning layer can attribute outcomes.
    if (goalId) linkTaskGoal(taskID, goalId)

    bus?.publish({
      type: 'message.created',
      sessionID: ctx.sessionID,
      payload: { taskID, description, subagent_type, background: !!background, prompt, goalId },
      timestamp: Date.now(),
    })

    const runner = ctx.subagentRunner
    if (!runner) {
      return { taskID, status: 'error', error: 'No subagentRunner wired into ToolRegistry' }
    }

    // Map requested subagent types onto Mira agent templates where they align;
    // fail closed on unrecognized subagent_type values (never fall through to unrestricted tools).
    const normalizedSubagent = subagent_type.trim()
    const agent =
      normalizedSubagent === 'explore' || normalizedSubagent === 'research'
        ? ('researcher' as const)
        : isKnownAgent(normalizedSubagent)
          ? normalizedSubagent
          : undefined
    if (!agent) {
      throw toolError(
        'UNKNOWN_AGENT',
        `Unknown subagent_type "${subagent_type}". Must match a registered agent template.`,
      )
    }

    // Allocate/resolve isolated workspace for subagent (fail-closed when workspaceManager is wired)
    let childWorkspace: WorkspaceContext | undefined
    let resolvedSubpath: string | undefined
    const parentWs = ctx.workspaceContext
    const targetAgent = agent

    assertDelegationIsolation({
      hasWorkspaceManager: Boolean(ctx.workspaceManager),
      agent: targetAgent,
      explicitTarget: Boolean(projectId?.trim() || projectName?.trim() || workspaceId?.trim()),
      label: 'task',
    })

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

        if (workspaceId?.trim()) {
          const resolved = resolveProjectSelection(ctx.workspaceManager, {
            workspaceId: workspaceId.trim(),
            projectId: projectId?.trim() || undefined,
            targetFolder,
            allowMiraCore: Boolean(parentWs?.isMiraCoreDev),
            actor,
          })
          childWorkspace = resolved.workspace!
          resolvedSubpath = resolved.selectedSubpath
          if (parentWs) {
            const parentLevel =
              parentWs.autonomyLevel ??
              defaultAutonomyForPolicy(parentWs.rolePolicy, Boolean(parentWs.isMiraCoreDev))
            const maxChildLevel = clampChildAutonomy(parentLevel, targetAgent, {
              allowL5: Boolean(parentWs.isMiraCoreDev),
            })
            const wsLevel =
              childWorkspace.autonomyLevel ??
              defaultAutonomyForPolicy(
                childWorkspace.rolePolicy,
                Boolean(childWorkspace.isMiraCoreDev),
              )
            const rank = (lvl: string) => Number(lvl.replace('L', '')) || 0
            if (rank(wsLevel) > rank(maxChildLevel)) {
              throw new WorkspaceConfinementError(
                `Target workspace ${childWorkspace.workspaceId} (${wsLevel}) exceeds parent delegation ceiling (${maxChildLevel})`,
              )
            }
          }
        } else {
          let targetProjectId = projectId?.trim() || parentWs?.projectId || ctx.projectId
          let targetProjectName = parentWs?.projectName
          let repoPath: string | undefined

          if (projectId?.trim() || projectName?.trim()) {
            const resolved = resolveProjectSelection(ctx.workspaceManager, {
              projectId: projectId?.trim() || undefined,
              projectName: projectName?.trim() || undefined,
              targetFolder,
              allowMiraCore: Boolean(parentWs?.isMiraCoreDev),
              actor,
            })
            const isCrossProjectTarget = Boolean(
              parentWs?.projectId && resolved.project.id !== parentWs.projectId,
            )
            if (isCrossProjectTarget && isMiraCoreRepository(resolved.repositoryRoot)) {
              throw new WorkspaceAuthorizationError(
                'Cannot delegate cross-project work into Mira Core repository without L5 maintainer authorization',
              )
            }
            targetProjectId = resolved.project.id
            targetProjectName = resolved.project.name
            repoPath = resolved.repositoryRoot
            resolvedSubpath = resolved.selectedSubpath
          } else if (parentWs) {
            const resolved = resolveProjectSelection(ctx.workspaceManager, {
              projectId: parentWs.projectId,
              targetFolder:
                targetFolder ??
                (typeof parentWs.metadata?.selectedSubpath === 'string'
                  ? parentWs.metadata.selectedSubpath
                  : undefined),
              allowMiraCore: Boolean(parentWs.isMiraCoreDev),
              actor,
            })
            targetProjectId = resolved.project.id
            targetProjectName = resolved.project.name
            repoPath =
              resolveRolePolicyForAgent(agent) === 'review-snapshot'
                ? parentWs.workingDirectory
                : resolved.repositoryRoot
            resolvedSubpath = resolved.selectedSubpath
          } else if (ctx.cwd) {
            const resolved = resolveProjectSelection(ctx.workspaceManager, {
              cwd: ctx.cwd,
              targetFolder,
              actor,
            })
            targetProjectId = resolved.project.id
            targetProjectName = resolved.project.name
            repoPath = resolved.repositoryRoot
            resolvedSubpath = resolved.selectedSubpath
          } else {
            throw new WorkspaceLifecycleError(
              'Cannot delegate subtask: no projectId, workspaceId, or project context available',
              400,
            )
          }

          if (!repoPath || !existsSync(repoPath)) {
            throw new WorkspaceLifecycleError(
              `Cannot delegate subtask: target repository path does not exist (${repoPath ?? 'unknown'})`,
              404,
            )
          }

          const isCrossProject = Boolean(
            parentWs?.projectId && targetProjectId !== parentWs.projectId,
          )
          const parentLevel = parentWs
            ? (parentWs.autonomyLevel ??
              defaultAutonomyForPolicy(parentWs.rolePolicy, Boolean(parentWs.isMiraCoreDev)))
            : 'L2'
          const childLevel = clampChildAutonomy(parentLevel, targetAgent, {
            allowL5: !isCrossProject && Boolean(parentWs?.isMiraCoreDev),
          })
          const rawChildPolicy = resolveRolePolicyForAgent(targetAgent)
          const clampedPolicy =
            childLevel === 'L0'
              ? rawChildPolicy === 'review-snapshot'
                ? 'review-snapshot'
                : 'readonly'
              : rawChildPolicy

          const proj =
            ctx.workspaceManager.getProject(targetProjectId ?? repoPath) ??
            ctx.workspaceManager.registerProject({
              id: targetProjectId,
              name: targetProjectName ?? (path.basename(repoPath) || 'workspace'),
              repoPath,
              ownerId: effectiveOwnerId,
              orgId: effectiveOrgId,
              source: 'system',
            })
          const canonicalRepo =
            resolveRolePolicyForAgent(agent) === 'review-snapshot' && parentWs && !isCrossProject
              ? repoPath
              : proj.canonicalPath
          const selectedWorkingDirectory = resolvedSubpath
            ? path.join(proj.canonicalPath, resolvedSubpath)
            : proj.canonicalPath

          childWorkspace = ctx.workspaceManager.createWorkspace({
            projectId: proj.id,
            projectName: proj.name,
            repositoryPath: canonicalRepo,
            parentWorkspaceId: isCrossProject ? null : (parentWs?.workspaceId ?? null),
            parentSessionId: ctx.sessionID,
            agentId: targetAgent,
            missionId: parentWs?.missionId ?? undefined,
            rolePolicy: clampedPolicy,
            autonomyLevel: childLevel,
            ownerId: effectiveOwnerId,
            orgId: effectiveOrgId,
            metadata: {
              selectedWorkingDirectory,
              ...(resolvedSubpath ? { selectedSubpath: resolvedSubpath } : {}),
            },
          })
        }
      } catch (err) {
        recordIsolationAudit({
          category: 'delegation',
          action: 'child_workspace_allocation_failed',
          allowed: false,
          sessionId: ctx.sessionID,
          projectId: projectId ?? parentWs?.projectId ?? ctx.projectId ?? null,
          agentId: targetAgent,
          reason: err instanceof Error ? err.message : String(err),
        })
        throw err
      }
    }

    const childProjectCtx = childWorkspace
      ? buildAgentProjectContext(childWorkspace, {
          project: ctx.workspaceManager?.getProject(childWorkspace.projectId),
          selectedSubpath: resolvedSubpath,
        })
      : undefined
    const targetCwd = childProjectCtx
      ? getEffectiveIsolatedCwd(childProjectCtx)
      : (childWorkspace?.workingDirectory ?? ctx.cwd)

    // Persist the job BEFORE spawning so it is pollable immediately
    const jobID = crypto.randomUUID()
    const now = Date.now()
    if (db) {
      await db.insert(jobs).values({
        id: jobID,
        parentSessionID: ctx.sessionID,
        workspaceId: childWorkspace?.workspaceId ?? null,
        agent,
        prompt,
        status: 'running',
        createdAt: now,
        updatedAt: now,
      })
    }
    bus?.publish({
      type: 'job.created',
      sessionID: ctx.sessionID,
      payload: {
        jobID,
        taskID,
        agent: agent ?? null,
        title: description,
        workspaceId: childWorkspace?.workspaceId ?? null,
      },
      timestamp: now,
    })

    let createdChildSessionID: string | undefined
    const onSessionCreated = async (childID: string) => {
      createdChildSessionID = childID
      if (childWorkspace && ctx.workspaceManager) {
        try {
          ctx.workspaceManager.bindSession(childWorkspace.workspaceId, childID)
        } catch {}
      }
      if (db) {
        try {
          await db
            .update(jobs)
            .set({ childSessionID: childID, updatedAt: Date.now() })
            .where(and(eq(jobs.id, jobID), eq(jobs.status, 'running')))
        } catch {}
      }
      bus?.publish({
        type: 'job.updated',
        sessionID: ctx.sessionID,
        payload: {
          jobID,
          taskID,
          status: 'running',
          childSessionID: childID,
          workspaceId: childWorkspace?.workspaceId ?? null,
        },
        timestamp: Date.now(),
      })
    }

    const settleChildWorkspace = (ok: boolean, reason?: string) => {
      if (!childWorkspace || !ctx.workspaceManager) return
      try {
        ctx.workspaceManager.updateStatus(childWorkspace.workspaceId, ok ? 'completed' : 'failed', {
          reason,
        })
      } catch {}
    }

    const coordOwner = `${ctx.sessionID}:${taskID}`
    let coordClaimToken: number | undefined
    if (ctx.coordination) {
      try {
        const claim = ctx.coordination.claimTask({ taskId: jobID, owner: coordOwner })
        if (claim.ok) coordClaimToken = claim.claim?.fencingToken
      } catch {}
    }
    const releaseCoordClaim = () => {
      if (!ctx.coordination) return
      try {
        ctx.coordination.releaseTask(
          jobID,
          coordOwner,
          coordClaimToken !== undefined ? { fencingToken: coordClaimToken } : undefined,
        )
      } catch {}
    }

    if (background) {
      // Fire-and-forget: run real subagent, persist + publish completion with full result.
      // A per-job AbortController lets cancelJob(jobID) terminate the in-flight run.
      const ac = new AbortController()
      jobAborts.set(jobID, ac)
      setImmediate(() => {
        runner({
          prompt: `[${description}] ${prompt}`,
          parentID: ctx.sessionID,
          agent,
          title: description,
          cwd: targetCwd,
          projectId: childWorkspace?.projectId ?? projectId ?? ctx.projectId,
          projectName: childWorkspace?.projectName ?? projectName,
          targetFolder: resolvedSubpath ?? targetFolder,
          workspaceId: childWorkspace?.workspaceId,
          signal: ac.signal,
          onSessionCreated,
        })
          .then(({ sessionID, text }) => {
            const wasCancelled = ac.signal.aborted
            settleChildWorkspace(!wasCancelled, wasCancelled ? 'Subagent cancelled' : undefined)
            jobAborts.delete(jobID)
            return finishJob(
              db,
              jobID,
              wasCancelled
                ? { status: 'cancelled', error: 'Subagent cancelled', childSessionID: sessionID }
                : { status: 'completed', result: text, childSessionID: sessionID },
              { bus, sessionID: ctx.sessionID, taskID },
            ).then((row) => {
              // LEARNING hand-off (P2.5): outcome → RCSI ledger, with goal linkage
              recordTaskOutcome({
                taskID,
                agent,
                goalId,
                status: wasCancelled ? 'cancelled' : 'completed',
                verificationState: row?.verificationState,
              })
              bus?.publish({
                type: 'job.updated',
                sessionID: ctx.sessionID,
                payload: {
                  jobID,
                  taskID,
                  status: wasCancelled ? 'cancelled' : 'completed',
                  childSessionID: sessionID,
                  preview: text.slice(0, 600),
                },
                timestamp: Date.now(),
              })
              bus?.publish({
                type: 'message.updated',
                sessionID: ctx.sessionID,
                payload: {
                  taskID,
                  jobID,
                  status: wasCancelled ? 'cancelled' : 'completed',
                  childSessionID: sessionID,
                  summary: text,
                  verification: verificationView(row),
                  goalId,
                },
                timestamp: Date.now(),
              })
            })
          })
          .catch((err) => {
            const wasCancelled = ac.signal.aborted
            settleChildWorkspace(false, String(err))
            jobAborts.delete(jobID)
            return finishJob(
              db,
              jobID,
              wasCancelled
                ? {
                    status: 'cancelled',
                    error: 'Subagent cancelled',
                    ...(createdChildSessionID ? { childSessionID: createdChildSessionID } : {}),
                  }
                : {
                    status: 'failed',
                    error: String(err),
                    ...(createdChildSessionID ? { childSessionID: createdChildSessionID } : {}),
                  },
              { bus, sessionID: ctx.sessionID, taskID },
            ).then((row) => {
              recordTaskOutcome({
                taskID,
                agent,
                goalId,
                status: wasCancelled ? 'cancelled' : 'failed',
                verificationState: row?.verificationState,
              })
              bus?.publish({
                type: wasCancelled ? 'job.cancelled' : 'job.updated',
                sessionID: ctx.sessionID,
                payload: {
                  jobID,
                  taskID,
                  status: wasCancelled ? 'cancelled' : 'failed',
                  ...(createdChildSessionID ? { childSessionID: createdChildSessionID } : {}),
                  preview: String(err).slice(0, 600),
                },
                timestamp: Date.now(),
              })
              bus?.publish({
                type: 'message.updated',
                sessionID: ctx.sessionID,
                payload: {
                  taskID,
                  jobID,
                  status: wasCancelled ? 'cancelled' : 'failed',
                  error: String(err),
                  verification: verificationView(row),
                  goalId,
                },
                timestamp: Date.now(),
              })
            })
          })
          .finally(() => {
            releaseCoordClaim()
          })
      })
      const resolvedProject = childWorkspace?.projectId ?? projectId ?? ctx.projectId
      const resolvedFolder = resolvedSubpath ?? targetFolder
      return {
        taskID,
        jobID,
        status: 'background',
        description,
        ...(resolvedProject ? { projectId: resolvedProject } : {}),
        ...(childWorkspace?.workspaceId ? { workspaceId: childWorkspace.workspaceId } : {}),
        ...(resolvedFolder ? { targetFolder: resolvedFolder } : {}),
        message:
          'Subagent running in background — completion arrives via BusEvent; poll getJob(jobID) for status/result.',
      }
    }

    // Foreground: await real isolated subagent session
    try {
      const { sessionID: childSessionID, text } = await runner({
        prompt: `[${description}] ${prompt}`,
        parentID: ctx.sessionID,
        agent,
        title: description,
        cwd: targetCwd,
        projectId: childWorkspace?.projectId ?? projectId ?? ctx.projectId,
        projectName: childWorkspace?.projectName ?? projectName,
        targetFolder: resolvedSubpath ?? targetFolder,
        workspaceId: childWorkspace?.workspaceId,
        signal: ctx.signal,
        onSessionCreated,
      })
      settleChildWorkspace(true)
      const row = await finishJob(
        db,
        jobID,
        { status: 'completed', result: text, childSessionID },
        { bus, sessionID: ctx.sessionID, taskID },
      )
      recordTaskOutcome({
        taskID,
        agent,
        goalId,
        status: 'completed',
        verificationState: row?.verificationState,
      })
      bus?.publish({
        type: 'job.updated',
        sessionID: ctx.sessionID,
        payload: {
          jobID,
          taskID,
          status: 'completed',
          childSessionID,
          preview: text.slice(0, 600),
        },
        timestamp: Date.now(),
      })
      const resolvedProject = childWorkspace?.projectId ?? projectId ?? ctx.projectId
      const resolvedFolder = resolvedSubpath ?? targetFolder
      return {
        taskID,
        jobID,
        status: 'completed',
        description,
        subagent_type,
        childSessionID,
        ...(resolvedProject ? { projectId: resolvedProject } : {}),
        ...(childWorkspace?.workspaceId ? { workspaceId: childWorkspace.workspaceId } : {}),
        ...(resolvedFolder ? { targetFolder: resolvedFolder } : {}),
        result: summarizeLargeToolOutput(text, {
          maxTokens: 2000,
          source: `subagent:${agent}`,
        }).text,
        verification: verificationView(row),
      }
    } catch (err) {
      settleChildWorkspace(false, String(err))
      const row = await finishJob(
        db,
        jobID,
        {
          status: ctx.signal?.aborted ? 'cancelled' : 'failed',
          error: String(err),
          ...(createdChildSessionID ? { childSessionID: createdChildSessionID } : {}),
        },
        { bus, sessionID: ctx.sessionID, taskID },
      )
      bus?.publish({
        type: ctx.signal?.aborted ? 'job.cancelled' : 'job.updated',
        sessionID: ctx.sessionID,
        payload: {
          jobID,
          taskID,
          status: ctx.signal?.aborted ? 'cancelled' : 'failed',
          ...(createdChildSessionID ? { childSessionID: createdChildSessionID } : {}),
          preview: String(err).slice(0, 600),
        },
        timestamp: Date.now(),
      })
      recordTaskOutcome({
        taskID,
        agent,
        goalId,
        status: ctx.signal?.aborted ? 'cancelled' : 'failed',
        verificationState: row?.verificationState,
      })
      throw err
    } finally {
      releaseCoordClaim()
    }
  },
} satisfies ToolDef<typeof taskSchema>

export default taskTool
export const tools = [taskTool]
export const tool = taskTool
