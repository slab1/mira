/**
 * Mira Patching — Applier
 *
 * Applies verified patches to real files. Never applies unverified patches.
 * Records outcome to KnowledgeBase / DB and bus for observability.
 */

import type { Patch } from './patcher.js'
import type { VerifyResult } from './verifier.js'
import type { Bus } from '../bus/index.js'
import type { KnowledgeBase } from '../learning/knowledge.js'
import type { MiraDB } from '../storage/db.js'
import { applyChange, isUnifiedDiff } from './apply-change.js'
import { resolve } from 'node:path'
import { protectedWriteReason } from '../evolution/apply-guard.js'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { SYSTEM_MEMORY_SCOPE } from '../memory/scope.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { WorkspaceActor } from '../workspace/permissions.js'
import { resolveAutopilotWorkspaceTarget } from './autopilot.js'

// ── Types ──────────────────────────────────────────────────────────

export interface ApplyResult {
  applied: boolean
  reason: string
  patchId: string
  targetFile: string | null
}

export interface ApplierConfig {
  rootDir?: string
  dryRun?: boolean
  /**
   * Writing files is an explicit capability. Default false: apply() verifies and refuses without
   * touching disk. Only a caller that has already passed its own gate (the governance-gated
   * direct-apply path, the human-approved promotion route) or that targets a disposable copy
   * (variant workspaces) may pass true.
   */
  allowWrite?: boolean
  /** Optional default assigned workspace ID for scoped patch application. */
  workspaceId?: string
  /** Optional WorkspaceManager used to validate and confine assigned workspace writes. */
  workspaceManager?: WorkspaceManager
}

/**
 * Deterministic session id under which every applied patch's pre-image is
 * snapshotted. RollbackManager resolves rollback points with an EXACT match on
 * this session (never a LIKE) — see evolution/rollback.ts.
 */
export const EVOLUTION_SNAPSHOT_SESSION = 'evolution'

export interface ApplierDeps {
  bus?: Bus
  knowledge?: KnowledgeBase
  db?: MiraDB
  workspaceManager?: WorkspaceManager
}

// ── Applier ────────────────────────────────────────────────────────

export class Applier {
  private config: {
    rootDir: string
    dryRun: boolean
    allowWrite: boolean
    workspaceId?: string
    workspaceManager?: WorkspaceManager
  }

  constructor(
    private deps: ApplierDeps = {},
    config: ApplierConfig = {},
  ) {
    this.config = {
      rootDir: resolveMiraRepoRoot(config.rootDir),
      dryRun: config.dryRun ?? false,
      allowWrite: config.allowWrite ?? false,
      workspaceId: config.workspaceId,
      workspaceManager: config.workspaceManager ?? deps.workspaceManager,
    }
  }

