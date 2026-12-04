/**
 * Workspace Isolation Primitives
 * Safe argument-array git worktree management, symlink-safe filtered directory copying,
 * canonical path resolution, and fail-closed sandbox posture verification.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  ContainerSandbox,
  defaultRuntimeProbe,
  EXECUTION_PROFILES,
  type ExecutionProfile,
} from '../sandbox/isolation.js'

const COPY_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.turbo',
  'coverage',
  '.mira',
  'data',
  '.mira-test-workspaces',
  'workspaces',
])

export class SandboxIsolationError extends Error {
  readonly status = 403
  readonly code = 'SANDBOX_ISOLATION_UNAVAILABLE'
  constructor(message: string) {
    super(message)
    this.name = 'SandboxIsolationError'
  }
}

export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath)
  try {
    return fs.realpathSync(abs)
  } catch {
    return abs
  }
}

export function isWithinDirectory(candidatePath: string, rootDir: string): boolean {
  const rootReal = resolveCanonicalPath(rootDir)
  const candReal = resolveCanonicalPath(candidatePath)
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep
  return candReal === rootReal || candReal.startsWith(rootWithSep)
}

function validateGitRef(ref: string, label: string): string {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\s\0\n\r~^:?*\[\\]/.test(trimmed)) {
    throw new Error(`Invalid git ${label}: "${ref}"`)
  }
  return trimmed
}

function runGit(
  repoPath: string,
  args: string[],
): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  const res = Bun.spawnSync(['git', '-C', repoPath, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = res.stdout ? new TextDecoder().decode(res.stdout).trim() : ''
  const stderr = res.stderr ? new TextDecoder().decode(res.stderr).trim() : ''
  return {
    ok: res.exitCode === 0,
    stdout,
    stderr,
    exitCode: res.exitCode,
  }
}

export function isGitRepo(dir: string): boolean {
  if (!fs.existsSync(dir)) return false
  if (fs.existsSync(path.join(dir, '.git'))) return true
  const res = runGit(dir, ['rev-parse', '--is-inside-work-tree'])
  return res.ok && res.stdout === 'true'
}

export function getGitHeadAndBranch(repoPath: string): { commitHash: string; branch: string } {
  if (!isGitRepo(repoPath)) {
    return { commitHash: 'untracked', branch: 'main' }
  }
  const head = runGit(repoPath, ['rev-parse', 'HEAD'])
  const branch = runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return {
    commitHash: head.ok && head.stdout ? head.stdout : 'HEAD',
    branch: branch.ok && branch.stdout && branch.stdout !== 'HEAD' ? branch.stdout : 'main',
  }
}

export function getGitRemote(repoPath: string): string | null {
  if (!isGitRepo(repoPath)) return null
  const res = runGit(repoPath, ['remote', 'get-url', 'origin'])
  return res.ok && res.stdout ? res.stdout : null
}

export function createGitWorktree(opts: {
  repoPath: string
  targetDir: string
  branchName?: string
  commitHash?: string
  detached?: boolean
}): { ok: boolean; error?: string } {
  const repo = resolveCanonicalPath(opts.repoPath)
  const target = path.resolve(opts.targetDir)
  const ref = opts.commitHash && opts.commitHash !== 'HEAD' && opts.commitHash !== 'untracked'
    ? validateGitRef(opts.commitHash, 'commitHash')
    : 'HEAD'

  const args = ['worktree', 'add']
  if (opts.detached) {
    args.push('--detach', target, ref)
  } else {
    const branch = validateGitRef(
      opts.branchName ?? `mira/lane-${Date.now().toString(36)}`,
      'branchName',
    )
    args.push('-b', branch, target, ref)
  }

  const res = runGit(repo, args)
  if (!res.ok) {
    return { ok: false, error: res.stderr || `git worktree add exited with ${res.exitCode}` }
  }
  return { ok: true }
}

export function removeGitWorktree(
  repoPath: string,
  targetDir: string,
): { ok: boolean; error?: string } {
  const resolvedTarget = path.resolve(targetDir)
  let worktreeError: string | undefined

  if (fs.existsSync(repoPath) && isGitRepo(repoPath)) {
    const res = runGit(repoPath, ['worktree', 'remove', '--force', resolvedTarget])
    if (!res.ok && fs.existsSync(resolvedTarget)) {
      worktreeError = res.stderr || `git worktree remove failed (exit ${res.exitCode})`
    }
    runGit(repoPath, ['worktree', 'prune'])
  }

  if (fs.existsSync(resolvedTarget)) {
    try {
      fs.rmSync(resolvedTarget, { recursive: true, force: true })
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  if (fs.existsSync(resolvedTarget)) {
    return {
      ok: false,
      error: worktreeError ?? `Directory still exists after cleanup: ${resolvedTarget}`,
    }
  }

  return { ok: true }
}

export function pruneGitWorktrees(repoPath: string): boolean {
  if (!fs.existsSync(repoPath) || !isGitRepo(repoPath)) return false
  return runGit(repoPath, ['worktree', 'prune']).ok
}

export function copyFilteredDirectory(
  src: string,
  dest: string,
  targetDestRoot: string = dest,
): void {
  const srcReal = resolveCanonicalPath(src)
  const targetReal = path.resolve(targetDestRoot)
  const targetWithSep = targetReal.endsWith(path.sep) ? targetReal : targetReal + path.sep

  if (srcReal === targetReal || srcReal.startsWith(targetWithSep)) {
    return
  }

  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true })
  }

  const entries = fs.readdirSync(srcReal, { withFileTypes: true })
  for (const entry of entries) {
    if (COPY_IGNORE_DIRS.has(entry.name)) continue
    const srcPath = path.join(srcReal, entry.name)
    const destPath = path.join(dest, entry.name)

    if (path.resolve(srcPath) === targetReal) continue

    if (entry.isSymbolicLink()) {
      // Never follow symlinks escaping the source repository root
      try {
        const linkReal = fs.realpathSync(srcPath)
        const srcWithSep = srcReal.endsWith(path.sep) ? srcReal : srcReal + path.sep
        if (linkReal !== srcReal && !linkReal.startsWith(srcWithSep)) {
          continue
        }
        const st = fs.statSync(linkReal)
        if (st.isDirectory()) {
          copyFilteredDirectory(linkReal, destPath, targetDestRoot)
        } else if (st.isFile()) {
          fs.copyFileSync(linkReal, destPath)
        }
      } catch {
        continue
      }
      continue
    }

    if (entry.isDirectory()) {
      copyFilteredDirectory(srcPath, destPath, targetDestRoot)
    } else if (entry.isFile()) {
      try {
        fs.copyFileSync(srcPath, destPath)
      } catch {
        // Skip unreadable files
      }
    }
  }
}

export interface SandboxPostureCheck {
  verified: boolean
  runtime: string | null
  profile: ExecutionProfile
  reason?: string
}

/**
 * Verifies actual container sandbox posture honestly.
 * NEVER claims sandboxVerified=true when only host git-worktree or copy isolation is used.
 */
export function verifySandboxPosture(
  profile: ExecutionProfile,
  sandbox?: ContainerSandbox,
): SandboxPostureCheck {
  const policy = EXECUTION_PROFILES[profile]
  if (!policy.requiresContainer) {
    return {
      verified: false,
      runtime: null,
      profile,
      reason: `Profile "${profile}" runs on host without container isolation`,
    }
  }

  const instance = sandbox ?? new ContainerSandbox({ profile })
  const status = instance.status()
  if (!status.runtime) {
    throw new SandboxIsolationError(
      `Sandbox profile "${profile}" requires a verified container runtime (docker/podman), none available`,
    )
  }

  const probe = defaultRuntimeProbe(status.runtime)
  if (!probe.ok) {
    throw new SandboxIsolationError(
      `Container runtime "${status.runtime}" failed verification: ${probe.reason ?? 'unavailable'}`,
    )
  }

  return {
    verified: true,
    runtime: status.runtime,
    profile,
  }
}
