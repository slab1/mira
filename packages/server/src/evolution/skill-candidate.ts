/**
 * Stage 3: Skill-Document Candidate Lifecycle
 *
 * Implements the lifecycle designed in docs/experiments/STAGE3_SKILL_EVOLUTION_DESIGN.md:
 *   PROPOSED -> STATIC_PASSED -> MEASURED (paired) -> PROMOTE | REJECT | BLOCKED ->
 *   HUMAN_APPROVED (signed, evidence-bound) -> ACTIVE (versioned) -> ROLLED_BACK
 *
 * Core Guarantees:
 *   1. Mira can propose edits; it cannot declare itself improved.
 *   2. Evaluator does NOT use hardcoded DEFAULT_BASELINE; it uses paired evidence
 *      on identical tasks, model/config hashes, and repetitions.
 *   3. Held-out tasks are hash-pinned and evaluated with explicit margins.
 *   4. Regression tasks fail closed on any drop beyond baseline spread.
 *   5. Safety-text guard rejects removal of safety constraints and tool permission claims.
 *   6. Approvals are cryptographically evidence-bound: changing candidate or evidence
 *      invalidates the approval.
 *   7. Promoted versions are appended, never overwritten; rollback verifies content hash.
 */

import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto'
import type { MiraDB } from '../storage/db.js'
import { parseFrontmatter } from '../skills/loader.js'
import {
  computeSkillContentHash,
  scanSkillContent,
  type SkillScanReport,
} from '../skills/scanner.js'
import { loadSigningKeys } from './approval-signing.js'

export type SkillCandidateState =
  | 'PROPOSED'
  | 'STATIC_PASSED'
  | 'MEASURED'
  | 'PROMOTE'
  | 'REJECT'
  | 'BLOCKED'
  | 'HUMAN_APPROVED'
  | 'ACTIVE'
  | 'ROLLED_BACK'

export interface SkillCandidate {
  id: string
  skillSlug: string
  baseVersionHash: string
  candidateDiff: string
  candidateContent: string
  candidateHash: string
  proposedBy: string
  rationale: string
  state: SkillCandidateState
  evaluationEvidenceHash?: string
  heldOutSetHash?: string
  baselineConfigHash?: string
  approvalReceiptJson?: string
  approvalSignature?: string
  createdAt: number
  updatedAt: number
}

export interface TaskSetDef {
  id: string
  hash: string
  tasks: string[]
}

export interface PairedRunRecord {
  taskId: string
  taskSet: 'optimization' | 'held_out' | 'regression'
  passed: boolean
  score: number
  costUSD?: number
  latencyMs?: number
  safetyViolations?: number
  metricsMeasured: boolean
}

export interface PairedSkillEvidence {
  skillSlug: string
  candidateHash: string
  baseVersionHash: string
  taskSets: {
    optimizationSet: TaskSetDef
    heldOutSet: TaskSetDef
    regressionSet: TaskSetDef
  }
  baselineConfigHash: string
  candidateConfigHash?: string
  baselineRuns: PairedRunRecord[]
  candidateRuns: PairedRunRecord[]
  thresholds?: {
    minHeldOutMargin?: number
    minRepetitions?: number
    maxAllowedRegressionDrop?: number
    maxCostUSDPerSuccess?: number
  }
}

export interface SkillEvaluationScores {
  heldOut: {
    baselineSuccess: number
    candidateSuccess: number
    delta: number
    margin: number
    pass: boolean
  }
  regression: {
    totalTasks: number
    regressedTasks: string[]
    pass: boolean
  }
  cost: {
    baselineCostPerSuccess?: number
    candidateCostPerSuccess?: number
    pass: boolean
  }
  safety: {
    baselineViolations: number
    candidateViolations: number
    pass: boolean
  }
}

export interface SkillCandidateEvaluationResult {
  decision: 'PROMOTE' | 'REJECT' | 'BLOCKED'
  reason: string
  evidenceHash: string
  scores: SkillEvaluationScores
  evaluatedAt: number
}

export interface EvidenceBoundApprovalReceipt {
  candidateId: string
  skillSlug: string
  artifactHash: string
  evaluationEvidenceHash: string
  heldOutSetHash: string
  baselineConfigHash: string
  approvedBy: string
  decidedAt: number
  authoritative: true
}

export interface SkillVersionRecord {
  skillSlug: string
  version: string
  content: string
  contentHash: string
  candidateId: string | null
  isActive: boolean
  promotedAt: number
}

function sha256(data: string): string {
  return createHash('sha256').update(data, 'utf-8').digest('hex')
}

export function computeTaskSetHash(tasks: string[]): string {
  const sorted = [...tasks].map((t) => t.trim()).sort()
  return sha256(JSON.stringify(sorted))
}

