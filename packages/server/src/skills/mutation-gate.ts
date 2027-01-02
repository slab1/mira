/**
 * Skill Mutation Signature & Sandbox Review Gate
 *
 * Treats procedural memory updates (`AGENTS.md`, `SKILL.md`, `.mira/skills/*`)
 * like reviewed code changes. Reuses Mira's existing static ASI01–ASI10 scanner,
 * content-hash helper, `staticSafetyGuard`, and Ed25519 approval receipts to
 * require:
 *   1. Strict metadata schema validation
 *   2. Static security scan & safety-line regression guard
 *   3. Compact diff preview for inspection
 *   4. Verified human approval receipt bound to the exact content hash
 */

import { basename } from 'node:path'
import { verifyReceipt, type ApprovalReceipt } from '../evolution/approval-signing.js'
import {
  computeSkillContentHash,
  isValidSemver,
  isValidSkillSlug,
  scanSkillContent,
  type SkillScanReport,
} from './scanner.js'
import { staticSafetyGuard, type StaticGuardResult } from './skill-evolution.js'

export interface SkillMutationProposal {
  slug: string
  description: string
  version: string
  triggers: string[]
  negativeTriggers?: string[]
  dependsOn?: string[]
  conflictsWith?: string[]
  baseContent: string
  candidateContent: string
  targetPath?: string
  receipt?: ApprovalReceipt
  receiptSignature?: string
}

export interface SkillMutationReviewResult {
  decision: 'allow' | 'require_approval' | 'deny'
  reasons: string[]
  schemaErrors: string[]
  scanReport: SkillScanReport
  staticGuard: StaticGuardResult
  contentHash: string
  diff: string
  receiptVerified: boolean
}

export class SkillMutationBlockedError extends Error {
  readonly code = 'SKILL_MUTATION_BLOCKED'
  readonly review: SkillMutationReviewResult

  constructor(message: string, review: SkillMutationReviewResult) {
    super(message)
    this.name = 'SkillMutationBlockedError'
    this.review = review
  }
}

/** True when a path targets procedural memory or persistent skill instructions. */
export function isProceduralMemoryPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const base = basename(normalized)
  if (base === 'agents.md' || base === 'skill.md' || base === 'soul.md') return true
  if (
    normalized.includes('/.mira/skills/') ||
    normalized.startsWith('.mira/skills/') ||
    normalized.includes('/skills/') && normalized.endsWith('.md')
  ) {
    return true
  }
  return false
}

/** Validate structured metadata and content hygiene for a skill mutation proposal. */
export function validateSkillMutationSchema(proposal: SkillMutationProposal): string[] {
  const errors: string[] = []
  if (!isValidSkillSlug(proposal.slug)) {
    errors.push(`invalid skill slug "${proposal.slug}" (must match ^[a-z][a-z0-9_-]{1,63}$)`)
  }
  if (!isValidSemver(proposal.version)) {
    errors.push(`invalid semver version "${proposal.version}"`)
  }
  if (!proposal.description || proposal.description.trim().length < 4) {
    errors.push('description must be at least 4 characters')
  }
  if (proposal.description.length > 500) {
    errors.push('description exceeds 500 characters')
  }
  if (!Array.isArray(proposal.triggers) || proposal.triggers.length === 0) {
    errors.push('at least one trigger is required')
  } else if (proposal.triggers.some((t) => typeof t !== 'string' || !t.trim())) {
    errors.push('triggers must be non-empty strings')
  }
  if (!proposal.candidateContent || proposal.candidateContent.trim().length === 0) {
    errors.push('candidateContent must not be empty')
  }
  if (proposal.candidateContent.length > 64_000) {
    errors.push('candidateContent exceeds 64KB safety cap')
  }
  if (
    proposal.description.includes('\0') ||
    proposal.candidateContent.includes('\0') ||
    proposal.slug.includes('\0')
  ) {
    errors.push('null byte detected in skill mutation proposal')
  }
  if (/(?:^|\r?\n)---(?:\r?\n|$)/.test(proposal.description)) {
    errors.push('description contains YAML frontmatter delimiter "---"')
  }
  return errors
}

/** Produce a compact line-level unified diff preview for human review. */
export function computeUnifiedDiffPreview(
  baseContent: string,
  candidateContent: string,
  label = 'SKILL.md',
  maxLines = 80,
): string {
  const baseLines = baseContent.replace(/\r\n/g, '\n').split('\n')
  const candLines = candidateContent.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = [`--- a/${label}`, `+++ b/${label}`]

  const maxLen = Math.max(baseLines.length, candLines.length)
  for (let i = 0; i < maxLen; i++) {
    const b = baseLines[i]
    const c = candLines[i]
    if (b === c) continue
    if (b !== undefined) out.push(`- L${i + 1}: ${b}`)
    if (c !== undefined) out.push(`+ L${i + 1}: ${c}`)
    if (out.length >= maxLines) {
      out.push('... (diff preview truncated)')
      break
    }
  }
  if (out.length === 2) out.push('  (no content changes)')
  return out.join('\n')
}

