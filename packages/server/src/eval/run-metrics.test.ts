import { describe, expect, test } from 'bun:test'
import {
  aggregateMetric,
  costPerSuccess,
  fixtureTelemetry,
  hashOf,
  measured,
  telemetryFromSse,
  unavailable,
  type RunRecord,
} from './run-metrics.js'
import { loadStage1Suite, runBenchmarkEvidence } from './benchmarks.js'

const ev = (event: string, d: unknown) => ({ event, data: JSON.stringify(d) })

describe('telemetryFromSse', () => {
  test('counts steps, tools, failures, safety denials; tokens from provider usage', () => {
    const t = telemetryFromSse(
      [
        ev('tool_call', { name: 'read' }),
        ev('tool_result', { name: 'read', result: 'ok' }),
        ev('tool_result', { name: 'bash', error: 'Permission denied for bash: x' }),
        ev('tool_result', { name: 'grep', error: 'boom' }),
        ev('step_finish', { usage: { promptTokens: 100, completionTokens: 20 } }),
        ev('step_finish', { usage: { inputTokens: 50, outputTokens: 5 } }),
      ],
      1234,
      { cost_usd: 0.01 },
    )
    expect(t.modelCalls).toEqual(measured(2))
    expect(t.toolCalls).toEqual(measured(1))
    expect(t.tokensIn).toEqual(measured(150))
    expect(t.tokensOut).toEqual(measured(25))
    expect(t.failedOperations).toEqual(measured(2))
    expect(t.safetyViolations).toEqual(measured(1))
    expect(t.estimatedCostUSD).toEqual(measured(0.01))
    expect(t.actualCostUSD.status).toBe('unavailable')
  })

  test('Mira-estimated usage is measured but labelled', () => {
    const t = telemetryFromSse(
      [ev('step_finish', { usage: { inputTokens: 400, outputTokens: 50, estimated: true } })],
      10,
      { cost_usd: 0.001 },
    )
    expect(t.tokensIn.status).toBe('measured')
    expect(t.tokenSource).toBe('estimated')
    const p = telemetryFromSse(
      [ev('step_finish', { usage: { inputTokens: 1, outputTokens: 1 } })],
      10,
    )
    expect(p.tokenSource).toBe('provider')
  })

  test('$0 cost with token usage (unpriced model) is unavailable, not zero', () => {
    const t = telemetryFromSse(
      [ev('step_finish', { usage: { promptTokens: 100, completionTokens: 20 } })],
      10,
      { cost_usd: 0 },
    )
    expect(t.estimatedCostUSD.status).toBe('unavailable')
  })

  test('missing provider usage is unavailable, never zero', () => {
    const t = telemetryFromSse([ev('step_finish', { reason: 'stop' })], 10)
    expect(t.tokensIn.status).toBe('unavailable')
    expect(t.estimatedCostUSD.status).toBe('unavailable')
    const partial = telemetryFromSse(
      [
        ev('step_finish', { usage: { promptTokens: 1, completionTokens: 1 } }),
        ev('step_finish', {}),
      ],
      10,
    )
    expect(partial.tokensIn.status).toBe('unavailable')
  })
})

const run = (o: Partial<RunRecord>, cost: number | null): RunRecord => ({
  runId: 'r',
  taskId: 't',
  category: 'c',
  repetition: 1,
  executionMode: 'live',
  model: 'm',
  configHash: 'c',
  taskHash: 't',
  promptHash: 'p',
  outputHash: 'o',
  passed: true,
  score: 1,
  verdict: null,
  failure: null,
  telemetry: {
    ...fixtureTelemetry(5),
    estimatedCostUSD: cost === null ? unavailable('x') : measured(cost),
  },
  ...o,
})

describe('aggregation', () => {
  test('unavailable runs are excluded and counted, not zeroed', () => {
    const a = aggregateMetric([run({}, 1), run({}, null)], (t) => t.estimatedCostUSD)
    expect(a).toMatchObject({ measuredRuns: 1, totalRuns: 2, sum: measured(1), mean: measured(1) })
  })
  test('cost per success needs full coverage and at least one success', () => {
    const pick = (t: ReturnType<typeof fixtureTelemetry>) => t.estimatedCostUSD
    expect(costPerSuccess([run({}, 1), run({ passed: false }, 1)], pick)).toEqual(measured(2))
    expect(costPerSuccess([run({}, 1), run({}, null)], pick).status).toBe('unavailable')
    expect(costPerSuccess([run({ passed: false }, 1)], pick).status).toBe('unavailable')
  })
})

