import { describe, test, expect, afterEach } from 'bun:test'
import { liveOpenAIStream } from './stream.js'
import { ProviderError } from './errors.js'
import type { GatewayChunk, StreamOptions } from './types.js'
import { z } from 'zod'

const BASE = 'https://api.test/v1'

const makeOpts = (over: Partial<StreamOptions> = {}): StreamOptions =>
  ({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hello' }],
    ...over,
  }) as StreamOptions

const event = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

interface Captured {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** Headers as a plain object so assertions don't index the HeadersInit union. */
function headersOf(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!init) return out
  if (Array.isArray(init)) for (const [k, v] of init) out[k] = v
  else if (typeof (init as Headers).forEach === 'function' && init instanceof Headers) {
    ;(init as Headers).forEach((v, k) => {
      out[k] = v
    })
  } else Object.assign(out, init as Record<string, string>)
  return out
}

function stubFetch(sse: string, init: { status?: number; errorText?: string } = {}) {
  const captured: Captured[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, reqInit?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const stubbed =
      url.startsWith('https://api.test') ||
      url.includes('generativelanguage.googleapis.com') ||
      url.includes('integrate.api.nvidia.com')
    if (!stubbed) return orig(input as RequestInfo, reqInit)
    const body = JSON.parse(String(reqInit?.body ?? '{}')) as Record<string, unknown>
    captured.push({ url, headers: headersOf(reqInit?.headers), body })
    const status = init.status ?? 200
    if (status !== 200) {
      return new Response(init.errorText ?? 'upstream error', { status, headers: {} })
    }
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  return {
    captured,
    restore: () => {
      globalThis.fetch = orig
    },
  }
}

/** Collects chunks for assertions. Narrowing helpers keep assertions typed. */
async function drain(iter: AsyncIterable<GatewayChunk>): Promise<GatewayChunk[]> {
  const out: GatewayChunk[] = []
  for await (const c of iter) out.push(c)
  return out
}

const textOf = (chunks: GatewayChunk[]): string =>
  chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => (c as { text: string }).text)
    .join('')

const toolCalls = (
  chunks: GatewayChunk[],
): Array<{ id: string; name: string; args: Record<string, unknown> }> =>
  chunks
    .filter((c) => c.type === 'tool-call')
    .map(
      (c) =>
        (c as unknown as { toolCall: { id: string; name: string; args: Record<string, unknown> } })
          .toolCall,
    )

const finishOf = (chunks: GatewayChunk[]) =>
  chunks.find((c) => c.type === 'finish') as
    { finishReason: string; usage?: { inputTokens: number; outputTokens: number } } | undefined

describe('request shape', () => {
  test('posts with bearer auth and stream flags', async () => {
    const { captured, restore } = stubFetch(
      event({ choices: [{ delta: { content: 'x' } }] }) + 'data: [DONE]\n\n',
    )
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'sk-1',
        modelID: 'test-model',
        opts: makeOpts(),
      }),
    )
    restore()
    expect(captured).toHaveLength(1)
    expect(captured[0].url).toBe(`${BASE}/chat/completions`)
    expect(captured[0].headers.Authorization).toBe('Bearer sk-1')
    expect(captured[0].headers['Content-Type']).toBe('application/json')
    expect(captured[0].body.stream).toBe(true)
  })

  test('forwards maxTokens / temperature when provided', async () => {
    const { captured, restore } = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'm',
        opts: makeOpts({ maxTokens: 256, temperature: 0.2 }),
      }),
    )
    restore()
    expect(captured[0].body.max_tokens).toBe(256)
    expect(captured[0].body.temperature).toBe(0.2)
  })

  test('system message included; claude gets array form', async () => {
    const { captured, restore } = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'claude-sonnet-4',
        opts: makeOpts({ system: 'be terse' }),
      }),
    )
    restore()
    const msgs = captured[0].body.messages as Array<{
      role: string
      content: string | Array<unknown>
    }>
    expect(msgs[0].role).toBe('system')
    expect(Array.isArray(msgs[0].content)).toBe(true)
  })

  test('tools serialized into function shape', async () => {
    const { captured, restore } = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'm',
        opts: makeOpts({
          tools: {
            read_file: { description: 'read a file', parameters: z.object({ path: z.string() }) },
          },
        }),
      }),
    )
    restore()
    const tools = captured[0].body.tools as Array<{ type: string; function: { name: string } }>
    expect(tools[0]!.type).toBe('function')
    expect(tools[0]!.function.name).toBe('read_file')
  })

  test('empty tools object omitted from request body so providers do not reject empty array', async () => {
    const { captured, restore } = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'm',
        opts: makeOpts({ tools: {} }),
      }),
    )
    restore()
    expect(captured[0].body.tools).toBeUndefined()
  })
})

