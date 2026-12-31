/**
 * Test-only helper. Production has NO automatic approval (D8); tests that exercise stages
 * AFTER the approval gate use this gate, which models "an authenticated human already
 * approved". It is never imported by production code.
 */
import { ApprovalGate } from './approval.js'

export class HumanApprovedGate extends ApprovalGate {
  override requestApproval(
    ...args: Parameters<ApprovalGate['requestApproval']>
  ): ReturnType<ApprovalGate['requestApproval']> {
    void args
    return {
      approved: true,
      approver: 'test-human',
      authoritative: true,
      approverKind: 'human-operator',
      reason: 'test: human approval simulated',
    } as ReturnType<ApprovalGate['requestApproval']>
  }
}
