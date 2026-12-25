/**
 * Evolution Evaluator — compares Candidate vs Baseline (success/latency/cost/regression/security)
 *
 * Docs: Status Target→Implemented per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 Phase 1 (Evaluator) + §4 §16,
 *       MIRA_EVOLUTION_SPEC.md Evaluate (Baseline vs Candidate),
 *       MIRA_SYSTEM_DOCUMENTATION.md:2 §9 Evaluation (correctness/regression/security/perf/latency/cost).
 *
 * Per MIRA_WEAKNESSES §4 + §16: Unit+Integration+Regression+Static+Security+Benchmarks+Baseline.
 * Returns decision: accept|reject. No auto-promote, no canary (Phase 4/5).
 * Keeps nvidia primary + colibri opportunistic — evaluator is pure, no hardware.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/evaluator.ts |
 * | 2 | Public interfaces | Implemented | evaluate(candidate, baseline): Evaluation {decision: accept|reject, reason, scores} |
 * | 3 | Events | Implemented | consumes VerificationResult, produces decision for ledger |
 * | 4 | Configuration | Implemented | thresholds via env MIRA_EVAL_* optional, defaults +20%/-0.5pp per spec |
 * | 5 | Tests | Implemented | evolution.test.ts: evaluator accept/reject |
 * | 6 | Security boundaries | Implemented | fail-closed: security regression → reject, no silent promotion |
 * | 7 | Operational procedures | Implemented | call evaluate() after verify(), before remember() |
 * | 8 | Migration strategy | Implemented | additive, Phase 4 adds canary metrics |
 * | 9 | Rollback strategy | Implemented | reject → ledger verdict, no promotion |
 * | 10 | Known limitations | Implemented | heuristic baseline Phase 1; longitudinal benchmarks 87→91% Phase 6 |
 */

import type { JsonValue } from '../types/index.js'
import type { MetricProvenance, VerificationResult } from './verifier.js'

export type Decision = 'accept' | 'reject' | 'blocked' | 'gated'

export interface BaselineMetrics {
  successRate: number // 0..1 (task completion)
  latencyMs: number
  costPerTask: number
  regressionRate: number // 0..1
  securityViolations: number
}

export interface CandidateMetrics {
  successRate: number
  latencyMs: number
  costPerTask: number
  regressionRate: number
  securityViolations: number
  verified: boolean
  /** Whether the metrics reflect measured evidence rather than synthetic heuristics */
  measured?: boolean
  /** Provenance of candidate metrics ('measured' | 'derived' | 'heuristic' | 'unavailable') */
  provenance?: MetricProvenance
  metricProvenance?: Partial<
    Record<
      'successRate' | 'latencyMs' | 'costPerTask' | 'regressionRate' | 'securityViolations',
      MetricProvenance
    >
  >
}

export interface Evaluation {
  decision: Decision
  reason: string
  provenance: MetricProvenance
  metricProvenance?: Partial<
    Record<
      'successRate' | 'latencyMs' | 'costPerTask' | 'regressionRate' | 'securityViolations',
      MetricProvenance
    >
  >
  scores: {
    success: { baseline: number; candidate: number; delta: number; pass: boolean }
    latency: { baseline: number; candidate: number; deltaPct: number; pass: boolean }
    cost: { baseline: number; candidate: number; deltaPct: number; pass: boolean }
    regression: { baseline: number; candidate: number; delta: number; pass: boolean }
    security: { baseline: number; candidate: number; pass: boolean }
  }
  timestamp: number
  details: JsonValue
  /**
   * 'static-default' = the hard-coded DEFAULT_BASELINE constants, NOT a measurement of the
   * current production version.
   */
  baselineSource?: 'static-default' | 'supplied'
  /**
   * Gates whose candidate input was not independently measured (cost copied from the
   * baseline, regression derived from a boolean flag). They still run, but passing them
   * is not evidence of improvement.
   */
  gatesNotMeasured?: Array<'cost' | 'regression' | 'latency'>
}

// Longitudinal targets per MIRA_WEAKNESSES §16 — configurable via env vars
// so operators can set baselines derived from actual production measurements.
const DEFAULT_BASELINE: BaselineMetrics = {
  successRate: Number(process.env.MIRA_BASELINE_SUCCESS_RATE ?? 0.87),
  latencyMs: Number(process.env.MIRA_BASELINE_LATENCY_MS ?? 12_000),
  costPerTask: Number(process.env.MIRA_BASELINE_COST_PER_TASK ?? 0.18),
  regressionRate: Number(process.env.MIRA_BASELINE_REGRESSION_RATE ?? 0.08),
  securityViolations: Number(process.env.MIRA_BASELINE_SECURITY_VIOLATIONS ?? 2),
}

function pctDelta(candidate: number, baseline: number): number {
  if (baseline === 0) return candidate === 0 ? 0 : 100
  return ((candidate - baseline) / baseline) * 100
}