describe('SSE parsing', () => {
  test('text deltas in order', async () => {
    const sse =
      event({ choices: [{ delta: { content: 'Hel' } }] }) +
      event({ choices: [{ delta: { content: 'lo' } }] }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const text = textOf(chunks)
    expect(text).toBe('Hello')
    expect(chunks.some((c) => c.type === 'finish')).toBe(true)
  })

  test('usage attached to finish chunk', async () => {
    const sse =
      event({ choices: [{ delta: { content: 'x' } }] }) +
      event({ usage: { prompt_tokens: 11, completion_tokens: 7 } }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const finish = finishOf(chunks)
    expect(finish?.usage?.inputTokens).toBe(11)
    expect(finish?.usage?.outputTokens).toBe(7)
  })

  test('trailing usage chunk after finish_reason emits usage-report', async () => {
    const sse =
      event({ choices: [{ delta: { content: 'x' } }] }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      event({ choices: [], usage: { prompt_tokens: 21, completion_tokens: 9 } }) +
      'data: [DONE]\n\n'
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    expect(chunks.some((c) => c.type === 'finish')).toBe(true)
    const report = chunks.find((c) => c.type === 'usage-report') as
      { type: 'usage-report'; usage: { inputTokens: number; outputTokens: number } } | undefined
    expect(report?.usage.inputTokens).toBe(21)
    expect(report?.usage.outputTokens).toBe(9)
  })

  test('malformed JSON event survived by next event', async () => {
    const sse =
      'data: {not json\n\n' +
      event({ choices: [{ delta: { content: 'survived' } }] }) +
      'data: [DONE]\n\n'
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const text = textOf(chunks)
    expect(text).toBe('survived')
  })

  test('events after [DONE] ignored', async () => {
    const sse =
      event({ choices: [{ delta: { content: 'before' } }] }) +
      'data: [DONE]\n\n' +
      event({ choices: [{ delta: { content: 'after' } }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const text = textOf(chunks)
    expect(text).toBe('before')
  })

  test('promotes reasoning_content to text when content is empty', async () => {
    const sse =
      event({ choices: [{ delta: { reasoning_content: 'Thought process here' } }] }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const reasoningChunk = chunks.find((c) => c.type === 'reasoning-delta')
    expect(reasoningChunk).toBeDefined()
    expect((reasoningChunk as { text?: string }).text).toBe('Thought process here')
    const text = textOf(chunks)
    expect(text).toBe('Thought process here')
    const promoted = chunks.find((c) => c.type === 'text-delta') as
      | { promotedFromReasoning?: boolean }
      | undefined
    expect(promoted?.promotedFromReasoning).toBe(true)
    expect(chunks.some((c) => c.type === 'finish')).toBe(true)
  })

  test('guarantees finish chunk is emitted when stream ends on [DONE] without finish_reason', async () => {
    const sse = event({ choices: [{ delta: { content: 'hello' } }] }) + 'data: [DONE]\n\n'
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const text = textOf(chunks)
    expect(text).toBe('hello')
    const finish = chunks.find((c) => c.type === 'finish')
    expect(finish).toBeDefined()
  })
})

describe('tool-call accumulation', () => {
  test('argument fragments joined and parsed at flush', async () => {
    const sse =
      event({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } },
              ],
            },
          },
        ],
      }) +
      event({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/a' } }] } }],
      }) +
      event({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] } }],
      }) +
      event({ choices: [{ delta: { tool_calls: [], finish_reason: 'tool_calls' } }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const calls = toolCalls(chunks)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.id).toBe('call_1')
    expect(calls[0]!.name).toBe('read')
    expect(calls[0]!.args).toEqual({ path: '/a.ts' })
  })

  test('parallel tool calls (distinct indices) emitted separately', async () => {
    const sse =
      event({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'c0', function: { name: 'a', arguments: '{}' } }],
            },
          },
        ],
      }) +
      event({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 1, id: 'c1', function: { name: 'b', arguments: '{}' } }],
            },
          },
        ],
      }) +
      event({ choices: [{ delta: { tool_calls: [], finish_reason: 'tool_calls' } }] }) +
      event({ choices: [{ delta: { tool_calls: [], finish_reason: 'tool_calls' } }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const calls = toolCalls(chunks)
    expect(calls.length).toBe(2)
    expect(calls.map((c) => c.id).sort()).toEqual(['c0', 'c1'])
  })

  test('invalid arg JSON yields empty args', async () => {
    const sse =
      event({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'bad', function: { name: 'x', arguments: '{oops' } }],
            },
          },
        ],
      }) + event({ choices: [{ delta: { tool_calls: [], finish_reason: 'tool_calls' } }] })
    const { restore } = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    restore()
    const calls = toolCalls(chunks)
    expect(calls[0]!.id).toBe('bad')
    expect(calls[0]!.args).toEqual({})
  })
})

