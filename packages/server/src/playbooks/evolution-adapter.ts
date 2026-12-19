import * as yaml from 'js-yaml'
import type { MiraDB } from '../storage/db.js'
import type { PlaybookDef, PlaybookRevision } from './types.js'
import { PLAYBOOKS_DIR, loadPlaybookById, validatePlaybookYaml } from './loader.js'
import { listPlaybookRevisions, proposePlaybookRevision } from './store.js'

export interface FailedProofEvidence {
  bundleId: string
  sessionID: string
  playbookVersion: string
  playbookHash: string
  verdict: string
  failedChecks: string[]
  unresolvedRisks: string[]
  createdAt: number
}

export interface SynthesizedPlaybookProposal {
  revision: PlaybookRevision & { approvers?: string[]; requiredApprovals?: number }
  parentVersion: string
  suggestedChanges: string[]
  evidence: {
    source: 'evolution-adapter'
    sessionIDs: string[]
    proofBundleIds: string[]
    failedChecks: string[]
    unresolvedRisks: string[]
    suggestedChanges: string[]
    generatedAt: number
  }
}

const CHECK_HARDENING_GUIDANCE: Record<string, { stepId: string; title: string; instruction: string; summary: string }> = {
  zero_mutations: {
    stepId: 'verify-zero-mutations',
    title: 'Confirm Zero Workspace Mutations',
    instruction:
      'Before completing, confirm no mutating tool calls were attempted and workspace files remained completely untouched.',
    summary: 'Add explicit zero-mutation verification reminder step.',
  },
  citations_verified: {
    stepId: 'verify-file-citations',
    title: 'Verify Observed File Citations',
    instruction:
      'Only cite file paths and line numbers directly observed in successful read, grep, or glob outputs during this mission.',
    summary: 'Add observed-path citation guardrail and tighten minimum verified citations.',
  },
  confirmed_vs_hypothesis: {
    stepId: 'separate-confirmed-and-hypothesis',
    title: 'Separate Confirmed Causes from Hypotheses',
    instruction:
      'Format findings into two explicit sections: Confirmed Causes (backed by direct tool evidence) and Hypotheses / Remaining Risks.',
    summary: 'Require explicit separation between confirmed causes and hypotheses.',
  },
  approved_commands_only: {
    stepId: 'verify-bash-allowlist',
    title: 'Restrict Commands to Allowlist',
    instruction:
      'Run only standalone allowlisted commands without chaining (&&, ||, ;, |), subshells, or output redirection.',
    summary: 'Add explicit allowlist-only command discipline step.',
  },
  test_exit_codes: {
    stepId: 'capture-test-exit-codes',
    title: 'Capture Exact Test Exit Codes',
    instruction:
      'Execute verification commands directly and report exact exit codes, pass/fail counts, and failure excerpts without modifying source files.',
    summary: 'Add strict exit-code reporting step for test verification.',
  },
  review_coverage_complete: {
    stepId: 'finalize-review-coverage',
    title: 'Finalize Review Coverage Manifest',
    instruction:
      'Ensure review_coverage manifest reaches state "complete" with zero pending sections, blockers, or unresolved findings before concluding.',
    summary: 'Add review_coverage finalization step.',
  },
  security_boundaries_checked: {
    stepId: 'verify-security-boundaries',
    title: 'Audit Auth & Isolation Boundaries',
    instruction:
      'Inspect authentication, RBAC role checks, path confinement, and sandbox boundaries with read-only tools and record any gaps found.',
    summary: 'Add explicit security boundary checklist step.',
  },
  scoped_diff_verified: {
    stepId: 'verify-scoped-diff',
    title: 'Confirm Diff Stays Within Scope',
    instruction:
      'Confirm every modified file falls inside the approved pathAllowlist and revert any unintended edits before completion.',
    summary: 'Add diff-scope verification step.',
  },
  build_and_test_verified: {
    stepId: 'verify-build-and-tests',
    title: 'Confirm Clean Build and Tests',
    instruction:
      'Run configured build and test checks and verify clean exit status before reporting completion.',
    summary: 'Add build and test verification step.',
  },
}

