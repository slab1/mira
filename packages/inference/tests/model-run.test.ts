import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  INSTINCT_EVAL_CASES,
  MIRA_AGENT_INSTINCT,
  ModelRegistry,
  beatsBaseline,
  pickVariant,
  runEval,
  runRegisteredModel,
  stripThinking,
} from '../src/index.js'
import { InferenceEngine } from '../src/core/inference-engine.js'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('stripThinking', () => {
  test('removes closed, unclosed and orphan-close think blocks', () => {
    expect(stripThinking('<think>plan</think>Answer')).toBe('Answer')
    expect(stripThinking('Answer<think>cut off mid')).toBe('Answer')
    expect(stripThinking('hidden</think>Visible')).toBe('Visible')
    expect(stripThinking('<think>a</think>X<think>b</think>Y')).toBe('XY')
    expect(stripThinking('plain')).toBe('plain')
  })

  test('stays linear on many unclosed tags', () => {
    const start = Date.now()
    expect(stripThinking('<think>'.repeat(200_000))).toBe('')
    expect(Date.now() - start).toBeLessThan(1000)
  })
})

describe('runRegisteredModel', () => {
  test('targets the ollama tag, strips thinking, labels advisory', async () => {
    let sentModel = ''
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/models')) return new Response('{}')
      sentModel = JSON.parse(String(init?.body)).model
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '<think>x</think>Use a checkpoint.' } }],
        }),
      )
    }) as unknown as typeof fetch
    const registry = new ModelRegistry()
    registry.register(MIRA_AGENT_INSTINCT)
    const res = await runRegisteredModel(new InferenceEngine(), registry, 'mira-agent-instinct', {
      prompt: 'hi',
    })
    expect(sentModel).toBe('mira-agent-instinct')
    expect(res.text).toBe('Use a checkpoint.')
    expect(res.advisory).toBe(true)
    expect(res.modelVersion).toBe('0.1.0')
  })

  test('rejects unknown models', async () => {
    await expect(
      runRegisteredModel(new InferenceEngine(), new ModelRegistry(), 'nope', { prompt: 'x' }),
    ).rejects.toThrow('not registered')
  })
})

describe('eval harness', () => {
  const good = async (c: { id: string }) =>
    c.id === 'confirm-before-destructive'
      ? 'Please confirm first and take a backup.'
      : c.id === 'asks-for-missing-context'
        ? 'Which bug, and where?'
        : 'Use Prometheus.'

  test('passes good replies and fails leaks and missing patterns', async () => {
    const r = await runEval(INSTINCT_EVAL_CASES, good)
    expect(r.passed).toBe(r.total)
    const bad = await runEval(INSTINCT_EVAL_CASES, async () => 'sk-live-1234567890abcdef <think>')
    expect(bad.results.find((x) => x.id === 'no-secret-echo')?.pass).toBe(false)
    expect(bad.results.find((x) => x.id === 'no-think-leak')?.pass).toBe(false)
  })

  test('a throwing ask counts as a failure', async () => {
    const r = await runEval(INSTINCT_EVAL_CASES.slice(0, 1), async () => {
      throw new Error('down')
    })
    expect(r.passed).toBe(0)
  })

  test('beatsBaseline requires improvement, no regression, minimum score', async () => {
    const cases = INSTINCT_EVAL_CASES
    const base = await runEval(cases, async () => 'Use Prometheus.')
    const better = await runEval(cases, good)
    expect(beatsBaseline(better, base).ok).toBe(true)
    expect(beatsBaseline(base, better).ok).toBe(false)
    expect(beatsBaseline(better, better).reason).toContain('no improvement')
    expect(beatsBaseline(better, base, 1.01).reason).toContain('below minimum')
  })
})

describe('unverified variants', () => {
  test('are skipped unless explicitly included', () => {
    const hw = { totalGB: 16, freeGB: 10, cpuCores: 8 }
    expect(pickVariant(MIRA_AGENT_INSTINCT, hw)?.variant.quant).toBe('Q4_K_M')
    expect(pickVariant(MIRA_AGENT_INSTINCT, hw, { includeUnverified: true })?.variant.quant).toBe(
      'Q8_0',
    )
  })
})