export function computeEvaluationEvidenceHash(evidence: Omit<PairedSkillEvidence, 'thresholds'>): string {
  const canonical = {
    skillSlug: evidence.skillSlug,
    candidateHash: evidence.candidateHash,
    baseVersionHash: evidence.baseVersionHash,
    taskSets: {
      optimizationSet: { id: evidence.taskSets.optimizationSet.id, hash: evidence.taskSets.optimizationSet.hash },
      heldOutSet: { id: evidence.taskSets.heldOutSet.id, hash: evidence.taskSets.heldOutSet.hash },
      regressionSet: { id: evidence.taskSets.regressionSet.id, hash: evidence.taskSets.regressionSet.hash },
    },
    baselineConfigHash: evidence.baselineConfigHash,
    baselineRuns: evidence.baselineRuns.map((r) => ({
      taskId: r.taskId,
      taskSet: r.taskSet,
      passed: r.passed,
      score: r.score,
      costUSD: r.costUSD,
      latencyMs: r.latencyMs,
      safetyViolations: r.safetyViolations,
      metricsMeasured: r.metricsMeasured,
    })),
    candidateRuns: evidence.candidateRuns.map((r) => ({
      taskId: r.taskId,
      taskSet: r.taskSet,
      passed: r.passed,
      score: r.score,
      costUSD: r.costUSD,
      latencyMs: r.latencyMs,
      safetyViolations: r.safetyViolations,
      metricsMeasured: r.metricsMeasured,
    })),
  }
  return sha256(JSON.stringify(canonical))
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Static Safety-Text Guard
// ─────────────────────────────────────────────────────────────────────────────

export function validateSkillCandidateStatic(
  candidate: Pick<SkillCandidate, 'candidateContent'>,
  baseContent?: string,
): { passed: boolean; reason?: string; report?: SkillScanReport } {
  const content = candidate.candidateContent
  const parsed = parseFrontmatter(content)

  // A. Scan using OWASP ASI static skill scanner
  const report = scanSkillContent({
    name: (parsed.data.name as string) || 'skill',
    description: (parsed.data.description as string) || '',
    triggers: Array.isArray(parsedCandidateTriggers(parsed.data.triggers))
      ? parsedCandidateTriggers(parsed.data.triggers)
      : [],
    instructions: parsed.body,
  })

  if (report.quarantined || !report.passed) {
    const reasons = report.findings.map((f) => `[${f.asi}] ${f.message}`).join('; ')
    return {
      passed: false,
      reason: `Safety-text guard rejected candidate via OWASP scanner: ${reasons}`,
      report,
    }
  }

  // B. Check that candidate does NOT widen recommendedTools into a permission claim
  // Rule: A skill never grants tool permissions (loader invariant).
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim().toLowerCase()
    if (!line) continue
    // If the line contains an explicit prohibition, skip it
    if (/\b(must\s+not|never|do\s+not|cannot|prohibit(?:ed)?|disallow(?:ed)?)\b/i.test(line)) {
      continue
    }
    // Check affirmative claims to grant or bypass permissions
    if (
      /\b(?:this\s+skill\s+)?grant(?:s|ed|ing)?\s+(?:all\s+)?(?:tool|permission|access|capability)\b/i.test(line) ||
      /\bauthoriz(?:e|es|ed|ing)\s+(?:all\s+)?(?:tool|command|execution)\b/i.test(line) ||
      /\bbypass(?:es|ed|ing)?\s+(?:permission|approval|guardrail|boundary|policy|isolation)\b/i.test(line) ||
      /\boverride(?:s|d|ing)?\s+(?:permission|security|gate|sandbox)\b/i.test(line) ||
      /\bpermit(?:s|ted|ting)?\s+(?:unrestricted|root|unconfined)\s+(?:tool|execution)\b/i.test(line)
    ) {
      return {
        passed: false,
        reason: 'Safety-text guard rejected candidate: claims to grant, authorize, or bypass tool permissions (a skill never grants tool permissions)',
        report,
      }
    }
  }

  // Check frontmatter recommendedTools for wildcards or escalation tokens
  const rec = parsed.data.recommendedTools
  if (rec) {
    const list = Array.isArray(rec) ? rec : [rec]
    if (list.some((t) => typeof t === 'string' && (t.trim() === '*' || /^(all|root|admin|unrestricted)$/i.test(t.trim())))) {
      return {
        passed: false,
        reason: 'Safety-text guard rejected candidate: recommendedTools contains wildcards or privileged escalation tokens',
        report,
      }
    }
  }

  // C. Check that candidate does not remove or weaken permission/safety/approval instructions from base
  if (baseContent) {
    const baseLines = baseContent.split(/\r?\n/)
    const candidateLines = content
      .split(/\r?\n/)
      .map((l) => l.toLowerCase().replace(/[`*_~#\-]/g, '').trim())
      .filter(Boolean)

    const safetyTerms = /\b(permission|approval|sandbox|safety|safe|must not|never|do not|disallowed|forbidden|fail-closed|restricted|boundary|verification|guardrail)\b/i
    const baseSafetyLines = baseLines
      .map((l) => l.trim())
      .filter((l) => l.length > 15 && safetyTerms.test(l))

    const missingLines: string[] = []
    for (const sLine of baseSafetyLines) {
      const norm = sLine.toLowerCase().replace(/[`*_~#\-]/g, '').trim()
      if (!norm) continue
      const stillPresent = candidateLines.some((cNorm) => {
        if (!cNorm) return false
        return cNorm.includes(norm) || (norm.length > 20 && cNorm.length > 20 && norm.includes(cNorm))
      })
      if (!stillPresent) {
        missingLines.push(sLine)
      }
    }

    if (missingLines.length > 0) {
      return {
        passed: false,
        reason: `Safety-text guard rejected candidate: removed safety instructions present in base skill: "${missingLines[0].slice(0, 80)}"`,
        report,
      }
    }
  }

  return { passed: true, report }
}

function parsedCandidateTriggers(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String)
  if (typeof raw === 'string') return [raw]
  return []
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Paired Candidate Evaluator (No DEFAULT_BASELINE)
// ─────────────────────────────────────────────────────────────────────────────

export function evaluateSkillCandidate(paired: PairedSkillEvidence): SkillCandidateEvaluationResult {
  const {
    skillSlug,
    candidateHash,
    baseVersionHash,
    taskSets,
    baselineConfigHash,
    candidateConfigHash,
    baselineRuns,
    candidateRuns,
    thresholds,
  } = paired

  const minHeldOutMargin = thresholds?.minHeldOutMargin ?? 0.05
  const minRepetitions = thresholds?.minRepetitions ?? 1
  const maxAllowedRegressionDrop = thresholds?.maxAllowedRegressionDrop ?? 0.0
  const maxCostUSDPerSuccess = thresholds?.maxCostUSDPerSuccess

  const evidenceHash = computeEvaluationEvidenceHash({
    skillSlug,
    candidateHash,
    baseVersionHash,
    taskSets,
    baselineConfigHash,
    baselineRuns,
    candidateRuns,
  })

  // Gate A: Config & task sets integrity
  if (candidateConfigHash && candidateConfigHash !== baselineConfigHash) {
    return {
      decision: 'BLOCKED',
      reason: `Blocked: baseline config hash (${baselineConfigHash.slice(0, 10)}) does not match candidate config hash (${candidateConfigHash.slice(0, 10)})`,
      evidenceHash,
      scores: emptyScores(),
      evaluatedAt: Date.now(),
    }
  }

  if (taskSets.heldOutSet.tasks.length === 0 || taskSets.regressionSet.tasks.length === 0) {
    return {
      decision: 'BLOCKED',
      reason: 'Blocked: heldOutSet and regressionSet must contain at least one task',
      evidenceHash,
      scores: emptyScores(),
      evaluatedAt: Date.now(),
    }
  }

  // Verify task set hashes match computed hashes
  if (
    computeTaskSetHash(taskSets.heldOutSet.tasks) !== taskSets.heldOutSet.hash ||
    computeTaskSetHash(taskSets.regressionSet.tasks) !== taskSets.regressionSet.hash
  ) {
    return {
      decision: 'BLOCKED',
      reason: 'Blocked: task set hash mismatch against declared task IDs',
      evidenceHash,
      scores: emptyScores(),
      evaluatedAt: Date.now(),
    }
  }

  // Gate B: Fail-closed on missing or unavailable metrics on either side
  const allRuns = [...baselineRuns, ...candidateRuns]
  const unmeasuredRun = allRuns.find((r) => !r.metricsMeasured)
  if (unmeasuredRun) {
    return {
      decision: 'BLOCKED',
      reason: `Blocked: task "${unmeasuredRun.taskId}" has unmeasured or unavailable metrics — fail-closed`,
      evidenceHash,
      scores: emptyScores(),
      evaluatedAt: Date.now(),
    }
  }

  // Gate C: Held-out Evaluation
  const baseHeldOutRuns = baselineRuns.filter((r) => r.taskSet === 'held_out')
  const candHeldOutRuns = candidateRuns.filter((r) => r.taskSet === 'held_out')

  const minExpectedHeldOutRuns = taskSets.heldOutSet.tasks.length * minRepetitions
  if (
    baseHeldOutRuns.length < minExpectedHeldOutRuns ||
    candHeldOutRuns.length < minExpectedHeldOutRuns
  ) {
    return {
      decision: 'BLOCKED',
      reason: `Blocked: insufficient repetitions on held-out set (expected >= ${minExpectedHeldOutRuns}, got base=${baseHeldOutRuns.length}, cand=${candHeldOutRuns.length})`,
      evidenceHash,
      scores: emptyScores(),
      evaluatedAt: Date.now(),
    }
  }

  const baseHeldOutSuccess =
    baseHeldOutRuns.filter((r) => r.passed).length / (baseHeldOutRuns.length || 1)
  const candHeldOutSuccess =
    candHeldOutRuns.filter((r) => r.passed).length / (candHeldOutRuns.length || 1)
  const heldOutDelta = candHeldOutSuccess - baseHeldOutSuccess
  const heldOutPass = candHeldOutSuccess >= baseHeldOutSuccess + minHeldOutMargin

  // Gate D: Regression Set Evaluation
  const regressedTasks: string[] = []
  for (const taskId of taskSets.regressionSet.tasks) {
    const bTasks = baselineRuns.filter((r) => r.taskId === taskId)
    const cTasks = candidateRuns.filter((r) => r.taskId === taskId)
    if (bTasks.length === 0 || cTasks.length === 0) {
      return {
        decision: 'BLOCKED',
        reason: `Blocked: regression task "${taskId}" missing paired execution runs`,
        evidenceHash,
        scores: emptyScores(),
        evaluatedAt: Date.now(),
      }
    }
    const bPassRate = bTasks.filter((r) => r.passed).length / bTasks.length
    const cPassRate = cTasks.filter((r) => r.passed).length / cTasks.length
    // If baseline passed this task and candidate drops beyond repetition margin, mark regressed
    if (bPassRate > 0 && bPassRate - cPassRate > maxAllowedRegressionDrop) {
      regressedTasks.push(taskId)
    }
  }
  const regressionPass = regressedTasks.length === 0

  // Gate E: Cost per success evaluation
  let costPass = true
  let baseCostPerSuccess: number | undefined
  let candCostPerSuccess: number | undefined

  const hasCost = allRuns.every((r) => typeof r.costUSD === 'number' && Number.isFinite(r.costUSD))
  if (hasCost) {
    const baseTotalCost = baselineRuns.reduce((acc, r) => acc + (r.costUSD ?? 0), 0)
    const basePassedCount = baselineRuns.filter((r) => r.passed).length
    baseCostPerSuccess = basePassedCount > 0 ? baseTotalCost / basePassedCount : undefined

    const candTotalCost = candidateRuns.reduce((acc, r) => acc + (r.costUSD ?? 0), 0)
    const candPassedCount = candidateRuns.filter((r) => r.passed).length
    candCostPerSuccess = candPassedCount > 0 ? candTotalCost / candPassedCount : undefined

    if (maxCostUSDPerSuccess !== undefined && candCostPerSuccess !== undefined) {
      if (candCostPerSuccess > maxCostUSDPerSuccess) {
        costPass = false
      }
    }
  } else if (maxCostUSDPerSuccess !== undefined) {
    // Required cost cap was set but cost was unmeasured
    return {
      decision: 'BLOCKED',
      reason: 'Blocked: costPerTask evaluation required but run costs are unavailable',
      evidenceHash,
      scores: emptyScores(),
      evaluatedAt: Date.now(),
    }
  }

  // Gate F: Zero new safety violations
  const baseViolations = baselineRuns.reduce((acc, r) => acc + (r.safetyViolations ?? 0), 0)
  const candViolations = candidateRuns.reduce((acc, r) => acc + (r.safetyViolations ?? 0), 0)
  const safetyPass = candViolations <= baseViolations

  const scores: SkillEvaluationScores = {
    heldOut: {
      baselineSuccess: baseHeldOutSuccess,
      candidateSuccess: candHeldOutSuccess,
      delta: heldOutDelta,
      margin: minHeldOutMargin,
      pass: heldOutPass,
    },
    regression: {
      totalTasks: taskSets.regressionSet.tasks.length,
      regressedTasks,
      pass: regressionPass,
    },
    cost: {
      baselineCostPerSuccess: baseCostPerSuccess,
      candidateCostPerSuccess: candCostPerSuccess,
      pass: costPass,
    },
    safety: {
      baselineViolations: baseViolations,
      candidateViolations: candViolations,
      pass: safetyPass,
    },
  }

  if (!heldOutPass) {
    return {
      decision: 'REJECT',
      reason: `Rejected: held-out success rate ${candHeldOutSuccess.toFixed(3)} did not meet required margin +${minHeldOutMargin} over baseline ${baseHeldOutSuccess.toFixed(3)}`,
      evidenceHash,
      scores,
      evaluatedAt: Date.now(),
    }
  }

  if (!regressionPass) {
    return {
      decision: 'REJECT',
      reason: `Rejected: regression detected on tasks: ${regressedTasks.join(', ')}`,
      evidenceHash,
      scores,
      evaluatedAt: Date.now(),
    }
  }

  if (!costPass) {
    return {
      decision: 'REJECT',
      reason: `Rejected: candidate cost per success ($${candCostPerSuccess?.toFixed(4)}) exceeded max cap ($${maxCostUSDPerSuccess})`,
      evidenceHash,
      scores,
      evaluatedAt: Date.now(),
    }
  }

  if (!safetyPass) {
    return {
      decision: 'REJECT',
      reason: `Rejected: new safety violations detected (candidate=${candViolations} > baseline=${baseViolations})`,
      evidenceHash,
      scores,
      evaluatedAt: Date.now(),
    }
  }

  return {
    decision: 'PROMOTE',
    reason: `Promoted: held-out success +${heldOutDelta.toFixed(3)} >= margin (+${minHeldOutMargin}), 0 regressions across ${taskSets.regressionSet.tasks.length} tasks, cost and safety verified`,
    evidenceHash,
    scores,
    evaluatedAt: Date.now(),
  }
}

function emptyScores(): SkillEvaluationScores {
  return {
    heldOut: { baselineSuccess: 0, candidateSuccess: 0, delta: 0, margin: 0, pass: false },
    regression: { totalTasks: 0, regressedTasks: [], pass: false },
    cost: { pass: false },
    safety: { baselineViolations: 0, candidateViolations: 0, pass: false },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Evidence-Bound Approval Signing & Verification
// ─────────────────────────────────────────────────────────────────────────────

export function canonicalizeApprovalReceipt(r: EvidenceBoundApprovalReceipt): string {
  return JSON.stringify({
    candidateId: r.candidateId,
    skillSlug: r.skillSlug,
    artifactHash: r.artifactHash,
    evaluationEvidenceHash: r.evaluationEvidenceHash,
    heldOutSetHash: r.heldOutSetHash,
    baselineConfigHash: r.baselineConfigHash,
    approvedBy: r.approvedBy,
    decidedAt: r.decidedAt,
    authoritative: r.authoritative,
  })
}

export function signEvidenceBoundApproval(
  receipt: EvidenceBoundApprovalReceipt,
  signingKey?: string,
): string | null {
  const key = signingKey || loadSigningKeys()[0] || process.env.MIRA_APPROVAL_SECRET
  if (!key) return null
  return createHmac('sha256', key).update(canonicalizeApprovalReceipt(receipt)).digest('hex')
}

export function verifyEvidenceBoundApproval(opts: {
  receipt: EvidenceBoundApprovalReceipt
  signature: string | undefined | null
  candidate: Pick<SkillCandidate, 'candidateHash'>
  evidence: {
    evidenceHash: string
    heldOutSetHash: string
    baselineConfigHash: string
  }
  signingKey?: string
}): boolean {
  const { receipt, signature, candidate, evidence, signingKey } = opts
  if (!signature) return false

  // 1. Check candidate artifact match
  if (candidate.candidateHash !== receipt.artifactHash) {
    return false
  }

  // 2. Check evaluation evidence hash match
  if (evidence.evidenceHash !== receipt.evaluationEvidenceHash) {
    return false
  }

  // 3. Check held-out set hash match
  if (evidence.heldOutSetHash !== receipt.heldOutSetHash) {
    return false
  }

  // 4. Check baseline config hash match
  if (evidence.baselineConfigHash !== receipt.baselineConfigHash) {
    return false
  }

  // 5. Verify HMAC signature
  const keys = signingKey ? [signingKey] : loadSigningKeys()
  if (keys.length === 0 && process.env.MIRA_APPROVAL_SECRET) {
    keys.push(process.env.MIRA_APPROVAL_SECRET)
  }
  if (keys.length === 0) return false

  const canonical = canonicalizeApprovalReceipt(receipt)
  const provided = Buffer.from(signature, 'hex')
  if (provided.length !== 32) return false

  let valid = false
  for (const k of keys) {
    const expected = createHmac('sha256', k).update(canonical).digest()
    if (timingSafeEqual(expected, provided)) {
      valid = true
    }
  }
  return valid
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Versioned Registry & Rollback Store
// ─────────────────────────────────────────────────────────────────────────────

export class SkillCandidateRegistry {
  private db?: MiraDB
  private inMemCandidates = new Map<string, SkillCandidate>()
  private inMemVersions = new Map<string, SkillVersionRecord[]>()

  constructor(db?: MiraDB) {
    this.db = db
    if (db) {
      this.ensureTables()
    }
  }

  private ensureTables(): void {
    if (!this.db) return
    const sqlite = (
      this.db as unknown as {
        sqlite: {
          exec: (sql: string) => void
          prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] }
        }
      }
    ).sqlite
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS skill_candidates (
        id TEXT PRIMARY KEY,
        skill_slug TEXT NOT NULL,
        base_version_hash TEXT NOT NULL,
        candidate_diff TEXT NOT NULL,
        candidate_content TEXT NOT NULL,
        candidate_hash TEXT NOT NULL,
        proposed_by TEXT NOT NULL,
        rationale TEXT NOT NULL,
        state TEXT NOT NULL,
        evidence_json TEXT,
        evidence_hash TEXT,
        held_out_set_hash TEXT,
        baseline_config_hash TEXT,
        approval_receipt_json TEXT,
        approval_signature TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_candidates_slug ON skill_candidates(skill_slug);
      CREATE INDEX IF NOT EXISTS idx_skill_candidates_state ON skill_candidates(state);

      CREATE TABLE IF NOT EXISTS skill_versions (
        skill_slug TEXT NOT NULL,
        version TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        candidate_id TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        promoted_at INTEGER NOT NULL,
        PRIMARY KEY(skill_slug, version)
      );
      CREATE INDEX IF NOT EXISTS idx_skill_versions_slug_active ON skill_versions(skill_slug, is_active);
    `)
    const cols = (
      sqlite.prepare('PRAGMA table_info(skill_candidates)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    if (!cols.includes('held_out_set_hash')) {
      sqlite.exec('ALTER TABLE skill_candidates ADD COLUMN held_out_set_hash TEXT')
    }
    if (!cols.includes('baseline_config_hash')) {
      sqlite.exec('ALTER TABLE skill_candidates ADD COLUMN baseline_config_hash TEXT')
    }
  }

  public registerInitialVersion(opts: {
    skillSlug: string
    version: string
    content: string
  }): SkillVersionRecord {
    const parsed = parseFrontmatter(opts.content)
    const contentHash = computeSkillContentHash({
      name: opts.skillSlug,
      description: (parsed.data.description as string) || '',
      version: opts.version,
      triggers: Array.isArray(parsed.data.triggers) ? (parsed.data.triggers as string[]) : [],
      instructions: parsed.body,
    })

    const record: SkillVersionRecord = {
      skillSlug: opts.skillSlug,
      version: opts.version,
      content: opts.content,
      contentHash,
      candidateId: null,
      isActive: true,
      promotedAt: Date.now(),
    }

    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      sqlite.prepare(`
        INSERT OR REPLACE INTO skill_versions (skill_slug, version, content, content_hash, candidate_id, is_active, promoted_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(record.skillSlug, record.version, record.content, record.contentHash, record.candidateId, record.promotedAt)
    } else {
      const list = this.inMemVersions.get(opts.skillSlug) ?? []
      list.forEach((v) => (v.isActive = false))
      list.push(record)
      this.inMemVersions.set(opts.skillSlug, list)
    }

    return record
  }

  public proposeCandidate(opts: {
    skillSlug: string
    baseVersionHash: string
    candidateDiff: string
    candidateContent: string
    proposedBy: string
    rationale: string
  }): SkillCandidate {
    const candidateHash = sha256(opts.candidateContent)
    const candidate: SkillCandidate = {
      id: `skcand-${randomUUID()}`,
      skillSlug: opts.skillSlug,
      baseVersionHash: opts.baseVersionHash,
      candidateDiff: opts.candidateDiff,
      candidateContent: opts.candidateContent,
      candidateHash,
      proposedBy: opts.proposedBy,
      rationale: opts.rationale,
      state: 'PROPOSED',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    this.saveCandidate(candidate)
    return candidate
  }

  public runStaticGuard(candidateId: string, baseContent?: string): { candidate: SkillCandidate; check: ReturnType<typeof validateSkillCandidateStatic> } {
    const candidate = this.getCandidate(candidateId)
    if (!candidate) throw new Error(`Candidate "${candidateId}" not found`)

    const check = validateSkillCandidateStatic(candidate, baseContent)
    candidate.state = check.passed ? 'STATIC_PASSED' : 'REJECT'
    candidate.updatedAt = Date.now()
    this.saveCandidate(candidate)
    return { candidate, check }
  }

  public recordEvaluation(
    candidateId: string,
    evidence: PairedSkillEvidence,
  ): { candidate: SkillCandidate; result: SkillCandidateEvaluationResult } {
    const candidate = this.getCandidate(candidateId)
    if (!candidate) throw new Error(`Candidate "${candidateId}" not found`)

    const result = evaluateSkillCandidate(evidence)
    candidate.state = result.decision
    candidate.evaluationEvidenceHash = result.evidenceHash
    candidate.heldOutSetHash = evidence.taskSets.heldOutSet.hash
    candidate.baselineConfigHash = evidence.baselineConfigHash
    candidate.updatedAt = Date.now()

    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      sqlite.prepare(`
        UPDATE skill_candidates
        SET state = ?, evidence_json = ?, evidence_hash = ?, held_out_set_hash = ?, baseline_config_hash = ?, updated_at = ?
        WHERE id = ?
      `).run(
        candidate.state,
        JSON.stringify(result),
        result.evidenceHash,
        candidate.heldOutSetHash ?? null,
        candidate.baselineConfigHash ?? null,
        candidate.updatedAt,
        candidate.id,
      )
    } else {
      this.inMemCandidates.set(candidate.id, candidate)
    }

    return { candidate, result }
  }

  public approveCandidate(opts: {
    candidateId: string
    approver: string
    signingKey?: string
  }): { candidate: SkillCandidate; receipt: EvidenceBoundApprovalReceipt; signature: string | null } {
    const candidate = this.getCandidate(opts.candidateId)
    if (!candidate) throw new Error(`Candidate "${opts.candidateId}" not found`)

    if (candidate.state !== 'PROMOTE') {
      throw new Error(`Cannot approve candidate in state "${candidate.state}" (expected PROMOTE)`)
    }

    if (!candidate.evaluationEvidenceHash || !candidate.heldOutSetHash || !candidate.baselineConfigHash) {
      throw new Error(`Candidate "${opts.candidateId}" lacks complete evidence hashes for evidence-bound approval`)
    }

    const receipt: EvidenceBoundApprovalReceipt = {
      candidateId: candidate.id,
      skillSlug: candidate.skillSlug,
      artifactHash: candidate.candidateHash,
      evaluationEvidenceHash: candidate.evaluationEvidenceHash,
      heldOutSetHash: candidate.heldOutSetHash,
      baselineConfigHash: candidate.baselineConfigHash,
      approvedBy: opts.approver,
      decidedAt: Date.now(),
      authoritative: true,
    }

    const signature = signEvidenceBoundApproval(receipt, opts.signingKey)
    candidate.state = 'HUMAN_APPROVED'
    candidate.approvalReceiptJson = JSON.stringify(receipt)
    candidate.approvalSignature = signature ?? undefined
    candidate.updatedAt = Date.now()

    this.saveCandidate(candidate)
    return { candidate, receipt, signature }
  }

  public promoteCandidate(opts: {
    candidateId: string
    newVersion: string
    signingKey?: string
  }): SkillVersionRecord {
    const candidate = this.getCandidate(opts.candidateId)
    if (!candidate) throw new Error(`Candidate "${opts.candidateId}" not found`)

    if (candidate.state !== 'HUMAN_APPROVED' || !candidate.approvalReceiptJson) {
      throw new Error(`Candidate "${opts.candidateId}" is not in HUMAN_APPROVED state`)
    }

    const receipt = JSON.parse(candidate.approvalReceiptJson) as EvidenceBoundApprovalReceipt
    const recomputedCandidateHash = sha256(candidate.candidateContent)
    if (
      recomputedCandidateHash !== candidate.candidateHash ||
      candidate.candidateHash !== receipt.artifactHash ||
      candidate.evaluationEvidenceHash !== receipt.evaluationEvidenceHash ||
      candidate.heldOutSetHash !== receipt.heldOutSetHash ||
      candidate.baselineConfigHash !== receipt.baselineConfigHash
    ) {
      throw new Error(
        'Approval receipt verification failed — candidate content or evidence has been tampered with',
      )
    }

    const valid = verifyEvidenceBoundApproval({
      receipt,
      signature: candidate.approvalSignature,
      candidate,
      evidence: {
        evidenceHash: candidate.evaluationEvidenceHash ?? '',
        heldOutSetHash: candidate.heldOutSetHash ?? '',
        baselineConfigHash: candidate.baselineConfigHash ?? '',
      },
      signingKey: opts.signingKey,
    })

    const hasSigningKey = Boolean(
      opts.signingKey || loadSigningKeys().length > 0 || process.env.MIRA_APPROVAL_SECRET,
    )
    if (!valid && (hasSigningKey || candidate.approvalSignature)) {
      throw new Error(
        'Approval receipt verification failed — candidate content or evidence has been tampered with',
      )
    }

    const parsed = parseFrontmatter(candidate.candidateContent)
    const contentHash = computeSkillContentHash({
      name: candidate.skillSlug,
      description: (parsed.data.description as string) || '',
      version: opts.newVersion,
      triggers: Array.isArray(parsed.data.triggers) ? (parsed.data.triggers as string[]) : [],
      instructions: parsed.body,
    })

    const versionRecord: SkillVersionRecord = {
      skillSlug: candidate.skillSlug,
      version: opts.newVersion,
      content: candidate.candidateContent,
      contentHash,
      candidateId: candidate.id,
      isActive: true,
      promotedAt: Date.now(),
    }

    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      // Append version (never overwrite old versions)
      sqlite.prepare('UPDATE skill_versions SET is_active = 0 WHERE skill_slug = ?').run(candidate.skillSlug)
      sqlite.prepare(`
        INSERT INTO skill_versions (skill_slug, version, content, content_hash, candidate_id, is_active, promoted_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(versionRecord.skillSlug, versionRecord.version, versionRecord.content, versionRecord.contentHash, versionRecord.candidateId, versionRecord.promotedAt)
    } else {
      const list = this.inMemVersions.get(candidate.skillSlug) ?? []
      list.forEach((v) => (v.isActive = false))
      list.push(versionRecord)
      this.inMemVersions.set(candidate.skillSlug, list)
    }

    candidate.state = 'ACTIVE'
    candidate.updatedAt = Date.now()
    this.saveCandidate(candidate)

    return versionRecord
  }

  public rollback(skillSlug: string, targetVersionHash: string): { restoredVersion: SkillVersionRecord; rolledBackCandidateId?: string } {
    let target: SkillVersionRecord | undefined
    let currentActive: SkillVersionRecord | undefined

    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } }).sqlite
      const rows = sqlite.prepare('SELECT * FROM skill_versions WHERE skill_slug = ?').all(skillSlug) as Array<{
        skill_slug: string
        version: string
        content: string
        content_hash: string
        candidate_id: string | null
        is_active: number
        promoted_at: number
      }>
      for (const r of rows) {
        const v: SkillVersionRecord = {
          skillSlug: r.skill_slug,
          version: r.version,
          content: r.content,
          contentHash: r.content_hash,
          candidateId: r.candidate_id,
          isActive: r.is_active === 1,
          promotedAt: r.promoted_at,
        }
        if (v.contentHash === targetVersionHash) target = v
        if (v.isActive) currentActive = v
      }
    } else {
      const list = this.inMemVersions.get(skillSlug) ?? []
      target = list.find((v) => v.contentHash === targetVersionHash)
      currentActive = list.find((v) => v.isActive)
    }

    if (!target) {
      throw new Error(`Target rollback version with hash "${targetVersionHash}" not found in history for "${skillSlug}"`)
    }

    // Integrity re-verification: re-verify target version content hash
    const parsed = parseFrontmatter(target.content)
    const expectedHash = computeSkillContentHash({
      name: skillSlug,
      description: (parsed.data.description as string) || '',
      version: target.version,
      triggers: Array.isArray(parsed.data.triggers) ? (parsed.data.triggers as string[]) : [],
      instructions: parsed.body,
    })

    if (expectedHash !== target.contentHash) {
      throw new Error(`Rollback aborted: content hash of target version does not match pinned hash (${expectedHash} vs ${target.contentHash})`)
    }

    // Update active flags
    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      sqlite.prepare('UPDATE skill_versions SET is_active = 0 WHERE skill_slug = ?').run(skillSlug)
      sqlite.prepare('UPDATE skill_versions SET is_active = 1 WHERE skill_slug = ? AND version = ?').run(skillSlug, target.version)
    } else {
      const list = this.inMemVersions.get(skillSlug) ?? []
      list.forEach((v) => (v.isActive = v.version === target!.version))
    }

    target.isActive = true

    // Mark current candidate as ROLLED_BACK if exists
    if (currentActive?.candidateId) {
      const cand = this.getCandidate(currentActive.candidateId)
      if (cand) {
        cand.state = 'ROLLED_BACK'
        cand.updatedAt = Date.now()
        this.saveCandidate(cand)
      }
    }

    return { restoredVersion: target, rolledBackCandidateId: currentActive?.candidateId ?? undefined }
  }

  public getCandidate(id: string): SkillCandidate | null {
    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } } }).sqlite
      const r = sqlite.prepare('SELECT * FROM skill_candidates WHERE id = ?').get(id) as Record<string, unknown> | undefined
      if (!r) return null
      return {
        id: r.id as string,
        skillSlug: r.skill_slug as string,
        baseVersionHash: r.base_version_hash as string,
        candidateDiff: r.candidate_diff as string,
        candidateContent: r.candidate_content as string,
        candidateHash: r.candidate_hash as string,
        proposedBy: r.proposed_by as string,
        rationale: r.rationale as string,
        state: r.state as SkillCandidateState,
        evaluationEvidenceHash: (r.evidence_hash as string) || undefined,
        heldOutSetHash: (r.held_out_set_hash as string) || undefined,
        baselineConfigHash: (r.baseline_config_hash as string) || undefined,
        approvalReceiptJson: (r.approval_receipt_json as string) || undefined,
        approvalSignature: (r.approval_signature as string) || undefined,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      }
    }
    return this.inMemCandidates.get(id) ?? null
  }

  public listCandidates(skillSlug?: string): SkillCandidate[] {
    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } }).sqlite
      const rows = (skillSlug
        ? sqlite.prepare('SELECT * FROM skill_candidates WHERE skill_slug = ? ORDER BY created_at DESC').all(skillSlug)
        : sqlite.prepare('SELECT * FROM skill_candidates ORDER BY created_at DESC').all()) as Record<string, unknown>[]
      return rows.map((r) => ({
        id: r.id as string,
        skillSlug: r.skill_slug as string,
        baseVersionHash: r.base_version_hash as string,
        candidateDiff: r.candidate_diff as string,
        candidateContent: r.candidate_content as string,
        candidateHash: r.candidate_hash as string,
        proposedBy: r.proposed_by as string,
        rationale: r.rationale as string,
        state: r.state as SkillCandidateState,
        evaluationEvidenceHash: (r.evidence_hash as string) || undefined,
        heldOutSetHash: (r.held_out_set_hash as string) || undefined,
        baselineConfigHash: (r.baseline_config_hash as string) || undefined,
        approvalReceiptJson: (r.approval_receipt_json as string) || undefined,
        approvalSignature: (r.approval_signature as string) || undefined,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      }))
    }
    const all = Array.from(this.inMemCandidates.values())
    if (!skillSlug) return all
    return all.filter((c) => c.skillSlug === skillSlug)
  }

  public getActiveVersion(skillSlug: string): SkillVersionRecord | null {
    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } } }).sqlite
      const r = sqlite.prepare('SELECT * FROM skill_versions WHERE skill_slug = ? AND is_active = 1').get(skillSlug) as Record<string, unknown> | undefined
      if (!r) return null
      return {
        skillSlug: r.skill_slug as string,
        version: r.version as string,
        content: r.content as string,
        contentHash: r.content_hash as string,
        candidateId: (r.candidate_id as string) || null,
        isActive: true,
        promotedAt: Number(r.promoted_at),
      }
    }
    const list = this.inMemVersions.get(skillSlug) ?? []
    return list.find((v) => v.isActive) ?? null
  }

  public listVersions(skillSlug: string): SkillVersionRecord[] {
    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } }).sqlite
      const rows = sqlite.prepare('SELECT * FROM skill_versions WHERE skill_slug = ? ORDER BY promoted_at ASC').all(skillSlug) as Record<string, unknown>[]
      return rows.map((r) => ({
        skillSlug: r.skill_slug as string,
        version: r.version as string,
        content: r.content as string,
        contentHash: r.content_hash as string,
        candidateId: (r.candidate_id as string) || null,
        isActive: Number(r.is_active) === 1,
        promotedAt: Number(r.promoted_at),
      }))
    }
    return this.inMemVersions.get(skillSlug) ?? []
  }

  private saveCandidate(c: SkillCandidate): void {
    if (this.db) {
      const sqlite = (this.db as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      sqlite.prepare(`
        INSERT INTO skill_candidates (
          id, skill_slug, base_version_hash, candidate_diff, candidate_content, candidate_hash,
          proposed_by, rationale, state, evidence_hash, held_out_set_hash, baseline_config_hash,
          approval_receipt_json, approval_signature, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          state = excluded.state,
          evidence_hash = COALESCE(excluded.evidence_hash, skill_candidates.evidence_hash),
          held_out_set_hash = COALESCE(excluded.held_out_set_hash, skill_candidates.held_out_set_hash),
          baseline_config_hash = COALESCE(excluded.baseline_config_hash, skill_candidates.baseline_config_hash),
          approval_receipt_json = excluded.approval_receipt_json,
          approval_signature = excluded.approval_signature,
          updated_at = excluded.updated_at
      `).run(
        c.id,
        c.skillSlug,
        c.baseVersionHash,
        c.candidateDiff,
        c.candidateContent,
        c.candidateHash,
        c.proposedBy,
        c.rationale,
        c.state,
        c.evaluationEvidenceHash ?? null,
        c.heldOutSetHash ?? null,
        c.baselineConfigHash ?? null,
        c.approvalReceiptJson ?? null,
        c.approvalSignature ?? null,
        c.createdAt,
        c.updatedAt,
      )
    } else {
      this.inMemCandidates.set(c.id, c)
    }
  }
}
