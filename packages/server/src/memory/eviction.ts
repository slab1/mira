/**
 * Memory Eviction Engine — Phase 4 of Mira Improvement Plan.
 *
 * Scans for stale memories and evicts or quarantines those below a confidence
 * threshold or past a maximum age. Uses `effectiveConfidence` from
 * provenance.ts to determine staleness.
 *
 * Design:
 *   - Eviction is opt-in via `MIRA_EVICT_ON_STARTUP=1` or manual call.
 *   - Dry-run mode reports what would be evicted without mutating.
 *   - Supports reversible `'quarantine'` mode alongside soft `'delete'`.
 *   - Records explicit eviction reason codes per memory entry.
 */
import { effectiveConfidence, STALE_AFTER_MS } from './provenance.js'
import type { ProvenanceLevel } from '../learning/knowledge.js'
import type { Database } from 'bun:sqlite'

const VALID_PROVENANCE_LEVELS: readonly ProvenanceLevel[] = [
  'human-verified',
  'ci-verified',
  'benchmark-verified',
  'user-stated',
  'agent-generated',
  'unverified',
]

function toProvenanceLevel(value: string | null | undefined): ProvenanceLevel | undefined {
  if (!value) return undefined
  return VALID_PROVENANCE_LEVELS.includes(value as ProvenanceLevel)
    ? (value as ProvenanceLevel)
    : undefined
}

// ── Types ──────────────────────────────────────────────────────────

export type EvictionReason = 'low_confidence' | 'max_age_exceeded' | 'cautioned_stale'

export interface EvictionOptions {
  /** Minimum effective confidence to keep (default 0.3) */
  minConfidence?: number
  /** Maximum age in ms before eviction (default 180 days) */
  maxAgeMs?: number
  /** If true, only report what would be evicted (default false) */
  dryRun?: boolean
  /** If true, also evict memories flagged by cautionFlag (default true) */
  evictCautioned?: boolean
  /** 'delete' sets deleted_at (default); 'quarantine' sets quarantined_at for recoverable review */
  mode?: 'delete' | 'quarantine'
}

export interface EvictionEntry {
  id: string
  kind: string
  confidence: number
  lastVerifiedAt: number
  createdAt: number
  provenance?: string
}

export interface EvictionReport {
  scanned: number
  evicted: number
  quarantined: number
  kept: number
  dryRun: boolean
  evictedIds: string[]
  reasons: Record<string, EvictionReason>
  durationMs: number
}

// ── Constants ──────────────────────────────────────────────────────

const DEFAULT_MIN_CONFIDENCE = 0.3
const DEFAULT_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000 // 180 days

function hasColumn(db: Database, table: string, column: string): boolean {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    return cols.some((c) => c.name === column)
  } catch {
    return false
  }
}

function ensureQuarantineColumn(db: Database): boolean {
  if (hasColumn(db, 'knowledge', 'quarantined_at')) return true
  try {
    db.exec('ALTER TABLE knowledge ADD COLUMN quarantined_at INTEGER')
    return true
  } catch {
    return hasColumn(db, 'knowledge', 'quarantined_at')
  }
}

// ── Eviction Logic ─────────────────────────────────────────────────

/**
 * Evaluate whether a memory entry should be evicted and return the deterministic
 * reason code.
 */
export function evaluateEviction(
  entry: {
    confidence?: number
    lastVerifiedAt?: number
    createdAt?: number
    provenance?: ProvenanceLevel | string
  },
  now: number,
  options: EvictionOptions = {},
): { evict: boolean; reason?: EvictionReason } {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS

  const effective = effectiveConfidence(entry, now)
  if (effective < minConfidence) return { evict: true, reason: 'low_confidence' }

  const verifiedAt = entry.lastVerifiedAt ?? entry.createdAt ?? now
  if (now - verifiedAt > maxAgeMs) return { evict: true, reason: 'max_age_exceeded' }

  if (options.evictCautioned !== false) {
    const provenance = toProvenanceLevel(entry.provenance)
    const isCautioned =
      provenance === 'unverified' || now - verifiedAt > STALE_AFTER_MS
    if (isCautioned) return { evict: true, reason: 'cautioned_stale' }
  }

  return { evict: false }
}

/**
 * Determine if a memory entry should be evicted based on confidence and age.
 * Returns true if the entry is stale enough to evict.
 */
export function shouldEvict(
  entry: {
    confidence?: number
    lastVerifiedAt?: number
    createdAt?: number
    provenance?: ProvenanceLevel | string
  },
  now: number,
  options: EvictionOptions = {},
): boolean {
  return evaluateEviction(entry, now, options).evict
}

/**
 * Evict or quarantine stale memories from the database.
 * Returns a report with evicted ids, counts, and per-entry reason codes.
 */
export function evictStaleMemories(db: Database, options: EvictionOptions = {}): EvictionReport {
  const t0 = Date.now()
  const now = t0
  const dryRun = options.dryRun ?? false
  const mode = options.mode ?? 'delete'

  const hasQuarantine = mode === 'quarantine' ? ensureQuarantineColumn(db) : hasColumn(db, 'knowledge', 'quarantined_at')
  const whereClause = hasQuarantine ? 'WHERE deleted_at IS NULL AND quarantined_at IS NULL' : 'WHERE deleted_at IS NULL'

  const entries = db
    .prepare(
      `SELECT id, kind, confidence, lastVerifiedAt, createdAt, provenance
       FROM knowledge
       ${whereClause}`,
    )
    .all() as EvictionEntry[]

  const evictedIds: string[] = []
  const reasons: Record<string, EvictionReason> = {}
  let evicted = 0
  let quarantined = 0
  let kept = 0

  for (const entry of entries) {
    const decision = evaluateEviction(entry, now, options)
    if (decision.evict) {
      evictedIds.push(entry.id)
      if (decision.reason) reasons[entry.id] = decision.reason
      if (mode === 'quarantine') quarantined++
      else evicted++
    } else {
      kept++
    }
  }

  if (!dryRun && evictedIds.length > 0) {
    const placeholders = evictedIds.map(() => '?').join(',')
    if (mode === 'quarantine' && hasQuarantine) {
      db.prepare(`UPDATE knowledge SET quarantined_at = ? WHERE id IN (${placeholders})`).run(
        now,
        ...evictedIds,
      )
    } else {
      db.prepare(`UPDATE knowledge SET deleted_at = ? WHERE id IN (${placeholders})`).run(
        now,
        ...evictedIds,
      )
    }
  }

  return {
    scanned: entries.length,
    evicted: mode === 'quarantine' ? 0 : evicted,
    quarantined,
    kept,
    dryRun,
    evictedIds,
    reasons,
    durationMs: Date.now() - t0,
  }
}

/**
 * Recover a quarantined memory entry back into active retrieval.
 */
export function restoreQuarantinedMemory(db: Database, id: string): boolean {
  if (!hasColumn(db, 'knowledge', 'quarantined_at')) return false
  const res = db
    .prepare('UPDATE knowledge SET quarantined_at = NULL WHERE id = ? AND deleted_at IS NULL AND quarantined_at IS NOT NULL')
    .run(id)
  return (res?.changes ?? 0) > 0
}

/**
 * Get a preview of what would be evicted without actually deleting.
 * Convenience wrapper around evictStaleMemories with dryRun: true.
 */
export function previewEviction(db: Database, options: EvictionOptions = {}): EvictionReport {
  return evictStaleMemories(db, { ...options, dryRun: true })
}
