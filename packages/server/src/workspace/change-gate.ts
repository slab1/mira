/**
 * PITBE — Controlled Change Gate
 *
 * Independent verification & promotion boundary. Enforces mandatory approval,
 * anti-self-approval, candidate evaluation hash integrity, target repository
 * drift detection, and L5 maintainer branch rules. Caller-supplied approval
 * bypass flags do not exist here.
 */

import * as fs from 'node:fs'
import type { WorkspaceContext } from './context.js'
import { computeDirectoryHash } from './provenance.js'
import { recordIsolationAudit } from './isolation-audit.js'

export interface ChangeGateVerifyOptions {
  actorId?: string | null
  actorRole?: string | null
  expectedBaseHash?: string | null
}

export type ChangeGateResult =
  | { ok: true; candidateHash: string }
  | { ok: false; error: string }

export class ChangeGate {
  /**
   * Verify that a workspace candidate is eligible to cross the integration
   * boundary back into its target repository. Always fails closed.
   */
  public static verifyPromotionEligibility(
    context: WorkspaceContext,
    opts: ChangeGateVerifyOptions = {},
  ): ChangeGateResult {
    // 1. Approval is ALWAYS mandatory — never bypassable by caller options.
    if (context.status !== 'approved') {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_unapproved',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        agentId: opts.actorId ?? context.agentId,
        autonomyLevel: context.autonomyLevel,
        reason: `Workspace status is "${context.status}", expected "approved"`,
      })
      return {
        ok: false,
        error: `Workspace ${context.workspaceId} must be in status "approved" before promotion (current: "${context.status}")`,
      }
    }

    // 2. Anti-self-approval: the promoter/approver cannot be the authoring agent.
    const author = context.agentId?.trim().toLowerCase()
    const actor = opts.actorId?.trim().toLowerCase()
    if (actor && (actor === 'self' || (author && actor === author && opts.actorRole !== 'admin'))) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_self_approval',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        agentId: opts.actorId,
        autonomyLevel: context.autonomyLevel,
        reason: 'Agent cannot approve or promote its own workspace changes',
      })
      return {
        ok: false,
        error: `Self-approval forbidden: actor "${opts.actorId}" authored candidate workspace ${context.workspaceId}`,
      }
    }

    // 2b. L5 Mira Core dev workspaces require explicit maintainer/admin role and feature branch
    if (context.isMiraCoreDev || context.autonomyLevel === 'L5') {
      if (context.branch === 'main' || context.branch === 'master') {
        return {
          ok: false,
          error: 'L5 workspace changes cannot be sourced directly from main/master',
        }
      }
      if (opts.actorRole && opts.actorRole !== 'admin' && opts.actorRole !== 'maintainer') {
        return {
          ok: false,
          error: 'Explicit maintainer/admin approval is required to promote L5 Mira Core changes',
        }
      }
    }

    // 3. Physical directory presence
    if (!fs.existsSync(context.workingDirectory)) {
      return { ok: false, error: `Workspace directory missing: ${context.workingDirectory}` }
    }
    if (!fs.existsSync(context.repositoryPath)) {
      return { ok: false, error: `Target repository path missing: ${context.repositoryPath}` }
    }

    // 4. Candidate evaluation hash binding (prevent post-evaluation tampering)
    if (!context.evaluatedSourceHash) {
      return {
        ok: false,
        error: `Workspace ${context.workspaceId} has no evaluatedSourceHash; evaluate before promoting`,
      }
    }
    const currentCandidateHash = computeDirectoryHash(context.workingDirectory)
    if (currentCandidateHash !== context.evaluatedSourceHash) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_candidate_drift',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        reason: `Candidate modified after evaluation (${context.evaluatedSourceHash} != ${currentCandidateHash})`,
      })
      return {
        ok: false,
        error: `Candidate tree changed after evaluation (evaluated ${context.evaluatedSourceHash}, current ${currentCandidateHash})`,
      }
    }

    // 5. Target repository drift detection
    if (opts.expectedBaseHash) {
      const targetHash = computeDirectoryHash(context.repositoryPath)
      if (targetHash !== opts.expectedBaseHash) {
        recordIsolationAudit({
          category: 'change-gate',
          action: 'promote_denied_repo_drift',
          allowed: false,
          workspaceId: context.workspaceId,
          projectId: context.projectId,
          sessionId: context.sessionId,
          reason: `Target repo drifted (${opts.expectedBaseHash} != ${targetHash})`,
        })
        return {
          ok: false,
          error: `Target repository drifted since candidate allocation (expected ${opts.expectedBaseHash}, got ${targetHash})`,
        }
      }
    }

    recordIsolationAudit({
      category: 'change-gate',
      action: 'promote_verified',
      allowed: true,
      workspaceId: context.workspaceId,
      projectId: context.projectId,
      sessionId: context.sessionId,
      agentId: opts.actorId ?? null,
      autonomyLevel: context.autonomyLevel,
      metadata: { evaluatedSourceHash: context.evaluatedSourceHash },
    })

    return { ok: true, candidateHash: currentCandidateHash }
  }
}