  /**
   * Apply a single verified patch.
   * Returns { applied:false } if not verified or dryRun.
   */
  async apply(
    patch: Patch,
    verifyResult?: VerifyResult,
    opts?: { workspaceId?: string; actor?: WorkspaceActor; baseBranch?: string },
  ): Promise<ApplyResult> {
    if (verifyResult && !verifyResult.verified) {
      return {
        applied: false,
        reason: `skip unverified: ${verifyResult.reason}`,
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }
    if (!patch.targetFile) {
      return { applied: false, reason: 'no targetFile', patchId: patch.id, targetFile: null }
    }

    const effectiveWorkspaceId = opts?.workspaceId ?? this.config.workspaceId
    let effectiveRootDir = this.config.rootDir
    let confinedAbs: string | null = null
    if (effectiveWorkspaceId) {
      const resolvedWs = resolveAutopilotWorkspaceTarget({
        workspaceId: effectiveWorkspaceId,
        workspaceManager: this.config.workspaceManager,
        targetFile: patch.targetFile,
        actor: opts?.actor,
      })
      if (!resolvedWs.ok) {
        return {
          applied: false,
          reason: resolvedWs.reason,
          patchId: patch.id,
          targetFile: patch.targetFile,
        }
      }
      effectiveRootDir = resolvedWs.workspace.workingDirectory
      confinedAbs = resolvedWs.confined?.resolvedPath ?? null
    }

    const earlyProtected = protectedWriteReason(
      resolve(effectiveRootDir, patch.targetFile),
      effectiveRootDir,
    )
    if (earlyProtected) {
      return {
        applied: false,
        reason: earlyProtected,
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }
    if (this.config.dryRun) {
      console.log(`[patching:applier] dryRun — would apply ${patch.id} → ${patch.targetFile}`)
      return {
        applied: true,
        reason: 'dryRun — not written',
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }

    const abs =
      confinedAbs ??
      safeWorkspacePath(resolve(effectiveRootDir, patch.targetFile), effectiveRootDir)
    if (!abs) {
      return {
        applied: false,
        reason: `target is outside the configured project root: ${patch.targetFile}`,
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }
    const protectedReason = protectedWriteReason(abs, effectiveRootDir)
    if (protectedReason) {
      return {
        applied: false,
        reason: protectedReason,
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }
    if (!this.config.allowWrite) {
      return {
        applied: false,
        reason: 'writes are not enabled for this Applier (allowWrite=false); nothing was changed',
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }
    const file = Bun.file(abs)
    if (!(await file.exists())) {
      return {
        applied: false,
        reason: `target missing: ${patch.targetFile}`,
        patchId: patch.id,
        targetFile: patch.targetFile,
      }
    }

    const original = await file.text()

    // Snapshot the pre-image under the deterministic evolution marker session
    // BEFORE writing, so rollback can restore exactly this patch. Previously no
    // snapshot was taken here and RollbackManager had to guess via
    // `session_id LIKE '%evolution%'` — which could capture unrelated sessions'
    // snapshots and revert files no patch ever touched.
    if (this.deps.db) {
      try {
        this.deps.db.sqlite
          .prepare(
            'INSERT INTO sessions (id, title, model, provider, created_at, updated_at, cwd) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd',
          )
          .run(
            EVOLUTION_SNAPSHOT_SESSION,
            'evolution patch snapshots',
            'm',
            'p',
            Date.now(),
            Date.now(),
            effectiveRootDir,
          )
        const { snapshotFile } = await import('../storage/snapshots.js')
        snapshotFile(this.deps.db, {
          sessionID: EVOLUTION_SNAPSHOT_SESSION,
          messageID: patch.id,
          path: abs,
        })
      } catch (e) {
        // Fail closed: without a pre-image the change could not be rolled back.
        console.warn(
          `[patching:applier] pre-apply snapshot failed, refusing to write: ${String(e)}`,
        )
        return {
          applied: false,
          patchId: patch.id,
          targetFile: patch.targetFile,
          reason: `pre-apply snapshot failed, refusing to write without a rollback pre-image: ${String(e).slice(0, 160)}`,
        }
      }
    }

    const patched = applyChange(original, patch.change, patch.targetFile)
    // Fail-closed: when the change is a real unified diff that did not match
    // the file (context drift), applyChange returns the ORIGINAL content. The
    // patch did NOT land — reporting success here would make an unapplied
    // candidate look verified, which is the exact failure §3 exists to stop.
    if (patched === original && isUnifiedDiff(patch.change)) {
      return {
        applied: false,
        patchId: patch.id,
        targetFile: patch.targetFile,
        reason: 'unified diff did not match the file (context drift) — nothing was applied',
      }
    }
    await Bun.write(abs, patched)
    console.log(
      `[patching:applier] ✓ applied ${patch.id} → ${patch.targetFile} (${patch.painPointId})`,
    )

    // Autopilot (opt-in): open a PR for the verified patch
    if (process.env.MIRA_AUTOPILOT === '1') {
      try {
        const { createPullRequestForPatch } = await import('./autopilot.js')
        const pr = await createPullRequestForPatch({
          repoRoot: effectiveRootDir,
          files: [patch.targetFile],
          painPointId: patch.painPointId,
          reason: patch.reason,
          change: patch.change,
          patchId: patch.id,
          provenance: 'direct-apply',
          workspaceId: effectiveWorkspaceId,
          workspaceManager: this.config.workspaceManager,
          actor: opts?.actor,
          baseBranch: opts?.baseBranch,
        })
        console.log(`[patching:applier] autopilot PR: ${pr.created ? pr.prUrl : pr.reason}`)
      } catch (e) {
        console.warn(`[patching:applier] autopilot PR failed: ${String(e).slice(0, 200)}`)
      }
    }

    // Persist to knowledge base as procedural memory
    if (this.deps.knowledge) {
      await this.deps.knowledge
        .store({
          tier: 'procedural',
          source: 'improvement',
          title: `Patch applied: ${patch.painPointId} → ${patch.targetFile}`,
          content: `Reason: ${patch.reason}\nChange: ${patch.change}\nVerified: ${verifyResult?.reason ?? 'pre-verified'}`,
          tags: ['patching', patch.kind, patch.painPointId],
          metadata: {
            patchId: patch.id,
            targetFile: patch.targetFile,
            painPointId: patch.painPointId,
          },
          scope: SYSTEM_MEMORY_SCOPE,
          visibility: 'system',
        })
        .catch(() => {})
    }

    // DB audit log (best-effort)
    if (this.deps.db?.sqlite) {
      try {
        const sqlite = this.deps.db.sqlite
        sqlite.exec(`
          CREATE TABLE IF NOT EXISTS patching_log (
            id TEXT PRIMARY KEY,
            patch_id TEXT NOT NULL,
            pain_point TEXT NOT NULL,
            target_file TEXT,
            reason TEXT,
            verified INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
        `)
        sqlite
          .prepare(
            `INSERT INTO patching_log (id, patch_id, pain_point, target_file, reason, verified, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            patch.id,
            patch.painPointId,
            patch.targetFile,
            patch.reason.slice(0, 500),
            1,
            Date.now(),
          )
      } catch {}
    }

    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: {
        kind: 'patching.applied',
        id: patch.id,
        file: patch.targetFile,
        painPoint: patch.painPointId,
      },
      timestamp: Date.now(),
    })

    return {
      applied: true,
      reason: verifyResult?.reason ?? 'applied',
      patchId: patch.id,
      targetFile: patch.targetFile,
    }
  }

  /** Apply many — only verified ones */
  async applyAll(patches: Array<Patch & { result?: VerifyResult }>): Promise<ApplyResult[]> {
    const out: ApplyResult[] = []
    for (const p of patches) {
      const vr = p.result
      if (vr && !vr.verified) {
        out.push({
          applied: false,
          reason: `rejected: ${vr.reason}`,
          patchId: p.id,
          targetFile: p.targetFile,
        })
        continue
      }
      out.push(await this.apply(p, vr))
    }
    return out
  }

  /** History from DB (for dashboard) */
  listHistory(
    limit = 20,
  ): Array<{ patch_id: string; pain_point: string; target_file: string; created_at: number }> {
    try {
      const sqlite = this.deps.db?.sqlite
      if (!sqlite) return []
      interface HistoryRow {
        patch_id: string
        pain_point: string
        target_file: string
        created_at: number
      }
      return sqlite
        .prepare(
          `SELECT patch_id, pain_point, target_file, created_at FROM patching_log ORDER BY created_at DESC LIMIT ?`,
        )
        .all(limit) as HistoryRow[]
    } catch {
      return []
    }
  }
}

// ── helpers ────────────────────────────────────────────────────────
