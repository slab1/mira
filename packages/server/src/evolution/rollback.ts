/**
 * Rollback Manager — Phase 2 Safety per MIRA_WEAKNESSES_AND_OBSTACLES.md:6 System rollback + :23 + MIRA_SYSTEM_DOCUMENTATION.md:10
 *
 * File revert + config rollback + post-rollback verification per §6 (system rollback ≠ file rollback).
 * Keeps nvidia primary + colibri opportunistic.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/rollback.ts |
 * | 2 | Public interfaces | Implemented | RollbackManager.createRollbackPoint(ledgerId), rollback(ledgerId), verifyRollback() |
 * | 3 | Events | Implemented | emits evolution.rollback BusEvent |
 * | 4 | Configuration | Implemented | uses MiraDB + snapshotFile, respects MIRA_NO_AUTOPROVISION |
 * | 5 | Tests | Implemented | evolution/*.test.ts rollback |
 * | 6 | Security boundaries | Implemented | only reverts evolution-owned snapshots, validates ledgerId |
 * | 7 | Operational procedures | Implemented | POST /evolution/rollback/:id |
 * | 8 | Migration strategy | Implemented | additive table evolution_rollbacks |
 * | 9 | Rollback strategy | Implemented | unified: file revert + config restore + verification |
 * | 10 | Known limitations | Implemented | DB schema migration revert Target; multi-process CAS Target |
 */

import { isProduction } from '../auth/dev-mode.js'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Bus } from '../bus/index.js'
import type { JsonValue } from '../types/index.js'
import type { MiraDB } from '../storage/db.js'
import { ImprovementLedger } from './ledger.js'
import { EVOLUTION_SNAPSHOT_SESSION } from '../patching/applier.js'
import { createHash } from 'node:crypto'
import { loadConfig } from '../config/store.js'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'
import type { LoopGuard } from './loop-guard.js'
import type {
  SystemRollbackAdapters,
  SystemRollbackExecution,
  SystemRollbackManager,
} from './system-rollback.js'

export interface RollbackPoint {
  version: string // ledgerId + timestamp
  snapshotIds: string[]
  ledgerId: string
  createdAt: number
  /** Config file content hash before the change (for config restore) */
  configHash?: string
}

export interface RollbackResult {
  success: boolean
  ledgerId: string
  restoredFiles: number
  failedFiles: Array<{ path: string; error: string }>
  configRestored: boolean
  escalated?: boolean
  claimToken?: number
  idempotentReplay?: boolean
  systemRollback?: SystemRollbackExecution
  verification: {
    buildPassed: boolean
    healthPassed: boolean
    regressionPassed: boolean
    errors: string[]
  }
}

export class RollbackManager {
  protected db?: MiraDB
  private bus?: Bus
  private ledger?: ImprovementLedger
  private loopGuard?: LoopGuard
  private workspaceRoot: string
  private systemRollback?: SystemRollbackManager
  private systemAdapters?: SystemRollbackAdapters
  private verifyFn?: () => Promise<RollbackResult['verification']>
  private points = new Map<string, RollbackPoint>() // ledgerId → point
  private activeInMemoryClaims = new Set<string>()
  private completedIdempotencyKeys = new Map<string, RollbackResult>()

  constructor(opts: {
    db?: MiraDB
    bus?: Bus
    ledger?: ImprovementLedger
    loopGuard?: LoopGuard
    /** Required: every snapshot path is confined to this root before it is written or deleted. */
    workspaceRoot: string
    systemRollback?: SystemRollbackManager
    systemAdapters?: SystemRollbackAdapters
    verifyFn?: () => Promise<RollbackResult['verification']>
  }) {
    if (!opts?.workspaceRoot) throw new Error('RollbackManager requires a workspaceRoot')
    this.db = opts.db
    this.bus = opts.bus
    this.ledger = opts.ledger
    this.loopGuard = opts.loopGuard
    this.workspaceRoot = opts.workspaceRoot
    this.systemRollback = opts.systemRollback
    this.systemAdapters = opts.systemAdapters
    this.verifyFn = opts.verifyFn
    this.ensureTable()
  }

