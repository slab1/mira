/**
 * Context compaction for long-running Mira sessions
 *
 * Uses hierarchical summarization:
 * - Keep system prompt + recent context
 * - Summarize middle history with small model
 * - Preserve tool call boundaries
 * - Track compaction history to avoid double-compaction
 */

import type { JsonValue } from '../types/index.js'
import type { GatewayMessage } from '../gateway/index.js'
import type { Gateway } from '../gateway/index.js'
import type { LoopMessage } from './prompt.js'

export interface CompactionOptions {
  threshold?: number // 0.6 = compact at 60% of limit
  keepTailRatio?: number // 0.25 = keep last 25%
  smallModel?: string
  contextLimit?: number // tokens
}

/** Minimal message shape accepted by compaction (superset of GatewayMessage) — extends LoopMessage */
export interface CompactionMessage extends LoopMessage {
  __meta?: { compacted?: true; originalCount?: number }
}

export interface CompactionResult {
  messages: CompactionMessage[]
  summary: string
  originalCount: number
  compactedCount: number
  tokenEstimate: number
}

let cachedEnc: { encode: (s: string) => number[] } | null = null
function getEnc(): { encode: (s: string) => number[] } | null {
  // js-tiktoken disabled for test stability — fallback to heuristic (len/4)
  // Enable by setting MIRA_TIKTOKEN=1 and ensuring js-tiktoken is installed
  if (process.env.MIRA_TIKTOKEN !== '1') return null
  if (cachedEnc) return cachedEnc
  try {
    const { getEncoding } =
      ((
        globalThis as {
          require: (m: string) => { getEncoding?: () => { encode: (s: string) => number[] } }
        }
      ).require?.('js-tiktoken') as
        { getEncoding: (n: string) => { encode: (s: string) => number[] } } | undefined) ?? {}
    if (getEncoding) {
      cachedEnc = getEncoding('cl100k_base')
      return cachedEnc
    }
  } catch {}
  return null
}

function readableMessageContent(content: CompactionMessage['content']): {
  text: string
  imageCount: number
} {
  if (typeof content === 'string') return { text: content, imageCount: 0 }
  if (Array.isArray(content)) {
    let imageCount = 0
    const parts: string[] = []
    for (const p of content) {
      if (p.type === 'text' && p.text) parts.push(p.text)
      else if (p.type === 'image_url') {
        imageCount++
        parts.push('[image attachment]')
      }
    }
    return { text: parts.join('\n'), imageCount }
  }
  return { text: JSON.stringify(content ?? ''), imageCount: 0 }
}

/**
 * Estimate token count from messages
 * Uses js-tiktoken cl100k_base when available, fallback to ~4 chars/token +10 overhead
 */
export function estimateTokens(messages: CompactionMessage[]): number {
  const enc = getEnc()
  return messages.reduce((total, m) => {
    const { text: content, imageCount } = readableMessageContent(m.content)
    let extra = ''
    if (m.toolCalls?.length) extra += JSON.stringify(m.toolCalls)
    // Live tool-result messages already store serialized output in m.content; avoid double-counting.
    if (m.toolResults?.length && !(m.role === 'tool' && content.length > 0)) {
      extra += JSON.stringify(m.toolResults)
    }
    if (m.toolCallID) extra += m.toolCallID
    const full = content + extra
    const tokens = (enc ? enc.encode(full).length : Math.ceil(full.length / 4)) + imageCount * 85
    return total + tokens + 10
  }, 0)
}

/**
 * Check if compaction is needed
 */
export async function needsCompaction(
  messages: CompactionMessage[],
  contextLimit: number,
  threshold = 0.6,
): Promise<{ needed: boolean; tokenEstimate: number; ratio: number }> {
  const tokenEstimate = estimateTokens(messages)
  const ratio = tokenEstimate / contextLimit
  return {
    needed: ratio > threshold,
    tokenEstimate,
    ratio,
  }
}

/**
 * Compact messages using summarization
 */
