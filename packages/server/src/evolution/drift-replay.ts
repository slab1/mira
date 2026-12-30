/**
 * Evolution Drift Replay Registry
 *
 * Tracks previously resolved failure signatures alongside the environment
 * fingerprint (model, config hash, version) active when they were resolved.
 * When the fingerprint drifts, callers can replay registered checks to detect
 * regressions early.
 */

import { createHash } from 'node:crypto'
import type { MiraDB } from '../storage/db.js'

export type ReplayStatus = 'clean' | 'regressed' | 'unknown'

export interface ReplayEntry {
  signatureHash: string
  failure: string
  targetFile: string | null
  resolvedAt: number
  baselineFingerprint: string
  lastCheckedAt: number | null
  lastCheckedFingerprint: string | null
  lastStatus: ReplayStatus
  lastDetail: string | null
}

export interface DriftReplayReport {
  checkedAt: number
  currentFingerprint: string
  drifted: number
  clean: number
  regressed: number
  results: Array<{
    signatureHash: string
    failure: string
    status: ReplayStatus
    detail: string | null
  }>
}

export function failureSignatureHash(failure: string, targetFile?: string | null): string {
  const norm = `${failure.trim().toLowerCase().slice(0, 240)}::${(targetFile ?? '').trim().toLowerCase()}`
  return createHash('sha256').update(norm).digest('hex').slice(0, 24)
}

export function computeRoutingConfigHash(routing: unknown): string {
  try {
    return createHash('sha256')
      .update(JSON.stringify(routing ?? {}))
      .digest('hex')
      .slice(0, 12)
  } catch {
    return ''
  }
}

export function computeDriftFingerprint(parts: {
  model?: string | null
  configHash?: string | null
  version?: string | null
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        model: parts.model ?? 'auto',
        configHash: parts.configHash ?? '',
        version: parts.version ?? '0.0.0',
      }),
    )
    .digest('hex')
    .slice(0, 16)
}

export class FailureReplayRegistry {
  constructor(private db: MiraDB) {
    this.db.sqlite?.exec(`
      CREATE TABLE IF NOT EXISTS evolution_failure_replays (
        signature_hash TEXT PRIMARY KEY,
        failure TEXT NOT NULL,
        target_file TEXT,
        resolved_at INTEGER NOT NULL,
        baseline_fingerprint TEXT NOT NULL,
        last_checked_at INTEGER,
        last_checked_fingerprint TEXT,
        last_status TEXT NOT NULL DEFAULT 'unknown',
        last_detail TEXT
      );
    `)
  }

  recordResolved(input: {
    failure: string
    targetFile?: string | null
    baselineFingerprint: string
    resolvedAt?: number
  }): ReplayEntry {
    const signatureHash = failureSignatureHash(input.failure, input.targetFile)
    const entry: ReplayEntry = {
      signatureHash,
      failure: input.failure.slice(0, 500),
      targetFile: input.targetFile ?? null,
      resolvedAt: input.resolvedAt ?? Date.now(),
      baselineFingerprint: input.baselineFingerprint,
      lastCheckedAt: null,
      lastCheckedFingerprint: null,
      lastStatus: 'clean',
      lastDetail: null,
    }
    this.db.sqlite
      ?.prepare(
        `INSERT OR REPLACE INTO evolution_failure_replays
         (signature_hash, failure, target_file, resolved_at, baseline_fingerprint, last_checked_at, last_checked_fingerprint, last_status, last_detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.signatureHash,
        entry.failure,
        entry.targetFile,
        entry.resolvedAt,
        entry.baselineFingerprint,
        entry.lastCheckedAt,
        entry.lastCheckedFingerprint,
        entry.lastStatus,
        entry.lastDetail,
      )
    return entry
  }

  list(limit = 200): ReplayEntry[] {
    const rows = (this.db.sqlite
      ?.prepare(
        'SELECT signature_hash, failure, target_file, resolved_at, baseline_fingerprint, last_checked_at, last_checked_fingerprint, last_status, last_detail FROM evolution_failure_replays ORDER BY resolved_at DESC LIMIT ?',
      )
      .all(limit) ?? []) as Array<{
      signature_hash: string
      failure: string
      target_file: string | null
      resolved_at: number
      baseline_fingerprint: string
      last_checked_at: number | null
      last_checked_fingerprint: string | null
      last_status: ReplayStatus
      last_detail: string | null
    }>
    return rows.map((r) => ({
      signatureHash: r.signature_hash,
      failure: r.failure,
      targetFile: r.target_file,
      resolvedAt: r.resolved_at,
      baselineFingerprint: r.baseline_fingerprint,
      lastCheckedAt: r.last_checked_at,
      lastCheckedFingerprint: r.last_checked_fingerprint,
      lastStatus: r.last_status,
      lastDetail: r.last_detail,
    }))
  }

  /**
   * Re-run only signatures whose baseline fingerprint differs from the current
   * fingerprint (or have never been checked on the current fingerprint).
   */
  async replayDrifted(
    currentFingerprint: string,
    probe: (entry: ReplayEntry) => Promise<{ ok: boolean; detail?: string }>,
    opts?: { force?: boolean; limit?: number },
  ): Promise<DriftReplayReport> {
    const checkedAt = Date.now()
    const entries = this.list(opts?.limit ?? 100)
    const toCheck = opts?.force
      ? entries
      : entries.filter(
          (e) =>
            e.baselineFingerprint !== currentFingerprint &&
            e.lastCheckedFingerprint !== currentFingerprint,
        )

    let clean = 0
    let regressed = 0
    const results: DriftReplayReport['results'] = []

    for (const entry of toCheck) {
      let status: ReplayStatus = 'unknown'
      let detail: string | null = null
      try {
        const res = await probe(entry)
        status = res.ok ? 'clean' : 'regressed'
        detail = res.detail ? res.detail.slice(0, 500) : null
      } catch (err) {
        status = 'regressed'
        detail = (err instanceof Error ? err.message : String(err)).slice(0, 500)
      }
      if (status === 'clean') clean++
      if (status === 'regressed') regressed++
      this.db.sqlite
        ?.prepare(
          `UPDATE evolution_failure_replays
           SET last_checked_at = ?, last_checked_fingerprint = ?, last_status = ?, last_detail = ?
           WHERE signature_hash = ?`,
        )
        .run(checkedAt, currentFingerprint, status, detail, entry.signatureHash)
      results.push({
        signatureHash: entry.signatureHash,
        failure: entry.failure,
        status,
        detail,
      })
    }

    return {
      checkedAt,
      currentFingerprint,
      drifted: toCheck.length,
      clean,
      regressed,
      results,
    }
  }
}