describe('error mapping', () => {
  test('429 maps to RATE_LIMITED with retry-after', async () => {
    const { restore } = stubFetch('', { status: 429 })
    let err: ProviderError | null = null
    try {
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() })
    } catch (e) {
      err = e as ProviderError
    }
    restore()
    expect(err).toBeInstanceOf(ProviderError)
    expect(err!.code).toBe('RATE_LIMITED')
    expect(err!.status).toBe(429)
  })

  test('401 maps to UNAUTHORIZED', async () => {
    const { restore } = stubFetch('', { status: 401 })
    let code = ''
    try {
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() })
    } catch (e) {
      code = (e as ProviderError).code
    }
    restore()
    expect(code).toBe('UNAUTHORIZED')
  })

  test('500 maps to PROVIDER_ERROR with upstream text', async () => {
    const { restore } = stubFetch('', { status: 500, errorText: 'upstream error' })
    let err: ProviderError | null = null
    try {
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() })
    } catch (e) {
      err = e as ProviderError
    }
    restore()
    expect(err!.code).toBe('PROVIDER_ERROR')
    expect(err!.message).toContain('upstream error')
  })
})

describe('tool message wire serialization', () => {
  test('serializes assistant tool_calls and expands batched toolResults into individual tool_call_id messages', async () => {
    const { captured, restore } = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'm',
        opts: makeOpts({
          messages: [
            { role: 'user', content: 'run two tools' },
            {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'call_1', name: 'read', args: { path: 'a.ts' } },
                { id: 'call_2', name: 'bash', args: { command: 'ls' } },
              ],
            },
            {
              role: 'tool',
              content: JSON.stringify([
                { toolCallID: 'call_1', name: 'read', result: 'ok-1', isError: false },
                { toolCallID: 'call_2', name: 'bash', result: 'ok-2', isError: false },
              ]),
              toolResults: [
                { toolCallID: 'call_1', name: 'read', result: 'ok-1', isError: false },
                { toolCallID: 'call_2', name: 'bash', result: 'ok-2', isError: false },
              ],
            },
          ],
        }),
      }),
    )
    restore()

    const msgs = captured[0].body.messages as Array<{
      role: string
      content: string
      tool_call_id?: string
      tool_calls?: Array<{
        id: string
        type: string
        function: { name: string; arguments: string }
      }>
    }>
    expect(msgs).toHaveLength(4)
    expect(msgs[1]?.role).toBe('assistant')
    expect(msgs[1]?.tool_calls?.map((t) => t.id)).toEqual(['call_1', 'call_2'])
    expect(msgs[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '"ok-1"' })
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'call_2', content: '"ok-2"' })
  })

  test('downgrades unattributable role=tool message without tool_call_id so gateway never receives invalid tool role', async () => {
    const { captured, restore } = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'm',
        opts: makeOpts({
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'tool', content: 'orphaned output' },
          ],
        }),
      }),
    )
    restore()

    const msgs = captured[0].body.messages as Array<{
      role: string
      content: string
      tool_call_id?: string
    }>
    const toolMsgsWithoutId = msgs.filter((m) => m.role === 'tool' && !m.tool_call_id)
    expect(toolMsgsWithoutId).toHaveLength(0)
    expect(msgs[1]?.role).toBe('user')
    expect(msgs[1]?.content).toContain('orphaned output')
  })
})

