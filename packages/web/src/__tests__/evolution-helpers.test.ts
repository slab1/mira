import { describe, expect, test } from 'bun:test'
import {
  canAdvance,
  fmtProposalTime,
  severityTextColor,
  stateTextColor,
} from '../pages/evolution/helpers'

describe('evolution page helpers', () => {
  test('state and severity colors', () => {
    expect(stateTextColor('PROMOTED')).toBe('var(--ok)')
    expect(stateTextColor('CANARY_FAILED')).toBe('var(--danger)')
    expect(stateTextColor('SECURITY_PENDING')).toBe('var(--warn)')
    expect(severityTextColor('Critical')).toBe('var(--danger)')
    expect(severityTextColor(undefined)).toBe('var(--fg-subtle)')
  })
  test('canAdvance only for advanceable states', () => {
    expect(canAdvance('PROMOTED')).toBe(false)
    expect(canAdvance(undefined)).toBe(false)
  })
  test('malformed timestamps degrade to a dash', () => {
    expect(fmtProposalTime(undefined)).toBe('—')
    expect(fmtProposalTime(NaN)).toBe('—')
  })
})

describe('deriveCandidate', () => {
  test('prefers an active proposal, falls back to ledger, else null', async () => {
    const { deriveCandidate } = await import('../pages/evolution/candidate')
    expect(deriveCandidate([], [])).toBeNull()
    const p = { id: 'p1', state: 'PROPOSED', reason: 'why', severity: 'High' } as never
    const fromProposal = deriveCandidate([p], [])
    expect(fromProposal?.sourceKind).toBe('proposal')
    expect(fromProposal?.id).toBe('#p1')
    const l = { id: 'l1', title: 'T', verdict: 'Verified' } as never
    expect(deriveCandidate([], [l])?.sourceKind).toBe('ledger')
  })
})