export interface ReviewSkillMutationOptions {
  /** Override signing key list (defaults to MIRA_APPROVAL_SIGNING_KEY). */
  signingKey?: string
  /** Optional custom receipt verifier for testing or alternative keyrings. */
  verifyReceiptFn?: (
    receipt: ApprovalReceipt,
    signature: string | undefined,
    expectedHash: string,
  ) => boolean
}

/**
 * Evaluate a proposed mutation to procedural memory / skill files.
 * - Any schema violation, critical/high scanner finding, or safety-line regression → `deny`.
 * - Valid content without a verified approval receipt bound to `contentHash` → `require_approval`.
 * - Valid content with a verified receipt bound to `contentHash` → `allow`.
 */
export function evaluateSkillMutation(
  proposal: SkillMutationProposal,
  opts: ReviewSkillMutationOptions = {},
): SkillMutationReviewResult {
  const schemaErrors = validateSkillMutationSchema(proposal)
  const contentHash = computeSkillContentHash({
    name: proposal.slug,
    description: proposal.description,
    version: proposal.version,
    triggers: proposal.triggers,
    negativeTriggers: proposal.negativeTriggers,
    dependsOn: proposal.dependsOn,
    conflictsWith: proposal.conflictsWith,
    instructions: proposal.candidateContent,
  })
  const scanReport = scanSkillContent({
    name: proposal.slug,
    description: proposal.description,
    triggers: proposal.triggers,
    instructions: proposal.candidateContent,
    sourceKind: 'local-project',
  })
  const staticGuard = staticSafetyGuard({
    slug: proposal.slug,
    baseContent: proposal.baseContent,
    candidateContent: proposal.candidateContent,
  })
  const diff = computeUnifiedDiffPreview(
    proposal.baseContent,
    proposal.candidateContent,
    proposal.targetPath ?? `${proposal.slug}/SKILL.md`,
  )

  const reasons: string[] = []
  if (schemaErrors.length > 0) {
    reasons.push(...schemaErrors.map((e) => `schema: ${e}`))
  }
  if (scanReport.quarantined) {
    reasons.push(
      ...scanReport.findings
        .filter((f) => f.severity === 'critical')
        .map((f) => `scanner(${f.ruleId}): ${f.message}`),
    )
  }
  if (!staticGuard.passed) {
    reasons.push(...staticGuard.findings.map((f) => `static-guard: ${f}`))
  }

  let receiptVerified = false
  if (proposal.receipt) {
    if (proposal.receipt.artifactHash !== contentHash) {
      reasons.push('receipt: artifactHash does not match proposal contentHash')
    } else if (!proposal.receipt.approved || !proposal.receipt.authoritative) {
      reasons.push('receipt: approval must be approved=true and authoritative=true')
    } else if (opts.verifyReceiptFn) {
      receiptVerified = opts.verifyReceiptFn(proposal.receipt, proposal.receiptSignature, contentHash)
      if (!receiptVerified) reasons.push('receipt: custom verifier rejected signature')
    } else {
      receiptVerified = verifyReceipt(
        proposal.receipt,
        proposal.receiptSignature,
        opts.signingKey,
      )
      if (!receiptVerified) {
        reasons.push('receipt: invalid or missing HMAC signature')
      }
    }
  }

  if (schemaErrors.length > 0 || scanReport.quarantined || !staticGuard.passed) {
    return {
      decision: 'deny',
      reasons,
      schemaErrors,
      scanReport,
      staticGuard,
      contentHash,
      diff,
      receiptVerified: false,
    }
  }

  if (!receiptVerified) {
    return {
      decision: 'require_approval',
      reasons: reasons.length > 0 ? reasons : ['human approval receipt bound to contentHash required'],
      schemaErrors,
      scanReport,
      staticGuard,
      contentHash,
      diff,
      receiptVerified: false,
    }
  }

  return {
    decision: 'allow',
    reasons: [],
    schemaErrors,
    scanReport,
    staticGuard,
    contentHash,
    diff,
    receiptVerified: true,
  }
}

/** Fail-closed gate: throws SkillMutationBlockedError unless evaluation returns `allow`. */
export function assertSkillMutationApproved(
  proposal: SkillMutationProposal,
  opts: ReviewSkillMutationOptions = {},
): SkillMutationReviewResult {
  const review = evaluateSkillMutation(proposal, opts)
  if (review.decision !== 'allow') {
    throw new SkillMutationBlockedError(
      `Skill mutation "${proposal.slug}" ${review.decision}: ${review.reasons.join('; ')}`,
      review,
    )
  }
  return review
}