function getSqlite(db: MiraDB): any {
  return (db as any).sqlite ?? (db as any).db ?? (db as any).client ?? db
}

function parseSemver(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

export function bumpNextPatchVersion(baseVersion: string, existingVersions: string[]): string {
  const highest = [...existingVersions, baseVersion]
    .filter((v) => parseSemver(v) !== null)
    .sort(compareSemver)
    .pop() ?? baseVersion
  const parsed = parseSemver(highest) ?? [1, 0, 0]
  return `${parsed[0]}.${parsed[1]}.${parsed[2] + 1}`
}

export function collectFailedProofEvidence(
  db: MiraDB,
  playbookId: string,
  opts?: { sessionID?: string; limit?: number },
): FailedProofEvidence[] {
  const sqlite = getSqlite(db)
  if (typeof sqlite?.prepare !== 'function') return []
  const limit = Math.max(1, Math.min(opts?.limit ?? 10, 50))
  const rows = opts?.sessionID
    ? (sqlite
        .prepare(
          `SELECT id, session_id, playbook_version, playbook_hash, checks_json, verdict, unresolved_risks_json, created_at
           FROM mission_proof_bundles
           WHERE playbook_id = ? AND session_id = ? AND verdict != 'VERIFIED'
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(playbookId, opts.sessionID, limit) as any[])
    : (sqlite
        .prepare(
          `SELECT id, session_id, playbook_version, playbook_hash, checks_json, verdict, unresolved_risks_json, created_at
           FROM mission_proof_bundles
           WHERE playbook_id = ? AND verdict != 'VERIFIED'
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(playbookId, limit) as any[])

  return rows.map((row) => {
    let failedChecks: string[] = []
    let unresolvedRisks: string[] = []
    try {
      const checks = JSON.parse(row.checks_json) as Record<string, unknown>
      failedChecks = Object.entries(checks)
        .filter(([, ok]) => ok === false)
        .map(([name]) => name)
    } catch {}
    try {
      const risks = JSON.parse(row.unresolved_risks_json) as unknown
      if (Array.isArray(risks)) {
        unresolvedRisks = risks.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      }
    } catch {}
    return {
      bundleId: String(row.id),
      sessionID: String(row.session_id),
      playbookVersion: String(row.playbook_version),
      playbookHash: String(row.playbook_hash),
      verdict: String(row.verdict),
      failedChecks,
      unresolvedRisks,
      createdAt: Number(row.created_at),
    }
  })
}

/**
 * Deterministically synthesizes a narrow-only, schema-validated playbook proposal
 * from persisted failed `mission_proof_bundles`. Never modifies approved YAML on
 * disk, never widens permissions/tools/budget, and always enters governance as
 * `draft` or `under_review`.
 */
export async function synthesizePlaybookProposalFromProofFailures(
  db: MiraDB,
  opts: {
    playbookId: string
    sessionID?: string
    createdBy: string
    actorRole?: string
    playbooksDir?: string
    submitForReview?: boolean
    limit?: number
  },
): Promise<SynthesizedPlaybookProposal> {
  const dir = opts.playbooksDir ?? PLAYBOOKS_DIR
  const baseline = await loadPlaybookById(opts.playbookId, dir, db)
  if (!baseline) {
    throw new Error(`Playbook "${opts.playbookId}" not found`)
  }

  const evidenceRows = collectFailedProofEvidence(db, opts.playbookId, {
    sessionID: opts.sessionID,
    limit: opts.limit,
  })
  if (evidenceRows.length === 0) {
    throw new Error(
      `No failed proof bundles found for playbook "${opts.playbookId}"${opts.sessionID ? ` in session "${opts.sessionID}"` : ''}`,
    )
  }

  const existingRevs = listPlaybookRevisions(db, opts.playbookId)
  const nextVersion = bumpNextPatchVersion(
    baseline.def.version,
    existingRevs.map((r) => r.version),
  )

  const uniqueChecks = Array.from(new Set(evidenceRows.flatMap((e) => e.failedChecks)))
  const uniqueRisks = Array.from(new Set(evidenceRows.flatMap((e) => e.unresolvedRisks))).slice(0, 8)
  const uniqueSessions = Array.from(new Set(evidenceRows.map((e) => e.sessionID)))
  const bundleIds = evidenceRows.map((e) => e.bundleId)

  const existingStepIds = new Set(baseline.def.steps.map((s) => s.id))
  const nextSteps = [...baseline.def.steps]
  const suggestedChanges: string[] = []
  let nextMinCitations = baseline.def.proof.minVerifiedCitations

  for (const check of uniqueChecks) {
    const hardening = CHECK_HARDENING_GUIDANCE[check]
    if (!hardening) continue
    if (!existingStepIds.has(hardening.stepId)) {
      nextSteps.push({
        id: hardening.stepId,
        title: hardening.title,
        instructions: hardening.instruction,
        stopOnFailure: true,
      })
      existingStepIds.add(hardening.stepId)
      suggestedChanges.push(hardening.summary)
    }
    if (check === 'citations_verified' && (nextMinCitations ?? 1) < 2) {
      nextMinCitations = Math.max(2, (nextMinCitations ?? 1) + 1)
      if (!suggestedChanges.includes(hardening.summary)) {
        suggestedChanges.push(hardening.summary)
      }
    }
  }

  const extraNoteLines = [
    baseline.def.instructions.trim(),
    '',
    'Evolution hardening notes (evidence-backed):',
    ...uniqueRisks.map((r) => `- Guard against recurring proof gap: ${r.slice(0, 180)}`),
  ]
    .join('\n')
    .trim()

  // Strictly preserve narrow-only toolbox envelope and enforce failMissionOnUnverified=true
  const candidateDef: PlaybookDef = {
    ...baseline.def,
    version: nextVersion,
    state: opts.submitForReview === false ? 'draft' : 'under_review',
    toolbox: {
      ...baseline.def.toolbox,
      allowedTools: [...baseline.def.toolbox.allowedTools],
      deniedTools: [...baseline.def.toolbox.deniedTools],
      bashAllowlist: [...baseline.def.toolbox.bashAllowlist],
      pathAllowlist: [...baseline.def.toolbox.pathAllowlist],
      budgetCaps: baseline.def.toolbox.budgetCaps ? { ...baseline.def.toolbox.budgetCaps } : undefined,
    },
    steps: nextSteps,
    proof: {
      ...baseline.def.proof,
      requiredChecks: [...baseline.def.proof.requiredChecks],
      failMissionOnUnverified: true,
      ...(nextMinCitations !== undefined ? { minVerifiedCitations: nextMinCitations } : {}),
    },
    metadata: {
      ...baseline.def.metadata,
      triggers: [...(baseline.def.metadata.triggers ?? [])],
      negativeTriggers: [...(baseline.def.metadata.negativeTriggers ?? [])],
      supersedesVersion: baseline.def.version,
    },
    instructions: extraNoteLines,
  }

  if (suggestedChanges.length === 0) {
    suggestedChanges.push(
      `Tighten proof enforcement and document ${uniqueRisks.length || evidenceRows.length} recurring failure note(s) from persisted proof bundles.`,
    )
  }

  const yamlContent = yaml.dump(candidateDef, { lineWidth: 120, noRefs: true })
  const validation = validatePlaybookYaml(yamlContent, opts.playbookId)
  if (!validation.ok) {
    throw new Error(`Synthesized playbook proposal failed validation: ${validation.error}`)
  }

  const evidence = {
    source: 'evolution-adapter' as const,
    sessionIDs: uniqueSessions,
    proofBundleIds: bundleIds,
    failedChecks: uniqueChecks,
    unresolvedRisks: uniqueRisks,
    suggestedChanges,
    generatedAt: Date.now(),
  }

  const revision = proposePlaybookRevision(db, {
    playbookId: opts.playbookId,
    version: nextVersion,
    yamlContent,
    parentVersion: baseline.def.version,
    createdBy: opts.createdBy,
    actorRole: opts.actorRole,
    evidence,
    submitForReview: opts.submitForReview ?? true,
  })

  return {
    revision,
    parentVersion: baseline.def.version,
    suggestedChanges,
    evidence,
  }
}
