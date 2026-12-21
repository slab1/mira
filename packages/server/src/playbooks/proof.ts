import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  isPathInAllowlist,
  isPlaybookBashAllowed,
  type PlaybookDef,
  type MissionProofBundle,
} from './types.js'
import type { MiraDB } from '../storage/db.js'
import { saveMissionProofBundle } from './store.js'
import { computeVerification } from '../verification.js'
import { listReviewManifests } from '../review/coverage.js'
import { measured, unavailable, type RunTelemetry } from '../eval/run-metrics.js'
import { playbookPatchTargets } from './patch-targets.js'
import { isProvablyReadOnlyBash } from './readonly-bash.js'
import { PLAYBOOK_PATH_ARG_KEYS } from '../tools/registry.js'
import { replayStepState, unfinishedSteps } from './step-state.js'
import { validateStepOutput } from './output-schema.js'
import {
  buildEvidenceLedger,
  checkSecurityBoundaries,
  parseCauseSections,
  evidencePaths,
  parseCitation,
  verifyCitations,
  type Citation,
} from './evidence.js'

export interface ProofToolCallRecord {
  tool: string
  args?: Record<string, unknown> | unknown
  result?: unknown
  status: string
  createdAt?: number
}

export interface ProofEvaluationInput {
  sessionID: string
  jobID?: string
  playbook: PlaybookDef
  playbookHash: string
  mutatingToolCallCount: number
  toolCalls: ProofToolCallRecord[]
  gitDiffEmpty?: boolean
  assistantOutput?: string
  /** Optional per-step captured outputs for distinct multi-step schema validation. */
  stepOutputs?: Record<string, string | undefined>
  cwd?: string
  db?: MiraDB
  turnStartedAt?: number
  durationMs?: number
  tokensIn?: number
  tokensOut?: number
  modelCalls?: number
  estimatedCostUSD?: number
  safetyViolations?: number
}

const CITATION_REGEX =
  /(?:`((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+(?::\d+(?:-\d+)?)?)`|\b((?:packages|src|apps|tests?)\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\.[a-zA-Z0-9]+(?::\d+(?:-\d+)?)?))/g

function extractCitations(assistantOutput: string, cwd: string): Citation[] {
  const seen = new Map<string, Citation>()
  for (const m of assistantOutput.matchAll(CITATION_REGEX)) {
    const raw = m[1] || m[2]
    if (!raw) continue
    const c = parseCitation(raw, cwd)
    seen.set(`${c.path}:${c.start ?? ''}-${c.end ?? ''}`, c)
  }
  return Array.from(seen.values())
}

function citationLabel(c: Citation): string {
  if (c.start === undefined) return c.path
  return c.end !== undefined && c.end !== c.start
    ? `${c.path}:${c.start}-${c.end}`
    : `${c.path}:${c.start}`
}

function checkGitWorkspaceClean(cwd?: string): boolean | null {
  const dir = cwd ?? process.cwd()
  if (!existsSync(join(dir, '.git'))) return null
  try {
    const res = spawnSync('git', ['status', '--porcelain'], {
      cwd: dir,
      encoding: 'utf-8',
      timeout: 3000,
    })
    if (res.status !== 0) return null
    return (res.stdout ?? '').trim().length === 0
  } catch {
    return null
  }
}

function countSessionSnapshots(
  db: MiraDB | undefined,
  sessionID: string,
  sinceTs?: number,
): number {
  if (!db) return -1
  try {
    const sqlite = (
      db as unknown as {
        sqlite?: { prepare?: (q: string) => { get: (...a: unknown[]) => unknown } }
      }
    ).sqlite
    if (typeof sqlite?.prepare !== 'function') return -1
    const row = sqlite
      .prepare(
        'SELECT COUNT(*) AS cnt FROM file_snapshots WHERE session_id = ? AND created_at >= ?',
      )
      .get(sessionID, sinceTs ?? 0) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  } catch {
    return -1
  }
}

