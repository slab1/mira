import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, normalize } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  isPlaybookBashAllowed,
  type PlaybookDef,
  type MissionProofBundle,
} from './types.js'
import type { MiraDB } from '../storage/db.js'
import { saveMissionProofBundle } from './store.js'
import { computeVerification } from '../verification.js'
import { listReviewManifests } from '../review/coverage.js'
import { measured, unavailable, type RunTelemetry } from '../eval/run-metrics.js'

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

const CITATION_REGEX = /(?:`((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+(?::\d+(?:-\d+)?)?)`|\b((?:packages|src|apps|tests?)\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\.[a-zA-Z0-9]+(?::\d+(?:-\d+)?)?))/g

function normalizeCitedPath(raw: string): string {
  return normalize(raw.replace(/:\d+(?:-\d+)?$/, '').replace(/^\.\//, '').trim()).replace(/\\/g, '/')
}

function collectObservedPaths(toolCalls: ProofToolCallRecord[]): Set<string> {
  const observed = new Set<string>()
  const inspectTools = new Set(['read', 'grep', 'glob', 'lsp', 'findCallers', 'findDependencies', 'findDependents', 'review_coverage'])
  for (const tc of toolCalls) {
    if (tc.status === 'error' || !inspectTools.has(tc.tool)) continue
    const args = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>
    for (const key of ['filePath', 'path', 'target', 'pattern', 'dir']) {
      const val = args[key]
      if (typeof val === 'string' && val.trim()) {
        observed.add(normalizeCitedPath(val))
      }
    }
    const serialized = typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result ?? '')
    for (const m of serialized.matchAll(/(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+/g)) {
      observed.add(normalizeCitedPath(m[0]))
    }
  }
  return observed
}

function extractCitedPaths(assistantOutput: string): string[] {
  const cited = new Set<string>()
  for (const m of assistantOutput.matchAll(CITATION_REGEX)) {
    const raw = m[1] || m[2]
    if (raw) cited.add(normalizeCitedPath(raw))
  }
  return Array.from(cited)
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

function countSessionSnapshots(db: MiraDB | undefined, sessionID: string, sinceTs?: number): number {
  if (!db) return -1
  try {
    const sqlite = (db as unknown as { sqlite?: { prepare?: (q: string) => { get: (...a: unknown[]) => unknown } } }).sqlite
    if (typeof sqlite?.prepare !== 'function') return -1
    const row = sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM file_snapshots WHERE session_id = ? AND created_at >= ?')
      .get(sessionID, sinceTs ?? 0) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  } catch {
    return -1
  }
}

export async function evaluatePlaybookProof(input: ProofEvaluationInput): Promise<MissionProofBundle> {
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
  const unresolvedRisks: string[] = []

  const snapshotCount = countSessionSnapshots(db, input.sessionID, turnStartedAt) as number
  const gitCleanFromRepo = input.gitDiffEmpty !== undefined ? input.gitDiffEmpty : checkGitWorkspaceClean(cwd)
  const effectiveGitDiffEmpty = gitCleanFromRepo === true

  for (const reqCheck of playbook.proof.requiredChecks) {
    switch (reqCheck) {
      case 'zero_mutations': {
        const passed = mutatingToolCallCount === 0 && snapshotCount === 0 && effectiveGitDiffEmpty
        checkResults['zero_mutations'] = passed
        if (!passed) {
          unresolvedRisks.push(
            `Workspace mutation detected during non-mutating playbook (mutatingCalls=${mutatingToolCallCount}, snapshots=${snapshotCount}, gitClean=${effectiveGitDiffEmpty}).`,
          )
        }
        break
      }

      case 'approved_commands_only': {
        const allowedPrefixes = playbook.toolbox.bashAllowlist ?? []
        let allApproved = true
        for (const tc of toolCalls) {
          if (tc.tool === 'bash') {
            const cmd = (tc.args as Record<string, unknown> | undefined)?.command as string | undefined
            if (!cmd || !isPlaybookBashAllowed(cmd, allowedPrefixes)) {
              allApproved = false
              unresolvedRisks.push(`Unapproved or unsafe bash command executed: ${cmd ?? 'unknown'}`)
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
        const observed = collectObservedPaths(toolCalls)
        const minReq = playbook.proof.minVerifiedCitations ?? 1
        const hasErrors = toolCalls.some((tc) => tc.status === 'error')
        if (assistantOutput && assistantOutput.trim()) {
          const cited = extractCitedPaths(assistantOutput)
          const unverifiedCited = cited.filter(
            (c) =>
              !Array.from(observed).some(
                (obs) => obs === c || obs.endsWith(`/${c}`) || c.endsWith(`/${obs}`),
              ),
          )
          const verifiedCount = cited.length - unverifiedCited.length
          const passed = !hasErrors && unverifiedCited.length === 0 && (cited.length > 0 ? verifiedCount >= minReq : observed.size >= minReq)
          checkResults['citations_verified'] = passed
          if (unverifiedCited.length > 0) {
            unresolvedRisks.push(`Unverified file citations not backed by tool inspection: ${unverifiedCited.join(', ')}`)
          } else if (!passed) {
            unresolvedRisks.push(`Insufficient verified file inspections (${Math.max(verifiedCount, observed.size)} < ${minReq}).`)
          }
        } else {
          const passed = !hasErrors && observed.size >= minReq
          checkResults['citations_verified'] = passed
          if (!passed) {
            unresolvedRisks.push(`Insufficient file inspection evidence (${observed.size} observed < ${minReq} required).`)
          }
        }
        break
      }

      case 'confirmed_vs_hypothesis': {
        const observed = collectObservedPaths(toolCalls)
        const hasErrors = toolCalls.some((tc) => tc.status === 'error')
        const hasDiagnosticEvidence = observed.size > 0 && !hasErrors
        let separatesCauses = true
        if (assistantOutput && assistantOutput.trim()) {
          separatesCauses =
            /\b(confirmed|verified|observed cause|root cause)\b/i.test(assistantOutput) &&
            /\b(hypothes(?:is|es|ed|ing)|unconfirmed|speculat(?:ive|ion|e)|possible|remaining risk)/i.test(
              assistantOutput,
            )
        }
        const passed = hasDiagnosticEvidence && separatesCauses
        checkResults['confirmed_vs_hypothesis'] = passed
        if (!hasDiagnosticEvidence) {
          unresolvedRisks.push('Diagnosis lacks clean read/grep inspection evidence.')
        } else if (!separatesCauses) {
          unresolvedRisks.push('Output did not explicitly separate confirmed causes from hypotheses.')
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
              const unresolvedFindings = latest.findings.filter((f) => f.disposition === 'unresolved')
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
          const reviewCalls = toolCalls.filter((tc) => tc.tool === 'review_coverage' && tc.status !== 'error')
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
        const inspectedBoundaries = toolCalls.some((tc) => {
          if (tc.status === 'error') return false
          const payload = JSON.stringify({ args: tc.args ?? {}, result: tc.result ?? {} }).toLowerCase()
          return /\b(auth|rbac|permission|token|session|sandbox|isolation|boundary|guard|confine|secret)\b/.test(
            payload,
          )
        })
        const passed = !hasErrors && inspectedBoundaries
        checkResults['security_boundaries_checked'] = passed
        if (!passed) {
          unresolvedRisks.push('Security boundary inspection incomplete or tool errors occurred.')
        }
        break
      }

      case 'scoped_diff_verified': {
        const pathAllowlist = playbook.toolbox.pathAllowlist ?? []
        let passed = true
        for (const tc of toolCalls) {
          if (tc.tool === 'write' || tc.tool === 'edit' || tc.tool === 'patch') {
            const raw = tc.args as Record<string, unknown> | undefined
            const filePath = typeof raw?.filePath === 'string' ? raw.filePath : typeof raw?.path === 'string' ? raw.path : undefined
            if (filePath && pathAllowlist.length > 0) {
              const matches = pathAllowlist.some((prefix) => filePath.startsWith(prefix) || filePath.includes(prefix))
              if (!matches) {
                passed = false
                unresolvedRisks.push(`Modification outside allowed paths: ${filePath}`)
              }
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
          unresolvedRisks.push(`Build and test verification state is ${outcome.state} (expected VERIFIED).`)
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
      gitDiffEmpty: effectiveGitDiffEmpty,
    }),
    checksJson: JSON.stringify(checkResults),
    verdict,
    unresolvedRisksJson: JSON.stringify(unresolvedRisks),
    telemetryJson: JSON.stringify({
      evaluatedAt: Date.now(),
      totalToolCalls: toolCalls.length,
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
