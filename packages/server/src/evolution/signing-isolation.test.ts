/** R2: receipt key material and HMAC live only in approval-signing.ts. */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  signEvidenceBoundApproval,
  verifyEvidenceBoundApproval,
  type EvidenceBoundApprovalReceipt,
} from './approval-signing.js'
import * as skillCandidate from './skill-candidate.js'

const read = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8')

const receipt: EvidenceBoundApprovalReceipt = {
  candidateId: 'c1',
  skillSlug: 's',
  artifactHash: 'a',
  evaluationEvidenceHash: 'e',
  heldOutSetHash: 'h',
  baselineConfigHash: 'b',
  approvedBy: 'alice',
  decidedAt: 1,
  authoritative: true,
}
const evidence = { evidenceHash: 'e', heldOutSetHash: 'h', baselineConfigHash: 'b' }

describe('R2 signing isolation', () => {
  it('skill-candidate.ts has no HMAC primitives or key-env access', () => {
    const src = read('skill-candidate.ts')
    expect(src).not.toMatch(/createHmac|timingSafeEqual/)
    expect(src).not.toMatch(/MIRA_APPROVAL_SECRET|loadSigningKeys/)
  })

  it('approval-signing.ts does not import the skill pipeline', () => {
    expect(read('approval-signing.ts')).not.toMatch(/skill-candidate|\.\.\/skills\//)
  })

  it('registry with no authority refuses to approve or promote (fail-closed)', () => {
    const reg = new skillCandidate.SkillCandidateRegistry()
    expect(() => reg.approveCandidate({ candidateId: 'x', approver: 'a' })).toThrow(
      /receipt authority/,
    )
    expect(() => reg.promoteCandidate({ candidateId: 'x', newVersion: '1' })).toThrow(
      /receipt authority/,
    )
  })

  it('sign/verify round-trips and rejects tampering', () => {
    const sig = signEvidenceBoundApproval(receipt, 'k'.repeat(32))!
    const ok = verifyEvidenceBoundApproval({
      receipt,
      signature: sig,
      candidate: { candidateHash: 'a' },
      evidence,
      signingKey: 'k'.repeat(32),
    })
    expect(ok).toBe(true)
    expect(
      verifyEvidenceBoundApproval({
        receipt: { ...receipt, approvedBy: 'mallory' },
        signature: sig,
        candidate: { candidateHash: 'a' },
        evidence,
        signingKey: 'k'.repeat(32),
      }),
    ).toBe(false)
  })
})
