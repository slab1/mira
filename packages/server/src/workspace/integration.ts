/**
 * Workspace Integration, Review Snapshots, Evaluation Binding & Promotion
 * Handles unified diff generation (both git worktrees and non-git copy trees),
 * pinned read-only review snapshot creation, evaluatedSourceHash verification,
 * and conflict-checked promotion using argument-array git invocations.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { WorkspaceAllocator } from './allocator.js'
import { ChangeGate } from './change-gate.js'
import {
  type ProvenanceEvent,
  type WorkspaceContext,
  type WorkspaceDiffResult,
} from './context.js'
import { verifyL5LeaseActive } from './credential-broker.js'
import { isGitRepo, resolveCanonicalPath } from './isolation.js'
import { WorkspaceLifecycleError } from './permissions.js'
import { computeDirectoryHash, type WorkspaceProvenanceStore } from './provenance.js'
import type { WorkspaceRegistry } from './registry.js'

const DIFF_IGNORE_DIRS = new Set([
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

function runGit(
  cwd: string,
  args: string[],
  opts?: { trimStdout?: boolean },
): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  const res = Bun.spawnSync(['git', '-C', cwd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const rawOut = res.stdout ? new TextDecoder().decode(res.stdout) : ''
  return {
    ok: res.exitCode === 0,
    stdout: opts?.trimStdout === false ? rawOut.trimEnd() : rawOut.trim(),
    stderr: res.stderr ? new TextDecoder().decode(res.stderr).trim() : '',
    exitCode: res.exitCode,
  }
}

function collectFileMap(rootDir: string): Map<string, { path: string; size: number; content: Buffer }> {
  const out = new Map<string, { path: string; size: number; content: Buffer }>()
  if (!fs.existsSync(rootDir)) return out
  const rootReal = resolveCanonicalPath(rootDir)

  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (DIFF_IGNORE_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = path.relative(rootReal, full).split(path.sep).join('/')
        try {
          const content = fs.readFileSync(full)
          out.set(rel, { path: full, size: content.byteLength, content })
        } catch {}
      }
    }
  }
  walk(rootReal)
  return out
}

export interface PromoteOptions {
  actorId?: string | null
  actorRole?: string | null
  expectedBaseHash?: string | null
  provenanceEvents?: readonly ProvenanceEvent[]
}

export interface PromoteResult {
  ok: boolean
  promotedCommit?: string
  error?: string
}

export class WorkspaceIntegration {
  public static getDiff(context: WorkspaceContext): WorkspaceDiffResult {
    const cwd = context.workingDirectory
    if (!fs.existsSync(cwd)) {
      return {
        filesChanged: [],
        diffOutput: 'Workspace directory does not exist.',
        isolationMode: context.isolationMode,
        baseHash: context.sourceHash,
        currentHash: context.sourceHash,
      }
    }

    const currentHash = computeDirectoryHash(cwd)

    if (context.isolationMode === 'worktree' && isGitRepo(cwd)) {
      const diffRes = runGit(cwd, ['diff', 'HEAD'])
      const statusRes = runGit(cwd, ['status', '--porcelain=v1'], { trimStdout: false })
      const lines = statusRes.stdout ? statusRes.stdout.split('\n').filter(Boolean) : []
      const filesChanged = lines.map((l) => {
        const entry = l.length >= 4 && l[2] === ' ' ? l.slice(3).trim() : l.replace(/^\S+\s+/, '').trim()
        return entry.includes(' -> ') ? (entry.split(' -> ').pop()?.trim() ?? entry) : entry
      })

      const parts: string[] = []
      if (diffRes.stdout) parts.push(diffRes.stdout)
      for (const line of lines) {
        if (line.startsWith('?? ')) {
          const rel = line.slice(3).trim()
          const full = path.join(cwd, rel)
          try {
            const txt = fs.readFileSync(full, 'utf-8').slice(0, 4000)
            parts.push(`--- /dev/null\n+++ b/${rel}\n${txt}`)
          } catch {
            parts.push(`+++ b/${rel} (untracked binary)`)
          }
        }
      }

      return {
        filesChanged,
        diffOutput: parts.join('\n\n'),
        isolationMode: context.isolationMode,
        baseHash: context.sourceHash,
        currentHash,
      }
    }

    // Non-git / copy diff against repositoryPath
    const baseFiles = collectFileMap(context.repositoryPath)
    const currFiles = collectFileMap(cwd)
    const filesChanged: string[] = []
    const chunks: string[] = []

    const allPaths = new Set([...baseFiles.keys(), ...currFiles.keys()])
    for (const rel of Array.from(allPaths).sort()) {
      const b = baseFiles.get(rel)
      const c = currFiles.get(rel)
      if (!b && c) {
        filesChanged.push(rel)
        chunks.push(`--- /dev/null\n+++ b/${rel}\n+${c.content.toString('utf-8').slice(0, 2000)}`)
      } else if (b && !c) {
        filesChanged.push(rel)
        chunks.push(`--- a/${rel}\n+++ /dev/null`)
      } else if (b && c && Buffer.compare(b.content, c.content) !== 0) {
        filesChanged.push(rel)
        chunks.push(
          `--- a/${rel}\n+++ b/${rel}\n@@ modified (${b.size}B -> ${c.size}B) @@\n${c.content.toString('utf-8').slice(0, 2000)}`,
        )
      }
    }

    return {
      filesChanged,
      diffOutput: chunks.join('\n\n'),
      isolationMode: context.isolationMode,
      baseHash: context.sourceHash,
      currentHash,
    }
  }

  /**
   * Create a pinned, immutable read-only review snapshot from a candidate workspace.
   */
  public static createReviewSnapshot(
    candidate: WorkspaceContext,
    allocator: WorkspaceAllocator,
    registry: WorkspaceRegistry,
    provenance: WorkspaceProvenanceStore,
    opts?: { reviewerAgentId?: string; actorId?: string | null },
  ): WorkspaceContext {
    if (!fs.existsSync(candidate.workingDirectory)) {
      throw new WorkspaceLifecycleError(
        `Candidate workspace directory missing: ${candidate.workingDirectory}`,
        404,
      )
    }

    let pinCommit = candidate.commitHash
    if (candidate.isolationMode === 'worktree' && isGitRepo(candidate.workingDirectory)) {
      const st = runGit(candidate.workingDirectory, ['status', '--porcelain=v1'])
      if (st.stdout) {
        runGit(candidate.workingDirectory, ['add', '-A'])
        runGit(candidate.workingDirectory, [
          '-c',
          'user.name=Mira Snapshot',
          '-c',
          'user.email=mira@local',
          'commit',
          '-m',
          `Mira review snapshot for ${candidate.workspaceId}`,
          '--allow-empty',
        ])
      }
      const head = runGit(candidate.workingDirectory, ['rev-parse', 'HEAD'])
      if (head.ok && head.stdout) pinCommit = head.stdout
    }

    const candidateHash = computeDirectoryHash(candidate.workingDirectory)
    const snapshot = allocator.allocate({
      projectId: candidate.projectId,
      projectName: candidate.projectName,
      repositoryPath: candidate.workingDirectory,
      parentWorkspaceId: candidate.workspaceId,
      branch: candidate.branch,
      commitHash: pinCommit,
      agentId: opts?.reviewerAgentId ?? 'mira-reviewer',
      missionId: candidate.missionId ?? undefined,
      ownerId: candidate.ownerId ?? null,
      orgId: candidate.orgId ?? null,
      rolePolicy: 'review-snapshot',
      isolationMode: isGitRepo(candidate.workingDirectory) ? 'worktree' : 'copy',
      metadata: {
        ...(candidate.metadata ?? {}),
        snapshotOf: candidate.workspaceId,
        snapshotSourceHash: candidateHash,
      },
    })

    const saved = registry.saveWorkspace(snapshot)
    provenance.record({
      workspaceId: saved.workspaceId,
      projectId: saved.projectId,
      eventType: 'review_snapshot_created',
      toStatus: saved.status,
      actorId: opts?.actorId ?? null,
      commitHash: pinCommit,
      sourceHash: candidateHash,
      note: `Pinned review snapshot of candidate ${candidate.workspaceId}`,
    })
    return saved
  }

  /**
   * Bind evaluation evidence to the exact sourceHash of the candidate workspace.
   */
  public static recordEvaluation(
    context: WorkspaceContext,
    registry: WorkspaceRegistry,
    provenance: WorkspaceProvenanceStore,
    opts?: { expectedSourceHash?: string; actorId?: string | null; evidence?: Record<string, unknown> },
  ): WorkspaceContext {
    const currentHash = computeDirectoryHash(context.workingDirectory)
    if (opts?.expectedSourceHash && opts.expectedSourceHash !== currentHash) {
      throw new WorkspaceLifecycleError(
        `Candidate tree hash mismatch during evaluation: expected ${opts.expectedSourceHash}, got ${currentHash}`,
      )
    }
    const updated = registry.updateWorkspace(context.workspaceId, {
      evaluatedSourceHash: currentHash,
    })
    provenance.record({
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
      eventType: 'evaluated',
      actorId: opts?.actorId ?? null,
      commitHash: updated.commitHash,
      sourceHash: currentHash,
      evidence: opts?.evidence ?? null,
    })
    return updated
  }

  /**
   * Promote an approved workspace back to repositoryPath.
   * Always enforces ChangeGate verification (mandatory approval, anti-self-approval,
   * evaluatedSourceHash binding, and target drift detection). Never bypassable.
   */
  public static promote(
    context: WorkspaceContext,
    opts: PromoteOptions = {},
  ): PromoteResult {
    if (context.isMiraCoreDev || context.autonomyLevel === 'L5') {
      try {
        verifyL5LeaseActive(context.l5LeaseId, {
          branch: context.branch,
          sessionId: context.sessionId,
        })
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    const gate = ChangeGate.verifyPromotionEligibility(context, {
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      expectedBaseHash: opts.expectedBaseHash,
      provenanceEvents: opts.provenanceEvents,
    })
    if (!gate.ok) {
      return { ok: false, error: gate.error }
    }

    const repoPath = context.repositoryPath

    try {
      if (context.isolationMode === 'worktree' && isGitRepo(context.workingDirectory) && isGitRepo(repoPath)) {
        const cwd = context.workingDirectory
        const st = runGit(cwd, ['status', '--porcelain=v1'])
        if (st.stdout) {
          const addRes = runGit(cwd, ['add', '-A'])
          if (!addRes.ok) return { ok: false, error: addRes.stderr || 'git add failed' }
          const commitRes = runGit(cwd, [
            '-c',
            'user.name=Mira Workspace',
            '-c',
            'user.email=mira@local',
            'commit',
            '-m',
            `Mira workspace ${context.workspaceId} changes`,
            '--allow-empty',
          ])
          if (!commitRes.ok) {
            return { ok: false, error: commitRes.stderr || 'git commit failed' }
          }
        }

        const branchRes = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
        const laneBranch = branchRes.ok && branchRes.stdout && branchRes.stdout !== 'HEAD'
          ? branchRes.stdout
          : runGit(cwd, ['rev-parse', 'HEAD']).stdout
        if (!laneBranch) {
          return { ok: false, error: 'Unable to determine candidate branch/commit to merge' }
        }

        const repoStatus = runGit(repoPath, ['status', '--porcelain=v1'])
        if (repoStatus.stdout) {
          return {
            ok: false,
            error:
              'Target repository has uncommitted changes; commit or stash before promoting',
          }
        }

        const repoBranch = runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout
        let switchedBranch = false
        if (repoBranch !== context.branch && context.branch && context.branch !== 'HEAD') {
          if (context.branch.startsWith('-')) {
            return { ok: false, error: `Invalid target branch name: ${context.branch}` }
          }
          const checkoutRes = runGit(repoPath, ['checkout', context.branch])
          if (!checkoutRes.ok) {
            return { ok: false, error: checkoutRes.stderr || `git checkout ${context.branch} failed` }
          }
          switchedBranch = true
        }

        const mergeRes = runGit(repoPath, [
          '-c',
          'user.name=Mira Workspace',
          '-c',
          'user.email=mira@local',
          'merge',
          '--no-ff',
          laneBranch,
          '-m',
          `Promote workspace ${context.workspaceId}`,
        ])
        if (!mergeRes.ok) {
          runGit(repoPath, ['merge', '--abort'])
          if (switchedBranch && repoBranch && repoBranch !== 'HEAD' && !repoBranch.startsWith('-')) {
            runGit(repoPath, ['checkout', repoBranch])
          }
          return {
            ok: false,
            error: mergeRes.stderr || mergeRes.stdout || 'Merge conflict promoting workspace',
          }
        }

        const promotedCommit = runGit(repoPath, ['rev-parse', 'HEAD']).stdout
        return { ok: true, promotedCommit }
      }

      // Transactional, deletion-aware copy promotion into non-git target
      promoteCopyTreeTransactional(context.workingDirectory, repoPath)
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

export function promoteCopyTreeTransactional(src: string, dest: string): void {
  const srcFiles = collectFileMap(src)
  const destFiles = collectFileMap(dest)
  const destRoot = resolveCanonicalPath(dest)

  // Snapshot every affected file (deletes + updates + additions) before mutating target
  const backups: Array<{ destAbs: string; prevContent: Buffer | null }> = []
  const createdDirs: string[] = []

  const ensureDirTracked = (dirAbs: string): void => {
    if (fs.existsSync(dirAbs)) return
    const parent = path.dirname(dirAbs)
    if (parent && parent !== dirAbs) {
      ensureDirTracked(parent)
    }
    fs.mkdirSync(dirAbs)
    createdDirs.push(dirAbs)
  }

  try {
    // 1. Delete files removed in the candidate workspace
    for (const [rel, prev] of destFiles.entries()) {
      if (!srcFiles.has(rel)) {
        const destAbs = path.join(destRoot, rel)
        backups.push({ destAbs, prevContent: prev.content })
        fs.unlinkSync(destAbs)
      }
    }

    // Prune empty non-ignored directories left over after deletions
    pruneEmptyDirs(destRoot, destRoot)

    // 2. Write additions & updates
    for (const [rel, srcEntry] of srcFiles.entries()) {
      const destAbs = path.join(destRoot, rel)
      const prev = destFiles.get(rel)
      if (prev && Buffer.compare(prev.content, srcEntry.content) === 0) {
        continue
      }
      backups.push({ destAbs, prevContent: prev ? prev.content : null })
      ensureDirTracked(path.dirname(destAbs))
      fs.writeFileSync(destAbs, srcEntry.content)
    }
  } catch (err) {
    // Rollback in reverse order so target directory returns to its pre-promotion state
    for (let i = backups.length - 1; i >= 0; i--) {
      const item = backups[i]!
      try {
        if (item.prevContent === null) {
          if (fs.existsSync(item.destAbs)) fs.unlinkSync(item.destAbs)
        } else {
          fs.mkdirSync(path.dirname(item.destAbs), { recursive: true })
          fs.writeFileSync(item.destAbs, item.prevContent)
        }
      } catch {}
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      try {
        const d = createdDirs[i]!
        if (fs.existsSync(d) && fs.readdirSync(d).length === 0) {
          fs.rmdirSync(d)
        }
      } catch {}
    }
    throw err
  }
}

function pruneEmptyDirs(dir: string, root: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (DIFF_IGNORE_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      const sub = path.join(dir, entry.name)
      pruneEmptyDirs(sub, root)
      try {
        if (sub !== root && fs.readdirSync(sub).length === 0) {
          fs.rmdirSync(sub)
        }
      } catch {}
    }
  }
}
