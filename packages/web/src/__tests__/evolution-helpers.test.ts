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
