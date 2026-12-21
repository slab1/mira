/**
 * Workspace Allocator
 * Creates and assigns isolated execution workspaces for implementation lanes,
 * shared read-only contexts for research agents, and pinned review snapshots
 * for reviewers — with fail-closed sandbox posture verification and realpath confinement.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ContainerSandbox } from '../sandbox/isolation.js'
import {
  defaultAutonomyForPolicy,
  maxAutonomyForRole,
  minAutonomyLevel,
  type AutonomyLevel,
} from './agent-capabilities.js'
import {
  freezeWorkspaceContext,
  resolveRolePolicyForAgent,
  type WorkspaceAllocationOptions,
  type WorkspaceContext,
  type WorkspaceExecutionProfile,
  type WorkspaceIsolationMode,
  type WorkspaceRolePolicy,
} from './context.js'
import { verifyL5LeaseActive } from './credential-broker.js'
import {
  copyFilteredDirectory,
  createGitWorktree,
  getGitHeadAndBranch,
  isGitRepo,
  isWithinDirectory,
  removeGitWorktree,
  resolveCanonicalPath,
  verifySandboxPosture,
} from './isolation.js'
import { recordIsolationAudit } from './isolation-audit.js'
import { evaluateIsolationPolicy } from './isolation-policy.js'
import { WorkspaceAuthorizationError } from './permissions.js'
import { resolveCanonicalProjectIdentity } from './project-identity.js'
import { computeDirectoryHash } from './provenance.js'

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

export interface DisposeResult {
  ok: boolean
  error?: string
}

export class WorkspaceAllocator {
  readonly baseStorageDir: string
  private readonly sandbox?: ContainerSandbox
  private readonly activeAllocations = new Set<string>()

  constructor(baseStorageDir?: string, sandbox?: ContainerSandbox) {
    this.baseStorageDir = baseStorageDir
      ? path.resolve(baseStorageDir)
      : path.join(os.tmpdir(), 'mira-workspaces')
    this.sandbox = sandbox
    if (!fs.existsSync(this.baseStorageDir)) {
      fs.mkdirSync(this.baseStorageDir, { recursive: true })
    }
  }

  public markAllocationActive(workspaceId: string): void {
    this.activeAllocations.add(workspaceId)
  }

  public clearAllocationActive(workspaceId: string): void {
    this.activeAllocations.delete(workspaceId)
  }

  public isAllocationActive(workspaceId: string): boolean {
    return this.activeAllocations.has(workspaceId)
  }

  /**
   * Allocate a workspace matching role policy, isolation mode, trust class, and autonomy level.
   */
  public allocate(options: WorkspaceAllocationOptions): WorkspaceContext {
    const workspaceId = `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    this.activeAllocations.add(workspaceId)
    let createdWorkingDir: string | null = null
    try {
      const repoPath = resolveCanonicalPath(options.repositoryPath)
      if (!fs.existsSync(repoPath)) {
        throw new Error(`Repository path does not exist: ${repoPath}`)
      }

    const isL5Dev = Boolean(options.isMiraCoreDev)
    const identity = resolveCanonicalProjectIdentity({
      projectId: options.projectId,
      projectName: options.projectName,
      repositoryPath: repoPath,
      source: isL5Dev ? 'system' : 'user',
      trustedOrigin: options.trustedOrigin,
      registered: true,
    })
    const effectiveProvenance = options.provenance ?? identity.provenance

    const rolePolicy: WorkspaceRolePolicy =
      options.rolePolicy ?? resolveRolePolicyForAgent(options.agentId)
    const isEvolutionVariant = options.metadata?.kind === 'evolution-variant'

    // Stage 1: Enforce strict Mira Core protection at allocation time.
    if (identity.isMiraCore && !isL5Dev && !(rolePolicy === 'candidate' && isEvolutionVariant)) {
      recordIsolationAudit({
        category: 'core-protection',
        action: 'allocate_core_denied',
        allowed: false,
        sessionId: options.sessionId ?? null,
        projectId: identity.projectId,
        agentId: options.agentId ?? null,
        reason: 'Ordinary user-project sessions cannot allocate workspaces targeting Mira core repository',
      })
      throw new WorkspaceAuthorizationError(
        'Mira core repository is protected; user-project agents cannot allocate workspaces inside Mira core. Use authenticated L5 maintainer mode.',
      )
    }

    if (isL5Dev) {
      verifyL5LeaseActive(options.l5LeaseId, {
        branch: options.branch,
        sessionId: options.sessionId,
      })
      if (!options.branch || options.branch === 'main' || options.branch === 'master' || !options.branch.startsWith('mira/dev-')) {
        throw new WorkspaceAuthorizationError(
          `L5 Mira development workspace requires a dedicated "mira/dev-*" feature branch (got "${options.branch ?? 'unset'}")`,
        )
      }
    }

    const repoIsGit = isGitRepo(repoPath)

    let isolationMode: WorkspaceIsolationMode
    if (options.isolationMode) {
      isolationMode = options.isolationMode
    } else if (rolePolicy === 'readonly') {
      isolationMode = 'shared-readonly'
    } else if (rolePolicy === 'review-snapshot') {
      isolationMode = repoIsGit ? 'worktree' : 'copy'
    } else {
      isolationMode = repoIsGit ? 'worktree' : 'copy'
    }

    const policyDecision = evaluateIsolationPolicy({
      executionProfile: options.executionProfile,
      repositoryPath: repoPath,
      trustClass: options.trustClass,
      provenance: effectiveProvenance,
      trustedOrigin: options.trustedOrigin,
      registered: true,
      gitRemote: identity.gitRemote,
      isMiraCoreDev: isL5Dev,
      operation: 'file',
    })

    // Verify sandbox posture honestly (fail-closed if sandbox/isolated profile lacks container runtime)
    const executionProfile: WorkspaceExecutionProfile =
      options.executionProfile ??
      (isolationMode === 'sandbox' ? 'isolated-experiment' : 'trusted-local')
    const posture = verifySandboxPosture(
      isolationMode === 'sandbox' && executionProfile === 'trusted-local'
        ? 'isolated-experiment'
        : executionProfile,
      this.sandbox,
    )

    const defaultLevel = defaultAutonomyForPolicy(rolePolicy, isL5Dev)
    const roleCeiling = maxAutonomyForRole(options.agentId, { allowL5: isL5Dev })
    const requestedOrDefault = options.autonomyLevel ?? defaultLevel
    const autonomyLevel: AutonomyLevel =
      rolePolicy === 'candidate'
        ? (options.autonomyLevel ?? 'L3')
        : minAutonomyLevel(requestedOrDefault, isL5Dev ? 'L5' : roleCeiling)

    const gitMeta = getGitHeadAndBranch(repoPath)
    const currentBranch = options.branch || gitMeta.branch || 'main'
    const currentCommit = options.commitHash || gitMeta.commitHash || 'HEAD'
    const baseRepoHash = computeDirectoryHash(repoPath)

    let workingDirectory: string
    if (isolationMode === 'shared-readonly') {
      workingDirectory = repoPath
    } else {
      const candidateDir = path.join(this.baseStorageDir, workspaceId)
      const resolvedWorkingDir = path.resolve(candidateDir)
      if (!isWithinDirectory(resolvedWorkingDir, this.baseStorageDir)) {
        throw new Error('Security violation: Workspace path escapes base storage directory.')
      }

      if (isolationMode === 'worktree' && repoIsGit) {
        const wt = createGitWorktree({
          repoPath,
          targetDir: resolvedWorkingDir,
          branchName: isL5Dev && options.branch ? options.branch : `mira/lane-${workspaceId}`,
          commitHash: currentCommit,
          detached: rolePolicy === 'review-snapshot',
        })
        if (!wt.ok) {
          // Safe fallback to filtered copy if worktree fails (e.g., empty unborn repo)
          copyFilteredDirectory(repoPath, resolvedWorkingDir, resolvedWorkingDir)
          isolationMode = 'copy'
        }
      } else {
        copyFilteredDirectory(repoPath, resolvedWorkingDir, resolvedWorkingDir)
        if (isolationMode === 'worktree' && !repoIsGit) {
          isolationMode = 'copy'
        }
      }

      workingDirectory = resolveCanonicalPath(resolvedWorkingDir)
    }

    const candidateDir = path.join(this.baseStorageDir, workspaceId)
    const resolvedWorkingDir = path.resolve(candidateDir)
    if (isolationMode !== 'shared-readonly') {
      createdWorkingDir = resolvedWorkingDir
    }
    const now = Date.now()
    const sourceHash = computeDirectoryHash(workingDirectory)
    const expiresAt =
      options.ttlMs === null ? null : now + (options.ttlMs ?? DEFAULT_TTL_MS)

    return freezeWorkspaceContext({
      workspaceId,
      projectId: identity.projectId,
      projectName: options.projectName ?? identity.projectName,
      parentWorkspaceId: options.parentWorkspaceId ?? null,
      repositoryPath: repoPath,
      workingDirectory,
      branch: currentBranch,
      commitHash: currentCommit,
      sourceHash,
      evaluatedSourceHash: null,
      sessionId: options.sessionId ?? null,
      parentSessionId: options.parentSessionId ?? null,
      agentId: options.agentId ?? null,
      missionId: options.missionId ?? null,
      ownerId: options.ownerId ?? null,
      orgId: options.orgId ?? null,
      isolationMode,
      rolePolicy,
      autonomyLevel,
      trustClass: policyDecision.trustClass,
      provenance: effectiveProvenance,
      isMiraCoreDev: isL5Dev,
      l5LeaseId: options.l5LeaseId ?? null,
      executionProfile,
      sandboxVerified: posture.verified,
      status: 'allocated',
      cleanupStatus: 'none',
      cleanupAttempts: 0,
      cleanupError: null,
      expiresAt,
      failureReason: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      metadata: {
        ...(options.metadata ?? {}),
        baseRepoHash,
        provenance: effectiveProvenance,
      },
    })
    } catch (err) {
      // Clean up partial directory left by an interrupted/failing allocation
      const dirToClean = createdWorkingDir ?? path.resolve(path.join(this.baseStorageDir, workspaceId))
      if (isWithinDirectory(dirToClean, this.baseStorageDir) && fs.existsSync(dirToClean)) {
        try {
          fs.rmSync(dirToClean, { recursive: true, force: true })
        } catch {}
      }
      throw err
    } finally {
      this.activeAllocations.delete(workspaceId)
    }
  }

  /**
   * Cleanup / dispose an allocated workspace safely, returning honest cleanup status.
   */
  public dispose(context: WorkspaceContext): DisposeResult {
    // Shared read-only points directly to the canonical repository; never delete it!
    if (
      context.isolationMode === 'shared-readonly' ||
      resolveCanonicalPath(context.workingDirectory) ===
        resolveCanonicalPath(context.repositoryPath)
    ) {
      return { ok: true }
    }

    const resolvedDir = path.resolve(context.workingDirectory)
    if (!isWithinDirectory(resolvedDir, this.baseStorageDir)) {
      return {
        ok: false,
        error: 'Security violation: Cannot dispose path outside workspace storage.',
      }
    }

    if (context.isolationMode === 'worktree') {
      return removeGitWorktree(context.repositoryPath, resolvedDir)
    }

    if (fs.existsSync(resolvedDir)) {
      try {
        fs.rmSync(resolvedDir, { recursive: true, force: true })
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    return { ok: true }
  }
}
