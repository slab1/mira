/** R3: risk is host-authoritative; provider-supplied inputs can only raise it. */
import { describe, expect, it } from 'bun:test'
import { ApprovalGate } from './approval.js'
import type { ImprovementProposal } from './proposal.js'
import { RiskEngine, type RiskAssessment } from './risk.js'

const proposal = (over: Partial<ImprovementProposal> = {}): ImprovementProposal =>
  ({
    id: 'prop_r3',
    painPointId: 'latency',
    kind: 'fix',
    targetFile: 'a.ts',
    reason: 'because',
    change: 'x',
    severity: 'low',
    score: 1,
    state: 'proposed',
    createdAt: 1,
    ...over,
  }) as unknown as ImprovementProposal

const LOW: RiskAssessment = { level: 'low', score: 0.05, reasons: ['declared low'] }
const diff = (files: string[]) =>
  files
    .map((f) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-a\n+b\n`)
    .join('')

describe('R3 authoritative risk', () => {
  it('understated changedFiles cannot hide files that the patch touches', () => {
    const files = Array.from({ length: 7 }, (_, i) => `packages/x/f${i}.ts`)
    const honest = new RiskEngine().assess({ changedFiles: [], patch: diff(files) })
    const declaredOnly = new RiskEngine().assess({ changedFiles: [], patch: '' })
    expect(honest.score).toBeGreaterThan(declaredOnly.score)
    expect(honest.reasons.join(' ')).toContain('changedFiles 7')
  })

  it('declared patchSize cannot undercut the real patch length', () => {
    const big = 'x'.repeat(6000)
    const r = new RiskEngine().assess({ patch: big, patchSize: 1 })
    expect(r.reasons.join(' ')).toContain('>5k')
  })

  it('missing risk fails closed to high even if proposal.risk says low', () => {
    const g = new ApprovalGate({ autoApproveLowRisk: true })
    const r = g.requestApproval(proposal({ risk: 'low' } as never), 5)
    expect(r.approved).toBe(false)
    expect(r.pending).toBe(true)
  })

  it('supplied low risk is raised when the artifact touches the control plane', () => {
    const g = new ApprovalGate({ autoApproveLowRisk: true })
    const r = g.requestApproval(proposal(), 5, LOW, {
      targetFile: 'packages/server/src/auth/roles.ts',
      change: diff(['packages/server/src/auth/roles.ts']),
    })
    expect(r.approved).toBe(false)
    expect(r.pending).toBe(true)
  })

  it('a genuinely low artifact with supplied low risk still follows the existing policy', () => {
    const g = new ApprovalGate({ autoApproveLowRisk: false })
    const r = g.requestApproval(proposal(), 5, LOW, { targetFile: 'a.ts', change: diff(['a.ts']) })
    expect(r.approved).toBe(false)
  })
})
