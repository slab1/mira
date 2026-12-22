/**
 * Unified Workspace Manager
 * Facade combining project registry, isolated agent workspace allocation,
 * strict lifecycle transition enforcement, session immutability binding,
 * provenance tracking, review snapshots, evaluation binding, promotion, and recovery.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ContainerSandbox } from '../sandbox/isolation.js'
import { cleanupWorkspaceSandboxDirs } from '../sandbox/rootfs-manager.js'
import {
  defaultSandboxSessionManager,
  disposeWorkspaceViaSidecar,
  resolveSidecarEndpoint,
} from '../sandbox/session-manager.js'
import type { MiraDB } from '../storage/db.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { defaultEgressProxyRegistry } from './egress-proxy.js'
import { maxAutonomyForRole, minAutonomyLevel, type AutonomyLevel } from './agent-capabilities.js'
import { WorkspaceAllocator } from './allocator.js'
import {
  generateWorkspaceAttestation,
  type WorkspaceAttestation,
} from './attestation.js'
import {
  isValidTransition,
  resolveRolePolicyForAgent,
  type ProjectRecord,
  type ProvenanceEvent,
  type WorkspaceAllocationOptions,
  type WorkspaceContext,
  type WorkspaceDiffResult,
  type WorkspaceIsolationMode,
  type WorkspaceLifecycleStatus,
  type WorkspaceRolePolicy,
} from './context.js'
import {
  attachL5LeaseStore,
  authorizeAndIssueL5Lease,
  listL5Leases,
  renewL5Lease,
  revokeL5Lease,
  type L5MaintainerLease,
} from './credential-broker.js'
import {
  copyFilteredDirectory,
  createGitWorktree,
  isGitRepo,
  isWithinDirectory,
  resolveCanonicalPath,
} from './isolation.js'
import { isolationAudit, recordIsolationAudit } from './isolation-audit.js'
import {
  assertCanEscalateWorkspace,
  assertWorkspaceAccess,
  canAccessWorkspace,
  WorkspaceAuthorizationError,
  WorkspaceLifecycleError,
  type WorkspaceActor,
} from './permissions.js'
import { computeDirectoryHash, WorkspaceProvenanceStore } from './provenance.js'
import { WorkspaceIntegration, type PromoteOptions, type PromoteResult } from './integration.js'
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
    if (opts.db) {
      isolationAudit.attach({ db: opts.db })
      attachL5LeaseStore(opts.db)
    }
  }

  // ── Project Registration ────────────────────────────────────────────────

  public registerProject(input: {
    id?: string
    name?: string
    repoPath: string
    gitRemote?: string | null
    ownerId?: string | null
    orgId?: string | null
    source?: 'user' | 'env' | 'system'
    trustedOrigin?: boolean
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
    let project = this.registry.getProject(options.projectId)
    if (!project) {
      project = this.registry.registerProject({
        id: options.projectId,
        name: options.projectName,
        repoPath: options.repositoryPath,
        ownerId: options.ownerId ?? null,
        orgId: options.orgId ?? null,
        source: options.isMiraCoreDev ? 'system' : 'user',
        trustedOrigin: options.trustedOrigin,
      })
    }

    const allocated = this.allocator.allocate({
      ...options,
      provenance: options.provenance ?? project.provenance,
    })
    this.allocator.markAllocationActive(allocated.workspaceId)
    try {
      this.registry.saveWorkspace(allocated)
    } finally {
      this.allocator.clearAllocationActive(allocated.workspaceId)
    }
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
    rolePolicy?: WorkspaceRolePolicy
    autonomyLevel?: AutonomyLevel
    trustClass?: WorkspaceAllocationOptions['trustClass']
    trustedOrigin?: boolean
    isMiraCoreDev?: boolean
    l5LeaseId?: string | null
    branch?: string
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
      trustedOrigin: opts.trustedOrigin,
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
      rolePolicy: opts.rolePolicy ?? resolveRolePolicyForAgent(opts.agentId),
      autonomyLevel: opts.autonomyLevel,
      trustClass: opts.trustClass,
      provenance: project.provenance,
      trustedOrigin: opts.trustedOrigin,
      isMiraCoreDev: opts.isMiraCoreDev,
      l5LeaseId: opts.l5LeaseId,
      branch: opts.branch,
      executionProfile: opts.executionProfile,
      ownerId: opts.ownerId ?? null,
      orgId: opts.orgId ?? null,
      ttlMs: opts.ttlMs,
      metadata: opts.metadata,
    })
  }

  /**
   * Stage 2: Escalate a read-only (`L0`) session workspace into an isolated
   * writable workspace (`L1`–`L2`) when the task explicitly requires modification.
   * Refuses self-escalation above role ceiling, L5 elevation, or immutable snapshots.
   */
  public escalateWorkspaceForWrite(
    workspaceId: string,
    opts?: {
      requestedLevel?: AutonomyLevel
      reason?: string
      actor?: WorkspaceActor
      initiatedByAgent?: boolean
    },
  ): WorkspaceContext {
    const ws = this.getWorkspace(workspaceId, opts?.actor)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    if (ws.rolePolicy === 'review-snapshot') {
      throw new WorkspaceAuthorizationError('Pinned review-snapshot workspaces cannot be escalated for writing')
    }

    const requestedLevel: AutonomyLevel = opts?.requestedLevel ?? 'L2'
    if (requestedLevel === 'L5') {
      assertCanEscalateWorkspace(ws, requestedLevel, {
        initiatedByAgent: opts?.initiatedByAgent,
        l5Authorized: false,
      })
    }

    const roleCeiling = maxAutonomyForRole(ws.agentId, { allowL5: Boolean(ws.isMiraCoreDev) })
    const currentLevel: AutonomyLevel = ws.autonomyLevel ?? (ws.rolePolicy === 'readonly' ? 'L0' : 'L2')
    if (opts?.initiatedByAgent) {
      assertCanEscalateWorkspace(ws, requestedLevel, { initiatedByAgent: true, l5Authorized: false })
    }

    const effectiveLevel = minAutonomyLevel(requestedLevel, roleCeiling)
    if (effectiveLevel === 'L0') {
      throw new WorkspaceAuthorizationError(
        `Agent role "${ws.agentId ?? 'readonly'}" is restricted to L0 readonly and cannot escalate to writable`,
      )
    }

    let workingDirectory = ws.workingDirectory
    let isolationMode: WorkspaceIsolationMode = ws.isolationMode
    if (ws.isolationMode === 'shared-readonly' || resolveCanonicalPath(ws.workingDirectory) === resolveCanonicalPath(ws.repositoryPath)) {
      const targetDir = path.join(this.allocator.baseStorageDir, `${ws.workspaceId}_rw`)
      const resolvedWorkingDir = path.resolve(targetDir)
      if (!isWithinDirectory(resolvedWorkingDir, this.allocator.baseStorageDir)) {
        throw new Error('Security violation: Escalated workspace escapes base storage directory')
      }
      if (!fs.existsSync(resolvedWorkingDir)) {
        const repoIsGit = isGitRepo(ws.repositoryPath)
        if (repoIsGit) {
          const wt = createGitWorktree({
            repoPath: ws.repositoryPath,
            targetDir: resolvedWorkingDir,
            branchName: `mira/lane-${ws.workspaceId}`,
            commitHash: ws.commitHash,
          })
          if (wt.ok) {
            isolationMode = 'worktree'
          } else {
            copyFilteredDirectory(ws.repositoryPath, resolvedWorkingDir, resolvedWorkingDir)
            isolationMode = 'copy'
          }
        } else {
          copyFilteredDirectory(ws.repositoryPath, resolvedWorkingDir, resolvedWorkingDir)
          isolationMode = 'copy'
        }
      }
      workingDirectory = resolveCanonicalPath(resolvedWorkingDir)
    }

    const nextSourceHash = computeDirectoryHash(workingDirectory)
    const baseRepoHash =
      typeof ws.metadata?.baseRepoHash === 'string' && ws.metadata.baseRepoHash.trim()
        ? ws.metadata.baseRepoHash
        : computeDirectoryHash(ws.repositoryPath)
    const updated = this.registry.updateWorkspace(ws.workspaceId, {
      workingDirectory,
      isolationMode,
      rolePolicy: 'writable',
      autonomyLevel: effectiveLevel,
      sourceHash: nextSourceHash,
      metadata: {
        ...(ws.metadata ?? {}),
        baseRepoHash,
        escalatedFrom: currentLevel,
        escalationReason: opts?.reason ?? 'explicit task write escalation',
      },
    })

    if (updated.sessionId) {
      this.registry.bindSession(updated.workspaceId, updated.sessionId)
    }

    this.provenance.record({
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      eventType: 'escalated',
      fromStatus: ws.status,
      toStatus: updated.status,
      actorId: opts?.actor?.ownerId ?? updated.ownerId ?? null,
      sourceHash: nextSourceHash,
      note: `Escalated ${currentLevel} -> ${effectiveLevel} (${isolationMode}): ${opts?.reason ?? 'task write required'}`,
    })

    recordIsolationAudit({
      category: 'capability-escalation',
      action: 'workspace_escalated_for_write',
      allowed: true,
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      sessionId: updated.sessionId,
      agentId: updated.agentId,
      autonomyLevel: effectiveLevel,
      reason: opts?.reason ?? 'explicit write escalation',
    })

    return updated
  }

  /**
   * L5 Mira Core Development Workspace — requires authenticated maintainer
   * authorization + explicit opt-in and runs strictly on a dedicated
   * `mira/dev-*` feature branch (never `main`/`master`).
   */
  public createMiraDevWorkspace(opts: {
    maintainerToken?: string
    actorId?: string | null
    actorRole?: string | null
    branch?: string
    optIn?: boolean
    ttlMs?: number
    sessionId?: string
  }): { workspace: WorkspaceContext; lease: L5MaintainerLease } {
    const lease = authorizeAndIssueL5Lease({
      maintainerToken: opts.maintainerToken,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      branch: opts.branch,
      sessionId: opts.sessionId ?? null,
      optIn: opts.optIn,
      ttlMs: opts.ttlMs,
    })

    const miraRoot = resolveCanonicalPath(resolveMiraRepoRoot())
    const project = this.registry.registerProject({
      id: 'proj_mira_core_dev',
      name: 'Mira Core Development',
      repoPath: miraRoot,
      ownerId: lease.actorId,
      source: 'system',
    })

    const workspace = this.createWorkspace({
      projectId: project.id,
      projectName: project.name,
      repositoryPath: miraRoot,
      branch: lease.branch,
      sessionId: opts.sessionId,
      agentId: 'mira-maintainer',
      rolePolicy: 'writable',
      autonomyLevel: 'L5',
      trustClass: 'self-improvement',
      isMiraCoreDev: true,
      l5LeaseId: lease.leaseId,
      isolationMode: isGitRepo(miraRoot) ? 'worktree' : 'copy',
      ownerId: lease.actorId,
      ttlMs: opts.ttlMs,
      metadata: {
        l5LeaseId: lease.leaseId,
        l5Branch: lease.branch,
        kind: 'mira-core-dev',
      },
    })

    return { workspace, lease }
  }

  /**
   * Immediately revoke an active L5 maintainer lease and suspend/fail
   * any associated Mira Core development workspaces.
   */
  public revokeMiraDevWorkspace(workspaceIdOrLeaseId: string, reason = 'revoked by maintainer'): boolean {
    let revoked = revokeL5Lease(workspaceIdOrLeaseId, reason)
    const all = this.registry.listWorkspaces({ includeArchived: true })
    for (const ws of all) {
      if (ws.workspaceId === workspaceIdOrLeaseId || ws.l5LeaseId === workspaceIdOrLeaseId) {
        if (ws.l5LeaseId) {
          revoked = revokeL5Lease(ws.l5LeaseId, reason) || revoked
        }
        if (isValidTransition(ws.status, 'failed')) {
          this.registry.updateWorkspace(ws.workspaceId, {
            status: 'failed',
            failureReason: reason,
          })
          this.provenance.record({
            workspaceId: ws.workspaceId,
            projectId: ws.projectId,
            eventType: 'l5_revoked',
            fromStatus: ws.status,
            toStatus: 'failed',
            note: reason,
          })
        }
      }
    }
    return revoked
  }

  /**
   * Renew an active, unrevoked L5 maintainer lease and synchronize expiresAt
   * on bound Mira Core dev workspaces.
   */
  public renewMiraDevWorkspace(
    workspaceIdOrLeaseId: string,
    opts?: { ttlMs?: number; actorId?: string | null },
  ): { lease: L5MaintainerLease; workspace: WorkspaceContext | null } {
    const all = this.registry.listWorkspaces({ includeArchived: true })
    const matchingWs = all.find(
      (ws) => ws.workspaceId === workspaceIdOrLeaseId || ws.l5LeaseId === workspaceIdOrLeaseId,
    )
    const targetLeaseId = matchingWs?.l5LeaseId ?? workspaceIdOrLeaseId
    const lease = renewL5Lease(targetLeaseId, {
      ttlMs: opts?.ttlMs,
      renewedBy: opts?.actorId ?? 'maintainer',
    })

    let updatedWs: WorkspaceContext | null = null
    for (const ws of all) {
      if (ws.l5LeaseId === lease.leaseId || ws.workspaceId === workspaceIdOrLeaseId) {
        updatedWs = this.registry.updateWorkspace(ws.workspaceId, {
          expiresAt: lease.expiresAt,
        })
        this.provenance.record({
          workspaceId: ws.workspaceId,
          projectId: ws.projectId,
          eventType: 'status_changed',
          fromStatus: ws.status,
          toStatus: updatedWs.status,
          actorId: opts?.actorId ?? 'maintainer',
          note: `L5 lease ${lease.leaseId} renewed until ${new Date(lease.expiresAt).toISOString()}`,
        })
      }
    }
    return { lease, workspace: updatedWs }
  }

  /**
   * Renew lease TTL for standard isolated workspaces (non-L5).
   */
  public renewWorkspaceLease(
    workspaceId: string,
    opts?: { ttlMs?: number; actor?: WorkspaceActor },
  ): WorkspaceContext {
    const ws = this.getWorkspace(workspaceId, opts?.actor)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    if (ws.isMiraCoreDev || ws.l5LeaseId || ws.autonomyLevel === 'L5') {
      throw new WorkspaceAuthorizationError(
        'L5 Mira Dev workspaces must be renewed via /workspaces/mira-dev/:id/renew with maintainer credentials',
      )
    }
    if (['archived', 'failed', 'rejected', 'promoted'].includes(ws.status)) {
      throw new WorkspaceLifecycleError(
        `Cannot renew workspace in terminal status "${ws.status}"`,
        409,
      )
    }
    const now = Date.now()
    if (typeof ws.expiresAt === 'number' && ws.expiresAt <= now) {
      throw new WorkspaceLifecycleError(`Workspace ${workspaceId} lease has already expired`, 409)
    }
    const ttlRaw = opts?.ttlMs ?? 60 * 60 * 1000
    const clampedTtl = Math.max(60_000, Math.min(ttlRaw, 7 * 24 * 60 * 60 * 1000))
    const nextExpiresAt = Math.min(
      now + 7 * 24 * 60 * 60 * 1000,
      Math.max(ws.expiresAt ?? now, now) + clampedTtl,
    )
    const updated = this.registry.updateWorkspace(workspaceId, { expiresAt: nextExpiresAt })
    this.provenance.record({
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      eventType: 'status_changed',
      fromStatus: ws.status,
      toStatus: updated.status,
      actorId: opts?.actor?.ownerId ?? null,
      note: `Workspace lease renewed until ${new Date(nextExpiresAt).toISOString()}`,
    })
    return updated
  }

  /**
   * List L5 maintainer leases paired with their Mira Dev workspace status (if any).
   */
  public listMiraDevLeases(opts?: { includeRevoked?: boolean }): Array<
    L5MaintainerLease & {
      workspaceId: string | null
      workspaceStatus: string | null
      expired: boolean
    }
  > {
    const leases = listL5Leases(opts)
    const allWorkspaces = this.registry.listWorkspaces({ includeArchived: true })
    const now = Date.now()
    return leases.map((lease) => {
      const ws = allWorkspaces.find((w) => w.l5LeaseId === lease.leaseId)
      return {
        ...lease,
        workspaceId: ws?.workspaceId ?? null,
        workspaceStatus: ws?.status ?? null,
        expired: lease.expiresAt <= now,
      }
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

    const effectiveActorId = opts?.actorId ?? opts?.actor?.ownerId ?? null
    if (status === 'approved') {
      const approverNorm = effectiveActorId?.trim().toLowerCase()
      const authorNorm = ws.agentId?.trim().toLowerCase()
      if (approverNorm && (approverNorm === 'self' || (authorNorm && approverNorm === authorNorm))) {
        throw new WorkspaceAuthorizationError(
          `Self-approval forbidden: actor "${effectiveActorId}" cannot approve own candidate workspace ${workspaceId}`,
        )
      }
    }

    const updated = this.registry.updateWorkspace(workspaceId, {
      status,
      failureReason: status === 'failed' ? (opts?.reason ?? ws.failureReason ?? null) : ws.failureReason,
      archivedAt: status === 'archived' ? Date.now() : ws.archivedAt,
      ...(status === 'approved'
        ? {
            metadata: {
              ...(ws.metadata ?? {}),
              approvedBy: effectiveActorId,
              approvedAt: Date.now(),
            },
          }
        : {}),
    })

    this.provenance.record({
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      eventType: 'status_changed',
      fromStatus: ws.status,
      toStatus: status,
      actorId: effectiveActorId,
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
      if (!isWithinDirectory(target, boundWork) && !isWithinDirectory(target, boundRepo)) {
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
      actorId?: string | null
      actor?: WorkspaceActor
    },
  ): WorkspaceContext {
    const ws = this.getWorkspace(workspaceId, opts?.actor)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${workspaceId}`, 404)
    }
    return WorkspaceIntegration.recordEvaluation(ws, this.registry, this.provenance, {
      expectedSourceHash: opts?.expectedSourceHash,
      actorId: opts?.actorId ?? opts?.actor?.ownerId ?? null,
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
    const provenanceEvents = this.provenance.listForWorkspace(ws.workspaceId)
    const result = WorkspaceIntegration.promote(ws, {
      actorId: opts?.actorId ?? opts?.actor?.ownerId ?? null,
      actorRole: opts?.actorRole ?? opts?.actor?.role ?? null,
      expectedBaseHash: opts?.expectedBaseHash,
      provenanceEvents,
    })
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
    // Best-effort async teardown of warm sandbox container, egress proxy socket, and scratch dirs
    void defaultSandboxSessionManager.disposeWorkspace(workspaceId)
    void disposeWorkspaceViaSidecar(resolveSidecarEndpoint(), workspaceId)
    void defaultEgressProxyRegistry.disposeWorkspace(workspaceId)
    cleanupWorkspaceSandboxDirs(workspaceId)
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

  public getAttestation(workspaceId: string, actor?: WorkspaceActor): WorkspaceAttestation | undefined {
    const ws = this.getWorkspace(workspaceId, actor)
    if (!ws) return undefined
    const events = this.provenance.listForWorkspace(ws.workspaceId)
    return generateWorkspaceAttestation(ws, events)
  }
}

export const defaultWorkspaceManager = new WorkspaceManager()
