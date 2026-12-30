/**
 * Evolution ROI & Stale Skill/Playbook Pruning Analytics
 *
 * Computes operational metrics from durable `evolution_cycles` rows and flags
 * stale or high-failure skills/playbooks for human review or pruning.
 * Pure read-only analytics — never deletes skills, playbooks, or history.
 */

import type { MiraDB } from '../storage/db.js'

export interface EvolutionRoiSummary {
  totalCycles: number
  promoted: number
  rejected: number
  rolledBack: number
  blocked: number
  inProgress: number
  successRate: number | null
  rollbackRate: number | null
  avgTimeToPromoteMs: number | null
  recentWindowDays: number
  recentCycles: number
}

export interface AssetUsageRecord {
  id: string
  kind: 'skill' | 'playbook'
  uses: number
  failures: number
  lastUsedAt: number | null
}

export interface PruningRecommendation {
  id: string
  kind: 'skill' | 'playbook'
  reason: 'stale' | 'high-failure-rate' | 'unused'
  failureRate: number
  daysSinceUse: number | null
  recommendation: 'review' | 'deprecate' | 'merge-or-rewrite'
}

const DAY_MS = 24 * 60 * 60 * 1000

export function computeEvolutionRoiFromRows(
  rows: Array<{ state: string; created_at: number; updated_at: number }>,
  opts?: { windowDays?: number; now?: number },
): EvolutionRoiSummary {
  const now = opts?.now ?? Date.now()
  const windowDays = opts?.windowDays ?? 30
  const cutoff = now - windowDays * DAY_MS

  let promoted = 0
  let rejected = 0
  let rolledBack = 0
  let blocked = 0
  let inProgress = 0
  let promoteDurationSum = 0
  let recentCycles = 0

  for (const r of rows) {
    if (r.created_at >= cutoff) recentCycles++
    switch (r.state) {
      case 'PROMOTED':
        promoted++
        if (r.updated_at >= r.created_at) {
          promoteDurationSum += r.updated_at - r.created_at
        }
        break
      case 'REJECTED':
        rejected++
        break
      case 'ROLLED_BACK':
        rolledBack++
        break
      case 'BLOCKED':
        blocked++
        break
      default:
        inProgress++
        break
    }
  }

  const terminal = promoted + rejected + rolledBack + blocked
  const attemptedPromote = promoted + rolledBack
  return {
    totalCycles: rows.length,
    promoted,
    rejected,
    rolledBack,
    blocked,
    inProgress,
    successRate: terminal > 0 ? Number((promoted / terminal).toFixed(4)) : null,
    rollbackRate: attemptedPromote > 0 ? Number((rolledBack / attemptedPromote).toFixed(4)) : null,
    avgTimeToPromoteMs: promoted > 0 ? Math.round(promoteDurationSum / promoted) : null,
    recentWindowDays: windowDays,
    recentCycles,
  }
}

export function queryEvolutionRoi(
  db: MiraDB,
  opts?: { windowDays?: number },
): EvolutionRoiSummary {
  const sqlite = db.sqlite
  if (!sqlite) {
    return computeEvolutionRoiFromRows([], opts)
  }
  try {
    const rows = sqlite
      .prepare('SELECT state, created_at, updated_at FROM evolution_cycles')
      .all() as Array<{ state: string; created_at: number; updated_at: number }>
    return computeEvolutionRoiFromRows(rows, opts)
  } catch {
    return computeEvolutionRoiFromRows([], opts)
  }
}

export function findPruningCandidates(
  assets: AssetUsageRecord[],
  opts?: {
    staleDays?: number
    minRunsForFailureRate?: number
    failureRateThreshold?: number
    now?: number
  },
): PruningRecommendation[] {
  const now = opts?.now ?? Date.now()
  const staleDays = opts?.staleDays ?? 45
  const minRuns = opts?.minRunsForFailureRate ?? 3
  const failThreshold = opts?.failureRateThreshold ?? 0.5

  const out: PruningRecommendation[] = []
  for (const a of assets) {
    const failureRate = a.uses > 0 ? Number((a.failures / a.uses).toFixed(4)) : 0
    const daysSinceUse =
      a.lastUsedAt !== null && a.lastUsedAt > 0
        ? Math.floor((now - a.lastUsedAt) / DAY_MS)
        : null

    if (a.uses >= minRuns && failureRate >= failThreshold) {
      out.push({
        id: a.id,
        kind: a.kind,
        reason: 'high-failure-rate',
        failureRate,
        daysSinceUse,
        recommendation: 'merge-or-rewrite',
      })
    } else if (a.uses === 0) {
      out.push({
        id: a.id,
        kind: a.kind,
        reason: 'unused',
        failureRate: 0,
        daysSinceUse,
        recommendation: 'review',
      })
    } else if (daysSinceUse !== null && daysSinceUse >= staleDays) {
      out.push({
        id: a.id,
        kind: a.kind,
        reason: 'stale',
        failureRate,
        daysSinceUse,
        recommendation: 'deprecate',
      })
    }
  }
  return out
}
