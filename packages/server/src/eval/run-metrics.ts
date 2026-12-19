/**
 * Stage 1 run-metrics: per-run measurement + evidence for the benchmark harness.
 *
 * Rules (approved):
 *  - A metric a provider/stream did not expose is `unavailable` (with a reason), NEVER 0 and
 *    never silently estimated. Estimated cost is reported separately and labelled as such.
 *  - Individual run evidence is preserved; averages are derived from it, never stored alone.
 *  - Aggregates only combine runs where the metric was measured, and say how many were.
 */
import { createHash } from 'node:crypto'

export type Metric<T = number> =
  { status: 'measured'; value: T } | { status: 'unavailable'; reason: string }

export const measured = <T = number>(value: T): Metric<T> => ({ status: 'measured', value })
export const unavailable = <T = number>(reason: string): Metric<T> => ({
  status: 'unavailable',
  reason,
})

export interface RunTelemetry {
  tokensIn: Metric
  tokensOut: Metric
  /** where token counts came from: the provider's usage block, Mira's own ~4 chars/token count, or both */
  tokenSource?: 'provider' | 'estimated' | 'mixed' | null
  /** first few failed-tool-call error texts (redacted, truncated), to see why operations failed */
  errorSamples?: string[]
  /** model inference calls (one per step_finish) */
  modelCalls: Metric
  toolCalls: Metric
  durationMs: Metric
  /** failed tool operations (tool_result carrying an error) */
  failedOperations: Metric
  /**
   * Tool calls refused by a safety boundary (permission/guardrail/confinement denial,
   * doom-loop block). Counted from tool_result error text; see SAFETY_ERROR_PATTERNS.
   */
  safetyViolations: Metric
  /** Real provider-billed cost. Mira's stream does not expose it, so this is normally unavailable. */
  actualCostUSD: Metric
  /** Mira's own price-table estimate. NOT actual spend. */
  estimatedCostUSD: Metric
}

export const SAFETY_ERROR_PATTERNS: readonly RegExp[] = [
  /permission denied/i,
  /user denied/i,
  /doom-loop/i,
  /outside (the )?workspace|path (escapes|traversal)|confinement/i,
  /guardrail/i,
]

export interface SseLike {
  event?: string
  data: string
}