describe('chatCompletionsUrl', () => {
  test('rewrites Google Gemini /v1beta baseURL to /v1beta/openai/chat/completions', async () => {
    const { chatCompletionsUrl } = await import('../providers/auth.js')
    expect(chatCompletionsUrl('https://generativelanguage.googleapis.com/v1beta')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    )
    expect(chatCompletionsUrl('https://generativelanguage.googleapis.com/v1beta/openai')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    )
    expect(chatCompletionsUrl('https://integrate.api.nvidia.com/v1')).toBe(
      'https://integrate.api.nvidia.com/v1/chat/completions',
    )
  })

  test('liveOpenAIStream posts to /v1beta/openai/chat/completions for Google Gemini', async () => {
    const urls: string[] = []
    const orig = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      urls.push(url)
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch
    try {
      await drain(
        await liveOpenAIStream({
          baseURL: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'gk-1',
          modelID: 'gemini-2.5-flash',
          opts: makeOpts(),
        }),
      )
    } finally {
      globalThis.fetch = orig
    }
    expect(urls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ])
  })
})

describe('provider extra_content round-trip (Gemini 3 thought_signature)', () => {
  test('captured from the stream and echoed on the next request', async () => {
    const sig = { google: { thought_signature: 'sig-abc' } }
    const sse =
      event({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'grep', arguments: '{}' },
                  extra_content: sig,
                },
              ],
            },
          },
        ],
      }) +
      event({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
      'data: [DONE]\n\n'
    const first = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    first.restore()
    const tc = chunks.find((c) => c.type === 'tool-call') as unknown as {
      toolCall: { extraContent?: unknown }
    }
    expect(tc.toolCall.extraContent).toEqual(sig)

    const second = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL: BASE,
        apiKey: 'k',
        modelID: 'm',
        opts: makeOpts({
          messages: [
            { role: 'user', content: 'hi' },
            {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'c1', name: 'grep', args: {}, extraContent: sig as never }],
            },
            { role: 'tool', content: 'ok', toolCallID: 'c1' },
          ],
        }),
      }),
    )
    second.restore()
    const msgs = second.captured[0].body.messages as Array<{
      tool_calls?: Array<{ extra_content?: unknown }>
    }>
    expect(msgs.find((m) => m.tool_calls)?.tool_calls?.[0]?.extra_content).toEqual(sig)
  })
})

