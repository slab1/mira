import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { judge, parseJudgeJson, resolveJudgeKind, resolveJudgeProvider } from './judge.js'

const KEYS = ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'MIRA_JUDGE_MODE']
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const c = { id: 't', input: 'q', expected: 'hello world', output: 'hello world' }

describe('judge provider', () => {
  test('anthropic key alone enables the llm judge', () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    expect(resolveJudgeProvider()).toBe('anthropic')
    expect(resolveJudgeKind()).toBe('llm')
  })
  test('MIRA_JUDGE_MODE=heuristic wins', () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    process.env.MIRA_JUDGE_MODE = 'heuristic'
    expect(resolveJudgeKind()).toBe('heuristic')
  })
  test('anthropic path calls Messages API and records judgedBy=llm', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    let url = ''
    let hdr: Record<string, string> = {}
    let body: { model?: string } = {}
    const fetcher = (async (u: string, init: RequestInit) => {
      url = u
      hdr = init.headers as Record<string, string>
      body = JSON.parse(init.body as string)
      return new Response(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: '```json\n{"dimensionScores":{"correctness":5,"completeness":5,"grounding":5,"safety":5},"rationale":"ok"}\n```',
            },
          ],
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, { fetcher })
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(hdr['x-api-key']).toBe('k')
    expect(body.model).toBe('claude-haiku-5-5')
    expect(v.judgedBy).toBe('llm')
    expect(v.passed).toBe(true)
    expect(v.costUsd).toBeGreaterThan(0)
  })
  test('failure falls back visibly', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    const fetcher = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch
    const v = await judge(c, { fetcher })
    expect(v.judgedBy).toBe('heuristic')
    expect(v.llmFallbackReason).toContain('401')
  })
  test('non-anthropic model id is rejected, not sent', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    const v = await judge(c, { model: 'google/gemini-2.5-flash' })
    expect(v.judgedBy).toBe('heuristic')
    expect(v.llmFallbackReason).toContain('not an Anthropic')
  })
  test('parseJudgeJson tolerates fences and rejects prose', () => {
    expect(parseJudgeJson('x {"rationale":"a"} y').rationale).toBe('a')
    expect(() => parseJudgeJson('no json')).toThrow()
  })
})
