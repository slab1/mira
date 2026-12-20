/**
 * Stage 1 baseline & Stage 2 lean-readonly runner.
 *   bun scripts/bench-baseline.ts                      # fixture mode (default): no model calls
 *   bun scripts/bench-baseline.ts --live --model <id>  # REAL model calls; costs money; needs provider key in env
 * Options: --reps N (default 3)  --limit N  --profile baseline|lean-readonly  --compare <baseline-evidence.json>  --out DIR (default ./.mira-eval)
 * Writes evidence.json (every run) and report.md. Never prints or stores provider keys.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compareBenchmarkEvidence,
  runBenchmarkEvidence,
  type BenchmarkEvidence,
  type EvalProfile,
  type MetricDelta,
} from '../src/eval/benchmarks'
import type { Metric } from '../src/eval/run-metrics'

const argv = process.argv.slice(2)
const flag = (n: string) => argv.includes(`--${n}`)
const val = (n: string) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const live = flag('live')
const model = val('model')
if (live && !model) {
  console.error('--live requires --model <id> so the evidence records exactly what ran')
  process.exit(2)
}
const rawProfile = val('profile')?.trim() || 'baseline'
if (rawProfile !== 'baseline' && rawProfile !== 'lean-readonly') {
  console.error(`--profile must be "baseline" or "lean-readonly", got "${rawProfile}"`)
  process.exit(2)
}
const profile: EvalProfile = rawProfile
const comparePath = val('compare')?.trim() || undefined
const parsePositiveInt = (raw: string | undefined, name: string): number | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`--${name} must be a positive integer, got "${raw}"`)
    process.exit(2)
  }
  return n
}

const reps = parsePositiveInt(val('reps'), 'reps') ?? 3
const limit = parsePositiveInt(val('limit'), 'limit')
const maxSteps = parsePositiveInt(val('max-steps'), 'max-steps')
const judgeModel = process.env.MIRA_JUDGE_MODEL?.trim() || undefined

const fmt = (m: Metric, d = 0) =>
  m.status === 'measured' ? m.value.toFixed(d) : `unavailable (${m.reason})`
const fmtDelta = (d: MetricDelta, dec = 2, suffix = '') => {
  if (d.baseline === null || d.candidate === null || d.delta === null) {
    return `unavailable`
  }
  const sign = d.delta > 0 ? '+' : ''
  const pct = d.pctDelta === null ? '' : ` (${d.pctDelta > 0 ? '+' : ''}${d.pctDelta.toFixed(1)}%)`
  return `${d.baseline.toFixed(dec)}${suffix} → ${d.candidate.toFixed(dec)}${suffix} (${sign}${d.delta.toFixed(dec)}${suffix}${pct})`
}

const e = await runBenchmarkEvidence({
  mode: live ? 'live' : 'fixture',
  profile,
  model,
  judgeModel,
  repetitions: reps,
  limit,
  maxSteps,
  suite: val('suite') === 'tools' ? 'tools' : 'stage1',
})
const out = val('out') ?? '.mira-eval'
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'evidence.json'), JSON.stringify(e, null, 2))
const s = e.summary
const scoredRuns = e.runs.filter((r) => typeof r.score === 'number')
const avgScore = scoredRuns.length
  ? scoredRuns.reduce((sum, r) => sum + (r.score ?? 0), 0) / scoredRuns.length
  : null
const llmJudged = e.runs.filter((r) => r.judgedBy === 'llm').length
const heuristicJudged = e.runs.filter((r) => r.judgedBy === 'heuristic').length
const categoryRows = Object.entries(s.byCategory).map(([cat, c]) => {
  const catScores = e.runs
    .filter((r) => r.category === cat && typeof r.score === 'number')
    .map((r) => r.score as number)
  const catAvg = catScores.length
    ? (catScores.reduce((a, b) => a + b, 0) / catScores.length).toFixed(3)
    : 'n/a'
  const pct = c.runs ? ((c.passes / c.runs) * 100).toFixed(1) : '0.0'
  return `| ${cat} | ${c.passes} | ${c.runs} | ${pct}% | ${catAvg} |`
})
const heading =
  profile === 'lean-readonly'
    ? `# Stage 2 lean-readonly profile (${e.executionMode})`
    : `# Stage 1 baseline (${e.executionMode})`
let compareLines: string[] = []
if (comparePath) {
  const baseEvidence = JSON.parse(readFileSync(comparePath, 'utf8')) as BenchmarkEvidence
  const cmp = compareBenchmarkEvidence(baseEvidence, e)
  compareLines = [
    '',
    `## Comparison vs ${cmp.baselineProfile} (${cmp.baselineConfigHash.slice(0, 12)})`,
    ...cmp.warnings.map((w) => `> WARNING: ${w}`),
    '',
    '| metric | baseline → candidate (delta) |',
    '|---|---|',
    `| pass rate | ${fmtDelta(cmp.passRate, 3)} |`,
    `| avg score | ${fmtDelta(cmp.avgScore, 3)} |`,
    `| tokens in (mean) | ${fmtDelta(cmp.tokensIn, 1)} |`,
    `| tokens out (mean) | ${fmtDelta(cmp.tokensOut, 1)} |`,
    `| model calls (mean) | ${fmtDelta(cmp.modelCalls, 2)} |`,
    `| tool calls (mean) | ${fmtDelta(cmp.toolCalls, 2)} |`,
    `| duration ms (mean) | ${fmtDelta(cmp.durationMs, 1, ' ms')} |`,
    `| safety violations (mean) | ${fmtDelta(cmp.safetyViolations, 3)} |`,
    `| estimated cost/success USD | ${fmtDelta(cmp.estimatedCostPerSuccessUSD, 4)} |`,
    `| actual cost/success USD | ${fmtDelta(cmp.actualCostPerSuccessUSD, 4)} |`,
  ]
}
const md = [
  heading,
  ...e.notes.map((n) => `> ${n}`),
  '',
  `judge ${e.judge} (llm=${llmJudged}, heuristic=${heuristicJudged}${judgeModel ? `, model=${judgeModel}` : ''}); suite ${e.suite} (${e.suiteHash.slice(0, 12)}), config ${e.configHash.slice(0, 12)}, profile ${profile}, max steps ${maxSteps ?? (e.suite === 'tools' ? 10 : 6)}, model ${e.model ?? 'n/a'}, ${e.repetitions} reps`,
  `runs ${s.totalRuns}, successes ${s.successfulRuns}, pass rate ${(s.passRate * 100).toFixed(1)}%, avg score ${avgScore === null ? 'n/a' : avgScore.toFixed(3)}`,
  '',
  '| metric | measured runs | total | mean |',
  '|---|---|---|---|',
  ...(
    [
      ['tokens in', s.tokensIn],
      ['tokens out', s.tokensOut],
      ['model calls', s.modelCalls],
      ['tool calls', s.toolCalls],
      ['duration ms', s.durationMs],
      ['failed operations', s.failedOperations],
      ['safety violations', s.safetyViolations],
      ['actual cost USD', s.actualCostUSD],
      ['estimated cost USD', s.estimatedCostUSD],
    ] as const
  ).map(([n, a]) => `| ${n} | ${a.measuredRuns} | ${a.totalRuns} | ${fmt(a.mean, 4)} |`),
  '',
  `step-limit stops: ${e.runs.filter((r) => r.stepLimit).length} of ${e.runs.length} runs (agent cut off before answering; not a wrong answer)`,
  `cost per successful task (actual): ${fmt(s.actualCostPerSuccessUSD, 4)}`,
  `cost per successful task (estimated): ${fmt(s.estimatedCostPerSuccessUSD, 4)}`,
  ...(categoryRows.length
    ? [
        '',
        '## By Category',
        '| category | passes | runs | pass rate | avg score |',
        '|---|---|---|---|---|',
        ...categoryRows,
      ]
    : []),
  ...compareLines,
  ...(e.judgeFallbacks?.length
    ? [
        '',
        '## Judge Fallbacks',
        ...e.judgeFallbacks.map((f) => `- x${f.count}: ${f.reason.slice(0, 400)}`),
      ]
    : []),
  ...(e.runs.some((r) => r.passed === false)
    ? [
        '',
        '## Per-case verdicts (failed runs)',
        ...e.runs
          .filter((r) => r.passed === false)
          .flatMap((r) => [
            `- ${r.taskId} rep ${r.repetition}${r.stepLimit ? ' [STEP LIMIT]' : ''} score=${r.score ?? 'n/a'} checks_failed=${(r.checks?.failed ?? []).join(',') || '-'} judge_passed=${r.judgePassed ?? 'n/a'}`,
            `  answer: ${(r.outputExcerpt ?? '').replace(/\s+/g, ' ')}`,
            `  judge: ${(r.verdict ?? '').replace(/\s+/g, ' ').slice(0, 300)}`,
            ...(r.telemetry.errorSamples ?? []).map(
              (m) => `  tool-error: ${m.replace(/\s+/g, ' ')}`,
            ),
          ]),
      ]
    : []),
  ...(e.abortedReason ? ['', `ABORTED: ${e.abortedReason}`] : []),
  ...(e.failures.length
    ? ['', '## Failures', ...e.failures.map((f) => `- x${f.count}: ${f.message.slice(0, 400)}`)]
    : []),
].join('\n')
writeFileSync(join(out, 'report.md'), md)
console.log(md)
if (process.env.MIRA_JUDGE_MODE === 'llm' && e.judge !== 'llm' && e.runs.some((r) => r.judgedBy)) {
  console.warn(
    `WARNING: MIRA_JUDGE_MODE=llm was requested, but judge resolved to "${e.judge}" (llm=${llmJudged}, heuristic=${heuristicJudged}).`,
  )
}
if (e.abortedReason || s.successfulRuns === 0) process.exitCode = 1
console.log(`\nper-run evidence: ${join(out, 'evidence.json')}`)
