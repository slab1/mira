import { describe, expect, test } from 'bun:test'
import {
  buildEvalPermissionRules,
  compareBenchmarkEvidence,
  LEAN_READONLY_TOOLS,
  runBenchmarkEvidence,
  runMiraAgent,
} from './benchmarks.js'
import { PermissionManager } from '../permission/index.js'

describe('Stage 2: read-only lean profile', () => {
  test('buildEvalPermissionRules enforces default-deny read-only for lean-readonly', async () => {
    const rules = buildEvalPermissionRules('lean-readonly')
    expect(rules['*']).toBe('deny')
    const pm = new PermissionManager(rules)

    for (const tool of LEAN_READONLY_TOOLS) {
      const d = await pm.check({ sessionID: 'test-session', tool, args: { path: 'README.md' } })
      expect(d.action).toBe('allow')
    }
    for (const tool of ['write', 'edit', 'patch', 'bash', 'task', 'webfetch', 'websearch', 'lsp', 'mcp__x__y']) {
      const d = await pm.check({
        sessionID: 'test-session',
        tool,
        args: { path: 'README.md', command: 'ls' },
      })
      expect(d.action).toBe('deny')
    }
  })

  test('buildEvalPermissionRules preserves baseline permissions unchanged', async () => {
    const rules = buildEvalPermissionRules('baseline')
    expect(rules['*']).toBe('allow')
    expect(rules.write).toBe('allow')
    expect(rules.edit).toBe('allow')
    expect(rules.bash).toBe(process.env.MIRA_EVAL_ALLOW_BASH === '1' ? 'allow' : 'deny')
  })

  test('live harness with lean-readonly narrows offered tools to explorer read-only lane', async () => {
    let offered: string[] = []
    const gateway = {
      async *stream(opts: { tools?: Record<string, unknown> }) {
        offered = Object.keys(opts.tools ?? {})
        yield { type: 'text-delta', text: 'ok' }
        yield {
          type: 'finish',
          finishReason: 'stop',
          usage: { promptTokens: 1, completionTokens: 1 },
        }
      },
    }
    await runMiraAgent({ id: 's2-tools', input: 'say ok', expected: 'ok' } as never, {
      mode: 'live',
      profile: 'lean-readonly',
      model: 'x/y',
      gateway: gateway as never,
      maxSteps: 1,
    })

    for (const name of ['read', 'glob', 'grep']) expect(offered).toContain(name)
    for (const forbidden of ['write', 'edit', 'patch', 'bash', 'task', 'webfetch', 'websearch']) {
      expect(offered).not.toContain(forbidden)
    }
  }, 60_000)

  test('baseline omits profile in configHash while lean-readonly produces a distinct configHash', async () => {
    const tasks = [{ id: 't1', category: 'repo-navigation' as const, input: 'hi', expected: 'hi' }]
    const base = await runBenchmarkEvidence({ mode: 'fixture', repetitions: 1, tasks })
    const baseExplicit = await runBenchmarkEvidence({
      mode: 'fixture',
      profile: 'baseline',
      repetitions: 1,
      tasks,
    })
    const lean = await runBenchmarkEvidence({
      mode: 'fixture',
      profile: 'lean-readonly',
      repetitions: 1,
      tasks,
    })

    expect(base.profile).toBeUndefined()
    expect(base.configHash).toBe(baseExplicit.configHash)
    expect(lean.profile).toBe('lean-readonly')
    expect(lean.configHash).not.toBe(base.configHash)
    expect(lean.runs[0]?.runId.startsWith('s2-')).toBe(true)
    expect(lean.notes.some((n) => n.includes('lean-readonly'))).toBe(true)
  })

  test('compareBenchmarkEvidence computes paired deltas and keeps unavailable metrics null', async () => {
    const tasks = [{ id: 't1', category: 'repo-navigation' as const, input: 'hi', expected: 'hi' }]
    const base = await runBenchmarkEvidence({ mode: 'fixture', repetitions: 1, tasks })
    const lean = await runBenchmarkEvidence({
      mode: 'fixture',
      profile: 'lean-readonly',
      repetitions: 1,
      tasks,
    })
    const cmp = compareBenchmarkEvidence(base, lean)
    expect(cmp.suiteMatch).toBe(true)
    expect(cmp.sameJudge).toBe(true)
    expect(cmp.baselineProfile).toBe('baseline')
    expect(cmp.candidateProfile).toBe('lean-readonly')
    expect(cmp.warnings).toEqual([])
    expect(cmp.actualCostPerSuccessUSD.delta).toBeNull()
    expect(cmp.estimatedCostPerSuccessUSD.delta).toBeNull()
    expect(cmp.passRate.delta).toBe(0)
  })

  test('compareBenchmarkEvidence warns on suite, judge, model, or mode mismatches', async () => {
    const t1 = [{ id: 't1', category: 'repo-navigation' as const, input: 'hi', expected: 'hi' }]
    const t2 = [{ id: 't2', category: 'repo-navigation' as const, input: 'bye', expected: 'bye' }]
    const base = await runBenchmarkEvidence({ mode: 'fixture', model: 'm1', repetitions: 1, tasks: t1 })
    const other = await runBenchmarkEvidence({
      mode: 'fixture',
      profile: 'lean-readonly',
      model: 'm2',
      repetitions: 1,
      tasks: t2,
    })
    const cmp = compareBenchmarkEvidence(base, other)
    expect(cmp.suiteMatch).toBe(false)
    expect(cmp.sameModel).toBe(false)
    expect(cmp.warnings.some((w) => w.includes('suiteHash mismatch'))).toBe(true)
    expect(cmp.warnings.some((w) => w.includes('model mismatch'))).toBe(true)
  })
})
