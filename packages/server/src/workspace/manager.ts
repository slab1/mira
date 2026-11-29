/**
 * Unified Workspace Manager
 * Facade combining project registry, isolated agent workspace allocation,
 * strict lifecycle transition enforcement, session immutability binding,
 * provenance tracking, review snapshots, evaluation binding, promotion, and recovery.
 */

import * as os from 'node:os'
import * as path from 'node:path'
import type { ContainerSandbox } from '../sandbox/isolation.js'
import type { MiraDB } from '../storage/db.js'
import { WorkspaceAllocator } from './allocator.js'
import {
  isValidTransition,
  resolveRolePolicyForAgent,
  type ProjectRecord,
  type ProvenanceEvent,
  type WorkspaceAllocationOptions,
  type WorkspaceContext,
  type WorkspaceDiffResult,
  type WorkspaceLifecycleStatus,
} from './context.js'
import { resolveCanonicalPath } from './isolation.js'
import {
  assertWorkspaceAccess,
  canAccessWorkspace,
  WorkspaceLifecycleError,
  type WorkspaceActor,
} from './permissions.js'
import { WorkspaceIntegration, type PromoteOptions, type PromoteResult } from './integration.js'
import { WorkspaceProvenanceStore } from './provenance.js'
import { WorkspaceRecoveryService, type RecoveryReport } from './recovery.js'
import { WorkspaceRegistry } from './registry.js'

export interface WorkspaceManagerOptions {
  db?: MiraDB
  registryDir?: string
  storageDir?: string
  sandbox?: ContainerSandbox
}

export class WorkspaceManager {
  readonly registry: WorkspaceRegistry
  readonly allocator: WorkspaceAllocator
  readonly provenance: WorkspaceProvenanceStore
  readonly recovery: WorkspaceRecoveryService

  constructor(dirOrOptions?: string | WorkspaceManagerOptions, maybeOpts?: WorkspaceManagerOptions) {
    const opts: WorkspaceManagerOptions =
      typeof dirOrOptions === 'string'
        ? { ...(maybeOpts ?? {}), registryDir: dirOrOptions }
        : (dirOrOptions ?? {})

    const storageDir = opts.storageDir
      ? path.resolve(opts.storageDir)
      : opts.registryDir
        ? path.join(path.resolve(opts.registryDir), 'workspaces')
        : path.join(os.tmpdir(), 'mira-workspaces')

    const legacyRegistryFile =
      !opts.db && opts.registryDir
        ? path.join(path.resolve(opts.registryDir), 'workspaces-registry.json')
        : undefined

    this.registry = new WorkspaceRegistry({
      db: opts.db,
      legacyRegistryFile,
    })
    this.allocator = new WorkspaceAllocator(storageDir, opts.sandbox)
    this.provenance = new WorkspaceProvenanceStore(opts.db)
    this.recovery = new WorkspaceRecoveryService(
      this.registry,
      this.allocator,
      this.provenance,
      opts.db,
    )
  }

  // ── Project Registration ────────────────────────────────────────────────

  public registerProject(input: {
    id?: string
    name?: string
    repoPath: string
    ownerId?: string | null
    orgId?: string | null
    source?: 'user' | 'env' | 'system'
    metadata?: Record<string, unknown> | null
  }): ProjectRecord {
    return this.registry.registerProject(input)
  }

  public getProject(idOrPath: string): ProjectRecord | undefined {
    return this.registry.getProject(idOrPath) ?? this.registry.getProjectByPath(idOrPath)
  }

  public listProjects(filter?: { includeArchived?: boolean; actor?: WorkspaceActor }): ProjectRecord[] {
    const all = this.registry.listProjects(filter)
    if (!filter?.actor) return all
    return all.filter((p) => canAccessWorkspace(p, filter.actor))
  }

  public removeProject(idOrPath: string, actor?: WorkspaceActor): boolean {
    const proj = this.getProject(idOrPath)
    if (!proj) return false
    if (actor) assertWorkspaceAccess(proj, actor, 'project')
    return this.registry.archiveProject(proj.id)
  }

