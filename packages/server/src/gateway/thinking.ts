/**
 * Gateway — Thinking / Reasoning Token Hygiene
 *
 * Shared helpers to:
 * 1. Extract inline `<think>...</think>` / `<reasoning>...</reasoning>` tags from
 *    streaming `delta.content` chunks into `reasoning-delta` events.
 * 2. Strip explicit closed, unclosed, or template-prefilled reasoning blocks
 *    from non-streaming outputs and historical assistant messages.
 * 3. Safely enable `chat_template_kwargs: { enable_thinking: false }` for
 *    non-reasoning capability slots with automatic HTTP 400 fallback caching.
 */

const CLOSED_REASONING_BLOCK_RE = /<(think|reasoning)>[\s\S]*?<\/\1>\s*/gi
const UNCLOSED_REASONING_TAIL_RE = /<(think|reasoning)>[\s\S]*$/i
const ORPHANED_CLOSING_PREFIX_RE = /^[\s\S]*?<\/(?:think|reasoning)>\s*/i
const ANY_REASONING_TAG_RE = /<\/?(?:think|reasoning)>/i

const OPEN_OR_CLOSE_TAGS = ['<think>', '</think>', '<reasoning>', '</reasoning>'] as const
const CLOSE_TAGS = {
  think: '</think>',
  reasoning: '</reasoning>',
} as const

/** Endpoints/models known to emit excessive thinking tokens unless `enable_thinking: false` is set. */
const THINKING_COMPAT_HOST_RE = /nvidia|integrate\.api\.nvidia\.com/i
const THINKING_HYBRID_MODEL_RE = /nemotron|qwen3|qwq|deepseek-r1|smollm/i
const UNSUPPORTED_HOST_RE =
  /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com/i

/** Remember (baseURL, modelID) pairs that returned HTTP 400 on `chat_template_kwargs`. */
const rejectedChatTemplateKwargsEndpoints = new Set<string>()
/** Remember (baseURL, modelID) pairs that returned HTTP 400 on `reasoning_effort`. */
const rejectedReasoningEffortEndpoints = new Set<string>()

function endpointKey(baseURL: string, modelID: string): string {
  return `${baseURL.replace(/\/+$/, '').toLowerCase()}::${modelID.toLowerCase()}`
}

function modelIdFromEndpointKey(key: string): string {
  const idx = key.indexOf('::')
  return idx >= 0 ? key.slice(idx + 2) : key
}

export function shouldSendDisableThinking(opts: {
  baseURL: string
  modelID: string
  allowKeylessLocal?: boolean
  disableThinking?: boolean
}): boolean {
  if (opts.disableThinking !== true) return false
  if (UNSUPPORTED_HOST_RE.test(opts.baseURL)) return false
  if (rejectedChatTemplateKwargsEndpoints.has(endpointKey(opts.baseURL, opts.modelID))) {
    return false
  }
  return Boolean(
    opts.allowKeylessLocal ||
      THINKING_COMPAT_HOST_RE.test(opts.baseURL) ||
      THINKING_HYBRID_MODEL_RE.test(opts.modelID),
  )
}

export function markChatTemplateKwargsRejected(baseURL: string, modelID: string): void {
  rejectedChatTemplateKwargsEndpoints.add(endpointKey(baseURL, modelID))
}

export function shouldSendReasoningEffort(opts: {
  baseURL: string
  modelID: string
  allowKeylessLocal?: boolean
}): boolean {
  if (opts.allowKeylessLocal) return false
  return !rejectedReasoningEffortEndpoints.has(endpointKey(opts.baseURL, opts.modelID))
}

export function markReasoningEffortRejected(baseURL: string, modelID: string): void {
  rejectedReasoningEffortEndpoints.add(endpointKey(baseURL, modelID))
}

