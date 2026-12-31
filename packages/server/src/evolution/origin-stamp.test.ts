/** Origin stamping: every approval event and queue entry says where the proposal came from. */
import { describe, expect, it } from 'bun:test'
import { ApprovalGate, originOf } from './approval.js'
import { Bus } from '../bus/index.js'
import type { ImprovementProposal } from './proposal.js'

const P = (createdBy?: string, id = 'p1') => ({ id, createdBy }) as unknown as ImprovementProposal
const LOW = { level: 'low' as const, score: 0.1, reasons: [] }

describe('origin stamp', () => {
  it('classifies system, session, operator and unknown', () => {
    expect(originOf(P('system')).kind).toBe('system')
    expect(originOf(P('session:abc')).kind).toBe('session')
    expect(originOf(P('alice')).kind).toBe('operator')
    expect(originOf(P(undefined)).kind).toBe('unknown')
  })

  it('every origin is treated identically: none is approved without a human', () => {
    const g = new ApprovalGate()
    for (const by of ['system', 'session:x', 'alice', undefined]) {
      const r = g.requestApproval(P(by, `p-${by}`), 0, LOW)
      expect(r.approved).toBe(false)
      expect(r.pending).toBe(true)
    }
  })

  it('the approval event carries the origin', () => {
    const bus = new Bus()
    const seen: Array<{ origin?: { kind: string; createdBy: string } }> = []
    bus.subscribe('evolution.approval' as never, (e: { payload: unknown }) =>
      seen.push(e.payload as never),
    )
    new ApprovalGate({ bus }).requestApproval(P('session:s1'), 0, LOW)
    expect(seen[0]?.origin).toEqual({ createdBy: 'session:s1', kind: 'session' })
  })
})
