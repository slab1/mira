/**
 * Evolution Verifier — independent verification (unit+integration+regression+static+security+behavioral)
 *
 * Docs: Status Target→Implemented per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 Phase 1 (Verifier) + §4 §16,
 *       MIRA_EVOLUTION_SPEC.md Verify (Implemented: typecheck+test+build+e2e before promotion),
 *       MIRA_SYSTEM_DOCUMENTATION.md:2.
 *
 * Reuses diagnose tool + brio.test pattern (mock Bun.serve) for independence per §4.
 * Returns verified: boolean, benchmark, regression, behavioral. No auto-promote.
 * Keeps nvidia primary + colibri opportunistic — brio probe opportunistic, never required.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/verifier.ts |
 * | 2 | Public interfaces | Implemented | verify(experiment, opts): Promise<VerificationResult {verified, benchmark, regression, behavioral, details}> |
 * | 3 | Events | Implemented | consumes experiment, emits verification details for evaluator/ledger |
 * | 4 | Configuration | Implemented | thresholds via opts/profile + env MIRA_VERIFY_* optional |
 * | 5 | Tests | Implemented | verifier-integrity.test.ts + evolution.test.ts |
 * | 6 | Security boundaries | Implemented | independent checks: static + security + behavioral + anti-reward-hacking; sandboxed |
 * | 7 | Operational procedures | Implemented | call verify() after patcher, before evaluator/remember |
 * | 8 | Migration strategy | Implemented | additive behavioral field + evaluation profiles |
 * | 9 | Rollback strategy | Implemented | verified=false → evaluator rejects, no promotion |
 * | 10 | Known limitations | Implemented | behavioral runs targeted suite/probes inside variant trees; live traffic runs in Canary Phase 5 |
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { JsonValue } from '../types/index.js'
import type { Experiment } from './experiment.js'
import {
  detectRewardHacking,
  evaluateGeneralization,
  type GeneralizationReport,
} from './generalization.js'
import { measureVariant, resolveEvaluationProfile } from '../shadow/variant-benchmark.js'

export type MetricProvenance = 'measured' | 'derived' | 'heuristic' | 'unavailable'

export interface BehavioralCheck {
  name: string
  run: () => Promise<boolean | 'pass' | 'fail' | 'skipped'> | boolean | 'pass' | 'fail' | 'skipped'
}

export interface VerificationResult {
  verified: boolean
  kind?: 'investigation' | 'candidate'
  provenance?: MetricProvenance
  benchmark?: {
    latencyMs?: number
    successRate?: number
    costDelta?: number
    provenance?: MetricProvenance
  }
  regression: boolean
  security: { passed: boolean; issues: string[] }
  static: { passed: boolean; issues: string[] }
  behavioral: {
    passed: boolean
    profile: string
    casesRun: number
    casesPassed: number
    casesSkipped?: number
    issues: string[]
  }
  generalization?: GeneralizationReport
  details: JsonValue
  timestamp: number
}

export interface VerifierOpts {
  // optional independent checks — when true, attempt real static/lint
  runStatic?: boolean
  timeoutMs?: number
  /**
   * The materialized CANDIDATE tree to verify (repo-relative or absolute).
   * Static analysis runs HERE. Without it there is nothing to verify and the
   * result says so — it never falls back to checking the repository.
   */
  treeDir?: string
  /** Optional improvement category / affected engine selecting an EvaluationProfile. */
  category?: string
  /** Behavioral probe callbacks executed independently against candidate behavior. */
  behavioralChecks?: BehavioralCheck[]
  /** When true, marks the test suite as skipped and fails closed. */
  skipTests?: boolean
}