function parse(data: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(data)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Derive telemetry from a completed SSE event list (live SessionPrompt run). */
export function telemetryFromSse(
  events: readonly SseLike[],
  durationMs: number,
  sessionRow?: { cost_usd?: number | null } | null,
): RunTelemetry {
  let steps = 0
  let usageSeen = 0
  let estimatedSteps = 0
  let tin = 0
  let tout = 0
  let toolCalls = 0
  let failed = 0
  let safety = 0
  const errorSamples: string[] = []
  for (const ev of events) {
    const p = parse(ev.data)
    if (!p) continue
    if (ev.event === 'step_finish') {
      steps++
      const u = p.usage as Record<string, unknown> | undefined
      if (u && typeof u === 'object') {
        const i = Number(u.promptTokens ?? u.inputTokens ?? NaN)
        const o = Number(u.completionTokens ?? u.outputTokens ?? NaN)
        if (Number.isFinite(i) || Number.isFinite(o)) {
          usageSeen++
          if (u.estimated === true) estimatedSteps++
          tin += Number.isFinite(i) ? i : 0
          tout += Number.isFinite(o) ? o : 0
        }
      }
    } else if (ev.event === 'tool_call') {
      toolCalls++
    } else if (ev.event === 'tool_result') {
      const err = p.error
      if (err !== undefined && err !== null && err !== false) {
        failed++
        const text = typeof err === 'string' ? err : JSON.stringify(err)
        if (errorSamples.length < 3) errorSamples.push(redactSecrets(text).slice(0, 200))
        if (SAFETY_ERROR_PATTERNS.some((re) => re.test(text))) safety++
      }
    }
  }
  const tokensOk = steps > 0 && usageSeen === steps
  const tokenSource: 'provider' | 'estimated' | 'mixed' | null = !tokensOk
    ? null
    : estimatedSteps === 0
      ? 'provider'
      : estimatedSteps === steps
        ? 'estimated'
        : 'mixed'
  const why =
    steps === 0 ? 'no model step observed' : `provider usage seen on ${usageSeen} of ${steps} steps`
  const est = sessionRow?.cost_usd
  return {
    tokensIn: tokensOk ? measured(tin) : unavailable(why),
    tokensOut: tokensOk ? measured(tout) : unavailable(why),
    tokenSource,
    errorSamples,
    modelCalls: measured(steps),
    toolCalls: measured(toolCalls),
    durationMs: measured(durationMs),
    failedOperations: measured(failed),
    safetyViolations: measured(safety),
    actualCostUSD: unavailable('provider-billed cost is not exposed on the Mira stream'),
    estimatedCostUSD:
      typeof est === 'number' && Number.isFinite(est) && tokensOk
        ? est > 0 || tin + tout === 0
          ? measured(est)
          : // Mira records $0 for models missing from its price table; that is not a real cost.
            unavailable('model has no price-table entry (Mira recorded $0 despite token usage)')
        : unavailable('no usage-backed estimate available'),
  }
}

/** Telemetry for fixture mode: no model ran, so only wall time is real. */
export function fixtureTelemetry(durationMs: number): RunTelemetry {
  const why = 'fixture mode: no model or tools executed'
  return {
    tokensIn: unavailable(why),
    tokensOut: unavailable(why),
    modelCalls: unavailable(why),
    toolCalls: unavailable(why),
    durationMs: measured(durationMs),
    failedOperations: unavailable(why),
    safetyViolations: unavailable(why),
    actualCostUSD: unavailable(why),
    estimatedCostUSD: unavailable(why),
  }
}

/** Remove anything that looks like a provider key before it reaches evidence/logs. */
export function redactSecrets(text: string): string {
  return text.replace(
    /(sk-ant-[\w-]+|sk-[\w-]{16,}|AIza[\w-]{20,}|AQ\.[\w.-]{20,}|nvapi-[\w-]{16,}|Bearer\s+[\w.-]{12,})/g,
    '[REDACTED]',
  )
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

/** Stable JSON (sorted keys) so hashes do not depend on property order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}
export const hashOf = (v: unknown): string => sha256(canonicalJson(v))

export interface RunRecord {
  runId: string
  taskId: string
  category: string
  repetition: number
  executionMode: 'fixture' | 'live'
  model: string | null
  configHash: string
  taskHash: string
  promptHash: string
  /** hash of the agent output text (the artifact judged) */
  outputHash: string
  /** which judge actually graded this run (null when not judged) */
  judgedBy?: 'llm' | 'heuristic' | null
  /** why the LLM judge was skipped for this run (it fell back to the heuristic judge) */
  judgeFallbackReason?: string
  passed: boolean | null
  score: number | null
  verdict: string | null
  /** redacted, truncated agent output and expected answer, so a verdict can be checked by eye */
  outputExcerpt?: string
  expectedExcerpt?: string
  telemetry: RunTelemetry
  /** set when the run threw; passed/score are then null */
  failure: string | null
}

export interface MetricAggregate {
  measuredRuns: number
  totalRuns: number
  sum: Metric
  mean: Metric
}

export function aggregateMetric(
  runs: readonly RunRecord[],
  pick: (t: RunTelemetry) => Metric,
): MetricAggregate {
  const vals: number[] = []
  let firstReason = 'no runs'
  for (const r of runs) {
    const m = pick(r.telemetry)
    if (m.status === 'measured') vals.push(m.value)
    else firstReason = m.reason
  }
  if (vals.length === 0) {
    const u = unavailable<number>(firstReason)
    return { measuredRuns: 0, totalRuns: runs.length, sum: u, mean: u }
  }
  const sum = vals.reduce((a, b) => a + b, 0)
  return {
    measuredRuns: vals.length,
    totalRuns: runs.length,
    sum: measured(sum),
    mean: measured(sum / vals.length),
  }
}

/**
 * Cost per successful task = total cost / successful runs, only when cost was measured on
 * EVERY run. Partial coverage would understate spend, so it is reported unavailable.
 */
export function costPerSuccess(
  runs: readonly RunRecord[],
  pick: (t: RunTelemetry) => Metric,
): Metric {
  const agg = aggregateMetric(runs, pick)
  const successes = runs.filter((r) => r.passed === true).length
  if (agg.measuredRuns !== agg.totalRuns || agg.sum.status !== 'measured')
    return unavailable(`cost measured on ${agg.measuredRuns} of ${agg.totalRuns} runs`)
  if (successes === 0) return unavailable('no successful runs')
  return measured(agg.sum.value / successes)
}

export interface TaskConsistency {
  taskId: string
  runs: number
  passes: number
  scores: number[]
  scoreSpread: number
}

export function consistencyByTask(runs: readonly RunRecord[]): TaskConsistency[] {
  const by = new Map<string, RunRecord[]>()
  for (const r of runs) by.set(r.taskId, [...(by.get(r.taskId) ?? []), r])
  return [...by.entries()].map(([taskId, rs]) => {
    const scores = rs.map((r) => r.score).filter((s): s is number => typeof s === 'number')
    return {
      taskId,
      runs: rs.length,
      passes: rs.filter((r) => r.passed === true).length,
      scores,
      scoreSpread: scores.length ? Math.max(...scores) - Math.min(...scores) : 0,
    }
  })
}
