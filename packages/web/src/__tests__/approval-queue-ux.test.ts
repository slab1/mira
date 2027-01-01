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

describe('queue filters, pagination, bulk deny', () => {
  const mk = (n: number, risk: string, title = `t${n}`) => ({ id: `p${n}`, risk, title })
  test('filters by risk, reduced tier and text', async () => {
    const { filterQueue } = await import('../components/approval-queue-helpers')
    const list = [mk(1, 'high'), mk(2, 'low', 'x [model tier: local]'), mk(3, 'low', 'needle')]
    const f = { risk: 'all' as const, reducedOnly: false, text: '' }
    expect(filterQueue(list, { ...f, risk: 'low' }).length).toBe(2)
    expect(filterQueue(list, { ...f, reducedOnly: true }).map((p) => p.id)).toEqual(['p2'])
    expect(filterQueue(list, { ...f, text: 'NEEDLE' }).map((p) => p.id)).toEqual(['p3'])
  })
  test('paginates and clamps the page', async () => {
    const { paginate } = await import('../components/approval-queue-helpers')
    const list = Array.from({ length: 45 }, (_, i) => i)
    expect(paginate(list, 0).items.length).toBe(20)
    expect(paginate(list, 2).items.length).toBe(5)
    expect(paginate(list, 99).page).toBe(2)
    expect(paginate([], 3)).toEqual({ items: [], pages: 1, page: 0 })
  })
  test('bulk action is deny-only', () => {
    const src = readFileSync(new URL('../components/ApprovalQueue.tsx', import.meta.url), 'utf8')
    const body = src.slice(
      src.indexOf('async function denySelected'),
      src.indexOf('const clampedIndex') > 0 ? undefined : undefined,
    )
    expect(body.slice(0, 900)).toContain('/evolution/deny/')
    expect(body.slice(0, 900)).not.toContain('/evolution/approve')
  })

  test('decision feedback distinguishes partial 2-person approval from final approval', async () => {
    const { summarizeDecisionFeedback } = await import('../components/approval-queue-helpers')
    const partial = summarizeDecisionFeedback('approve', {
      ok: true,
      approved: false,
      pending: true,
      approvers: ['alice'],
      requiredApprovals: 2,
      reason: 'two-person rule: 1 of 2 operator approvals recorded',
    })
    expect(partial.tone).toBe('warn')
    expect(partial.toast).toContain('1 of 2')
    expect(partial.toast).not.toBe('Approved by operator')

    const final = summarizeDecisionFeedback('approve', {
      ok: true,
      approved: true,
      pending: false,
      approvers: ['alice', 'bob'],
      requiredApprovals: 2,
    })
    expect(final.tone).toBe('success')
    expect(final.toast).toBe('Approved by operator')

    const denied = summarizeDecisionFeedback('deny', {
      ok: true,
      approved: false,
      reason: 'denied by human operator',
    })
    expect(denied.tone).toBe('warn')
  })
})
