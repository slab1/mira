/**
 * PITBE — Controlled Change Gate
 *
 * Independent verification & promotion boundary. Enforces mandatory approval,
 * anti-self-approval, candidate evaluation hash integrity, target repository
 * drift detection, and L5 maintainer branch rules. Caller-supplied approval
 * bypass flags do not exist here.
 */

import * as fs from 'node:fs'
import type { ProvenanceEvent, WorkspaceContext } from './context.js'
import { computeDirectoryHash } from './provenance.js'
import { recordIsolationAudit } from './isolation-audit.js'

export interface ChangeGateVerifyOptions {
  actorId?: string | null
  actorRole?: string | null
  expectedBaseHash?: string | null
  provenanceEvents?: readonly ProvenanceEvent[]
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

    // 2. Unconditional anti-self-approval: authenticated non-author actor required (even admins cannot self-approve).
    const author = context.agentId?.trim().toLowerCase()
    const actor = opts.actorId?.trim().toLowerCase()
    if (!actor) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_missing_actor',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        agentId: context.agentId,
        autonomyLevel: context.autonomyLevel,
        reason: 'Authenticated independent promoter actorId is required',
      })
      return {
        ok: false,
        error: `Independent actorId required to promote candidate workspace ${context.workspaceId}`,
      }
    }
    if (actor === 'self' || (author && actor === author)) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_self_approval',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        agentId: opts.actorId,
        autonomyLevel: context.autonomyLevel,
        reason: 'Authoring agent/actor cannot approve or promote its own workspace changes',
      })
      return {
        ok: false,
        error: `Self-approval forbidden: actor "${opts.actorId}" authored candidate workspace ${context.workspaceId}`,
      }
    }

    const latestApprovalEvent = [...(opts.provenanceEvents ?? [])]
      .reverse()
      .find((e) => e.eventType === 'status_changed' && e.toStatus === 'approved')
    const recordedApprover = (
      (typeof context.metadata?.approvedBy === 'string' ? context.metadata.approvedBy : null) ??
      latestApprovalEvent?.actorId
    )
      ?.trim()
      .toLowerCase()
    if (recordedApprover && (recordedApprover === 'self' || (author && recordedApprover === author))) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_self_approval',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        agentId: recordedApprover,
        autonomyLevel: context.autonomyLevel,
        reason: 'Recorded approver matches authoring agent',
      })
      return {
        ok: false,
        error: `Self-approval forbidden: recorded approver "${recordedApprover}" authored candidate workspace ${context.workspaceId}`,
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
      if (opts.actorRole !== 'admin' && opts.actorRole !== 'maintainer') {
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

    // 5. Recorded reviewer/verifier provenance evidence matching evaluatedSourceHash
    const evaluatedEvent = [...(opts.provenanceEvents ?? [])]
      .reverse()
      .find(
        (ev) =>
          ev.eventType === 'evaluated' &&
          ev.sourceHash === context.evaluatedSourceHash,
      )
    const evalActor = evaluatedEvent?.actorId?.trim().toLowerCase()
    const hasEvidence =
      Boolean(evaluatedEvent?.evidence && Object.keys(evaluatedEvent.evidence).length > 0)
    const hasNonSelfVerifier = Boolean(evalActor && evalActor !== 'self' && (!author || evalActor !== author))
    if (!evaluatedEvent || (!hasEvidence && !hasNonSelfVerifier) || (evalActor && (evalActor === 'self' || (author && evalActor === author)))) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_missing_verification',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        agentId: opts.actorId,
        autonomyLevel: context.autonomyLevel,
        reason: 'Missing independent evaluation provenance/evidence matching evaluatedSourceHash',
      })
      return {
        ok: false,
        error: `Independent verification evidence required in workspace provenance for hash ${context.evaluatedSourceHash}`,
      }
    }

    // 6. Mandatory target repository baseline drift detection
    const recordedBaseHash =
      typeof context.metadata?.baseRepoHash === 'string' && context.metadata.baseRepoHash.trim()
        ? context.metadata.baseRepoHash.trim()
        : null
    const expectedBaseHash = opts.expectedBaseHash?.trim() || recordedBaseHash || context.sourceHash
    if (!expectedBaseHash) {
      return {
        ok: false,
        error: `Missing baseline repository hash for drift verification on workspace ${context.workspaceId}`,
      }
    }
    const targetHash = computeDirectoryHash(context.repositoryPath)
    if (targetHash !== expectedBaseHash) {
      recordIsolationAudit({
        category: 'change-gate',
        action: 'promote_denied_repo_drift',
        allowed: false,
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        reason: `Target repo drifted (${expectedBaseHash} != ${targetHash})`,
      })
      return {
        ok: false,
        error: `Target repository drifted since candidate allocation (expected ${expectedBaseHash}, got ${targetHash})`,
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
      metadata: {
        evaluatedSourceHash: context.evaluatedSourceHash,
        expectedBaseHash,
      },
    })

    return { ok: true, candidateHash: currentCandidateHash }
  }
}