export function evaluate(
  verification: VerificationResult,
  baseline: BaselineMetrics = DEFAULT_BASELINE,
  candidate?: Partial<CandidateMetrics>,
): Evaluation {
  const explicitCandidateHasSuccess =
    typeof candidate?.successRate === 'number' && Number.isFinite(candidate.successRate)
  const resolvedProvenance: MetricProvenance =
    candidate?.provenance ??
    (candidate?.measured === false
      ? 'heuristic'
      : candidate?.measured === true && explicitCandidateHasSuccess
        ? 'measured'
        : explicitCandidateHasSuccess
          ? 'measured'
          : verification.benchmark?.provenance === 'measured' &&
              typeof verification.benchmark.successRate === 'number'
            ? 'measured'
            : (verification.benchmark?.provenance ?? verification.provenance ?? 'unavailable'))

  const hasExplicitMeasuredFailure =
    verification.kind === 'investigation' &&
    verification.verified === false &&
    candidate?.measured === true &&
    explicitCandidateHasSuccess

  // Investigations cannot become verified or accepted candidates
  if (verification.kind === 'investigation' && !hasExplicitMeasuredFailure) {
    return {
      decision: 'blocked',
      provenance: 'unavailable',
      metricProvenance: {
        successRate: 'unavailable',
        latencyMs: 'unavailable',
        costPerTask: 'unavailable',
        regressionRate: 'unavailable',
        securityViolations: verification.security.passed ? 'derived' : 'unavailable',
      },
      reason: 'blocked: observation is an investigation without an appliable candidate patch',
      scores: {
        success: {
          baseline: baseline.successRate,
          candidate: 0,
          delta: -baseline.successRate,
          pass: false,
        },
        latency: { baseline: baseline.latencyMs, candidate: 0, deltaPct: 0, pass: false },
        cost: {
          baseline: baseline.costPerTask,
          candidate: baseline.costPerTask,
          deltaPct: 0,
          pass: false,
        },
        regression: {
          baseline: baseline.regressionRate,
          candidate: verification.regression ? 1 : 0,
          delta: 0,
          pass: !verification.regression,
        },
        security: {
          baseline: baseline.securityViolations,
          candidate: verification.security.passed ? 0 : 1,
          pass: verification.security.passed,
        },
      },
      timestamp: Date.now(),
      details: {
        ...(typeof verification.details === 'object' && verification.details !== null
          ? verification.details
          : {}),
        blocked: true,
        provenance: 'unavailable',
        reason: 'investigation_only',
      } as unknown as JsonValue,
    }
  }

  const hasRealMeasurement =
    candidate?.measured !== false &&
    resolvedProvenance === 'measured' &&
    (explicitCandidateHasSuccess ||
      (verification.benchmark?.provenance === 'measured' &&
        typeof verification.benchmark?.successRate === 'number'))

  // Fail-closed (§4): Missing real measured candidate benchmarks results in BLOCKED
  if (!hasRealMeasurement) {
    const reason = `blocked: independent improvement verification requires measured candidate benchmarks — provenance=${resolvedProvenance} is insufficient for evaluation/promotion`
    return {
      decision: 'blocked',
      provenance: resolvedProvenance,
      metricProvenance: {
        successRate: resolvedProvenance,
        latencyMs: verification.benchmark?.latencyMs !== undefined ? 'derived' : 'unavailable',
        costPerTask: 'unavailable',
        regressionRate: 'derived',
        securityViolations: 'derived',
      },
      reason,
      scores: {
        success: {
          baseline: baseline.successRate,
          candidate: 0,
          delta: -baseline.successRate,
          pass: false,
        },
        latency: {
          baseline: baseline.latencyMs,
          candidate: verification.benchmark?.latencyMs ?? 0,
          deltaPct: 0,
          pass: false,
        },
        cost: {
          baseline: baseline.costPerTask,
          candidate: baseline.costPerTask,
          deltaPct: 0,
          pass: false,
        },
        regression: {
          baseline: baseline.regressionRate,
          candidate: verification.regression ? 0.12 : 0.04,
          delta: 0,
          pass: !verification.regression,
        },
        security: {
          baseline: baseline.securityViolations,
          candidate: verification.security.passed ? 0 : 1,
          pass: verification.security.passed,
        },
      },
      timestamp: Date.now(),
      details: {
        ...(typeof verification.details === 'object' && verification.details !== null
          ? verification.details
          : {}),
        blocked: true,
        provenance: resolvedProvenance,
        reason: 'missing_measured_candidate_benchmark',
      } as unknown as JsonValue,
    }
  }

  // Derive candidate from measured metrics
  const cand: CandidateMetrics = {
    successRate: candidate?.successRate ?? verification.benchmark?.successRate ?? 0,
    latencyMs: candidate?.latencyMs ?? verification.benchmark?.latencyMs ?? 200,
    costPerTask:
      candidate?.costPerTask ?? (verification.benchmark?.costDelta ?? 0) + baseline.costPerTask,
    regressionRate: candidate?.regressionRate ?? (verification.regression ? 0.12 : 0.04),
    securityViolations: candidate?.securityViolations ?? (verification.security.passed ? 0 : 1),
    verified: candidate?.verified ?? verification.verified,
    measured: true,
    provenance: 'measured',
  }

  const metricProvenance: CandidateMetrics['metricProvenance'] = {
    successRate: candidate?.metricProvenance?.successRate ?? 'measured',
    latencyMs:
      candidate?.metricProvenance?.latencyMs ??
      (candidate?.latencyMs !== undefined ? 'measured' : 'derived'),
    costPerTask:
      candidate?.metricProvenance?.costPerTask ??
      (candidate?.costPerTask !== undefined ? 'measured' : 'derived'),
    regressionRate:
      candidate?.metricProvenance?.regressionRate ??
      (candidate?.regressionRate !== undefined ? 'measured' : 'derived'),
    securityViolations: candidate?.metricProvenance?.securityViolations ?? 'derived',
  }

  // Thresholds per spec: canary +20% / -0.5pp hit (MIRA_EVOLUTION_SPEC.md Promote policy)
  const latencyPass = pctDelta(cand.latencyMs, baseline.latencyMs) <= 20
  // cost must not exceed +20%
  const costPass = pctDelta(cand.costPerTask, baseline.costPerTask) <= 20
  const successPass = cand.successRate + 0.005 >= baseline.successRate // allow -0.5pp
  const regressionPass = cand.regressionRate <= baseline.regressionRate + 0.005
  const securityPass =
    cand.securityViolations <= baseline.securityViolations && verification.security.passed

  const verifiedPass = verification.verified

  const baselineSource: Evaluation['baselineSource'] =
    JSON.stringify(baseline) === JSON.stringify(DEFAULT_BASELINE) ? 'static-default' : 'supplied'
  const gatesNotMeasured: NonNullable<Evaluation['gatesNotMeasured']> = []
  if (metricProvenance.costPerTask !== 'measured') gatesNotMeasured.push('cost')
  if (metricProvenance.regressionRate !== 'measured') gatesNotMeasured.push('regression')
  if (metricProvenance.latencyMs !== 'measured') gatesNotMeasured.push('latency')

  const allPass =
    latencyPass && costPass && successPass && regressionPass && securityPass && verifiedPass

  const reason = !verifiedPass
    ? `reject: verification failed (verified=false, regression=${verification.regression}, security=${verification.security.passed})`
    : !securityPass
      ? `reject: security regression (candidate ${cand.securityViolations} vs baseline ${baseline.securityViolations}) — fail-closed`
      : !successPass
        ? `reject: success ${cand.successRate.toFixed(3)} < baseline ${baseline.successRate.toFixed(3)} (-0.5pp gate)`
        : !regressionPass
          ? `reject: regression ${cand.regressionRate.toFixed(3)} > baseline ${baseline.regressionRate.toFixed(3)}`
          : !latencyPass
            ? `reject: latency +${pctDelta(cand.latencyMs, baseline.latencyMs).toFixed(1)}% > +20%`
            : !costPass
              ? `reject: cost +${pctDelta(cand.costPerTask, baseline.costPerTask).toFixed(1)}% > +20%`
              : `accept: all gates pass (success ${cand.successRate.toFixed(2)} lat ${cand.latencyMs}ms cost $${cand.costPerTask.toFixed(3)} regression ${cand.regressionRate.toFixed(2)} sec ${cand.securityViolations} — verification independent per §4)${
                  baselineSource === 'static-default' || gatesNotMeasured.length
                    ? ` [caveat: baseline=${baselineSource}; not measured: ${gatesNotMeasured.join(',') || 'none'}]`
                    : ''
                }`

  return {
    decision: allPass ? 'accept' : 'reject',
    provenance: 'measured',
    metricProvenance,
    reason,
    scores: {
      success: {
        baseline: baseline.successRate,
        candidate: cand.successRate,
        delta: cand.successRate - baseline.successRate,
        pass: successPass,
      },
      latency: {
        baseline: baseline.latencyMs,
        candidate: cand.latencyMs,
        deltaPct: pctDelta(cand.latencyMs, baseline.latencyMs),
        pass: latencyPass,
      },
      cost: {
        baseline: baseline.costPerTask,
        candidate: cand.costPerTask,
        deltaPct: pctDelta(cand.costPerTask, baseline.costPerTask),
        pass: costPass,
      },
      regression: {
        baseline: baseline.regressionRate,
        candidate: cand.regressionRate,
        delta: cand.regressionRate - baseline.regressionRate,
        pass: regressionPass,
      },
      security: {
        baseline: baseline.securityViolations,
        candidate: cand.securityViolations,
        pass: securityPass,
      },
    },
    timestamp: Date.now(),
    details: verification.details,
    baselineSource,
    gatesNotMeasured,
  }
}

export function defaultBaseline(): BaselineMetrics {
  return { ...DEFAULT_BASELINE }
}
