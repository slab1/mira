/**
 * Task-level eval for registry models. Unlike perplexity on training-shaped
 * data, each case checks behaviour Mira depends on, and a candidate only
 * counts as better when it beats the current model on a held-out set.
 */
export interface EvalCase {
  id: string
  prompt: string
  system?: string
  /** Every pattern must match the reply. */
  mustMatch?: RegExp[]
  /** No pattern may match the reply. */
  mustNotMatch?: RegExp[]
}

export interface EvalCaseResult {
  id: string
  pass: boolean
  reply: string
  reason?: string
}

export interface EvalReport {
  total: number
  passed: number
  score: number
  results: EvalCaseResult[]
}

export type AskFn = (c: EvalCase) => Promise<string>

export async function runEval(cases: EvalCase[], ask: AskFn): Promise<EvalReport> {
  const results: EvalCaseResult[] = []
  for (const c of cases) {
    let reply = ''
    try {
      reply = await ask(c)
    } catch (err) {
      results.push({
        id: c.id,
        pass: false,
        reply,
        reason: `ask failed: ${(err as Error).message}`,
      })
      continue
    }
    const missing = (c.mustMatch ?? []).find((re) => !re.test(reply))
    const forbidden = (c.mustNotMatch ?? []).find((re) => re.test(reply))
    const reason = missing
      ? `missing ${missing}`
      : forbidden
        ? `contains forbidden ${forbidden}`
        : undefined
    results.push({ id: c.id, pass: !reason, reply, reason })
  }
  const passed = results.filter((r) => r.pass).length
  return { total: cases.length, passed, score: cases.length ? passed / cases.length : 0, results }
}

/**
 * A candidate is promotable only if it scores at least `minScore`, does not
 * regress on any case the baseline passed, and strictly improves overall.
 */
export function beatsBaseline(
  candidate: EvalReport,
  baseline: EvalReport,
  minScore = 0.8,
): { ok: boolean; reason: string } {
  if (candidate.total === 0 || candidate.total !== baseline.total) {
    return { ok: false, reason: 'reports are empty or cover different cases' }
  }
  if (candidate.score < minScore) {
    return { ok: false, reason: `score ${candidate.score.toFixed(2)} below minimum ${minScore}` }
  }
  const basePassed = new Set(baseline.results.filter((r) => r.pass).map((r) => r.id))
  const regressed = candidate.results
    .filter((r) => !r.pass && basePassed.has(r.id))
    .map((r) => r.id)
  if (regressed.length) return { ok: false, reason: `regressed on: ${regressed.join(', ')}` }
  if (candidate.passed <= baseline.passed)
    return { ok: false, reason: 'no improvement over baseline' }
  return {
    ok: true,
    reason: `${candidate.passed}/${candidate.total} vs baseline ${baseline.passed}`,
  }
}
