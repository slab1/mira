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
  freezeWorkspaceContext,
  resolveRolePolicyForAgent,
  type WorkspaceAllocationOptions,
  type WorkspaceContext,
  type WorkspaceExecutionProfile,
  type WorkspaceIsolationMode,
  type WorkspaceRolePolicy,
} from './context.js'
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
import { computeDirectoryHash } from './provenance.js'

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

export interface DisposeResult {
  ok: boolean
  error?: string
}

export class WorkspaceAllocator {
  readonly baseStorageDir: string
  private readonly sandbox?: ContainerSandbox

  constructor(baseStorageDir?: string, sandbox?: ContainerSandbox) {
    this.baseStorageDir = baseStorageDir
      ? path.resolve(baseStorageDir)
      : path.join(os.tmpdir(), 'mira-workspaces')
    this.sandbox = sandbox
    if (!fs.existsSync(this.baseStorageDir)) {
      fs.mkdirSync(this.baseStorageDir, { recursive: true })
    }
  }

  /**
   * Allocate a workspace matching role policy, isolation mode, and execution profile.
   */
  public allocate(options: WorkspaceAllocationOptions): WorkspaceContext {
    const workspaceId = `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const repoPath = resolveCanonicalPath(options.repositoryPath)
    if (!fs.existsSync(repoPath)) {
      throw new Error(`Repository path does not exist: ${repoPath}`)
    }

    const rolePolicy: WorkspaceRolePolicy =
      options.rolePolicy ?? resolveRolePolicyForAgent(options.agentId)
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

    const gitMeta = getGitHeadAndBranch(repoPath)
    const currentBranch = options.branch || gitMeta.branch || 'main'
    const currentCommit = options.commitHash || gitMeta.commitHash || 'HEAD'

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
          branchName: `mira/lane-${workspaceId}`,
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

    const now = Date.now()
    const sourceHash = computeDirectoryHash(workingDirectory)
    const expiresAt =
      options.ttlMs === null ? null : now + (options.ttlMs ?? DEFAULT_TTL_MS)

    return freezeWorkspaceContext({
      workspaceId,
      projectId: options.projectId,
      projectName: options.projectName ?? (path.basename(repoPath) || options.projectId || 'workspace'),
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
      metadata: options.metadata ?? {},
    })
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