export function getModelThinkingStatus(): {
  rejectedReasoningEffort: string[]
  rejectedChatTemplateKwargs: string[]
} {
  return {
    rejectedReasoningEffort: [...new Set([...rejectedReasoningEffortEndpoints].map(modelIdFromEndpointKey))],
    rejectedChatTemplateKwargs: [...new Set([...rejectedChatTemplateKwargsEndpoints].map(modelIdFromEndpointKey))],
  }
}

export function isUnsupportedKwargs400(status: number, errText: string): boolean {
  if (status !== 400) return false
  // Do NOT misclassify context-window overflows, invalid model IDs, or key errors as kwargs rejection
  if (
    /exceed_context_size_error|exceeds the available context size|context length|maximum context/i.test(
      errText,
    )
  ) {
    return false
  }
  return /chat_template_kwargs|enable_thinking|(?:unknown|unrecognized|unsupported|invalid|unexpected)\s+(?:parameter|argument|field|keyword|property|input)|extra\s+inputs?\s+(?:are|is)\s+not\s+permitted/i.test(
    errText,
  )
}

/**
 * Strip explicit `<think>...</think>` and `<reasoning>...</reasoning>` blocks,
 * unclosed trailing `<think>` spans (from `max_tokens` cutoffs), and
 * orphaned leading `</think>` spans (when a chat template pre-filled `<think>`).
 */
export function stripExplicitReasoning(text: string): string {
  if (!text || !ANY_REASONING_TAG_RE.test(text)) {
    return text
  }
  return text
    .replace(CLOSED_REASONING_BLOCK_RE, '')
    .replace(UNCLOSED_REASONING_TAIL_RE, '')
    .replace(ORPHANED_CLOSING_PREFIX_RE, '')
    .trim()
}

export type SplitReasoningPiece = { type: 'text' | 'reasoning'; text: string }

function trailingPartialTagLength(buf: string, candidates: readonly string[]): number {
  const lastLt = buf.lastIndexOf('<')
  if (lastLt === -1) return 0
  const tail = buf.slice(lastLt).toLowerCase()
  if (tail.length > 12) return 0
  for (const tag of candidates) {
    if (tag.startsWith(tail) && tail.length < tag.length) {
      return tail.length
    }
  }
  return 0
}

/**
 * Stateful splitter for OpenAI-compatible `delta.content` streams that
 * routes `<think>...</think>` and `<reasoning>...</reasoning>` spans into
 * `reasoning` chunks while buffering partial tag boundaries across deltas.
 */