describe('token estimate when the provider streams no usage', () => {
  test('finish carries an estimated usage; a real usage block is not overridden', async () => {
    const noUsage =
      event({ choices: [{ delta: { content: 'hello world!' } }] }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n'
    const a = stubFetch(noUsage)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    a.restore()
    const fin = chunks.find((c) => c.type === 'finish') as unknown as {
      usage: { inputTokens: number; outputTokens: number; estimated?: boolean }
    }
    expect(fin.usage.estimated).toBe(true)
    expect(fin.usage.outputTokens).toBe(3) // 12 chars / 4
    expect(fin.usage.inputTokens).toBeGreaterThan(0)

    const withUsage =
      event({ choices: [{ delta: { content: 'hi' } }] }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
      event({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) +
      'data: [DONE]\n\n'
    const b = stubFetch(withUsage)
    const chunks2 = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    b.restore()
    const reported = chunks2.find((c) => c.type === 'usage-report') as unknown as {
      usage: { inputTokens: number; estimated?: boolean }
    }
    expect(reported.usage.inputTokens).toBe(7)
    expect(reported.usage.estimated).toBeUndefined()
  })
})

describe('Gemini 3 missing thought_signature bypass', () => {
  const msgs = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'a', name: 'read', args: {} },
        { id: 'b', name: 'grep', args: {} },
      ],
    },
    { role: 'tool', content: 'ok', toolCallID: 'a' },
    { role: 'tool', content: 'ok', toolCallID: 'b' },
  ]
  const sent = async (baseURL: string, modelID: string, messages: unknown[] = msgs) => {
    const f = stubFetch('data: [DONE]\n\n')
    await drain(
      await liveOpenAIStream({
        baseURL,
        apiKey: 'k',
        modelID,
        opts: makeOpts({ messages: messages as never }),
      }),
    )
    f.restore()
    return (
      f.captured[0].body.messages as Array<{ tool_calls?: Array<{ extra_content?: unknown }> }>
    ).find((m) => m.tool_calls)!.tool_calls!
  }
  const G = 'https://generativelanguage.googleapis.com/v1beta/openai'

  test('first tool call gets the documented bypass when no signature was captured', async () => {
    const tcs = await sent(G, 'gemini-3.5-flash-lite')
    expect(tcs[0].extra_content).toEqual({
      google: { thought_signature: 'skip_thought_signature_validator' },
    })
    expect(tcs[1].extra_content).toBeUndefined()
  })
  test('a captured real signature is never replaced', async () => {
    const real = { google: { thought_signature: 'real' } }
    const m = JSON.parse(JSON.stringify(msgs))
    m[1].toolCalls[0].extraContent = real
    const tcs = await sent(G, 'gemini-3.5-flash-lite', m)
    expect(tcs[0].extra_content).toEqual(real)
  })
  test('Gemini 4 also gets the documented bypass when no signature was captured', async () => {
    const tcs = await sent(G, 'gemini-4-hydrogen')
    expect(tcs[0].extra_content).toEqual({
      google: { thought_signature: 'skip_thought_signature_validator' },
    })
  })
  test('other providers and Gemini 2.x are untouched', async () => {
    expect(
      (await sent('https://integrate.api.nvidia.com/v1', 'gemini-3-x'))[0].extra_content,
    ).toBeUndefined()
    expect((await sent(G, 'gemini-2.5-flash'))[0].extra_content).toBeUndefined()
  })
})