export async function compactMessages(
  gateway: Gateway,
  messages: CompactionMessage[],
  opts: CompactionOptions = {},
): Promise<CompactionResult> {
  const {
    keepTailRatio = 0.25,
    smallModel = 'openrouter/google/gemini-2.0-flash',
    contextLimit = 128_000,
  } = opts

  if (messages.length <= 2) {
    return {
      messages,
      summary: '',
      originalCount: messages.length,
      compactedCount: messages.length,
      tokenEstimate: estimateTokens(messages),
    }
  }

  // Keep system messages separate
  const systemMessages = messages.filter((m) => m.role === 'system')
  const conversation = messages.filter((m) => m.role !== 'system')

  let keepCount = Math.max(1, Math.ceil(conversation.length * keepTailRatio))
  let tail = conversation.slice(-keepCount)
  let head = conversation.slice(0, conversation.length - keepCount)
  // Preserve tool-call boundaries: if tail starts with orphaned tool result(s),
  // walk back through all contiguous tool results and their preceding assistant tool-call.
  while (tail.length && tail[0].role === 'tool' && head.length) {
    const prev = head[head.length - 1]
    if (prev.role === 'tool' || (prev.role === 'assistant' && prev.toolCalls?.length)) {
      tail = [prev, ...tail]
      head = head.slice(0, -1)
      keepCount = tail.length
      if (prev.role === 'assistant') break
    } else {
      break
    }
  }

  if (head.length === 0) {
    return {
      messages,
      summary: '',
      originalCount: messages.length,
      compactedCount: messages.length,
      tokenEstimate: estimateTokens(messages),
    }
  }

  // Build summarization prompt with context boundaries — fallback to extractive if provider unavailable
  let summary: string
  try {
    const gatewayMessages: GatewayMessage[] = head.map((m) => ({
      role: m.role,
      content: readableMessageContent(m.content).text,
      toolCallID: m.toolCallID,
      toolCalls: m.toolCalls?.map((tc) => ({ id: tc.id, name: tc.name })),
    }))
    summary = await gateway.summarize(gatewayMessages, smallModel, { slot: 'compact' })
  } catch (e) {
    // ProviderError (no key) → extractive fallback so compaction still works offline
    const msg = (e as Error).message ?? ''
    if (
      msg.includes('No API key') ||
      (e as { code?: string }).code === 'NO_API_KEY' ||
      (e as { name?: string }).name === 'ProviderError'
    ) {
      const lines: string[] = []
      const firstUser = head.find((m) => m.role === 'user')
      if (firstUser) {
        lines.push(`Original task: ${readableMessageContent(firstUser.content).text.slice(0, 300)}`)
      }
      const toolCalls: Array<{ name: string; args: Record<string, JsonValue> }> = []
      const toolResults: Array<{ name: string; isError: boolean }> = []
      for (const m of head) {
        if (Array.isArray(m.toolCalls)) {
          for (const tc of m.toolCalls) {
            toolCalls.push({ name: tc.name, args: tc.args ?? {} })
          }
        }
        if (Array.isArray(m.toolResults)) {
          for (const tr of m.toolResults) {
            toolResults.push({ name: tr.name, isError: tr.isError })
          }
        }
      }
      if (toolCalls.length) {
        lines.push(`Tool calls in this span: ${toolCalls.length}`)
        const toolSummary = toolCalls
          .slice(0, 10)
          .map((tc) => `- ${tc.name}(${JSON.stringify(tc.args).slice(0, 100)})`)
          .join('\n')
        lines.push(toolSummary)
      }
      if (toolResults.length) {
        const errors = toolResults.filter((tr) => tr.isError).length
        lines.push(
          `Tool results in this span: ${toolResults.length}${errors ? ` (${errors} errors)` : ''}`,
        )
      }
      const lastAssistant = [...head]
        .reverse()
        .find((m) => m.role === 'assistant' && readableMessageContent(m.content).text.trim())
      if (lastAssistant) {
        lines.push(
          `Last state: ${readableMessageContent(lastAssistant.content).text.slice(0, 300)}`,
        )
      }
      lines.push(
        `(${head.length} messages condensed extractively — set an API key for abstractive summaries)`,
      )
      summary = lines.join('\n')
    } else {
      throw e
    }
  }

  const compacted: CompactionMessage[] = [
    ...systemMessages,
    {
      role: 'system',
      content: `## Conversation Summary (compacted at ${new Date().toISOString()})\n${summary}\n\n---\nThis summary replaces ${head.length} earlier messages.`,
      __meta: { compacted: true, originalCount: head.length },
    },
    ...tail,
  ]

  // The summary can still leave the transcript over the model's window: drop the
  // oldest tail messages (never the summary) until it fits, keeping tool results
  // attached to their calls.
  const summaryIndex = systemMessages.length
  while (estimateTokens(compacted) > contextLimit && compacted.length > summaryIndex + 2) {
    compacted.splice(summaryIndex + 1, 1)
    while (compacted[summaryIndex + 1]?.role === 'tool' && compacted.length > summaryIndex + 2) {
      compacted.splice(summaryIndex + 1, 1)
    }
  }

  return {
    messages: compacted,
    summary,
    originalCount: messages.length,
    compactedCount: compacted.length,
    tokenEstimate: estimateTokens(compacted),
  }
}

