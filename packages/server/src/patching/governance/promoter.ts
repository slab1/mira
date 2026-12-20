import type { PatchProposal } from './types.js'
import { createPullRequestForPatch } from '../autopilot.js'

export class Promoter {
  constructor(private rootDir: string) {}

  /**
   * `applied: true` means the change was HANDED OFF as a pull request (`outcome: 'pr-opened'`). It does
   * NOT mean the change was merged or is live: a human still reviews and merges it. Callers that need
   * to tell the operator what happened should use `outcome`.
   */
  async promote(proposal: PatchProposal): Promise<{
    applied: boolean
    /** always set by this class; optional so test stubs of PromoteStage stay valid */
    outcome?: 'pr-opened' | 'not-promoted'
    prUrl?: string
    reason?: string
  }> {
    // Placeholder promotion: create PR via autopilot if enabled
    // Real implementation would apply patch to production
    const result = await createPullRequestForPatch({
      repoRoot: this.rootDir,
      files: proposal.targetFile ? [proposal.targetFile] : [],
      painPointId: proposal.painPointId,
      reason: proposal.reason,
      change: proposal.change,
      patchId: proposal.patchId,
      provenance: 'governance',
    })
    return {
      applied: result.created,
      outcome: result.created ? 'pr-opened' : 'not-promoted',
      prUrl: result.prUrl,
      // Never return a refusal without a cause — the gate reports this to the
      // operator, and an unexplained `applied:false` is unactionable.
      ...(result.created ? {} : { reason: result.reason ?? 'promotion not applied' }),
    }
  }
}