describe('inline <think>/<reasoning> extraction & disableThinking control', () => {
  test('splits chunked <think>...</think> in delta.content into reasoning-delta and text-delta without leaking tags', async () => {
    const sse =
      event({ choices: [{ delta: { content: '<th' } }] }) +
      event({ choices: [{ delta: { content: 'ink>plan step 1\nstep 2</th' } }] }) +
      event({ choices: [{ delta: { content: 'ink>\n\nFinal ' } }] }) +
      event({ choices: [{ delta: { content: 'answer.' }, finish_reason: 'stop' }] })
    const f = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    f.restore()

    const reasoningText = chunks
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => (c as { text?: string }).text ?? '')
      .join('')
    const answerText = textOf(chunks)
    expect(reasoningText).toBe('plan step 1\nstep 2')
    expect(answerText).toBe('Final answer.')
    expect(answerText).not.toContain('<think>')
  })

  test('strips template-prefilled closing </think> tag at stream start', async () => {
    const sse =
      event({ choices: [{ delta: { content: 'hidden prefill</think>\nVisible reply' } }] }) +
      event({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    const f = stubFetch(sse)
    const chunks = await drain(
      await liveOpenAIStream({ baseURL: BASE, apiKey: 'k', modelID: 'm', opts: makeOpts() }),
    )
    f.restore()

    expect(textOf(chunks)).toBe('Visible reply')
    const reasoningText = chunks
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => (c as { text?: string }).text ?? '')
      .join('')
    expect(reasoningText).toBe('hidden prefill')
  })

  test('sends chat_template_kwargs.enable_thinking=false on local endpoints and retries cleanly on 400', async () => {
    const prevFetch = globalThis.fetch
    const capturedBodies: Array<Record<string, unknown>> = []
    let attempt = 0
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      attempt++
      capturedBodies.push(JSON.parse((init?.body as string) || '{}'))
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: chat_template_kwargs' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        event({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as unknown as typeof fetch

    try {
      const localUrl = 'http://127.0.0.1:11450/v1'
      const chunks1 = await drain(
        await liveOpenAIStream({
          baseURL: localUrl,
          apiKey: '',
          allowKeylessLocal: true,
          modelID: 'custom-local-test-400',
          opts: makeOpts({ disableThinking: true }),
        }),
      )
      expect(textOf(chunks1)).toBe('ok')
      expect(capturedBodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false })
      expect(capturedBodies[1]?.chat_template_kwargs).toBeUndefined()

      // Cached rejection avoids sending chat_template_kwargs on subsequent calls
      await drain(
        await liveOpenAIStream({
          baseURL: localUrl,
          apiKey: '',
          allowKeylessLocal: true,
          modelID: 'custom-local-test-400',
          opts: makeOpts({ disableThinking: true }),
        }),
      )
      expect(capturedBodies[2]?.chat_template_kwargs).toBeUndefined()
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  test('isUnsupportedKwargs400 only matches kwargs/unknown-parameter errors, not unrelated 400s', async () => {
    const { isUnsupportedKwargs400, stripExplicitReasoning } = await import('./thinking.js')
    expect(isUnsupportedKwargs400(400, 'Unknown parameter: chat_template_kwargs')).toBe(true)
    expect(isUnsupportedKwargs400(400, 'Extra inputs are not permitted')).toBe(true)
    expect(isUnsupportedKwargs400(400, 'Unrecognized request argument supplied: enable_thinking')).toBe(true)
    expect(isUnsupportedKwargs400(400, 'Function call is missing a thought_signature')).toBe(false)
    expect(isUnsupportedKwargs400(400, 'Invalid JSON in tool arguments')).toBe(false)
    expect(isUnsupportedKwargs400(400, 'exceed_context_size_error')).toBe(false)
    expect(isUnsupportedKwargs400(500, 'Unknown parameter: chat_template_kwargs')).toBe(false)

    expect(stripExplicitReasoning('<think>internal only</think>')).toBe('')
    expect(stripExplicitReasoning('<think>plan</think>Final answer')).toBe('Final answer')
  })

  test('forwards reasoning_effort on cloud endpoints and retries once without it on HTTP 400 rejection', async () => {
    const prevFetch = globalThis.fetch
    const capturedBodies: Array<Record<string, unknown>> = []
    let attempt = 0
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      attempt++
      capturedBodies.push(JSON.parse((init?.body as string) || '{}'))
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        event({ choices: [{ delta: { content: 'thought ok' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as unknown as typeof fetch

    try {
      const chunks = await drain(
        await liveOpenAIStream({
          baseURL: BASE,
          apiKey: 'sk-test',
          modelID: 'custom-cloud-model',
          opts: makeOpts({ reasoningEffort: 'medium' }),
        }),
      )
      expect(textOf(chunks)).toBe('thought ok')
      expect(capturedBodies).toHaveLength(2)
      expect(capturedBodies[0]?.reasoning_effort).toBe('medium')
      expect(capturedBodies[0]?.chat_template_kwargs).toBeUndefined()
      expect(capturedBodies[1]?.reasoning_effort).toBeUndefined()

      // Subsequent call skips reasoning_effort immediately using cached rejection.
      const { getModelThinkingStatus } = await import('./thinking.js')
      expect(getModelThinkingStatus().rejectedReasoningEffort).toContain('custom-cloud-model')
      await drain(
        await liveOpenAIStream({
          baseURL: BASE,
          apiKey: 'sk-test',
          modelID: 'custom-cloud-model',
          opts: makeOpts({ reasoningEffort: 'high' }),
        }),
      )
      expect(capturedBodies).toHaveLength(3)
      expect(capturedBodies[2]?.reasoning_effort).toBeUndefined()
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  test('does not retry without reasoning_effort on context-overflow HTTP 400', async () => {
    const prevFetch = globalThis.fetch
    let attempts = 0
    globalThis.fetch = (async () => {
      attempts++
      return new Response(
        JSON.stringify({ error: { message: 'maximum context length exceeded' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    try {
      await expect(
        liveOpenAIStream({
          baseURL: BASE,
          apiKey: 'sk-test',
          modelID: 'custom-cloud-model',
          opts: makeOpts({ reasoningEffort: 'high' }),
        }),
      ).rejects.toThrow()
      expect(attempts).toBe(1)
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