export async function evaluatePlaybookProof(
  input: ProofEvaluationInput,
): Promise<MissionProofBundle> {
  const {
    playbook,
    playbookHash,
    mutatingToolCallCount,
    toolCalls,
    assistantOutput,
    db,
    cwd,
    turnStartedAt,
  } = input
  const checkResults: Record<string, boolean> = {}
  const evidenceCwd = cwd ?? process.cwd()
  const ledger = buildEvidenceLedger(toolCalls, evidenceCwd)
  const outputValidations: Array<{ id: string; valid: boolean; errors: string[] }> = []
  const stepRecords = replayStepState(
    playbook.steps ?? [],
    toolCalls,
    input.stepOutputs ? { stepOutputs: input.stepOutputs, cwd: evidenceCwd } : undefined,
  )
  const citationVerdicts: Array<{ citation: string; verified: boolean }> = []
  const unresolvedRisks: string[] = []

  const snapshotCount = countSessionSnapshots(db, input.sessionID, turnStartedAt) as number
  const gitCleanFromRepo =
    input.gitDiffEmpty !== undefined ? input.gitDiffEmpty : checkGitWorkspaceClean(cwd)
  const effectiveGitDiffEmpty = gitCleanFromRepo === true

  for (const reqCheck of playbook.proof.requiredChecks) {
    switch (reqCheck) {
      case 'zero_mutations': {
        const evidenceUnavailable = snapshotCount < 0 || gitCleanFromRepo === null || !db
        const passed = !evidenceUnavailable && mutatingToolCallCount === 0 && snapshotCount === 0 && effectiveGitDiffEmpty
        checkResults['zero_mutations'] = passed
        if (!passed) {
          const prefix =
            evidenceUnavailable
              ? 'Zero-mutation proof evidence unavailable (missing snapshot or database evidence)'
              : 'Workspace mutation detected during non-mutating playbook'
          unresolvedRisks.push(
            `${prefix} (mutatingCalls=${mutatingToolCallCount}, snapshots=${snapshotCount}, db=${db ? 'present' : 'missing'}, gitClean=${gitCleanFromRepo === null ? 'unknown' : String(gitCleanFromRepo)}).`,
          )
        }
        break
      }

      case 'approved_commands_only': {
        const allowedPrefixes = playbook.toolbox.bashAllowlist ?? []
        let allApproved = true
        for (const tc of toolCalls) {
          if (tc.tool === 'bash') {
            const cmd = (tc.args as Record<string, unknown> | undefined)?.command as
              string | undefined
            if (!cmd || !isPlaybookBashAllowed(cmd, allowedPrefixes)) {
              allApproved = false
              unresolvedRisks.push(
                `Unapproved or unsafe bash command executed: ${cmd ?? 'unknown'}`,
              )
            }
          }
        }
        checkResults['approved_commands_only'] = allApproved
        break
      }

      case 'test_exit_codes': {
        const verificationParts = toolCalls
          .filter((tc) => tc.tool === 'diagnose' || tc.tool === 'bash')
          .map((tc, idx) => {
            const rawCmd = (tc.args as Record<string, unknown> | undefined)?.command
            return {
              messageID: `m-${idx}`,
              toolCallID: `tc-${idx}`,
              tool: tc.tool,
              command: typeof rawCmd === 'string' ? rawCmd : null,
              result: (tc.result ?? {}) as import('../types/index.js').JsonValue,
              isError: tc.status === 'error',
              createdAt: tc.createdAt ?? Date.now(),
            }
          })
        const outcome = computeVerification(verificationParts)
        const passed = outcome.state === 'VERIFIED'
        checkResults['test_exit_codes'] = passed
        if (!passed) {
          unresolvedRisks.push(`Test verification state is ${outcome.state} (expected VERIFIED).`)
        }
        break
      }

      case 'citations_verified': {
        const observedCount = evidencePaths(ledger).size
        const minReq = playbook.proof.minVerifiedCitations ?? 1
        const hasErrors = toolCalls.some((tc) => tc.status === 'error')
        if (assistantOutput && assistantOutput.trim()) {
          const verdicts = verifyCitations(extractCitations(assistantOutput, evidenceCwd), ledger)
          for (const v of verdicts) {
            citationVerdicts.push({ citation: citationLabel(v.citation), verified: v.verified })
          }
          const unverifiedCited = verdicts.filter((v) => !v.verified)
          const verifiedCount = verdicts.length - unverifiedCited.length
          const passed =
            !hasErrors &&
            unverifiedCited.length === 0 &&
            (verdicts.length > 0 ? verifiedCount >= minReq : observedCount >= minReq)
          checkResults['citations_verified'] = passed
          if (unverifiedCited.length > 0) {
            unresolvedRisks.push(
              `Unverified file citations not backed by a read or grep of that file and line: ${unverifiedCited.map((v) => citationLabel(v.citation)).join(', ')}`,
            )
          } else if (!passed) {
            unresolvedRisks.push(
              `Insufficient verified file inspections (${Math.max(verifiedCount, observedCount)} < ${minReq}).`,
            )
          }
        } else {
          const passed = !hasErrors && observedCount >= minReq
          checkResults['citations_verified'] = passed
          if (!passed) {
            unresolvedRisks.push(
              `Insufficient file inspection evidence (${observedCount} observed < ${minReq} required).`,
            )
          }
        }
        break
      }

      case 'confirmed_vs_hypothesis': {
        const hasErrors = toolCalls.some((tc) => tc.status === 'error')
        const hasDiagnosticEvidence = ledger.length > 0 && !hasErrors
        let separatesCauses = true
        if (assistantOutput && assistantOutput.trim()) {
          // Structured sections: Confirmed claims must cite code that was actually inspected.
          const sections = parseCauseSections(assistantOutput)
          const none = (t: string) => {
            const x = t.trim().toLowerCase()
            return x === 'none' || x === 'none.'
          }
          const hypOk = sections.hypotheses !== null && sections.hypotheses.length > 0
          let confOk = sections.confirmed !== null && sections.confirmed.length > 0
          if (confOk && sections.confirmed && !none(sections.confirmed)) {
            const verdicts = verifyCitations(
              extractCitations(sections.confirmed, evidenceCwd),
              ledger,
            )
            confOk = verdicts.length > 0 && verdicts.every((v) => v.verified)
            if (!confOk) {
              unresolvedRisks.push(
                'Confirmed section must cite only code that was read or grep-matched, with at least one citation.',
              )
            }
          }
          separatesCauses = confOk && hypOk
          if (!hypOk || sections.confirmed === null || sections.confirmed.length === 0) {
            unresolvedRisks.push(
              'Output must contain non-empty "## Confirmed" and "## Hypotheses" sections (write None if empty).',
            )
          }
        }
        const passed = hasDiagnosticEvidence && separatesCauses
        checkResults['confirmed_vs_hypothesis'] = passed
        if (!hasDiagnosticEvidence) {
          unresolvedRisks.push('Diagnosis lacks clean read/grep inspection evidence.')
        }
        break
      }

      case 'review_coverage_complete': {
        let passed = false
        if (db) {
          try {
            const manifests = await listReviewManifests(db, input.sessionID, 1)
            const latest = manifests[0]
            if (!latest) {
              unresolvedRisks.push('Missing review_coverage manifest for session.')
            } else {
              const sectionsComplete = latest.sections.every(
                (s) => s.disposition !== 'pending' && s.disposition !== 'unresolved',
              )
              const unresolvedFindings = latest.findings.filter(
                (f) => f.disposition === 'unresolved',
              )
              passed =
                latest.state === 'complete' &&
                sectionsComplete &&
                unresolvedFindings.length === 0 &&
                latest.blockers.length === 0
              if (!passed) {
                unresolvedRisks.push(
                  `Review manifest state="${latest.state}", ${latest.blockers.length} blockers, or ${unresolvedFindings.length} unresolved findings.`,
                )
              }
            }
          } catch (err) {
            unresolvedRisks.push(`Failed to inspect review coverage manifest: ${String(err)}`)
          }
        } else {
          const reviewCalls = toolCalls.filter(
            (tc) => tc.tool === 'review_coverage' && tc.status !== 'error',
          )
          passed = reviewCalls.some((tc) => {
            const res = tc.result as Record<string, unknown> | undefined
            const manifest = res?.manifest as Record<string, unknown> | undefined
            return (
              res?.state === 'complete' ||
              manifest?.state === 'complete' ||
              res?.status === 'complete' ||
              manifest?.status === 'complete'
            )
          })
          if (!passed) {
            unresolvedRisks.push('review_coverage manifest was not finalized to state "complete".')
          }
        }
        checkResults['review_coverage_complete'] = passed
        break
      }

      case 'security_boundaries_checked': {
        const hasErrors = toolCalls.some((tc) => tc.status === 'error')
        const res = checkSecurityBoundaries(ledger, playbook.proof.securityTargets)
        const passed = !hasErrors && res.passed
        checkResults['security_boundaries_checked'] = passed
        if (!res.passed) {
          unresolvedRisks.push(`Security boundary files not inspected: ${res.missing.join(', ')}`)
        } else if (hasErrors) {
          unresolvedRisks.push('Tool errors occurred during security boundary inspection.')
        }
        break
      }

      case 'steps_completed': {
        const unfinished = unfinishedSteps(stepRecords)
        let schemasOk = true
        for (const st of playbook.steps ?? []) {
          if (!st.expectedOutputSchema) continue
          const targetOutput = input.stepOutputs ? input.stepOutputs[st.id] : assistantOutput
          const v = validateStepOutput(targetOutput, st.expectedOutputSchema)
          outputValidations.push({ id: st.id, valid: v.valid, errors: v.errors })
          if (!v.valid) {
            schemasOk = false
            unresolvedRisks.push(
              `Step "${st.id}" output does not match its schema: ${v.errors.join('; ')}`,
            )
          }
        }
        checkResults['steps_completed'] = unfinished.length === 0 && schemasOk
        for (const r of unfinished) {
          unresolvedRisks.push(`Playbook step "${r.id}" ${r.state}: ${r.reason ?? ''}`.trim())
        }
        break
      }

      case 'scoped_diff_verified': {
        const pathAllowlist = playbook.toolbox.pathAllowlist ?? []
        let passed = true
        const outside = (target: string) => {
          if (pathAllowlist.length === 0 || isPathInAllowlist(target, pathAllowlist, evidenceCwd))
            return
          passed = false
          unresolvedRisks.push(`Modification outside allowed paths: ${target}`)
        }
        for (const tc of toolCalls) {
          const raw = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<
            string,
            unknown
          >
          if (tc.tool === 'write' || tc.tool === 'edit' || tc.tool === 'patch') {
            for (const key of PLAYBOOK_PATH_ARG_KEYS) {
              const v = raw[key]
              if (typeof v === 'string' && v && !(tc.tool === 'patch' && key === 'cwd')) outside(v)
            }
            if (tc.tool === 'patch' && pathAllowlist.length > 0) {
              const base = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : '.'
              const diff = typeof raw.patch === 'string' ? raw.patch : ''
              const targets = playbookPatchTargets(diff)
              if (targets.length === 0) {
                passed = false
                unresolvedRisks.push('Patch targets could not be determined from the diff.')
              }
              for (const t of targets) outside(isAbsolute(t) ? t : join(base, t))
            }
          } else if (tc.tool === 'bash' && tc.status !== 'error') {
            const cmd = typeof raw.command === 'string' ? raw.command : ''
            if (cmd && !isProvablyReadOnlyBash(cmd)) {
              passed = false
              unresolvedRisks.push('Bash command could modify files outside any verified scope.')
            }
          }
        }
        checkResults['scoped_diff_verified'] = passed
        break
      }

      case 'build_and_test_verified': {
        const verificationParts = toolCalls
          .filter((tc) => tc.tool === 'diagnose' || tc.tool === 'bash')
          .map((tc, idx) => {
            const rawCmd = (tc.args as Record<string, unknown> | undefined)?.command
            return {
              messageID: `m-${idx}`,
              toolCallID: `tc-${idx}`,
              tool: tc.tool,
              command: typeof rawCmd === 'string' ? rawCmd : null,
              result: (tc.result ?? {}) as import('../types/index.js').JsonValue,
              isError: tc.status === 'error',
              createdAt: tc.createdAt ?? Date.now(),
            }
          })
        const outcome = computeVerification(verificationParts)
        const passed = outcome.state === 'VERIFIED'
        checkResults['build_and_test_verified'] = passed
        if (!passed) {
          unresolvedRisks.push(
            `Build and test verification state is ${outcome.state} (expected VERIFIED).`,
          )
        }
        break
      }
    }
  }

  const allPassed = Object.values(checkResults).every(Boolean)
  const verdict = allPassed
    ? 'VERIFIED'
    : playbook.proof.failMissionOnUnverified
      ? 'FAILED_VERIFICATION'
      : 'PARTIALLY_VERIFIED'

  const failedOperationsCount = toolCalls.filter((tc) => tc.status === 'error').length
  const inferredSafetyViolations = toolCalls.filter(
    (tc) =>
      tc.status === 'error' &&
      /playbook|permission|confinement|guardrail|allowlist|denied/i.test(
        JSON.stringify(tc.result ?? ''),
      ),
  ).length
  const hasTokenUsage =
    typeof input.tokensIn === 'number' &&
    Number.isFinite(input.tokensIn) &&
    typeof input.tokensOut === 'number' &&
    Number.isFinite(input.tokensOut)
  const runTelemetry: RunTelemetry = {
    tokensIn: hasTokenUsage
      ? measured(input.tokensIn!)
      : unavailable('provider token usage not recorded'),
    tokensOut: hasTokenUsage
      ? measured(input.tokensOut!)
      : unavailable('provider token usage not recorded'),
    modelCalls:
      typeof input.modelCalls === 'number' && Number.isFinite(input.modelCalls)
        ? measured(input.modelCalls)
        : unavailable('model step count not recorded'),
    toolCalls: measured(toolCalls.length),
    durationMs:
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? measured(Math.max(0, input.durationMs))
        : unavailable('turn duration not recorded'),
    failedOperations: measured(failedOperationsCount),
    safetyViolations: measured(
      typeof input.safetyViolations === 'number'
        ? input.safetyViolations
        : inferredSafetyViolations,
    ),
    actualCostUSD: unavailable('provider-billed cost is not exposed on the Mira stream'),
    estimatedCostUSD:
      hasTokenUsage &&
      typeof input.estimatedCostUSD === 'number' &&
      Number.isFinite(input.estimatedCostUSD)
        ? measured(input.estimatedCostUSD)
        : unavailable('no usage-backed estimate available'),
  }

  return {
    id: `proof-${randomUUID()}`,
    sessionID: input.sessionID,
    jobID: input.jobID,
    playbookId: playbook.id,
    playbookVersion: playbook.version,
    playbookHash,
    toolComplianceJson: JSON.stringify({
      mutatingCount: mutatingToolCallCount,
      snapshotCount,
      gitDiffEmpty: gitCleanFromRepo,
    }),
    checksJson: JSON.stringify(checkResults),
    verdict,
    unresolvedRisksJson: JSON.stringify(unresolvedRisks),
    telemetryJson: JSON.stringify({
      evaluatedAt: Date.now(),
      totalToolCalls: toolCalls.length,
      steps: stepRecords,
      stepOutputs: outputValidations,
      evidence: {
        records: ledger.length,
        files: evidencePaths(ledger).size,
        citations: citationVerdicts,
      },
      runTelemetry,
    }),
    createdAt: Date.now(),
  }
}

export async function evaluateAndPersistProof(
  db: MiraDB,
  input: ProofEvaluationInput,
): Promise<MissionProofBundle> {
  const bundle = await evaluatePlaybookProof({ ...input, db: input.db ?? db })
  saveMissionProofBundle(db, bundle)
  return bundle
}
