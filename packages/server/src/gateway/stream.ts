/**
 * Gateway — Live OpenAI-compatible stream (fetch + SSE + tool accumulation)
 *
 * Features:
 * - AbortSignal support (combined timeout + caller signal)
 * - Per-chunk timeout with clear timers
 * - Spec-compliant SSE via gateway/sse.ts
 * - Tool-call accumulation per index, JSON validated once at flush
 */

import type { JsonValue } from '../types/index.js'
import type { GatewayChunk, StreamOptions } from './types.js'
import { createSSEParser } from './sse.js'
import { ProviderError } from './errors.js'
import { isBlockedFetchUrl } from '../guardrails/index.js'
import { chatCompletionsUrl } from '../providers/auth.js'
import { warn } from '../util/logger.js'
import {
  createInlineReasoningSplitter,
  isUnsupportedKwargs400,
  markChatTemplateKwargsRejected,
  markReasoningEffortRejected,
  shouldSendDisableThinking,
  shouldSendReasoningEffort,
  type SplitReasoningPiece,
} from './thinking.js'

interface ChatRequestMessage {
  role: string
  content: string | Array<Record<string, JsonValue>> | null
  tool_call_id?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
    extra_content?: JsonValue
  }>
}

interface ChatCompletionRequest {
  model: string
  messages: ChatRequestMessage[]
  stream?: boolean
  stream_options?: { include_usage: boolean }
  tools?: Array<{
    type: 'function'
    function: { name: string; description: string; parameters: unknown }
  }>
  tool_choice?: 'auto'
  max_tokens?: number
  temperature?: number
  chat_template_kwargs?: { enable_thinking: boolean }
  reasoning_effort?: 'none' | 'low' | 'medium' | 'high'
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: { content?: string }
    finish_reason?: string
    delta?: {
      content?: string
      tool_calls?: Array<{
        index?: number
        id?: string
        function?: { name?: string; arguments?: string }
        extra_content?: JsonValue
      }>
    }
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

export async function liveOpenAIStream(ctx: {
  baseURL: string
  apiKey: string
  headers?: Record<string, string>
  timeout?: number
  modelID: string
  allowKeylessLocal?: boolean
  opts: StreamOptions
}): Promise<AsyncIterable<GatewayChunk>> {
  const { baseURL, apiKey, headers, timeout, modelID, allowKeylessLocal, opts } = ctx

  const isClaude = /claude|anthropic/i.test(modelID)
  const claudeCacheEntry: Record<string, JsonValue> = opts.system
    ? {
        type: 'text',
        text: opts.system,
        cache_control: { type: 'ephemeral' },
      }
    : {}
  const systemMsg: ChatRequestMessage | null = opts.system
    ? {
        role: 'system',
        ...(isClaude ? { content: [claudeCacheEntry] } : { content: opts.system }),
      }
    : null

  const wireMessages: ChatRequestMessage[] = []
  if (systemMsg) wireMessages.push(systemMsg)
  // Gemini 3 400s when the first functionCall of a step has no thought_signature. We echo the real
  // one when we captured it; when it is missing (thinking disabled, history reloaded from the DB),
  // send Google's documented bypass value rather than failing the whole run.
  const needsSigFallback =
    /generativelanguage\.googleapis\.com/.test(baseURL) && /gemini-(?:3|4)/i.test(modelID)

  for (const m of opts.messages) {
    const isContentArray = Array.isArray(m.content)
    const contentStr =
      typeof m.content === 'string'
        ? m.content
        : isContentArray
          ? m.content
              .map((p) => (p.type === 'text' ? p.text : '[image attachment]'))
              .filter(Boolean)
              .join('\n')
          : JSON.stringify(m.content ?? '')
    const calls = m.toolCalls ?? []
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      wireMessages.push({
        role: 'assistant',
        content: contentStr,
        tool_calls: calls.map((tc, idx) => ({
          id: typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_${idx}`,
          type: 'function' as const,
          function: {
            name: typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'unknown',
            arguments:
              typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.args ?? {}),
          },
          ...(tc.extraContent !== undefined
            ? { extra_content: tc.extraContent }
            : needsSigFallback && idx === 0 && !calls.some((x) => x.extraContent !== undefined)
              ? {
                  extra_content: {
                    google: { thought_signature: 'skip_thought_signature_validator' },
                  },
                }
              : {}),
        })),
      })
      continue
    }

    if (m.role === 'tool') {
      if (typeof m.toolCallID === 'string' && m.toolCallID.trim().length > 0) {
        wireMessages.push({
          role: 'tool',
          tool_call_id: m.toolCallID.trim(),
          content: contentStr,
        })
        continue
      }

      if (Array.isArray(m.toolResults) && m.toolResults.length > 0) {
        let emitted = 0
        for (const tr of m.toolResults) {
          if (typeof tr?.toolCallID === 'string' && tr.toolCallID.trim().length > 0) {
            wireMessages.push({
              role: 'tool',
              tool_call_id: tr.toolCallID.trim(),
              content: JSON.stringify(tr.result ?? null),
            })
            emitted++
          }
        }
        if (emitted > 0) continue
      }

      // Recover legacy serialized arrays/objects inside m.content if present
      let recovered = false
      try {
        const parsed = JSON.parse(contentStr) as unknown
        const items = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object'
            ? [parsed]
            : []
        for (const item of items) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const cid =
            typeof rec.toolCallID === 'string'
              ? rec.toolCallID.trim()
              : typeof rec.tool_call_id === 'string'
                ? rec.tool_call_id.trim()
                : ''
          if (cid) {
            wireMessages.push({
              role: 'tool',
              tool_call_id: cid,
              content: 'result' in rec ? JSON.stringify(rec.result ?? null) : JSON.stringify(rec),
            })
            recovered = true
          }
        }
      } catch {}
      if (recovered) continue

      // Never emit role='tool' without tool_call_id — downgrade orphaned output safely
      wireMessages.push({
        role: 'user',
        content: `[Tool output]\n${contentStr}`,
      })
      continue
    }

    wireMessages.push({
      role: m.role,
      content: isContentArray
        ? (m.content as unknown as Array<Record<string, JsonValue>>)
        : contentStr,
    })
  }

  const body: ChatCompletionRequest = {
    model: modelID,
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
    ...(opts.tools && Object.keys(opts.tools).length > 0
      ? {
          tools: Object.entries(opts.tools).map(([name, def]) => ({
            type: 'function' as const,
            function: { name, description: def.description, parameters: def.parameters },
          })),
          tool_choice: 'auto' as const,
        }
      : {}),
  }
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens
  if (opts.temperature !== undefined) body.temperature = opts.temperature
  const wantDisableThinking =
    opts.disableThinking === true || opts.reasoningEffort === 'none'
  const sendKwargs = shouldSendDisableThinking({
    baseURL,
    modelID,
    allowKeylessLocal,
    disableThinking: wantDisableThinking,
  })
  if (sendKwargs) {
    body.chat_template_kwargs = { enable_thinking: false }
  } else if (
    opts.reasoningEffort &&
    shouldSendReasoningEffort({ baseURL, modelID, allowKeylessLocal })
  ) {
    body.reasoning_effort = opts.reasoningEffort
  }

  const timeoutSignal = AbortSignal.timeout(timeout ?? 120_000)
  const combinedSignal = opts.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal

  // SSRF protection: validate the full URL against private ranges before fetch
  // (explicit loopback local runtimes like Ollama/LM Studio/Colibri are trusted locally)
  const fetchUrl = chatCompletionsUrl(baseURL)
  const ssrfBlock = allowKeylessLocal ? null : isBlockedFetchUrl(fetchUrl)
  if (ssrfBlock) {
    throw new ProviderError({
      message: `Gateway SSRF blocked: ${ssrfBlock}`,
      code: 'PROVIDER_ERROR',
      provider: modelID,
      status: 403,
    })
  }

  const authHeader: Record<string, string> = apiKey.trim()
    ? { Authorization: `Bearer ${apiKey}` }
    : {}
  const requestHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...authHeader,
    'HTTP-Referer': 'https://mira.ai',
    'X-Title': 'Mira',
    ...headers,
  }
  const doFetch = (reqBody: ChatCompletionRequest) =>
    fetch(fetchUrl, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(reqBody),
      signal: combinedSignal,
    })

  let res: Response
  let preReadErrText: string | null = null
  try {
    res = await doFetch(body)
    if (!res.ok && res.status === 400 && (sendKwargs || body.reasoning_effort)) {
      preReadErrText = await res.text()
      if (sendKwargs && isUnsupportedKwargs400(res.status, preReadErrText)) {
        markChatTemplateKwargsRejected(baseURL, modelID)
        const retryBody: ChatCompletionRequest = { ...body }
        delete retryBody.chat_template_kwargs
        preReadErrText = null
        res = await doFetch(retryBody)
      } else if (
        body.reasoning_effort &&
        !/exceed_context_size_error|exceeds the available context size|context length|maximum context/i.test(
          preReadErrText,
        ) &&
        /reasoning_effort|(?:unknown|unrecognized|unsupported|invalid|unexpected)\s+(?:parameter|argument|field|keyword|property|input)|extra\s+inputs?\s+(?:are|is)\s+not\s+permitted/i.test(
          preReadErrText,
        )
      ) {
        markReasoningEffortRejected(baseURL, modelID)
        const retryBody: ChatCompletionRequest = { ...body }
        delete retryBody.reasoning_effort
        preReadErrText = null
        res = await doFetch(retryBody)
      }
    }
  } catch (e) {
    if (
      (e as Error).name === 'AbortError' ||
      (e as Error).name === 'TimeoutError' ||
      combinedSignal.aborted
    ) {
      throw new ProviderError({
        message: `Gateway stream aborted/timeout for ${modelID}: ${(e as Error).message}`,
        code: opts.signal?.aborted ? 'ABORTED' : 'TIMEOUT',
        provider: modelID,
        status: 408,
      })
    }
    throw e
  }

  if (!res.ok) {
    const errText = preReadErrText ?? (await res.text())
    const status = res.status
    const retryAfter = res.headers.get('retry-after')
    const code =
      status === 429
        ? 'RATE_LIMITED'
        : status === 401
          ? 'UNAUTHORIZED'
          : status === 408
            ? 'TIMEOUT'
            : 'PROVIDER_ERROR'
    const jwtHint =
      status === 401 && /invalid jwt|missing dot delimiter/i.test(errText)
        ? ' (provider rejected the API key/token format — verify NVIDIA_API_KEY starts with nvapi- or use a valid provider key)'
        : ''
    const err = new ProviderError({
      message: `Gateway ${status}: ${errText.slice(0, 500)}${jwtHint}`,
      code,
      provider: modelID,
      status,
    })
    // Attach retry-after for retry logic (same runtime shape as before)
    Object.assign(err, { retryAfter, headers: res.headers })
    throw err
  }

  if (!res.body) {
    throw new ProviderError({
      message: 'Gateway stream: empty response body',
      code: 'PROVIDER_ERROR',
      provider: modelID,
    })
  }

  async function* gen(): AsyncGenerator<GatewayChunk> {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let lastUsage: { inputTokens: number; outputTokens: number; estimated?: boolean } | null = null
    // Some providers (e.g. NVIDIA NIM) stream no usage block. Count tokens ourselves (~4 chars
    // per token) so budgets and cost stay meaningful; the result is flagged `estimated`.
    let outChars = 0
    const promptChars = JSON.stringify({ m: body.messages, t: body.tools ?? null }).length
    const usageOrEstimate = () =>
      lastUsage ?? {
        inputTokens: Math.ceil(promptChars / 4),
        outputTokens: Math.ceil(outChars / 4),
        estimated: true,
      }

    // Tool-call accumulation per index
    const toolCallAccum = new Map<
      string,
      { name: string; argsFragments: string[]; extraContent?: JsonValue }
    >()
    let toolCallIndexCounter = 0
    const indexToId = new Map<number, string>()

    // Per-chunk timeout with clearable timer
    const CHUNK_TIMEOUT_MS = 60_000
    let chunkTimer: ReturnType<typeof setTimeout> | null = null
    const clearChunkTimer = () => {
      if (chunkTimer) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
    }

    // SSE parser
    let sseDone = false
    let finishEmitted = false
    let hasEmittedText = false
    let accumulatedReasoning = ''
    const reasoningSplitter = createInlineReasoningSplitter()
    const pendingChunks: GatewayChunk[] = []
    const emitSplitPieces = (pieces: SplitReasoningPiece[], target: GatewayChunk[]): void => {
      for (const piece of pieces) {
        if (piece.type === 'reasoning') {
          accumulatedReasoning += piece.text
          outChars += piece.text.length
          target.push({ type: 'reasoning-delta', text: piece.text })
        } else {
          hasEmittedText = true
          outChars += piece.text.length
          target.push({ type: 'text-delta', text: piece.text })
        }
      }
    }
    // Malformed chunks are skipped so one bad frame cannot kill the stream, but
    // they are counted and reported once at the end so provider faults are visible.
    let malformedChunks = 0
    let lastMalformed = ''

    const parser = createSSEParser({
      onEvent: (ev) => {
        if (sseDone) return
        const data = ev.data
        if (data === '[DONE]') {
          sseDone = true
          return
        }
        try {
          const json = JSON.parse(data) as ChatCompletionResponse & {
            error?: string | { message?: string }
          }
          if (json.error) {
            const errMsg =
              typeof json.error === 'string'
                ? json.error
                : (json.error.message ?? JSON.stringify(json.error))
            pendingChunks.push({ type: 'error', error: errMsg })
            return
          }
          if (json.usage) {
            lastUsage = {
              inputTokens: json.usage.prompt_tokens ?? 0,
              outputTokens: json.usage.completion_tokens ?? 0,
            }
            if (finishEmitted) {
              pendingChunks.push({ type: 'usage-report', usage: lastUsage })
            }
          }
          const choice = json.choices?.[0] as
            | {
                delta?: {
                  content?: string
                  reasoning_content?: string
                  reasoning?: string
                  thought?: string
                  tool_calls?: Array<{
                    index?: number
                    id?: string
                    function?: { name?: string; arguments?: string }
                    extra_content?: JsonValue
                  }>
                }
                finish_reason?: string
              }
            | undefined
          if (!choice) return
          const reasoningDelta =
            choice.delta?.reasoning_content ?? choice.delta?.reasoning ?? choice.delta?.thought
          if (reasoningDelta) {
            accumulatedReasoning += reasoningDelta
            outChars += reasoningDelta.length
            pendingChunks.push({ type: 'reasoning-delta', text: reasoningDelta })
          }
          if (choice.delta?.content) {
            emitSplitPieces(reasoningSplitter.push(choice.delta.content), pendingChunks)
          }
          if (choice.delta?.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              const idx = tc.index ?? toolCallIndexCounter++
              let id = tc.id ?? indexToId.get(idx)
              if (!id) {
                id = tc.id ?? `call-${Date.now()}-${idx}`
                indexToId.set(idx, id)
              } else if (tc.id) {
                indexToId.set(idx, id)
              }
              const existing = toolCallAccum.get(id) ?? {
                name: tc.function?.name ?? 'unknown',
                argsFragments: [],
              }
              if (tc.function?.name) existing.name = tc.function.name
              if (tc.function?.arguments) {
                existing.argsFragments.push(tc.function.arguments)
                outChars += tc.function.arguments.length
              }
              if (tc.extra_content !== undefined) existing.extraContent = tc.extra_content
              toolCallAccum.set(id, existing)
            }
          }
          if (choice.finish_reason && !finishEmitted) {
            emitSplitPieces(reasoningSplitter.flush(), pendingChunks)
            // Flush tool calls — validate JSON once at flush
            for (const [id, acc] of [...toolCallAccum.entries()]) {
              const assembled = acc.argsFragments.join('')
              let args: Record<string, JsonValue> = {}
              if (assembled.trim()) {
                try {
                  args = JSON.parse(assembled) as Record<string, JsonValue>
                } catch {
                  // Invalid JSON — keep empty, will be surfaced as tool-call with empty args
                  args = {}
                }
              }
              pendingChunks.push({
                type: 'tool-call',
                toolCall: {
                  id,
                  name: acc.name,
                  args,
                  ...(acc.extraContent !== undefined ? { extraContent: acc.extraContent } : {}),
                },
              })
            }
            toolCallAccum.clear()
            indexToId.clear()
            // If the model produced purely reasoning and no content at all, promote reasoning to text
            if (
              !hasEmittedText &&
              accumulatedReasoning.trim().length > 0 &&
              pendingChunks.filter((c) => c.type === 'tool-call').length === 0
            ) {
              hasEmittedText = true
              pendingChunks.push({
                type: 'text-delta',
                text: accumulatedReasoning,
                promotedFromReasoning: true,
              })
            }
            pendingChunks.push({
              type: 'finish',
              finishReason: choice.finish_reason === 'tool_calls' ? 'tool-calls' : 'stop',
              usage: usageOrEstimate(),
            })
            finishEmitted = true
          }
        } catch (e) {
          // JSON parse error — ignore malformed chunk, don't crash stream
          malformedChunks++
          lastMalformed = e instanceof Error ? e.message : String(e)
        }
      },
      onDone: () => {
        sseDone = true
      },
    })

    try {
      while (true) {
        if (combinedSignal.aborted) {
          throw new ProviderError({
            message: 'Stream aborted',
            code: 'ABORTED',
            provider: modelID,
            status: 499,
          })
        }

        // Race read vs per-chunk timeout with clearable timer
        let readResult: Awaited<ReturnType<typeof reader.read>> | null = null
        let timedOut = false

        const readPromise = reader.read().then((r) => {
          readResult = r
          return r
        })

        const timeoutPromise = new Promise<never>((_, reject) => {
          chunkTimer = setTimeout(() => {
            timedOut = true
            reject(
              new ProviderError({
                message: 'gateway stream timeout: no chunk received for 60s',
                code: 'TIMEOUT',
                provider: modelID,
                status: 408,
              }),
            )
          }, CHUNK_TIMEOUT_MS)
        })

        try {
          await Promise.race([readPromise, timeoutPromise])
        } finally {
          clearChunkTimer()
        }

        if (timedOut)
          throw new ProviderError({
            message: 'gateway stream timeout',
            code: 'TIMEOUT',
            provider: modelID,
            status: 408,
          })

        const result = readResult!
        if (result.done) break

        const text = decoder.decode(result.value, { stream: true })
        parser.feed(text)

        // Yield any pending chunks
        while (pendingChunks.length) {
          yield pendingChunks.shift()!
        }

        if (sseDone) {
          // Drain remaining pending before exit
          while (pendingChunks.length) yield pendingChunks.shift()!
          break
        }
      }

      // Flush parser at stream end
      parser.flush()
      while (pendingChunks.length) yield pendingChunks.shift()!
      if (malformedChunks > 0) {
        warn(
          `[gateway] ignored ${malformedChunks} malformed SSE chunk(s) from ${modelID}: ${
            lastMalformed || 'unparseable data'
          }`,
        )
      }

      // Flush any remaining tool calls (stream ended without finish_reason)
      let flushedToolCalls = false
      if (toolCallAccum.size > 0) {
        flushedToolCalls = true
        for (const [id, acc] of toolCallAccum) {
          const assembled = acc.argsFragments.join('')
          let args: Record<string, JsonValue> = {}
          if (assembled.trim()) {
            try {
              args = JSON.parse(assembled) as Record<string, JsonValue>
            } catch {
              args = {}
            }
          }
          yield {
            type: 'tool-call',
            toolCall: {
              id,
              name: acc.name,
              args,
              ...(acc.extraContent !== undefined ? { extraContent: acc.extraContent } : {}),
            },
          }
        }
        toolCallAccum.clear()
      }

      // Flush any remaining buffered inline text/reasoning before checking promotion
      const endPieces: GatewayChunk[] = []
      emitSplitPieces(reasoningSplitter.flush(), endPieces)
      for (const c of endPieces) yield c

      // If no text was ever emitted, but reasoning was accumulated and no tool calls, promote reasoning to text
      if (!hasEmittedText && !flushedToolCalls && accumulatedReasoning.trim().length > 0) {
        hasEmittedText = true
        yield { type: 'text-delta', text: accumulatedReasoning, promotedFromReasoning: true }
      }

      // Ensure finish is always emitted
      if (!finishEmitted) {
        finishEmitted = true
        yield {
          type: 'finish',
          finishReason: 'stop' as const,
          usage: usageOrEstimate(),
        }
      }
    } finally {
      clearChunkTimer()
      try {
        reader.releaseLock()
      } catch {}
    }
  }

  // Wrap gen to emit usage-report after finish for cost tracking
  async function* wrapped(): AsyncGenerator<GatewayChunk> {
    for await (const chunk of gen()) {
      yield chunk
    }
  }

  return wrapped()
}
