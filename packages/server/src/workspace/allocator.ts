/**
 * Workspace Allocator
 * Creates and assigns isolated execution workspaces for implementation lanes
 * using Git worktrees or safe directory copies, with secure path validation.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { WorkspaceContext, WorkspaceAllocationOptions } from './context';

export class WorkspaceAllocator {
  private baseStorageDir: string;

  constructor(baseStorageDir: string = path.join(process.cwd(), '.mira', 'workspaces')) {
    this.baseStorageDir = baseStorageDir;
    if (!fs.existsSync(this.baseStorageDir)) {
      fs.mkdirSync(this.baseStorageDir, { recursive: true });
    }
  }

  /**
   * Allocate an isolated workspace based on requested options.
   */
  public allocate(options: WorkspaceAllocationOptions): WorkspaceContext {
    const workspaceId = `ws_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const isolationMode = options.isolationMode || 'worktree';
    const repoPath = path.resolve(options.repositoryPath);

    if (!fs.existsSync(repoPath)) {
      throw new Error(`Repository path does not exist: ${repoPath}`);
    }

    const workingDirectory = path.join(this.baseStorageDir, workspaceId);

    // Ensure path confinement and security
    const resolvedWorkingDir = path.resolve(workingDirectory);
    if (!resolvedWorkingDir.startsWith(path.resolve(this.baseStorageDir))) {
      throw new Error('Security violation: Workspace path escapes base storage directory.');
    }

    let currentBranch = options.branch || 'main';
    let currentCommit = options.commitHash || '';

    try {
      if (fs.existsSync(path.join(repoPath, '.git'))) {
        if (!currentCommit) {
          currentCommit = execSync('git rev-parse HEAD', { cwd: repoPath, encoding: 'utf-8' }).trim();
        }
        if (!options.branch) {
          currentBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: repoPath, encoding: 'utf-8' }).trim();
        }

        if (isolationMode === 'worktree') {
          const worktreeBranch = `mira/lane-${workspaceId}`;
          execSync(`git worktree add -b ${worktreeBranch} ${resolvedWorkingDir} ${currentCommit}`, {
            cwd: repoPath,
            stdio: 'pipe',
          });
        } else {
          this.copyFilteredDirectory(repoPath, resolvedWorkingDir);
        }
      } else {
        this.copyFilteredDirectory(repoPath, resolvedWorkingDir);
      }
    } catch (err: any) {
      console.error(`Failed to allocate workspace via ${isolationMode}:`, err.message);
      if (isolationMode === 'worktree') {
        try {
          this.copyFilteredDirectory(repoPath, resolvedWorkingDir);
        } catch (copyErr: any) {
          throw new Error(`Workspace allocation failed: ${copyErr.message}`);
        }
      } else {
        throw err;
      }
    }

    return {
      workspaceId,
      projectId: options.projectId,
      projectName: options.projectName,
      repositoryPath: repoPath,
      workingDirectory: resolvedWorkingDir,
      branch: currentBranch,
      commitHash: currentCommit,
      sessionId: options.sessionId,
      agentId: options.agentId,
      missionId: options.missionId,
      isolationMode,
      status: 'allocated',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ownerId: options.ownerId,
      metadata: options.metadata || {},
    };
  }

  /**
   * Cleanup / dispose an allocated workspace safely.
   */
  public dispose(context: WorkspaceContext): void {
    try {
      const resolvedDir = path.resolve(context.workingDirectory);
      if (!resolvedDir.startsWith(path.resolve(this.baseStorageDir))) {
        throw new Error('Security violation: Cannot dispose path outside workspace storage.');
      }

      if (context.isolationMode === 'worktree' && fs.existsSync(context.repositoryPath)) {
        try {
          execSync(`git worktree remove --force ${resolvedDir}`, {
            cwd: context.repositoryPath,
            stdio: 'pipe',
          });
        } catch {
          // Ignore worktree prune errors if already removed
        }
      }

      if (fs.existsSync(resolvedDir)) {
        fs.rmSync(resolvedDir, { recursive: true, force: true });
      }
    } catch (err: any) {
      console.error(`Error disposing workspace ${context.workspaceId}:`, err.message);
    }
  }

  private copyFilteredDirectory(src: string, dest: string): void {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }
    const entries = fs.readdirSync(src, { withFileTypes: true });
    const ignoreList = new Set(['.git', 'node_modules', 'dist', '.turbo', 'coverage', '.mira', 'data']);

    for (const entry of entries) {
      if (ignoreList.has(entry.name)) continue;
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        this.copyFilteredDirectory(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}
