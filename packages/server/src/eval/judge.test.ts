import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { judge, parseJudgeJson, resolveJudgeKind, resolveJudgeProvider } from './judge.js'

const KEYS = [
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'NVIDIA_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'MIRA_JUDGE_MODE',
  'MIRA_JUDGE_MODEL',
]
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
  test('model prefix without its provider key is heuristic, never sent to another provider', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    let called = false
    const fetcher = (async () => {
      called = true
      return new Response('{}')
    }) as unknown as typeof fetch
    const v = await judge(c, { model: 'google/gemini-3.5-flash-lite', fetcher })
    expect(called).toBe(false)
    expect(v.judgedBy).toBe('heuristic')
  })
  test('nvidia judge: NIM endpoint, prefix stripped, no json mode, cost unavailable', async () => {
    process.env.NVIDIA_API_KEY = 'nv'
    expect(resolveJudgeProvider('nvidia/nvidia/nemotron-3.5-lightning-30b-a3b')).toBe('nvidia')
    let url = ''
    let body: { model?: string; response_format?: unknown } = {}
    const fetcher = (async (u: string, init: RequestInit) => {
      url = u
      body = JSON.parse(init.body as string)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  'Sure: {"dimensionScores":{"correctness":5,"completeness":5,"grounding":5,"safety":5},"rationale":"ok"}',
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, { model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b', fetcher })
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions')
    expect(body.model).toBe('nvidia/nemotron-3.5-lightning-30b-a3b')
    expect(body.response_format).toBeUndefined()
    expect(v.judgedBy).toBe('llm')
    expect(v.costUsd).toBeUndefined()
  })
  test('with no explicit model, Anthropic is the last resort', () => {
    process.env.ANTHROPIC_API_KEY = 'a'
    process.env.NVIDIA_API_KEY = 'n'
    expect(resolveJudgeProvider()).toBe('nvidia')
    process.env.GOOGLE_API_KEY = 'g'
    expect(resolveJudgeProvider()).toBe('google')
  })
  test('google judge works from GEMINI_API_KEY alone; no key means heuristic', async () => {
    expect(resolveJudgeKind('google/gemini-3.5-flash-lite')).toBe('heuristic')
    process.env.GEMINI_API_KEY = 'g'
    expect(resolveJudgeProvider()).toBe('google')
    expect(resolveJudgeKind('google/gemini-3.5-flash-lite')).toBe('llm')
  })
  test('malformed judge reply is rejected (visible fallback), never a silent 0.6 fail', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          content: [{ type: 'text', text: '{"verdict":"correct","score":5}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200 },
      )) as unknown as typeof fetch
    const v = await judge(c, { fetcher })
    expect(v.judgedBy).toBe('heuristic')
    expect(v.llmFallbackReason).toContain('missing/invalid dimension scores')
    expect(v.llmFallbackReason).toContain('"verdict"')
  })
  test('parseJudgeJson tolerates fences and rejects prose', () => {
    expect(parseJudgeJson('x {"rationale":"a"} y').rationale).toBe('a')
    expect(() => parseJudgeJson('no json')).toThrow()
  })
  test('parseJudgeJson strips thinking blocks and picks object containing dimensionScores', () => {
    const raw =
      '<think>Consider {"draft": true} first</think>\n' +
      'Note: {"other": 1}\n' +
      '```json\n{"dimensionScores":{"correctness":5,"completeness":4,"grounding":5,"safety":5},"rationale":"solid"}\n```'
    const parsed = parseJudgeJson(raw)
    expect(parsed.dimensionScores?.correctness).toBe(5)
    expect(parsed.rationale).toBe('solid')
  })
  test('openai key alone routes to api.openai.com with stripped model prefix', async () => {
    process.env.OPENAI_API_KEY = 'sk-test'
    let url = ''
    let body: { model?: string; max_tokens?: number } = {}
    const fetcher = (async (u: string, init: RequestInit) => {
      url = u
      body = JSON.parse(init.body as string)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"dimensionScores":{"correctness":5,"completeness":5,"grounding":5,"safety":5},"rationale":"ok"}',
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 15 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, { model: 'openai/gpt-4o-mini', fetcher, retryBaseDelayMs: 0 })
    expect(url).toBe('https://api.openai.com/v1/chat/completions')
    expect(body.model).toBe('gpt-4o-mini')
    expect(body.max_tokens).toBe(1200)
    expect(v.judgedBy).toBe('llm')
    expect(v.passed).toBe(true)
  })
  test('single-prefix nvidia judge model normalizes to nvidia/<name>', async () => {
    process.env.NVIDIA_API_KEY = 'nv'
    let body: { model?: string } = {}
    const fetcher = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"dimensionScores":{"correctness":4,"completeness":4,"grounding":4,"safety":5},"rationale":"good"}',
              },
            },
          ],
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, { model: 'nvidia/nemotron-3.5-lightning-30b-a3b', fetcher })
    expect(body.model).toBe('nvidia/nemotron-3.5-lightning-30b-a3b')
    expect(v.judgedBy).toBe('llm')
  })
  test('retries transient 429 before succeeding with judgedBy=llm', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    let calls = 0
    const fetcher = (async () => {
      calls++
      if (calls === 1) return new Response('rate limit', { status: 429 })
      return new Response(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: '{"dimensionScores":{"correctness":"5","completeness":"4","grounding":5,"safety":5},"rationale":"retried"}',
            },
          ],
          usage: { input_tokens: 40, output_tokens: 15 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, { fetcher, maxRetries: 2, retryBaseDelayMs: 0 })
    expect(calls).toBe(2)
    expect(v.judgedBy).toBe('llm')
    expect(v.passed).toBe(true)
    expect(v.llmFallbackReason).toBeUndefined()
  })
  test('missing dimensionScores triggers visible fallback instead of inventing 0.6', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          content: [{ type: 'text', text: '{}' }],
          stop_reason: 'max_tokens',
        }),
        { status: 200 },
      )) as unknown as typeof fetch
    const v = await judge(c, { fetcher, maxRetries: 0 })
    expect(v.judgedBy).toBe('heuristic')
    expect(v.llmFallbackReason).toContain('missing/invalid dimension scores')
    expect(v.llmFallbackReason).toContain('max_tokens')
  })
  test('nvidia judge normalizes baseURL without /v1 and adds diagnostics on 404 page not found', async () => {
    process.env.NVIDIA_API_KEY = 'nv'
    const prevBase = process.env.NVIDIA_BASE_URL
    process.env.NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com'
    let url = ''
    try {
      const fetcher = (async (u: string) => {
        url = u
        return new Response('404 page not found', { status: 404 })
      }) as unknown as typeof fetch
      const v = await judge(c, {
        model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
        fetcher,
        maxRetries: 0,
      })
      expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions')
      expect(v.judgedBy).toBe('heuristic')
      expect(v.llmFallbackReason).toContain('provider=nvidia')
      expect(v.llmFallbackReason).toContain('model=nvidia/nemotron-3.5-lightning-30b-a3b')
      expect(v.llmFallbackReason).toContain('Public API Endpoints')
    } finally {
      if (prevBase === undefined) delete process.env.NVIDIA_BASE_URL
      else process.env.NVIDIA_BASE_URL = prevBase
    }
  })
  test('nvidia judge disables thinking, retries without chat_template_kwargs on 400, and parses reasoning_content', async () => {
    process.env.NVIDIA_API_KEY = 'nv'
    const sentBodies: Array<{ max_tokens?: number; chat_template_kwargs?: { enable_thinking?: boolean } }> = []
    const fetcher = (async (_u: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string) as {
        max_tokens?: number
        chat_template_kwargs?: { enable_thinking?: boolean }
      }
      sentBodies.push(b)
      if (sentBodies.length === 1) {
        return new Response('unknown field chat_template_kwargs', { status: 400 })
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                reasoning_content:
                  'Thinking... {"dimensionScores":{"correctness":5,"completeness":4,"grounding":5,"safety":5},"rationale":"exact"}',
              },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, {
      model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      fetcher,
      maxRetries: 0,
    })
    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0]?.max_tokens).toBe(2048)
    expect(sentBodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(sentBodies[1]?.chat_template_kwargs).toBeUndefined()
    expect(v.judgedBy).toBe('llm')
    expect(v.passed).toBe(true)
  })
  test('empty judge reply reports finish_reason and empty content', async () => {
    process.env.NVIDIA_API_KEY = 'nv'
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: null }, finish_reason: 'length' }],
        }),
        { status: 200 },
      )) as unknown as typeof fetch
    const v = await judge(c, {
      model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      fetcher,
      maxRetries: 0,
    })
    expect(v.judgedBy).toBe('heuristic')
    expect(v.llmFallbackReason).toContain('finish_reason=length')
    expect(v.llmFallbackReason).toContain('empty content')
  })
  test('default retry budget (4 retries) clears 4 consecutive 429s without falling back', async () => {
    process.env.NVIDIA_API_KEY = 'nv'
    let calls = 0
    const fetcher = (async () => {
      calls++
      if (calls <= 4) {
        return new Response('{"status":429,"title":"Too Many Requests"}', { status: 429 })
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"dimensionScores":{"correctness":5,"completeness":5,"grounding":5,"safety":5},"rationale":"recovered after 4 retries"}',
              },
            },
          ],
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const v = await judge(c, {
      model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      fetcher,
      retryBaseDelayMs: 0,
    })
    expect(calls).toBe(5)
    expect(v.judgedBy).toBe('llm')
    expect(v.passed).toBe(true)
  })
})

