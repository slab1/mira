/**
 * Governance — candidate variant workspace.
 *
 * The measurement pipeline in this package only becomes meaningful once a
 * candidate can actually be RUN. Until now `trafficPct` had no variant to send
 * traffic to, so the canary could only ever observe zero candidate requests and
 * the benchmark had no independent candidate snapshot to compare.
 *
 * This module closes that gap the honest way: materialize a disposable copy of
 * the source tree, apply the patch into THAT copy, and register it with the
 * VariantRouter. Nothing is measured against production-on-purpose:
 *
 *   - the repository working tree is never modified;
 *   - the copy is disposable and removed on dispose();
 *   - a patch that will not apply produces NO variant, so the router keeps
 *     traffic on baseline and the gates block — rather than a candidate that
 *     silently differs from what would ship.
 *
 * Deliberately not faked: if the tree cannot be materialized the variant is
 * absent. That is the whole point — `shadow/benchmark.ts` "parity benchmark"
 * (candidate = {...production}) would make the benchmark compare production
 * against itself and pass by construction.
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Applier } from '../applier.js'
import type { Patch } from '../patcher.js'
import type { VerifyResult } from '../verifier.js'

import type { MiraDB } from '../../storage/db.js'
import { computeDirectoryHash } from '../../workspace/provenance.js'
import type { WorkspaceManager } from '../../workspace/manager.js'
import { resolveMiraRepoRoot } from '../../util/repo-root.js'

export interface VariantCandidate {
  proposalId: string
  workspaceId?: string
  /** Absolute path to the materialized, patched tree. */
  dir: string
  /** How the tree was produced — recorded so an audit can tell. */
  origin: 'git-worktree' | 'copy'
  sourceHash?: string
  expiresAt?: number
  createdAt: number
}

export interface MaterializeResult {
  candidate: VariantCandidate | null
  reason: string
}

export interface VariantWorkspaceOptions {
  /** Root of the real repository — never written to. */
  rootDir?: string
  /** Where disposable copies are created. Defaults to the OS temp dir. */
  scratchRoot?: string
  /** Skip node_modules/.git when copying. Default true. */
  skipHeavy?: boolean
  /** Optional database handle for durable variant_candidates tracking and crash recovery. */
  db?: MiraDB
  /** Optional parent workspace ID associated with this candidate. */
  workspaceId?: string
  /** Optional WorkspaceManager — when provided, allocates/disposes candidate trees through unified WorkspaceManager. */
  workspaceManager?: WorkspaceManager
  /** Optional TTL in ms before candidate is eligible for automatic expiry cleanup. */
  ttlMs?: number
}

const IGNORED = ['node_modules', '.git', 'dist', '.turbo', 'coverage', '.mira', 'data']
const DEFAULT_VARIANT_TTL_MS = 6 * 60 * 60 * 1000

export class VariantWorkspace {
  private readonly rootDir: string
  private readonly scratchRoot: string
  private readonly skipHeavy: boolean
  private readonly db?: MiraDB
  private readonly workspaceId?: string
  private readonly workspaceManager?: WorkspaceManager
  private readonly ttlMs: number
  private live = new Map<string, VariantCandidate>()

  constructor(opts: VariantWorkspaceOptions = {}) {
    this.rootDir = resolveMiraRepoRoot(opts.rootDir)
    this.scratchRoot = opts.scratchRoot ?? tmpdir()
    this.skipHeavy = opts.skipHeavy ?? true
    this.db = opts.db
    this.workspaceId = opts.workspaceId
    this.workspaceManager = opts.workspaceManager
    this.ttlMs = opts.ttlMs ?? DEFAULT_VARIANT_TTL_MS
  }

  /** Candidates currently materialized. */
  list(): VariantCandidate[] {
    return [...this.live.values()]
  }

  get(proposalId: string): VariantCandidate | undefined {
    return this.live.get(proposalId)
  }