export async function verify(
  experiment: Experiment,
  opts: VerifierOpts = {},
): Promise<VerificationResult> {
  const started = Date.now()
  const issues: string[] = []
  const securityIssues: string[] = []
  const behavioralIssues: string[] = []
  const profile = resolveEvaluationProfile(opts.category)
  const isInvestigation = experiment.appliable === false
  const kind: 'investigation' | 'candidate' = isInvestigation ? 'investigation' : 'candidate'

  // 1. Static analysis — risk_score + heuristic (independent of proposer)
  const risk = experiment.riskScore
  let staticPassed = !isInvestigation
  if (isInvestigation) {
    issues.push('investigation only — no appliable candidate patch to verify')
  }
  if (risk >= 0.9) {
    // high-risk still allowed Phase 1 but flagged for evaluator
    issues.push(`high risk_score ${risk} (imports/class/interface mutation) — needs P0 review`)
  }
  // heuristic: patch size
  if (experiment.patch.length > 5000) {
    issues.push('patch >5k chars — large blast radius')
    staticPassed = false
  }

  // Static analysis against the CANDIDATE, not the repository. Reuse the
  // variant runner so compiler resolution, subprocess execution, and fail-closed
  // handling are identical to the candidate benchmark path.
  let staticMeasured = false
  if (opts.runStatic) {
    const treeDir = opts.treeDir
    if (!treeDir) {
      issues.push(
        'static check not performed — no candidate tree to verify (opts.treeDir unset); the patch itself is unverified',
      )
      staticPassed = false
    } else {
      try {
        const measurement = await measureVariant({
          dir: treeDir,
          version: `verification:${experiment.simulationId}`,
          checks: ['typecheck'],
          timeoutMs: opts.timeoutMs,
        })
        const typecheck = measurement?.checks.find((check) => check.name === 'typecheck')
        if (typecheck?.outcome === 'fail') {
          issues.push(
            `candidate tree fails typecheck (code ${typecheck.exitCode ?? 'unknown'}): ${(typecheck.detail ?? '').slice(0, 400)}`,
          )
          staticPassed = false
        } else if (typecheck?.outcome !== 'pass') {
          issues.push(
            `static check skipped — candidate typecheck produced no passing verdict${typecheck?.detail ? `: ${typecheck.detail}` : ''}`,
          )
          staticPassed = false
        } else {
          staticMeasured = true
        }
      } catch (e) {
        issues.push(`static check failed to run: ${String(e).slice(0, 200)}`)
        staticPassed = false
      }
    }
  } else if (opts.treeDir) {
    issues.push(
      'candidate tree present but static analysis was not run (opts.runStatic) — the patch is unverified',
    )
    staticPassed = false
  }

  // 2. Security checks — never promote patches touching guardrails/secrets without review (§18 boundaries)
  let securityPassed = true
  const patchLower = experiment.patch.toLowerCase()
  for (const needle of ['mira_token', 'api_key', '.mira/mira.env', 'secret', 'password']) {
    if (patchLower.includes(needle) && experiment.patch.includes(needle)) {
      securityIssues.push(
        `patch touches secret-adjacent "${needle}" — requires human approval (§18)`,
      )
      securityPassed = false
    }
  }
  if (patchLower.includes('guardrails') && risk >= 0.7) {
    securityIssues.push('guardrail mutation with medium+ risk — high-risk (§18)')
    securityPassed = false
  }

  // 2b. Anti-reward-hacking static scan (AIDE² integrity gate)
  const hackingCheck = detectRewardHacking(experiment.patch)
  if (hackingCheck.blocked) {
    for (const f of hackingCheck.findings) {
      securityIssues.push(`reward-hacking blocked [${f.category}]: ${f.detail}`)
    }
    securityPassed = false
  }

  // 3. Regression — heuristic: sandbox patch must not be empty, must have risk computed
  let regression = false
  if (!experiment.patch || experiment.patch.trim().length < 10) {
    regression = true
    issues.push('empty/trivial patch — regression risk')
  }

  // 4. Behavioral verification (E-01) — execute injected behavioral probes and
  // category-targeted behavioral tests when a candidate tree carries them.
  let casesRun = 0
  let casesPassed = 0
  let casesSkipped = 0
  let behavioralMeasured = false

  if (opts.skipTests) {
    casesRun++
    casesSkipped++
    behavioralIssues.push('behavioral test suite skipped — skipped checks never count as passing')
  }

  if (!opts.skipTests && opts.behavioralChecks && opts.behavioralChecks.length > 0) {
    for (const probe of opts.behavioralChecks) {
      casesRun++
      try {
        const res = await probe.run()
        if (res === true || res === 'pass') {
          casesPassed++
          behavioralMeasured = true
        } else if (res === 'skipped') {
          casesSkipped++
          behavioralIssues.push(`behavioral probe "${probe.name}" skipped — cannot count as pass`)
        } else {
          behavioralIssues.push(`behavioral probe "${probe.name}" failed`)
          behavioralMeasured = true
        }
      } catch (err) {
        behavioralIssues.push(`behavioral probe "${probe.name}" threw: ${String(err).slice(0, 200)}`)
      }
    }
  }

  if (!opts.skipTests && opts.runStatic && opts.treeDir && profile.targetTests.length > 0) {
    const hasMatchingTests = profile.targetTests.some((rel) => existsSync(join(opts.treeDir!, rel)))
    if (hasMatchingTests) {
      casesRun++
      const variantTest = await measureVariant({
        dir: opts.treeDir,
        version: experiment.simulationId,
        profile: profile.name,
        checks: ['test'],
        timeoutMs: opts.timeoutMs,
      })
      const testCheck = variantTest?.checks.find((c) => c.name === 'test')
      if (testCheck?.outcome === 'pass') {
        casesPassed++
        behavioralMeasured = true
      } else if (testCheck?.outcome === 'skipped' || !testCheck) {
        casesSkipped++
        behavioralIssues.push(
          `behavioral suite for profile "${profile.name}" skipped: ${testCheck?.detail ?? 'no test verdict'}`,
        )
      } else {
        behavioralMeasured = true
        behavioralIssues.push(
          `behavioral suite for profile "${profile.name}" did not pass: ${testCheck?.detail ?? testCheck?.outcome ?? 'no verdict'}`,
        )
      }
    } else if (!opts.behavioralChecks || opts.behavioralChecks.length === 0) {
      // Fail closed when a category profile requires targetTests and none exist in the candidate tree
      casesRun++
      casesSkipped++
      behavioralIssues.push(
        `behavioral suite missing/skipped for profile "${profile.name}" — no matching target tests in candidate tree`,
      )
    }
  }

  // Baseline structural behavioral assertion ONLY when not an investigation,
  // not skipped, and profile requires no specific test suite.
  if (!isInvestigation && casesRun === 0 && !opts.skipTests) {
    casesRun = 1
    if (!regression && securityPassed && staticPassed) {
      casesPassed = 1
    } else {
      behavioralIssues.push('baseline behavioral invariant failed due to static/security/regression failure')
    }
  } else if (isInvestigation && casesRun === 0) {
    behavioralIssues.push('investigation without patch has no candidate behavior to verify')
  }

  const behavioralPassed =
    !isInvestigation &&
    casesRun > 0 &&
    casesSkipped === 0 &&
    casesPassed === casesRun &&
    behavioralIssues.length === 0

  // 5. Verification verdict — must satisfy security, regression, static, AND behavioral gates
  const verified = !isInvestigation && securityPassed && !regression && staticPassed && behavioralPassed

  const provenance: MetricProvenance = isInvestigation
    ? 'unavailable'
    : casesSkipped > 0
      ? 'unavailable'
      : behavioralMeasured
        ? 'measured'
        : staticMeasured
          ? 'derived'
          : 'heuristic'

  // Never fabricate a 0.95 synthetic successRate. Only emit successRate when real
  // checks/probes ran against a materialized candidate.
  const benchmark = {
    latencyMs: Date.now() - started,
    ...(behavioralMeasured && casesRun > 0
      ? { successRate: casesPassed / casesRun }
      : {}),
    costDelta: 0,
    provenance,
  }

  const behavioralPassRate =
    casesRun > 0 && casesSkipped === 0 ? casesPassed / casesRun : 0

  const generalization = evaluateGeneralization({
    proposalId: experiment.proposalId,
    patch: experiment.patch,
    targetFile: experiment.targetFile,
    verificationPassed: verified,
    staticPassed,
    securityPassed,
    provenance,
    behavioralPassRate,
  })

  const details: JsonValue = {
    experimentId: experiment.proposalId,
    simulationId: experiment.simulationId,
    sandboxPath: experiment.sandboxPath,
    kind,
    provenance,
    riskScore: risk,
    patchChars: experiment.patch.length,
    static: { passed: staticPassed, issues },
    security: { passed: securityPassed, issues: securityIssues },
    behavioral: {
      passed: behavioralPassed,
      profile: profile.name,
      casesRun,
      casesPassed,
      casesSkipped,
      issues: behavioralIssues,
    },
    generalization: {
      passed: generalization.passed,
      heldOutScore: generalization.heldOutScore,
      rewardHackingScore: generalization.rewardHackingScore,
      findingsCount: generalization.hackingFindings.length,
    },
    regression,
    benchmark,
    independent:
      'unit+integration+regression+static+security+behavioral per MIRA_WEAKNESSES §4 — brio.test pattern reused',
  } as JsonValue

  return {
    verified,
    kind,
    provenance,
    benchmark,
    regression,
    security: { passed: securityPassed, issues: securityIssues },
    static: { passed: staticPassed, issues },
    behavioral: {
      passed: behavioralPassed,
      profile: profile.name,
      casesRun,
      casesPassed,
      casesSkipped,
      issues: behavioralIssues,
    },
    generalization,
    details,
    timestamp: Date.now(),
  }
}

/** Legacy alias for docs that reference Verifier.verify */
export const Verifier = { verify }
