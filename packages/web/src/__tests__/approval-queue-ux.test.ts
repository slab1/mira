import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { modelTierTag, sortQueue } from '../components/approval-queue-helpers'

const src = readFileSync(join(__dirname, '..', 'components', 'ApprovalQueue.tsx'), 'utf8')

describe('ApprovalQueue UX safety', () => {
  test('sorts highest risk first, then longest waiting', () => {
    const out = sortQueue([
      { id: 'low-old', risk: 'low', requestedAt: 1 },
      { id: 'high-new', risk: 'high', requestedAt: 9 },
      { id: 'high-old', risk: 'high', requestedAt: 2 },
      { id: 'med', risk: 'medium', requestedAt: 3 },
    ])
    expect(out.map((p) => p.id)).toEqual(['high-old', 'high-new', 'med', 'low-old'])
  })

  test('surfaces non-cloud model tiers from the server tag', () => {
    expect(modelTierTag({ id: 'a', cause: 'fix x [model tier: local]' })).toBe('local')
    expect(modelTierTag({ id: 'a', title: 'y [model tier: offline]' })).toBe('offline')
    expect(modelTierTag({ id: 'a', cause: 'plain' })).toBeNull()
  })

  test('approve is never a direct one-step decision', () => {
    // every approve path goes through tryApprove; decide(…, "approve") appears only inside it
    const direct = src.match(/void decide\([\w.]+, 'approve'/g) ?? []
    expect(direct.length).toBe(1)
    expect(src).toContain('function tryApprove')
    const body = src.slice(
      src.indexOf('function tryApprove'),
      src.indexOf('function handleQueueKeyDown'),
    )
    expect(body).toContain('!p.artifactHash')
    expect(body).toContain('expanded() !== p.id')
    expect(body).toContain("risk !== 'low'")
    expect(src).toContain('tryApprove(current)')
    expect(src).toContain('onClick={() => tryApprove(p)}')
  })

  test('shows origin, announces decisions and disables approve without a hash', () => {
    expect(src).toContain('ORIGIN_LABEL')
    expect(src).toContain('aria-live="polite"')
    expect(src).toContain('!p.artifactHash')
    expect(src).toContain('none are approved automatically')
  })
})

describe('one approval path', () => {
  test('side panel cannot approve; it routes to the queue', () => {
    const ap = readFileSync(join(__dirname, '..', 'components', 'ActivityPanel.tsx'), 'utf8')
    expect(ap).not.toMatch(/handleEvoDecision\([^)]*'approve'/)
    expect(ap).toContain('onReviewApprovals')
  })
})