  // ── Agent Workspace Lifecycle ───────────────────────────────────────────

  public createWorkspace(options: WorkspaceAllocationOptions): WorkspaceContext {
    // Ensure project record exists when allocating
    if (!this.registry.getProject(options.projectId)) {
      this.registry.registerProject({
        id: options.projectId,
        name: options.projectName,
        repoPath: options.repositoryPath,
        ownerId: options.ownerId ?? null,
        orgId: options.orgId ?? null,
        source: 'system',
      })
    }

    const allocated = this.allocator.allocate(options)
    this.registry.saveWorkspace(allocated)
    this.provenance.record({
      workspaceId: allocated.workspaceId,
      projectId: allocated.projectId,
      eventType: 'allocated',
      fromStatus: 'requested',
      toStatus: 'allocated',
      actorId: options.ownerId ?? options.agentId ?? null,
      commitHash: allocated.commitHash,
      sourceHash: allocated.sourceHash,
      note: `Allocated (${allocated.isolationMode}, policy=${allocated.rolePolicy})`,
    })

    const active = this.registry.updateWorkspace(allocated.workspaceId, {
      status: 'active',
    })
    this.provenance.record({
      workspaceId: active.workspaceId,
      projectId: active.projectId,
      eventType: 'status_changed',
      fromStatus: 'allocated',
      toStatus: 'active',
      actorId: options.ownerId ?? options.agentId ?? null,
      commitHash: active.commitHash,
      sourceHash: active.sourceHash,
    })

    if (options.sessionId) {
      return this.registry.bindSession(active.workspaceId, options.sessionId)
    }
    return active
  }

  public allocateForSession(opts: {
    repositoryPath: string
    sessionId: string
    parentSessionId?: string
    parentWorkspaceId?: string | null
    agentId?: string
    missionId?: string
    projectId?: string
    projectName?: string
    isolationMode?: WorkspaceAllocationOptions['isolationMode']
    executionProfile?: WorkspaceAllocationOptions['executionProfile']
    ownerId?: string | null
    orgId?: string | null
    ttlMs?: number | null
    metadata?: Record<string, unknown>
  }): WorkspaceContext {
    const project = this.registry.registerProject({
      id: opts.projectId,
      name: opts.projectName,
      repoPath: opts.repositoryPath,
      ownerId: opts.ownerId ?? null,
      orgId: opts.orgId ?? null,
      source: 'user',
    })

    return this.createWorkspace({
      projectId: project.id,
      projectName: project.name,
      repositoryPath: project.canonicalPath,
      parentWorkspaceId: opts.parentWorkspaceId ?? null,
      sessionId: opts.sessionId,
      parentSessionId: opts.parentSessionId,
      agentId: opts.agentId,
      missionId: opts.missionId,
      isolationMode: opts.isolationMode,
      rolePolicy: resolveRolePolicyForAgent(opts.agentId),
      executionProfile: opts.executionProfile,
      ownerId: opts.ownerId ?? null,
      orgId: opts.orgId ?? null,
      ttlMs: opts.ttlMs,
      metadata: opts.metadata,
    })
  }

  public getWorkspace(workspaceId: string, actor?: WorkspaceActor): WorkspaceContext | undefined {
    const ws = this.registry.getWorkspace(workspaceId)
    if (!ws) return undefined
    if (actor) assertWorkspaceAccess(ws, actor, 'workspace')
    return ws
  }

  public getWorkspaceForSession(
    sessionId: string,
    actor?: WorkspaceActor,
  ): WorkspaceContext | undefined {
    const ws = this.registry.getWorkspaceBySession(sessionId)
    if (!ws) return undefined
    if (actor) assertWorkspaceAccess(ws, actor, 'workspace')
    return ws
  }

  public listWorkspaces(
    filter?: {
      projectId?: string
      missionId?: string
      sessionId?: string
      status?: WorkspaceLifecycleStatus
      includeArchived?: boolean
    },
    actor?: WorkspaceActor,
  ): WorkspaceContext[] {
    const list = this.registry.listWorkspaces(filter)
    if (!actor) return list
    return list.filter((ws) => canAccessWorkspace(ws, actor))
  }

