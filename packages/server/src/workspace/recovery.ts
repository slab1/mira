/**
 * Workspace Recovery & Cleanup Service
 * Recovers orphaned/expired workspaces on startup, retries failed cleanups,
 * prunes dangling git worktrees, and sweeps orphan storage directories and variants.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiraDB } from '../storage/db.js'
import type { WorkspaceAllocator } from './allocator.js'
import { pruneGitWorktrees, removeGitWorktree } from './isolation.js'
import type { WorkspaceProvenanceStore } from './provenance.js'
import type { WorkspaceRegistry } from './registry.js'

export interface RecoveryReport {
  expiredCount: number
  missingCount: number
  cleanedCount: number
  failedCleanups: number
  prunedDirs: number
  prunedVariants: number
}

export class WorkspaceRecoveryService {
  private recovering = false

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly allocator: WorkspaceAllocator,
    private readonly provenance: WorkspaceProvenanceStore,
    private readonly db?: MiraDB,
  ) {}

  public recoverOnStartup(now = Date.now()): RecoveryReport {
    if (this.recovering) {
      return {
        expiredCount: 0,
        missingCount: 0,
        cleanedCount: 0,
        failedCleanups: 0,
        prunedDirs: 0,
        prunedVariants: 0,
      }
    }
    this.recovering = true
    try {
      let expiredCount = 0
      let missingCount = 0
      let cleanedCount = 0
      let failedCleanups = 0
      let prunedDirs = 0
      let prunedVariants = 0

      const workspaces = this.registry.listWorkspaces({ includeArchived: true })
      const activeDirs = new Set<string>()
      const knownRepos = new Set<string>()

      for (const ws of workspaces) {
        knownRepos.add(ws.repositoryPath)
        const isNonTerminal =
          ws.status === 'requested' ||
          ws.status === 'allocated' ||
          ws.status === 'active' ||
          ws.status === 'paused'

        // 1. Expire stale workspaces past TTL
        if (isNonTerminal && ws.expiresAt && now > ws.expiresAt) {
          this.registry.updateWorkspace(ws.workspaceId, {
            status: 'failed',
            failureReason: 'Workspace expired past TTL',
            cleanupStatus: ws.isolationMode === 'shared-readonly' ? 'completed' : 'pending',
          })
          this.provenance.record({
            workspaceId: ws.workspaceId,
            projectId: ws.projectId,
            eventType: 'recovered',
            fromStatus: ws.status,
            toStatus: 'failed',
            note: 'Marked failed on startup recovery due to expired TTL',
          })
          expiredCount++
        } else if (isNonTerminal && !fs.existsSync(ws.workingDirectory)) {
          // 2. Missing working directory after crash/restart
          this.registry.updateWorkspace(ws.workspaceId, {
            status: 'failed',
            failureReason: 'Working directory missing after restart',
            cleanupStatus: 'completed',
          })
          this.provenance.record({
            workspaceId: ws.workspaceId,
            projectId: ws.projectId,
            eventType: 'recovered',
            fromStatus: ws.status,
            toStatus: 'failed',
            note: 'Working directory missing on startup recovery',
          })
          missingCount++
        } else if (ws.status !== 'archived' && ws.cleanupStatus !== 'completed') {
          activeDirs.add(path.resolve(ws.workingDirectory))
        }
      }

      // 3. Retry pending/failed cleanups
      const retryStats = this.retryFailedCleanups()
      cleanedCount += retryStats.cleaned
      failedCleanups += retryStats.failed

      // 4. Prune git worktrees on registered projects & known repos
      for (const proj of this.registry.listProjects()) {
        knownRepos.add(proj.canonicalPath)
      }
      for (const repo of knownRepos) {
        pruneGitWorktrees(repo)
      }

      // 5. Remove orphaned directories in allocator.baseStorageDir that are no longer tracked
      if (fs.existsSync(this.allocator.baseStorageDir)) {
        let entries: fs.Dirent[] = []
        try {
          entries = fs.readdirSync(this.allocator.baseStorageDir, { withFileTypes: true })
        } catch {}
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          if (!entry.name.startsWith('ws_')) continue
          if (this.allocator.isAllocationActive(entry.name)) continue
          const fullDir = path.resolve(this.allocator.baseStorageDir, entry.name)
          if (activeDirs.has(fullDir)) continue
          const tracked = this.registry.getWorkspace(entry.name)
          if (!tracked || tracked.status === 'archived' || tracked.cleanupStatus === 'completed') {
            try {
              fs.rmSync(fullDir, { recursive: true, force: true })
              prunedDirs++
            } catch {}
          }
        }
      }

      // 6. Recover expired/orphan variant_candidates rows
      prunedVariants = this.recoverExpiredVariants(now)

      return {
        expiredCount,
        missingCount,
        cleanedCount,
        failedCleanups,
        prunedDirs,
        prunedVariants,
      }
    } finally {
      this.recovering = false
    }
  }

  public retryFailedCleanups(): { cleaned: number; failed: number } {
    let cleaned = 0
    let failed = 0
    const all = this.registry.listWorkspaces({ includeArchived: true })
    const candidates = all.filter(
      (ws) => ws.cleanupStatus === 'pending' || ws.cleanupStatus === 'failed',
    )

    for (const ws of candidates) {
      const attempts = (ws.cleanupAttempts ?? 0) + 1
      const result = this.allocator.dispose(ws)
      if (result.ok) {
        this.registry.updateWorkspace(ws.workspaceId, {
          cleanupStatus: 'completed',
          cleanupAttempts: attempts,
          cleanupError: null,
          status: ws.status === 'archived' ? 'archived' : ws.status,
        })
        this.provenance.record({
          workspaceId: ws.workspaceId,
          projectId: ws.projectId,
          eventType: 'cleanup_succeeded',
          note: `Cleanup succeeded on attempt ${attempts}`,
        })
        cleaned++
      } else {
        this.registry.updateWorkspace(ws.workspaceId, {
          cleanupStatus: 'failed',
          cleanupAttempts: attempts,
          cleanupError: result.error ?? 'Unknown cleanup failure',
        })
        this.provenance.record({
          workspaceId: ws.workspaceId,
          projectId: ws.projectId,
          eventType: 'cleanup_failed',
          note: result.error ?? 'Unknown cleanup failure',
        })
        failed++
      }
    }

    return { cleaned, failed }
  }

  private recoverExpiredVariants(now: number): number {
    const sqlite = this.db?.sqlite
    if (!sqlite) return 0
    let cleaned = 0
    try {
      const rows = sqlite
        .prepare(
          `SELECT * FROM variant_candidates
           WHERE status = 'active' AND (expires_at IS NOT NULL AND expires_at < ?)`,
        )
        .all(now) as Array<{
          proposal_id: string
          root_dir: string
          dir: string
          origin: string
        }>

      for (const row of rows) {
        const res =
          row.origin === 'git-worktree'
            ? removeGitWorktree(row.root_dir, row.dir)
            : (() => {
                try {
                  if (fs.existsSync(row.dir)) fs.rmSync(row.dir, { recursive: true, force: true })
                  return { ok: true }
                } catch (err) {
                  return { ok: false, error: err instanceof Error ? err.message : String(err) }
                }
              })()
        sqlite
          .prepare(`UPDATE variant_candidates SET status = ?, updated_at = ? WHERE proposal_id = ?`)
          .run(res.ok ? 'expired' : 'cleanup_failed', now, row.proposal_id)
        if (res.ok) cleaned++
      }
    } catch {
      // variant_candidates table optional in partial test DBs
    }
    return cleaned
  }
}