export function createInlineReasoningSplitter(): {
  push(chunk: string): SplitReasoningPiece[]
  flush(): SplitReasoningPiece[]
} {
  let inTag: 'think' | 'reasoning' | null = null
  let buffer = ''
  let trimLeadingWhitespace = false

  const emitPiece = (
    out: SplitReasoningPiece[],
    type: 'text' | 'reasoning',
    raw: string,
  ): void => {
    let text = raw
    if (type === 'text' && trimLeadingWhitespace) {
      text = text.replace(/^\s+/, '')
      if (text.length === 0) return
      trimLeadingWhitespace = false
    }
    if (text.length > 0) {
      out.push({ type, text })
    }
  }

  return {
    push(chunk: string): SplitReasoningPiece[] {
      if (!chunk) return []
      buffer += chunk
      const out: SplitReasoningPiece[] = []

      while (buffer.length > 0) {
        if (inTag === null) {
          const lower = buffer.toLowerCase()
          const thinkOpen = lower.indexOf('<think>')
          const reasonOpen = lower.indexOf('<reasoning>')
          const thinkClose = lower.indexOf('</think>')
          const reasonClose = lower.indexOf('</reasoning>')

          const firstOpen = [
            thinkOpen >= 0 ? { idx: thinkOpen, tag: 'think' as const, len: 7 } : null,
            reasonOpen >= 0 ? { idx: reasonOpen, tag: 'reasoning' as const, len: 11 } : null,
          ]
            .filter((x): x is NonNullable<typeof x> => x !== null)
            .sort((a, b) => a.idx - b.idx)[0]

          const firstClose = [
            thinkClose >= 0 ? { idx: thinkClose, len: 8 } : null,
            reasonClose >= 0 ? { idx: reasonClose, len: 12 } : null,
          ]
            .filter((x): x is NonNullable<typeof x> => x !== null)
            .sort((a, b) => a.idx - b.idx)[0]

          // Stray closing tag before any opening tag (template pre-filled `<think>`)
          if (firstClose && (!firstOpen || firstClose.idx < firstOpen.idx)) {
            if (firstClose.idx > 0) {
              emitPiece(out, 'reasoning', buffer.slice(0, firstClose.idx))
            }
            buffer = buffer.slice(firstClose.idx + firstClose.len)
            trimLeadingWhitespace = true
            continue
          }

          if (firstOpen) {
            if (firstOpen.idx > 0) {
              emitPiece(out, 'text', buffer.slice(0, firstOpen.idx))
            }
            buffer = buffer.slice(firstOpen.idx + firstOpen.len)
            inTag = firstOpen.tag
            trimLeadingWhitespace = false
            continue
          }

          const holdLen = trailingPartialTagLength(buffer, OPEN_OR_CLOSE_TAGS)
          const safeLen = buffer.length - holdLen
          if (safeLen > 0) {
            emitPiece(out, 'text', buffer.slice(0, safeLen))
            buffer = buffer.slice(safeLen)
          }
          break
        } else {
          const closeTag = CLOSE_TAGS[inTag]
          const closeIdx = buffer.toLowerCase().indexOf(closeTag)
          if (closeIdx >= 0) {
            if (closeIdx > 0) {
              emitPiece(out, 'reasoning', buffer.slice(0, closeIdx))
            }
            buffer = buffer.slice(closeIdx + closeTag.length)
            inTag = null
            trimLeadingWhitespace = true
            continue
          }

          const holdLen = trailingPartialTagLength(buffer, [closeTag])
          const safeLen = buffer.length - holdLen
          if (safeLen > 0) {
            emitPiece(out, 'reasoning', buffer.slice(0, safeLen))
            buffer = buffer.slice(safeLen)
          }
          break
        }
      }

      return out
    },

    flush(): SplitReasoningPiece[] {
      if (!buffer) return []
      const out: SplitReasoningPiece[] = []
      const type: 'text' | 'reasoning' = inTag ? 'reasoning' : 'text'
      emitPiece(out, type, buffer)
      buffer = ''
      inTag = null
      return out
    },
  }
}

/**
 * Strips user-facing error notices (e.g. `⚠️ Gateway 400...`, timeout notices,
 * loop budget warnings, or raw context-overflow JSON) that were persisted into
 * assistant message text parts, preventing models from parroting failure banners
 * in conversational history.
 */
export function stripAssistantErrorNotice(text: string): string {
  if (!text) return ''
  const trimmed = text.trim()
  if (
    trimmed.startsWith('⚠️') ||
    /^\[System:\s*[^\]]+(?:budget exceeded|abort|timeout|error)/i.test(trimmed) ||
    (trimmed.startsWith('{"error":') && /exceed_context_size_error|context size/i.test(trimmed))
  ) {
    return ''
  }
  const noticeIdx = text.indexOf('\n\n⚠️')
  if (noticeIdx >= 0) {
    return text.slice(0, noticeIdx).trim()
  }
  const sysIdx = text.search(/\n\n\[System:\s*[^\]]+(?:budget exceeded|abort|timeout|error)/i)
  if (sysIdx >= 0) {
    return text.slice(0, sysIdx).trim()
  }
  const jsonErrIdx = text.search(/\n\n\{"error":\s*\{[^}]*exceed_context_size_error/i)
  if (jsonErrIdx >= 0) {
    return text.slice(0, jsonErrIdx).trim()
  }
  return trimmed
}
