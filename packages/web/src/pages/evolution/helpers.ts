import type { ProposalState } from '../../api/client'

/**
 * Advance is only meaningful while a proposal is still moving through the
 * pipeline (PROPOSED → benchmark → security → canary). Terminal states
 * (PROMOTED / REJECTED / ROLLED_BACK) and *_FAILED gates cannot advance.
 * Maps the spec's PROPOSED/BENCHMARKED/SECURITY_APPROVED/CANARY_PASSED onto
 * the committed server union (…_PENDING / …_PASSED).
 */
export const ADVANCEABLE_STATES: readonly ProposalState[] = [
  'PROPOSED',
  'BENCHMARK_PENDING',
  'BENCHMARK_PASSED',
  'SECURITY_PENDING',
  'SECURITY_PASSED',
  'CANARY_PENDING',
  'CANARY_PASSED',
]
export const canAdvance = (state: string | undefined) =>
  ADVANCEABLE_STATES.includes((state ?? '') as ProposalState)

/** Semantic color for proposal pipeline state — rendered as unboxed text. */
export function stateTextColor(state: string | undefined): string {
  const s = state ?? ''
  if (s === 'PROMOTED' || s.endsWith('_PASSED')) return 'var(--ok)'
  if (s === 'ROLLED_BACK' || s.endsWith('_FAILED')) return 'var(--danger)'
  if (s.endsWith('_PENDING')) return 'var(--warn)'
  if (s === 'PROPOSED') return 'var(--accent)'
  return 'var(--fg-subtle)'
}

/** Semantic color for proposal severity — rendered as unboxed text. */
export function severityTextColor(severity: string | undefined): string {
  const s = (severity ?? '').toLowerCase()
  if (s === 'high' || s === 'critical') return 'var(--danger)'
  if (s === 'medium' || s === 'mid') return 'var(--warn)'
  if (s === 'low') return 'var(--ok)'
  return 'var(--fg-subtle)'
}

/** epoch ms (or s) → local timestamp; malformed values degrade to a dash. */
export function fmtProposalTime(ts: number | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const ms = ts < 1e12 ? ts * 1000 : ts
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ts)
  }
}