  /**
   * Create a disposable, patched copy of the tree.
   *
   * Returns `candidate: null` when anything goes wrong. Callers must treat that
   * as "no variant exists" and keep traffic on baseline.
   */
  async materialize(
    proposalId: string,
    patch: Patch,
    verifyResult?: VerifyResult,
  ): Promise<MaterializeResult> {
    if (!existsSync(this.rootDir)) {
      return { candidate: null, reason: `rootDir does not exist: ${this.rootDir}` }
    }

    if (this.workspaceManager) {
      let managedWsId: string | undefined
      try {
        const ws = this.workspaceManager.createWorkspace({
          projectId: `variant:${sanitize(proposalId)}`,
          projectName: `Variant ${proposalId}`,
          repositoryPath: this.rootDir,
          parentWorkspaceId: this.workspaceId ?? null,
          rolePolicy: 'candidate',
          executionProfile: 'trusted-local',
          ttlMs: this.ttlMs,
          metadata: { proposalId, patchId: patch.id, kind: 'evolution-variant' },
        })
        managedWsId = ws.workspaceId
        const origin: 'git-worktree' | 'copy' =
          ws.isolationMode === 'worktree' ? 'git-worktree' : 'copy'

        const applier = new Applier({}, { rootDir: ws.workingDirectory, allowWrite: true })
        const applied = await applier.apply(patch, verifyResult)
        if (!applied.applied) {
          this.workspaceManager.removeWorkspace(ws.workspaceId)
          return {
            candidate: null,
            reason: `patch did not apply in the candidate tree: ${applied.reason}`,
          }
        }

        const now = Date.now()
        const sourceHash = computeDirectoryHash(ws.workingDirectory)
        const candidate: VariantCandidate = {
          proposalId,
          workspaceId: ws.workspaceId,
          dir: ws.workingDirectory,
          origin,
          sourceHash,
          expiresAt: ws.expiresAt ?? now + this.ttlMs,
          createdAt: now,
        }
        this.live.set(proposalId, candidate)
        this.persistRow(candidate, 'active', now)
        return {
          candidate,
          reason: `materialized ${origin} via WorkspaceManager (${ws.workspaceId})`,
        }
      } catch (e) {
        if (managedWsId) {
          try {
            this.workspaceManager.removeWorkspace(managedWsId)
          } catch {}
        }
        return { candidate: null, reason: `materialization failed: ${String(e)}` }
      }
    }

    const dir = mkdtempSync(join(this.scratchRoot, `mira-variant-${sanitize(proposalId)}-`))
    let origin: 'git-worktree' | 'copy' = 'copy'
    try {
      origin = this.copyTree(dir)

      // Apply into the COPY. No db is passed, so the pre-image is not snapshotted
      // into the evolution marker session — the worktree is disposable and there
      // is nothing to roll back to.
      const applier = new Applier({}, { rootDir: dir, allowWrite: true })
      const applied = await applier.apply(patch, verifyResult)
      if (!applied.applied) {
        this.removeTree(dir, origin)
        return {
          candidate: null,
          reason: `patch did not apply in the candidate tree: ${applied.reason}`,
        }
      }

      const now = Date.now()
      const sourceHash = computeDirectoryHash(dir)
      const expiresAt = now + this.ttlMs
      const candidate: VariantCandidate = {
        proposalId,
        workspaceId: this.workspaceId,
        dir,
        origin,
        sourceHash,
        expiresAt,
        createdAt: now,
      }
      this.live.set(proposalId, candidate)
      this.persistRow(candidate, 'active', now)
      return { candidate, reason: `materialized ${origin} with ${patch.id}` }
    } catch (e) {
      this.removeTree(dir, origin)
      return { candidate: null, reason: `materialization failed: ${String(e)}` }
    }
  }

  /** Remove a candidate's tree and prune git worktree metadata. Safe to call more than once. */
  dispose(proposalId: string): boolean {
    const c = this.live.get(proposalId)
    if (!c) return false
    if (this.workspaceManager && c.workspaceId && c.workspaceId !== this.workspaceId) {
      const removed = this.workspaceManager.removeWorkspace(c.workspaceId)
      if (!removed) {
        this.updateRowStatus(proposalId, 'cleanup_failed')
        return false
      }
      this.live.delete(proposalId)
      this.updateRowStatus(proposalId, 'disposed')
      return true
    }
    const removed = this.removeTree(c.dir, c.origin)
    if (!removed) {
      this.updateRowStatus(proposalId, 'cleanup_failed')
      return false
    }
    this.live.delete(proposalId)
    this.updateRowStatus(proposalId, 'disposed')
    return true
  }

