/** Model-tier gate: reduced-tier proposals need two approvals; cloud ones keep one. */
import { describe, expect, it } from 'bun:test'
import { ApprovalGate } from './approval.js'
import type { ImprovementProposal } from './proposal.js'

const P = (id: string, title: string) =>
  ({ id, title, cause: '' }) as unknown as ImprovementProposal
const LOW = { level: 'low' as const, score: 0.1, reasons: [] }

describe('model-tier gate', () => {
  it('requires two approvals for local/offline/unknown tier', () => {
    for (const t of ['local', 'offline', 'unknown']) {
      const g = new ApprovalGate()
      const r = g.requestApproval(P(`p-${t}`, `x [model tier: ${t}]`), 0, LOW)
      expect(r.pending).toBe(true)
      expect(g.listPending().find((x) => x.id === `p-${t}`)?.requiredApprovals).toBe(2)
    }
  })
  it('leaves untagged proposals at one approval', () => {
    const g = new ApprovalGate()
    g.requestApproval(P('c1', 'plain'), 0, LOW)
    expect(g.listPending().find((x) => x.id === 'c1')?.requiredApprovals ?? 1).toBe(1)
  })
  it('avoids 2-person deadlock when explicit operators allowlist has a single operator', () => {
    const g = new ApprovalGate({ operators: ['solo'] })
    const r = g.requestApproval(P('s1', 'x [model tier: local]'), 0, LOW)
    expect(r.pending).toBe(true)
    expect(g.listPending().find((x) => x.id === 's1')?.requiredApprovals ?? 1).toBe(1)
    const decided = g.approve('s1', { owner: 'solo', authenticated: true, role: 'operator' })
    expect(decided.approved).toBe(true)
  })
})
