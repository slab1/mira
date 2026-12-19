/**
 * Stage 1 baseline runner.
 *   bun scripts/bench-baseline.ts                      # fixture mode (default): no model calls
 *   bun scripts/bench-baseline.ts --live --model <id>  # REAL model calls; costs money; needs provider key in env
 * Options: --reps N (default 3)  --limit N  --out DIR (default ./.mira-eval)
 * Writes evidence.json (every run) and report.md. Never prints or stores provider keys.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runBenchmarkEvidence } from '../src/eval/benchmarks'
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
const fmt = (m: Metric, d = 0) =>
  m.status === 'measured' ? m.value.toFixed(d) : `unavailable (${m.reason})`

const e = await runBenchmarkEvidence({
  mode: live ? 'live' : 'fixture',
  model,
  repetitions: val('reps') ? Number(val('reps')) : 3,
  limit: val('limit') ? Number(val('limit')) : undefined,
})
const out = val('out') ?? '.mira-eval'
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'evidence.json'), JSON.stringify(e, null, 2))
const s = e.summary
const md = [
  `# Stage 1 baseline (${e.executionMode})`,
  ...e.notes.map((n) => `> ${n}`),
  '',
  `judge ${e.judge}; suite ${e.suite} (${e.suiteHash.slice(0, 12)}), config ${e.configHash.slice(0, 12)}, model ${e.model ?? 'n/a'}, ${e.repetitions} reps`,
  `runs ${s.totalRuns}, successes ${s.successfulRuns}, pass rate ${(s.passRate * 100).toFixed(1)}%`,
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
  `cost per successful task (actual): ${fmt(s.actualCostPerSuccessUSD, 4)}`,
  `cost per successful task (estimated): ${fmt(s.estimatedCostPerSuccessUSD, 4)}`,
  '',
  '## Per-case verdicts',
  ...e.runs.flatMap((r) => {
    const one = (t: string | null | undefined, n: number) =>
      (t ?? '').replace(/\s+/g, ' ').slice(0, n)
    const tool = r.telemetry.toolCalls.status === 'measured' ? r.telemetry.toolCalls.value : '?'
    const errs = r.telemetry.errorSamples ?? []
    return [
      `- ${r.taskId} [${r.category}] ${r.passed === null ? 'ERROR' : r.passed ? 'PASS' : 'FAIL'} score=${r.score ?? '-'} judge=${r.judgedBy ?? '-'} tools=${tool}`,
      `    expected: ${one(r.expectedExcerpt, 200)}`,
      `    output:   ${one(r.outputExcerpt, 300)}`,
      `    judge:    ${one(r.verdict, 300)}`,
      ...(r.judgeFallbackReason ? [`    judge-fallback: ${one(r.judgeFallbackReason, 300)}`] : []),
      ...errs.map((x) => `    tool-error: ${one(x, 200)}`),
    ]
  }),
  ...(e.abortedReason ? ['', `ABORTED: ${e.abortedReason}`] : []),
  ...(e.failures.length
    ? ['', '## Failures', ...e.failures.map((f) => `- x${f.count}: ${f.message.slice(0, 400)}`)]
    : []),
].join('\n')
writeFileSync(join(out, 'report.md'), md)
console.log(md)
if (e.abortedReason || s.successfulRuns === 0) process.exitCode = 1
console.log(`\nper-run evidence: ${join(out, 'evidence.json')}`)