  disposeAll(): void {
    for (const id of [...this.live.keys()]) this.dispose(id)
  }

  /** Sweep expired candidate rows persisted in SQLite across restarts. */
  recoverExpired(now = Date.now()): number {
    const sqlite = this.db?.sqlite
    if (!sqlite) return 0
    let cleaned = 0
    try {
      const rows = sqlite
        .prepare(
          `SELECT proposal_id, dir, origin FROM variant_candidates
           WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < ?`,
        )
        .all(now) as Array<{ proposal_id: string; dir: string; origin: 'git-worktree' | 'copy' }>
      for (const r of rows) {
        const ok = this.removeTree(r.dir, r.origin)
        this.updateRowStatus(r.proposal_id, ok ? 'expired' : 'cleanup_failed')
        this.live.delete(r.proposal_id)
        if (ok) cleaned++
      }
    } catch {}
    return cleaned
  }

  private removeTree(dir: string, origin: 'git-worktree' | 'copy'): boolean {
    if (origin === 'git-worktree' && existsSync(this.rootDir)) {
      spawnSync('git', ['-C', this.rootDir, 'worktree', 'remove', '--force', dir], {
        encoding: 'utf-8',
      })
      spawnSync('git', ['-C', this.rootDir, 'worktree', 'prune'], {
        encoding: 'utf-8',
      })
    }
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        return false
      }
    }
    return !existsSync(dir)
  }

  private persistRow(
    c: VariantCandidate,
    status: 'active' | 'disposed' | 'cleanup_failed' | 'expired',
    now: number,
  ): void {
    const sqlite = this.db?.sqlite
    if (!sqlite) return
    try {
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO variant_candidates
             (proposal_id, workspace_id, root_dir, dir, origin, source_hash, status, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          c.proposalId,
          c.workspaceId ?? null,
          this.rootDir,
          c.dir,
          c.origin,
          c.sourceHash ?? null,
          status,
          c.expiresAt ?? null,
          c.createdAt,
          now,
        )
    } catch {}
  }

  private updateRowStatus(
    proposalId: string,
    status: 'active' | 'disposed' | 'cleanup_failed' | 'expired',
  ): void {
    const sqlite = this.db?.sqlite
    if (!sqlite) return
    try {
      sqlite
        .prepare(`UPDATE variant_candidates SET status = ?, updated_at = ? WHERE proposal_id = ?`)
        .run(status, Date.now(), proposalId)
    } catch {}
  }

  /** git worktree when available (cheap, shares the object store), else copy. */
  private copyTree(dest: string): 'git-worktree' | 'copy' {
    const git = spawnSync('git', ['-C', this.rootDir, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf-8',
    })
    if (git.status === 0 && git.stdout.trim() === 'true') {
      const wt = spawnSync(
        'git',
        ['-C', this.rootDir, 'worktree', 'add', '--detach', '--no-checkout', dest],
        { encoding: 'utf-8' },
      )
      if (wt.status === 0) {
        // --no-checkout leaves the tree empty; populate it from HEAD.
        const co = spawnSync('git', ['-C', dest, 'checkout', '--detach', 'HEAD'], {
          encoding: 'utf-8',
        })
        if (co.status === 0) return 'git-worktree'
        spawnSync('git', ['-C', this.rootDir, 'worktree', 'remove', '--force', dest], {
          encoding: 'utf-8',
        })
        spawnSync('git', ['-C', this.rootDir, 'worktree', 'prune'], {
          encoding: 'utf-8',
        })
        rmSync(dest, { recursive: true, force: true })
      }
    }

    cpSync(this.rootDir, dest, {
      recursive: true,
      ...(this.skipHeavy
        ? { filter: (src: string) => !IGNORED.some((i) => src.endsWith(`/${i}`)) }
        : {}),
    })
    return 'copy'
  }
}

function sanitize(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
}