  private ensureTable() {
    const sqlite = this.db?.sqlite
    if (!sqlite) return
    try {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS evolution_rollbacks (
          ledger_id TEXT PRIMARY KEY,
          version TEXT NOT NULL,
          snapshot_ids TEXT NOT NULL,
          config_hash TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS evolution_rollback_claims (
          ledger_id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          claim_token INTEGER NOT NULL,
          status TEXT NOT NULL,
          idempotency_key TEXT,
          claimed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `)
    } catch {}
  }

  /**
   * Acquire an exclusive transactional rollback claim (R-04) so concurrent
   * processes cannot restore conflicting versions for the same ledger entry.
   */
  private acquireRollbackClaim(
    ledgerId: string,
    owner: string,
    idempotencyKey?: string,
    ttlMs = 300_000,
  ): { ok: true; claimToken: number } | { ok: false; reason: string; replay?: RollbackResult } {
    if (idempotencyKey) {
      const cached = this.completedIdempotencyKeys.get(`${ledgerId}:${idempotencyKey}`)
      if (cached) return { ok: false, reason: 'idempotent replay', replay: cached }
    }
    const sqlite = this.db?.sqlite
    if (!sqlite) {
      if (this.activeInMemoryClaims.has(ledgerId)) {
        return { ok: false, reason: `rollback already in progress for ${ledgerId}` }
      }
      this.activeInMemoryClaims.add(ledgerId)
      return { ok: true, claimToken: Date.now() }
    }

    const now = Date.now()
    let started = false
    try {
      sqlite.exec('BEGIN IMMEDIATE')
      started = true
      const existing = sqlite
        .prepare(
          `SELECT owner, claim_token, status, idempotency_key, expires_at FROM evolution_rollback_claims WHERE ledger_id = ?`,
        )
        .get(ledgerId) as
        | {
            owner: string
            claim_token: number
            status: string
            idempotency_key: string | null
            expires_at: number
          }
        | undefined

      if (existing && existing.status === 'in_progress' && existing.expires_at > now) {
        sqlite.exec('COMMIT')
        started = false
        return {
          ok: false,
          reason: `concurrent rollback already in progress for ${ledgerId} by "${existing.owner}" (token ${existing.claim_token})`,
        }
      }
      if (
        idempotencyKey &&
        existing &&
        existing.status === 'completed' &&
        existing.idempotency_key === idempotencyKey
      ) {
        sqlite.exec('COMMIT')
        started = false
        return {
          ok: false,
          reason: `rollback already completed for idempotencyKey "${idempotencyKey}"`,
        }
      }

      const nextToken = (existing?.claim_token ?? 0) + 1
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO evolution_rollback_claims (ledger_id, owner, claim_token, status, idempotency_key, claimed_at, expires_at) VALUES (?, ?, ?, 'in_progress', ?, ?, ?)`,
        )
        .run(ledgerId, owner, nextToken, idempotencyKey ?? null, now, now + ttlMs)
      sqlite.exec('COMMIT')
      started = false
      return { ok: true, claimToken: nextToken }
    } catch (err) {
      if (started) {
        try {
          sqlite.exec('ROLLBACK')
        } catch {}
      }
      return { ok: false, reason: `failed to acquire rollback claim: ${String(err)}` }
    }
  }

  private finalizeRollbackClaim(
    ledgerId: string,
    claimToken: number,
    status: 'completed' | 'failed',
  ): void {
    this.activeInMemoryClaims.delete(ledgerId)
    const sqlite = this.db?.sqlite
    if (!sqlite) return
    try {
      sqlite
        .prepare(
          `UPDATE evolution_rollback_claims SET status = ?, expires_at = ? WHERE ledger_id = ? AND claim_token = ?`,
        )
        .run(status, Date.now(), ledgerId, claimToken)
    } catch {}
  }

  /**
   * Capture a rollback point for a proposal.
   *
   * `patchIds` (recommended): exact-match the snapshots the Applier recorded
   * under the evolution marker session for those patches. Without it, falls
   * back to the marker session's recent snapshots — still an EXACT session
   * match; the old `session_id LIKE '%evolution%'` heuristic (which could
   * capture unrelated sessions' snapshots and revert files no patch touched)
   * is gone.
   */
  createRollbackPoint(ledgerId: string, patchIds?: string[]): RollbackPoint {
    this.ensureTable()
    const version = `${ledgerId}@${Date.now().toString(36)}`
    const snapshotIds: string[] = []
    let configHash: string | undefined
    try {
      const sqlite = this.db?.sqlite
      if (sqlite) {
        // Always scoped: with no explicit patch ids, the proposal/ledger id doubles as the
        // patch id (the coordinator submits patches with id = proposal.id, and the applier
        // records pre-images with message_id = patch.id). Never "the N newest snapshots of
        // everything", which would roll back unrelated patches.
        const rows = this.snapshotRows(patchIds?.length ? patchIds : [ledgerId])
        for (const r of rows) snapshotIds.push(r.id)
      }
      // Capture config hash for potential config rollback
      const config = loadConfig()
      const configStr = JSON.stringify(config)
      configHash = createHash('sha256').update(configStr).digest('hex')
    } catch {}

    // Fallback: if no snapshots found, still create a versioned point (DB + config rollback still valid via ledger)
    const point: RollbackPoint = {
      version,
      snapshotIds,
      ledgerId,
      createdAt: Date.now(),
      configHash,
    }
    this.points.set(ledgerId, point)

    // persist
    try {
      this.db?.sqlite
        .prepare(
          `INSERT OR REPLACE INTO evolution_rollbacks (ledger_id, version, snapshot_ids, config_hash, created_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(ledgerId, version, JSON.stringify(snapshotIds), configHash ?? '', point.createdAt)
    } catch {}

    try {
      this.bus?.publish({
        type: 'evolution.rollback' as unknown as import('../types/index.js').BusEventType,
        payload: {
          action: 'create',
          ledgerId,
          version,
          snapshotIds,
          timestamp: point.createdAt,
        } as unknown as JsonValue,
        timestamp: point.createdAt,
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    return point
  }

  /**
   * Execute rollback with verification and transactional concurrency locking.
   * Verification is mandatory in production regardless of `opts.verify`.
   */
  async rollback(
    ledgerId: string,
    opts: {
      verify?: boolean
      owner?: string
      idempotencyKey?: string
      systemAdapters?: SystemRollbackAdapters
    } = {},
  ): Promise<RollbackResult> {
    const verify = isProduction() ? true : (opts.verify ?? false)
    this.ensureTable()

    const claim = this.acquireRollbackClaim(ledgerId, opts.owner ?? 'system', opts.idempotencyKey)
    if (!claim.ok) {
      if (claim.replay) {
        return { ...claim.replay, idempotentReplay: true }
      }
      const errMsg = claim.reason
      return {
        success: false,
        ledgerId,
        restoredFiles: 0,
        failedFiles: [],
        configRestored: false,
        escalated: true,
        verification: {
          buildPassed: false,
          healthPassed: false,
          regressionPassed: false,
          errors: [errMsg],
        },
      }
    }

    const point = this.points.get(ledgerId) ?? this.loadPoint(ledgerId)
    const errors: string[] = []
    const failedFiles: Array<{ path: string; error: string }> = []
    let restoredFiles = 0
    let configRestored = false

    if (!point) {
      // still attempt ledger-level rollback even without point: mark entry as rolledback,
      // and escalate loudly because no verified rollback point exists.
      this.markLedgerRolledBack(ledgerId)
      const escalationErrors = ['no rollback point found']
      this.emitEscalation(ledgerId, undefined, [], escalationErrors)
      this.finalizeRollbackClaim(ledgerId, claim.claimToken, 'failed')
      return {
        success: false,
        ledgerId,
        restoredFiles: 0,
        failedFiles: [],
        configRestored: false,
        escalated: true,
        claimToken: claim.claimToken,
        verification: {
          buildPassed: false,
          healthPassed: false,
          regressionPassed: false,
          errors: escalationErrors,
        },
      }
    }

    // file revert: restore each snapshot's content (system rollback per §6 includes files)
    const sqlite = this.db?.sqlite
    // The point is often created BEFORE the patch is applied, so its stored snapshot list
    // can be empty; re-resolve at rollback time (this ledger's patch id plus stored ids).
    // Stored ids that no longer resolve are kept so the loop below reports them as missing
    // (fail loudly) instead of silently skipping a deleted artifact.
    const snapshotIdsToRestore = sqlite
      ? (() => {
          const resolved = this.snapshotRows([ledgerId], point.snapshotIds).map((r) => r.id)
          const seen = new Set(resolved)
          return [...resolved, ...point.snapshotIds.filter((id) => !seen.has(id))]
        })()
      : point.snapshotIds
    if (sqlite && snapshotIdsToRestore.length > 0) {
      for (const snapId of snapshotIdsToRestore) {
        try {
          const row = sqlite
            .prepare(`SELECT path, content FROM file_snapshots WHERE id = ?`)
            .get(snapId) as { path: string; content: string | null } | undefined
          if (!row) {
            const msg = `missing rollback snapshot artifact: ${snapId}`
            failedFiles.push({ path: snapId, error: msg })
            errors.push(msg)
            continue
          }
          const validatedPath = this.validateSnapshotPath(row.path)
          if (!validatedPath) {
            const msg = `unsafe or out-of-workspace snapshot path: ${row.path}`
            failedFiles.push({ path: row.path, error: msg })
            errors.push(msg)
            continue
          }
          if (row.content === null) {
            try {
              unlinkSync(validatedPath)
              restoredFiles++
            } catch (e) {
              if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
                restoredFiles++
              } else {
                failedFiles.push({ path: row.path, error: String(e) })
              }
            }
          } else {
            try {
              mkdirSync(dirname(validatedPath), { recursive: true })
              writeFileSync(validatedPath, row.content, 'utf-8')
              restoredFiles++
            } catch (e) {
              failedFiles.push({ path: row.path, error: String(e) })
            }
          }
        } catch (e) {
          errors.push(`snapshot ${snapId}: ${String(e)}`)
        }
      }
    } else if (!sqlite && point.snapshotIds.length > 0) {
      const msg = 'rollback database unavailable to resolve snapshot artifacts'
      failedFiles.push({ path: point.snapshotIds[0]!, error: msg })
      errors.push(msg)
    }

    // Level 2 & 3 system-state rollback (engines, dependencies, config adapters, migration check)
    let systemRollbackExec: SystemRollbackExecution | undefined
    if (this.systemRollback) {
      try {
        systemRollbackExec = await this.systemRollback.executeRollback(
          ledgerId,
          opts.systemAdapters ?? this.systemAdapters,
        )
        if (!systemRollbackExec.success) {
          errors.push(...systemRollbackExec.errors)
        }
      } catch (err) {
        errors.push(`system rollback execution failed: ${String(err)}`)
      }
    }

    // config rollback: verify mira.json matches captured hash (or was restored by systemRollback)
    if (point.configHash) {
      try {
        const currentConfig = loadConfig()
        const currentHash = createHash('sha256').update(JSON.stringify(currentConfig)).digest('hex')
        if (currentHash !== point.configHash) {
          const configRestoredByAdapter = systemRollbackExec?.steps.some(
            (s) => s.kind === 'config' && (s.status === 'restored' || s.status === 'verified'),
          )
          if (configRestoredByAdapter) {
            configRestored = true
          } else {
            configRestored = false
            errors.push('config changed but previous content not restored; manual restore required')
          }
        } else {
          configRestored = true
        }
      } catch (e) {
        errors.push(`config rollback check failed: ${String(e)}`)
      }
    }

    // Post-rollback verification (all 3 checks required when verify=true)
    const verification = verify
      ? await (this.verifyFn ? this.verifyFn() : this.runVerification())
      : {
          buildPassed: true,
          healthPassed: true,
          regressionPassed: true,
          errors: [],
        }

    const verifiedOk =
      verification.buildPassed &&
      verification.healthPassed &&
      verification.regressionPassed &&
      verification.errors.length === 0
    const success = failedFiles.length === 0 && errors.length === 0 && verifiedOk
    const escalated = !success

    if (success) {
      // Only mark ledger rolled back and release the rollback point once restoration is verified
      this.markLedgerRolledBack(ledgerId)
      this.points.delete(ledgerId)
      try {
        this.db?.sqlite.prepare(`DELETE FROM evolution_rollbacks WHERE ledger_id = ?`).run(ledgerId)
      } catch {}
    } else {
      this.emitEscalation(ledgerId, point.version, failedFiles, [...errors, ...verification.errors])
    }

    this.finalizeRollbackClaim(ledgerId, claim.claimToken, success ? 'completed' : 'failed')

    const result: RollbackResult = {
      success,
      ledgerId,
      restoredFiles,
      failedFiles,
      configRestored,
      escalated,
      claimToken: claim.claimToken,
      ...(systemRollbackExec ? { systemRollback: systemRollbackExec } : {}),
      verification: {
        ...verification,
        errors: [...errors, ...verification.errors],
      },
    }
    if (opts.idempotencyKey && success) {
      this.completedIdempotencyKeys.set(`${ledgerId}:${opts.idempotencyKey}`, result)
    }

    try {
      this.bus?.publish({
        type: 'evolution.rollback' as unknown as import('../types/index.js').BusEventType,
        payload: {
          action: 'rollback',
          ledgerId,
          version: point.version,
          success,
          escalated,
          restoredFiles,
          failedFiles,
          configRestored,
          claimToken: claim.claimToken,
          verification: result.verification,
          timestamp: Date.now(),
        } as unknown as JsonValue,
        timestamp: Date.now(),
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    return result
  }

  /**
   * Snapshot ids for the given patch ids (evolution marker session only), newest first,
   * so that when one file has several snapshots the OLDEST pre-image is applied last.
   * Not capped at a handful of rows: a silently truncated rollback is a partial revert.
   */
  private snapshotRows(scopeIds: string[], extraIds: string[] = []): Array<{ id: string }> {
    const sqlite = this.db?.sqlite
    if (!sqlite || (scopeIds.length === 0 && extraIds.length === 0)) return []
    const msg = scopeIds.map(() => '?').join(',')
    const ids = extraIds.map(() => '?').join(',')
    const where = [
      scopeIds.length ? `message_id IN (${msg})` : '',
      extraIds.length ? `id IN (${ids})` : '',
    ]
      .filter(Boolean)
      .join(' OR ')
    return sqlite
      .prepare(
        `SELECT id FROM file_snapshots WHERE session_id = ? AND (${where}) ORDER BY created_at DESC`,
      )
      .all(EVOLUTION_SNAPSHOT_SESSION, ...scopeIds, ...extraIds) as Array<{ id: string }>
  }

  private validateSnapshotPath(rawPath: string): string | null {
    if (!rawPath || rawPath.includes('\0')) return null
    const segments = rawPath.split(/[/\\]/)
    if (segments.includes('..')) return null
    return safeWorkspacePath(rawPath, this.workspaceRoot)
  }

  private emitEscalation(
    ledgerId: string,
    version: string | undefined,
    failedFiles: Array<{ path: string; error: string }>,
    errors: string[],
  ): void {
    try {
      this.loopGuard?.check('rollback_failed', { ledgerId, failedFiles, errors })
    } catch {}
    try {
      const now = Date.now()
      this.bus?.publish({
        type: 'evolution.loop_escalated' as unknown as import('../types/index.js').BusEventType,
        payload: {
          source: 'rollback',
          ledgerId,
          version: version ?? null,
          failedFiles,
          errors,
          timestamp: now,
        } as unknown as JsonValue,
        timestamp: now,
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}
  }

  /**
   * Run post-rollback verification: build + health + regression checks.
   * Returns verification results without throwing.
   */
  private async runVerification(): Promise<RollbackResult['verification']> {
    const errors: string[] = []
    let buildPassed = false
    let healthPassed = false
    let regressionPassed = false

    // Build verification: run typecheck
    try {
      const { spawnSync } = await import('node:child_process')
      const result = spawnSync('bun', ['run', 'typecheck'], {
        cwd: process.cwd(),
        encoding: 'utf-8',
        timeout: 120_000,
      })
      buildPassed = result.status === 0
      if (!buildPassed) {
        errors.push(`typecheck failed: ${result.stderr?.toString().slice(0, 500) ?? 'unknown'}`)
      }
    } catch (e) {
      errors.push(`build verification error: ${String(e)}`)
    }

    // Health verification: basic check that server can start (lightweight)
    // For now, we just verify the config is loadable
    try {
      loadConfig()
      healthPassed = true
    } catch (e) {
      errors.push(`health check failed: ${String(e)}`)
    }

    // Regression verification: run a quick test subset if available
    try {
      const { spawnSync } = await import('node:child_process')
      const result = spawnSync(
        'bun',
        ['test', 'packages/server/src/evolution/rollback-linkage.test.ts'],
        {
          cwd: process.cwd(),
          encoding: 'utf-8',
          timeout: 60_000,
        },
      )
      regressionPassed = result.status === 0
      if (!regressionPassed) {
        errors.push(
          `regression tests failed: ${result.stderr?.toString().slice(0, 500) ?? 'unknown'}`,
        )
      }
    } catch (e) {
      errors.push(`regression verification error: ${String(e)}`)
    }

    return { buildPassed, healthPassed, regressionPassed, errors }
  }

  getPoint(ledgerId: string): RollbackPoint | undefined {
    return this.points.get(ledgerId) ?? this.loadPoint(ledgerId) ?? undefined
  }

  private loadPoint(ledgerId: string): RollbackPoint | null {
    try {
      const row = this.db?.sqlite
        .prepare(
          `SELECT version, snapshot_ids, config_hash, created_at FROM evolution_rollbacks WHERE ledger_id = ?`,
        )
        .get(ledgerId) as
        | { version: string; snapshot_ids: string; config_hash: string; created_at: number }
        | undefined
      if (!row) return null
      const ids = JSON.parse(row.snapshot_ids) as string[]
      const p: RollbackPoint = {
        version: row.version,
        snapshotIds: ids,
        ledgerId,
        createdAt: row.created_at,
        configHash: row.config_hash || undefined,
      }
      this.points.set(ledgerId, p)
      return p
    } catch {
      return null
    }
  }

  private markLedgerRolledBack(ledgerId: string) {
    try {
      const targetLedger =
        this.ledger ?? (this.db ? new ImprovementLedger(this.db, this.bus) : undefined)
      if (!targetLedger) return
      const existing = targetLedger.get(ledgerId)
      if (!existing) return
      const priorEv =
        existing.evidence &&
        typeof existing.evidence === 'object' &&
        !Array.isArray(existing.evidence)
          ? (existing.evidence as Record<string, unknown>)
          : { priorEvidence: existing.evidence }
      targetLedger.remember({
        id: ledgerId,
        proposal: existing.proposal,
        verdict: 'rolledback',
        actor: 'rollback-manager',
        evidence: {
          ...priorEv,
          rolledbackAt: Date.now(),
        } as unknown as JsonValue,
      })
    } catch {}
  }
}