  public updateStatus(
    workspaceId: string,
    status: WorkspaceLifecycleStatus,
    opts?: { actorId?: string | null; reason?: string | null; actor?: WorkspaceActor },
  ): WorkspaceContext {
    const ws = this.registry.getWorkspace(workspaceId)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    if (opts?.actor) {
      assertWorkspaceAccess(ws, opts.actor, 'workspace')
    }
    if (!isValidTransition(ws.status, status)) {
      throw new WorkspaceLifecycleError(
        `Invalid workspace status transition: "${ws.status}" -> "${status}"`,
        409,
      )
    }

    const updated = this.registry.updateWorkspace(workspaceId, {
      status,
      failureReason: status === 'failed' ? (opts?.reason ?? ws.failureReason ?? null) : ws.failureReason,
      archivedAt: status === 'archived' ? Date.now() : ws.archivedAt,
    })

    this.provenance.record({
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      eventType: 'status_changed',
      fromStatus: ws.status,
      toStatus: status,
      actorId: opts?.actorId ?? null,
      commitHash: updated.commitHash,
      sourceHash: updated.sourceHash,
      note: opts?.reason ?? null,
    })

    return updated
  }

  public bindSession(workspaceId: string, sessionId: string): WorkspaceContext {
    const ws = this.registry.getWorkspace(workspaceId)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    if (ws.sessionId && ws.sessionId !== sessionId) {
      throw new WorkspaceLifecycleError(
        `Workspace ${workspaceId} is already bound to session ${ws.sessionId}`,
        409,
      )
    }
    const updated = this.registry.bindSession(workspaceId, sessionId)
    this.provenance.record({
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      eventType: 'session_bound',
      actorId: sessionId,
      commitHash: updated.commitHash,
      sourceHash: updated.sourceHash,
      note: `Bound to session ${sessionId}`,
    })
    return updated
  }

  /**
   * Prevent mid-session workspace/project switching once a session is bound.
   */
  public assertSessionWorkspaceImmutable(
    sessionId: string,
    attempted: { cwd?: string; workspaceId?: string; projectId?: string },
  ): void {
    const bound = this.registry.getWorkspaceBySession(sessionId)
    if (!bound) return
    if (attempted.workspaceId && attempted.workspaceId !== bound.workspaceId) {
      throw new WorkspaceLifecycleError(
        `Session ${sessionId} is locked to workspace ${bound.workspaceId}; cannot switch to ${attempted.workspaceId}`,
        409,
      )
    }
    if (attempted.projectId && attempted.projectId !== bound.projectId) {
      throw new WorkspaceLifecycleError(
        `Session ${sessionId} is locked to project ${bound.projectId}; cannot switch to ${attempted.projectId}`,
        409,
      )
    }
    if (attempted.cwd) {
      const target = resolveCanonicalPath(attempted.cwd)
      const boundWork = resolveCanonicalPath(bound.workingDirectory)
      const boundRepo = resolveCanonicalPath(bound.repositoryPath)
      if (target !== boundWork && target !== boundRepo) {
        throw new WorkspaceLifecycleError(
          `Session ${sessionId} is locked to workspace directory ${bound.workingDirectory}; cannot switch cwd to ${attempted.cwd}`,
          409,
        )
      }
    }
  }

  // ── Review, Evaluation & Promotion ──────────────────────────────────────