/**
 * Progressive compaction for very long sessions
 * Performs multiple compaction passes if still too large
 */
export async function progressiveCompact(
  gateway: Gateway,
  messages: CompactionMessage[],
  opts: CompactionOptions = {},
): Promise<CompactionResult> {
  let current = messages
  let iterations = 0
  const maxIterations = 3
  let previousRatio = Infinity

  while (iterations < maxIterations) {
    const { needed, tokenEstimate, ratio } = await needsCompaction(
      current,
      opts.contextLimit ?? 128_000,
      opts.threshold ?? 0.6,
    )
    if (!needed) {
      return {
        messages: current,
        summary: '',
        originalCount: messages.length,
        compactedCount: current.length,
        tokenEstimate,
      }
    }
    // A pass that did not lower context usage will not help; stop re-summarising.
    if (ratio >= previousRatio) break
    previousRatio = ratio
    const result = await compactMessages(gateway, current, {
      ...opts,
      keepTailRatio: Math.max(0.15, (opts.keepTailRatio ?? 0.25) - iterations * 0.05),
    })
    current = result.messages
    iterations++
  }

  return {
    messages: current,
    summary: '',
    originalCount: messages.length,
    compactedCount: current.length,
    tokenEstimate: estimateTokens(current),
  }
}

/**
 * Smart compaction that preserves tool call context
 */
export async function smartCompact(
  gateway: Gateway,
  messages: CompactionMessage[],
  opts: CompactionOptions = {},
): Promise<CompactionResult> {
  // Group messages into tool-call boundaries
  const toolBoundaries: number[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'assistant' && m.toolCalls) {
      toolBoundaries.push(i)
    }
    if (m.role === 'tool') {
      toolBoundaries.push(i)
    }
  }

  // If we have tool boundaries, try to compact whole blocks
  if (toolBoundaries.length > 2) {
    const keepTail = Math.ceil(messages.length * (opts.keepTailRatio ?? 0.25))
    const cutoff = messages.length - keepTail

    // Find last tool boundary before cutoff
    let lastBoundary = cutoff
    for (let i = toolBoundaries.length - 1; i >= 0; i--) {
      if (toolBoundaries[i] < cutoff) {
        lastBoundary = toolBoundaries[i] + 1
        break
      }
    }

    const head = messages.slice(0, lastBoundary)
    const tail = messages.slice(lastBoundary)

    if (head.length > 1) {
      let summary: string
      try {
        const gatewayMessages: GatewayMessage[] = head.map((m) => ({
          role: m.role,
          content: readableMessageContent(m.content).text,
          toolCallID: m.toolCallID,
          toolCalls: m.toolCalls?.map((tc) => ({ id: tc.id, name: tc.name })),
        }))
        summary = await gateway.summarize(gatewayMessages, opts.smallModel, { slot: 'compact' })
      } catch (e) {
        const msg = (e as Error).message ?? ''
        if (
          msg.includes('No API key') ||
          (e as { code?: string }).code === 'NO_API_KEY' ||
          (e as { name?: string }).name === 'ProviderError'
        ) {
          summary = `Extractive summary of ${head.length} messages — set API key for abstractive`
        } else throw e
      }
      return {
        messages: [{ role: 'system', content: `## Conversation Summary\n${summary}` }, ...tail],
        summary,
        originalCount: messages.length,
        compactedCount: tail.length + 1,
        tokenEstimate: estimateTokens([...tail, { role: 'user', content: summary }]),
      }
    }
  }

  // Fallback to standard compaction
  return compactMessages(gateway, messages, opts)
}