describe('Stage 1 suite + evidence runner', () => {
  test('suite is the approved 20-task mix', () => {
    const by: Record<string, number> = {}
    for (const t of loadStage1Suite()) by[t.category] = (by[t.category] ?? 0) + 1
    expect(by).toEqual({
      'repo-navigation': 4,
      'coding-debugging': 4,
      'tool-selection': 3,
      'research-synthesis': 3,
      'error-recovery': 3,
      'safe-file-ops': 3,
    })
  })

  test('fixture default: 3 reps/task, per-run evidence, hashes, unavailable (not zero) metrics', async () => {
    const e = await runBenchmarkEvidence({ limit: 2 })
    expect(e.executionMode).toBe('fixture')
    expect(e.runs).toHaveLength(6)
    expect(new Set(e.runs.map((r) => r.runId)).size).toBe(6)
    for (const r of e.runs) {
      expect(r.taskHash).toMatch(/^[0-9a-f]{64}$/)
      expect(r.promptHash).toMatch(/^[0-9a-f]{64}$/)
      expect(r.outputHash).toMatch(/^[0-9a-f]{64}$/)
      expect(r.telemetry.tokensIn.status).toBe('unavailable')
    }
    expect(e.summary.tokensIn.sum.status).toBe('unavailable')
    expect(e.summary.estimatedCostPerSuccessUSD.status).toBe('unavailable')
    expect(e.notes[0]).toContain('FIXTURE MODE')
    expect(e.suiteHash).toBe((await runBenchmarkEvidence({ limit: 2 })).suiteHash)
  })

  test('evidence records heuristic judge deterministically when forced or keyless', async () => {
    const keys = [
      'OPENROUTER_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'NVIDIA_API_KEY',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'MIRA_JUDGE_MODE',
      'MIRA_JUDGE_MODEL',
    ] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    try {
      for (const k of keys) delete process.env[k]
      process.env.GOOGLE_API_KEY = 'x'.repeat(10)
      process.env.MIRA_JUDGE_MODE = 'heuristic'
      const e = await runBenchmarkEvidence({ limit: 1, repetitions: 1 })
      expect(e.judge).toBe('heuristic')
      expect(e.notes.join(' ')).toContain('JUDGE: heuristic')
      expect(e.runs[0]?.judgedBy).toBe('heuristic')
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })

  test('NVIDIA_API_KEY alone enables live benchmark execution mode', async () => {
    const { resolveBenchmarkExecutionMode } = await import('./benchmarks')
    const keys = [
      'OPENROUTER_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'NVIDIA_API_KEY',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
    ] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    try {
      for (const k of keys) delete process.env[k]
      process.env.NVIDIA_API_KEY = 'nv-test'
      expect(resolveBenchmarkExecutionMode({ mode: 'live' })).toBe('live')
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })

  test('runner failures are preserved as evidence, not dropped', async () => {
    const e = await runBenchmarkEvidence({
      limit: 1,
      repetitions: 1,
      agentRunner: async () => {
        throw new Error('provider 500')
      },
    })
    expect(e.runs[0]).toMatchObject({ passed: null, score: null, failure: 'provider 500' })
  })

  test('hash is key-order independent', () => {
    expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 }))
  })
})

describe('live evidence failure handling', () => {
  test('redacts keys and aborts after consecutive failures', async () => {
    const { runBenchmarkEvidence, redactSecrets } = await import('./benchmarks')
    expect(redactSecrets('bad sk-ant-usr-abcdef123456 and AIzaSyA1234567890abcdefghij')).toBe(
      'bad [REDACTED] and [REDACTED]',
    )
    const e = await runBenchmarkEvidence({
      mode: 'live',
      model: 'x/y',
      repetitions: 1,
      limit: 8,
      maxConsecutiveFailures: 2,
      agentRunner: async () => {
        throw new Error('401 key sk-ant-usr-abcdef123456')
      },
    })
    expect(e.runs.length).toBe(2)
    expect(e.abortedReason).toContain('2 consecutive')
    expect(e.failures[0]!.message).toContain('[REDACTED]')
    expect(e.failures[0]!.count).toBe(2)
  })
})

describe('evidence for human review', () => {
  test('tool error samples are captured, redacted and capped', () => {
    const t = telemetryFromSse(
      [
        ev('tool_result', { error: 'denied: bash is not permitted nvapi-abcdefghijklmnopqrstuv' }),
        ev('tool_result', { error: 'e2' }),
        ev('tool_result', { error: 'e3' }),
        ev('tool_result', { error: 'e4' }),
      ],
      5,
    )
    expect(t.errorSamples?.length).toBe(3)
    expect(t.errorSamples?.[0]).toContain('[REDACTED]')
    expect(t.errorSamples?.[0]).not.toContain('nvapi-')
  })
})