  public createReviewSnapshot(
    candidateWorkspaceId: string,
    opts?: { reviewerAgentId?: string; actor?: WorkspaceActor },
  ): WorkspaceContext {
    const candidate = this.getWorkspace(candidateWorkspaceId, opts?.actor)
    if (!candidate) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${candidateWorkspaceId}`, 404)
    }
    return WorkspaceIntegration.createReviewSnapshot(
      candidate,
      this.allocator,
      this.registry,
      this.provenance,
      {
        reviewerAgentId: opts?.reviewerAgentId,
        actorId: opts?.actor?.ownerId ?? null,
      },
    )
  }

  public recordEvaluation(
    workspaceId: string,
    opts?: {
      expectedSourceHash?: string
      evidence?: Record<string, unknown>
      actor?: WorkspaceActor
    },
  ): WorkspaceContext {
    const ws = this.getWorkspace(workspaceId, opts?.actor)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    return WorkspaceIntegration.recordEvaluation(ws, this.registry, this.provenance, {
      expectedSourceHash: opts?.expectedSourceHash,
      actorId: opts?.actor?.ownerId ?? null,
      evidence: opts?.evidence,
    })
  }

  public getDiff(workspaceId: string, actor?: WorkspaceActor): WorkspaceDiffResult {
    const ws = this.getWorkspace(workspaceId, actor)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    return WorkspaceIntegration.getDiff(ws)
  }

  public promoteWorkspace(
    workspaceId: string,
    opts?: PromoteOptions & { actor?: WorkspaceActor },
  ): PromoteResult {
    const ws = this.getWorkspace(workspaceId, opts?.actor)
    if (!ws) {
      return { ok: false, error: `Workspace not found: ${workspaceId}` }
    }
    const result = WorkspaceIntegration.promote(ws, opts)
    if (!result.ok) {
      return result
    }

    if (isValidTransition(ws.status, 'promoted')) {
      this.registry.updateWorkspace(ws.workspaceId, { status: 'promoted' })
    }
    this.provenance.record({
      workspaceId: ws.workspaceId,
      projectId: ws.projectId,
      eventType: 'promoted',
      fromStatus: ws.status,
      toStatus: 'promoted',
      actorId: opts?.actorId ?? opts?.actor?.ownerId ?? null,
      commitHash: result.promotedCommit ?? ws.commitHash,
      sourceHash: ws.evaluatedSourceHash ?? ws.sourceHash,
      note: 'Promoted candidate changes to repository',
    })
    return result
  }

  // ── Disposal & Recovery ─────────────────────────────────────────────────

  public removeWorkspace(workspaceId: string, actor?: WorkspaceActor): boolean {
    const ws = this.registry.getWorkspace(workspaceId)
    if (!ws) return false
    if (actor) assertWorkspaceAccess(ws, actor, 'workspace')

    const attempts = (ws.cleanupAttempts ?? 0) + 1
    this.registry.updateWorkspace(workspaceId, {
      cleanupStatus: 'pending',
      cleanupAttempts: attempts,
    })

    const disposed = this.allocator.dispose(ws)
    if (!disposed.ok) {
      this.registry.updateWorkspace(workspaceId, {
        cleanupStatus: 'failed',
        cleanupAttempts: attempts,
        cleanupError: disposed.error ?? 'Failed to remove workspace directory',
      })
      this.provenance.record({
        workspaceId: ws.workspaceId,
        projectId: ws.projectId,
        eventType: 'cleanup_failed',
        note: disposed.error ?? 'Failed to remove workspace directory',
      })
      return false
    }

    this.provenance.record({
      workspaceId: ws.workspaceId,
      projectId: ws.projectId,
      eventType: 'cleanup_succeeded',
      fromStatus: ws.status,
      toStatus: 'archived',
      note: `Disposed cleanly on attempt ${attempts}`,
    })
    this.registry.deleteWorkspace(workspaceId)
    return true
  }

  public recoverOnStartup(now = Date.now()): RecoveryReport {
    return this.recovery.recoverOnStartup(now)
  }

  public retryFailedCleanups(): { cleaned: number; failed: number } {
    return this.recovery.retryFailedCleanups()
  }

  public recoverOrphanedWorkspaces(): number {
    const report = this.recovery.recoverOnStartup()
    return report.expiredCount + report.missingCount + report.cleanedCount + report.prunedDirs
  }

  public getProvenance(workspaceId: string, actor?: WorkspaceActor): ProvenanceEvent[] {
    const ws = this.registry.getWorkspace(workspaceId)
    if (ws && actor) assertWorkspaceAccess(ws, actor, 'workspace')
    return this.provenance.listForWorkspace(workspaceId)
  }
}

export const defaultWorkspaceManager = new WorkspaceManager()
