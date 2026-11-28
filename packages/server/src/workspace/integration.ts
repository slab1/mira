/**
 * Workspace Integration & Promotion
 * Handles candidate review, diff generation, evidence collection, and merging/promotion into the main repository.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { WorkspaceContext } from './context';

export interface WorkspaceDiffResult {
  filesChanged: string[];
  diffOutput: string;
}

export class WorkspaceIntegration {
  public static getDiff(context: WorkspaceContext): WorkspaceDiffResult {
    const cwd = context.workingDirectory;
    if (!fs.existsSync(cwd)) {
      return { filesChanged: [], diffOutput: 'Workspace directory does not exist.' };
    }

    try {
      if (fs.existsSync(path.join(cwd, '.git')) || context.isolationMode === 'worktree') {
        const diffOutput = execSync('git diff', { cwd, encoding: 'utf-8' }).trim();
        const statusOutput = execSync('git status --porcelain', { cwd, encoding: 'utf-8' }).trim();
        const filesChanged = statusOutput
          .split('\n')
          .filter(Boolean)
          .map((line) => line.substring(3).trim());

        return { filesChanged, diffOutput };
      } else {
        return { filesChanged: ['(Non-git workspace changes)'], diffOutput: 'Unable to compute git diff for non-git workspace.' };
      }
    } catch (err: any) {
      return { filesChanged: [], diffOutput: `Error computing diff: ${err.message}` };
    }
  }

  public static promote(context: WorkspaceContext): boolean {
    try {
      const repoPath = context.repositoryPath;
      if (!fs.existsSync(repoPath)) {
        throw new Error(`Main repository path not found: ${repoPath}`);
      }

      if (context.isolationMode === 'worktree') {
        const cwd = context.workingDirectory;
        execSync('git add -A', { cwd, stdio: 'pipe' });
        execSync('git commit -m "Mira auto-commit prior to promotion [skip ci]" --allow-empty', {
          cwd,
          stdio: 'pipe',
        });
        const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd, encoding: 'utf-8' }).trim();
        execSync(`git checkout ${context.branch}`, { cwd: repoPath, stdio: 'pipe' });
        execSync(`git merge ${branch} --no-ff -m "Promote workspace ${context.workspaceId}"`, {
          cwd: repoPath,
          stdio: 'pipe',
        });
        return true;
      } else {
        this.copyDirectoryRecursive(context.workingDirectory, repoPath);
        return true;
      }
    } catch (err: any) {
      console.error(`Failed to promote workspace ${context.workspaceId}:`, err.message);
      return false;
    }
  }

  private static copyDirectoryRecursive(src: string, dest: string): void {
    const entries = fs.readdirSync(src, { withFileTypes: true });
    const ignoreList = new Set(['.git', 'node_modules', 'dist', '.turbo', 'coverage', '.mira']);

    for (const entry of entries) {
      if (ignoreList.has(entry.name)) continue;
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        if (!fs.existsSync(destPath)) {
          fs.mkdirSync(destPath, { recursive: true });
        }
        this.copyDirectoryRecursive(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}
