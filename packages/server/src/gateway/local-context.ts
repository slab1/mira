/**
 * Gateway — Local / Micro-SLM Context Budget Fitter
 *
 * Ensures prompts, tool schemas, and message history fit within the actual
 * context window (`n_ctx`) of local inference runtimes (`llama-server`,
 * `mlx-lm`, `ollama`) without triggering HTTP 400 `exceed_context_size_error`.
 */

import type { GatewayContentPart, GatewayMessage, StreamOptions } from './types.js'
import { stripAssistantErrorNotice } from './thinking.js'

export interface LocalContextInfo {
  modelId: string
  nCtx: number | null
  supportsTools: boolean | null
  maxPromptTokensOverride?: number
}

export interface ParsedContextOverflow {
  nCtx: number
  promptTokens?: number
}

/** Rough conservative BPE ratio (~2.6 chars/token) so code/JSON never silently overflows. */
export function estimateConservativeTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 2.6) + 4
}

export function isBoundedLocalModel(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase()
  if (lower.endsWith('.gguf')) return true
  if (lower.startsWith('offline/')) return true
  const slash = lower.indexOf('/')
  if (slash > 0) {
    const provider = lower.slice(0, slash).trim()
    if (
      provider === 'llama-server' ||
      provider === 'mlx-lm' ||
      provider === 'ollama' ||
      provider === 'local' ||
      provider === 'offline'
    ) {
      return true
    }
  }
  const bare = slash >= 0 ? lower.slice(slash + 1) : lower
  return /^(smollm|granite|lfm|qwen|deepseek-r1|bge|minilm|arctic-embed|gte|embeddinggemma|nomic-embed|llama3|phi|olmoe)/.test(
    bare,
  )
}

/**
 * Returns the verified native context window for any cloud, local, or offline model.
 * If a provider endpoint reported a valid, realistic context size (not a dummy fallback),
 * it is respected; otherwise, model family parameters are applied.
 */
export function getModelContextWindow(
  modelId: string,
  reportedContext?: number,
): number {
  const clean = modelId.trim().toLowerCase()
  const bare = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean
  const stem = bare.replace(/\.gguf$/i, '').replace(/:latest$/i, '')
  const isLocalOrOffline = isBoundedLocalModel(clean)

  if (
    typeof reportedContext === 'number' &&
    Number.isFinite(reportedContext) &&
    reportedContext >= 512
  ) {
    // If a local/micro model is reporting a generic 128k cloud default, bypass it
    // unless the model is actually a native 128k model like llama3.2/3.3.
    const isGeneric128kOnMicro =
      reportedContext === 128_000 &&
      isLocalOrOffline &&
      !/(?:llama-?3\.[123]|glm-?5)/.test(stem)
    if (!isGeneric128kOnMicro) {
      return Math.floor(reportedContext)
    }
  }

  // ── 1. Google Gemini (Cloud) ──
  if (clean.includes('gemini-2.5-pro') || clean.includes('gemini-1.5-pro')) return 2_000_000
  if (clean.includes('gemini-2.5') || clean.includes('gemini-2.0') || clean.includes('gemini-1.5')) return 1_048_576
  if (clean.startsWith('google/') || clean.includes('gemini')) return 1_048_576

  // ── 2. Anthropic Claude (Cloud) ──
  if (clean.startsWith('anthropic/') || clean.includes('claude')) return 200_000

  // ── 3. OpenAI (Cloud) ──
  if (clean.includes('o1') || clean.includes('o3-mini')) return 200_000
  if (clean.includes('gpt-4o') || clean.includes('gpt-4-turbo')) return 128_000
  if (clean.includes('gpt-4-32k')) return 32_768
  if (clean.includes('gpt-4')) return 8_192
  if (clean.includes('gpt-3.5')) return 16_385

  // ── 4. DeepSeek (Cloud) ──
  if (clean.includes('deepseek-chat') || clean.includes('deepseek-reasoner') || clean.includes('deepseek-v3')) return 64_000

  // ── 5. NVIDIA NIM / Nemotron (Cloud) ──
  if (clean.includes('nemotron')) return 128_000

  // ── 6. Mistral (Cloud) ──
  if (clean.includes('codestral')) return 256_000
  if (clean.includes('mistral-large')) return 128_000
  if (clean.includes('mixtral-8x22b')) return 64_000
  if (clean.includes('mistral') || clean.includes('mixtral')) return 32_768

  // ── 7. Offline & Local Models ──
  // Embedding models: ultra-lean vectors (512 tokens)
  if (
    stem.includes('bge-micro') ||
    stem.includes('minilm') ||
    stem.includes('arctic-embed-xs') ||
    stem.includes('gte-small') ||
    stem.includes('bge-small')
  ) {
    return 512
  }
  if (stem.includes('embeddinggemma')) return 2_048
  if (stem.includes('bge-m3') || stem.includes('nomic-embed')) return 8_192

  // Micro SLMs: 135M - 360M
  if (stem.includes('smollm2') || stem.includes('smollm')) return 8_192
  if (stem.includes('granite') || stem.includes('lfm2') || stem.includes('lfm')) return 8_192

  // Small & Medium Open Weights: 1B - 8B
  if (
    stem.includes('llama-3.2') ||
    stem.includes('llama3.2') ||
    stem.includes('llama-3.3') ||
    stem.includes('llama3.3') ||
    stem.includes('llama-3.1') ||
    stem.includes('llama3.1')
  ) {
    return 131_072
  }
  if (
    stem.includes('qwen2.5') ||
    stem.includes('qwen-2.5') ||
    stem.includes('qwen3') ||
    stem.includes('qwen-3')
  ) {
    return 32_768
  }
  if (stem.includes('deepseek-r1')) return 32_768
  if (stem.includes('phi-3') || stem.includes('phi-4')) return 14_336
  if (stem.includes('gemma-2') || stem.includes('gemma2')) return 8_192
  if (stem.includes('olmoe')) return 4_096
  if (stem.includes('glm-5')) return 131_072

  // Built-in rule-based fallback
  if (clean === 'offline/mira-local' || clean.startsWith('offline/')) return 4_096

  // Local loopback provider defaults (if no other model name matched)
  if (isLocalOrOffline) {
    return clean.startsWith('ollama/') ? 8_192 : 4_096
  }

  // Cloud general fallback
  return 128_000
}

/**
 * Resolves the effective context limit for session compaction and budget checks.
 * Uses the model's actual context window, respecting any explicit user MIRA_CONTEXT_LIMIT cap.
 */
export function resolveModelContextLimit(model?: string, fallbackLimit = 128_000): number {
  if (!model) return fallbackLimit
  const modelLimit = getModelContextWindow(model)
  if (process.env.MIRA_CONTEXT_LIMIT) {
    const envLimit = Number(process.env.MIRA_CONTEXT_LIMIT)
    if (Number.isFinite(envLimit) && envLimit > 0) {
      return Math.min(modelLimit, envLimit)
    }
  }
  return modelLimit
}

/** Detect `llama.cpp` / OpenAI-compatible context overflow errors and extract `n_ctx`. */
export function parseContextOverflowError(err: unknown): ParsedContextOverflow | null {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  if (
    !/exceed_context_size_error|exceeds the available context size|context length exceeded|maximum context length/i.test(
      msg,
    )
  ) {
    return null
  }
  const promptMatch = /request\s*\((\d+)\s*tokens\)|"n_prompt_tokens"\s*:\s*(\d+)/i.exec(msg)
  const ctxMatch =
    /available context size\s*\((\d+)\s*tokens\)|"n_ctx"\s*:\s*(\d+)|maximum context length is\s*(\d+)/i.exec(
      msg,
    )
  const nCtxRaw = Number(ctxMatch?.[1] ?? ctxMatch?.[2] ?? ctxMatch?.[3] ?? '')
  const promptRaw = Number(promptMatch?.[1] ?? promptMatch?.[2] ?? '')
  if (!Number.isFinite(nCtxRaw) || nCtxRaw < 256) {
    return { nCtx: 4096, ...(Number.isFinite(promptRaw) && promptRaw > 0 ? { promptTokens: promptRaw } : {}) }
  }
  return {
    nCtx: nCtxRaw,
    ...(Number.isFinite(promptRaw) && promptRaw > 0 ? { promptTokens: promptRaw } : {}),
  }
}

function messageContentText(content: GatewayMessage['content']): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return (content as GatewayContentPart[])
      .map((p) => (p.type === 'text' ? p.text : '[image]'))
      .join('\n')
  }
  return JSON.stringify(content ?? '')
}

function estimateMessageTokens(msg: GatewayMessage): number {
  let chars = messageContentText(msg.content).length + 24
  if (msg.toolCalls?.length) {
    chars += JSON.stringify(msg.toolCalls).length
  }
  if (msg.toolResults?.length) {
    chars += JSON.stringify(msg.toolResults).length
  }
  return estimateConservativeTokens('x'.repeat(chars))
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars < 80) return text.slice(0, Math.max(0, maxChars))
  const head = Math.floor(maxChars * 0.6)
  const tail = Math.max(20, maxChars - head - 32)
  return `${text.slice(0, head)}\n...[truncated for local context]...\n${text.slice(-tail)}`
}

/**
 * Compact a large Mira system prompt (which can include 8 KB AGENTS.md + engineering
 * rubrics + 20-project delegation lists) into a crisp instruction block suitable for
 * tight local SLM context windows.
 */
export function compactLocalSystemPrompt(
  system: string,
  maxTokens: number,
  opts?: { toolsDropped?: boolean },
): string {
  const trimmed = system.trim()
  if (!trimmed) return ''
  const targetChars = Math.max(280, Math.floor(maxTokens * 2.4))
  if (trimmed.length <= targetChars && !opts?.toolsDropped) {
    return trimmed
  }

  // Strip bulky project instruction files & multi-project delegation catalogs first.
  const withoutBulk = trimmed
    .replace(/\n?# Project Instructions \([^)]+\)[\s\S]*?(?=\n\[(?:Workspace Context|Session Mode|Available Projects|DOOM-LOOP|Loop Awareness)|$)/gi, '')
    .replace(/\[Available Projects for Delegation\][\s\S]*?(?=\n\[(?:Workspace Context|Session Mode|DOOM-LOOP|Loop Awareness)|$)/gi, '')
    .replace(/When the task involves code:[\s\S]*?(?=\nYou are assisting |\n\[(?:Workspace Context|Session Mode)|$)/gi, '')
    .trim()

  const keepLines: string[] = []
  const firstPara = withoutBulk.split(/\n{2,}/)[0]?.trim()
  if (firstPara) {
    keepLines.push(firstPara.slice(0, 320))
  }

  const assistingMatch = /^You are assisting [^\n]+$/m.exec(withoutBulk)
  if (assistingMatch) {
    keepLines.push(assistingMatch[0])
  }

  const modeMatch =
    /\[(?:Workspace Context|Session Mode:[^\]]+)\][\s\S]{0,360}?(?=\n{2,}|$)/.exec(withoutBulk)
  if (modeMatch) {
    keepLines.push(modeMatch[0].trim())
  }

  if (opts?.toolsDropped) {
    keepLines.push(
      'Answer the user directly and concisely in plain text or Markdown without emitting tool-call JSON.',
    )
  }

  const combined = keepLines.filter(Boolean).join('\n\n')
  if (combined.length <= targetChars) {
    return combined
  }
  return truncateMiddle(combined, targetChars)
}

function selectCompactTools(
  tools: StreamOptions['tools'],
  messages: GatewayMessage[],
  maxToolTokens: number,
): StreamOptions['tools'] | undefined {
  if (!tools) return undefined
  const entries = Object.entries(tools)
  if (entries.length === 0 || maxToolTokens < 160) return undefined

  const fullTokens = estimateConservativeTokens(JSON.stringify(tools))
  if (fullTokens <= maxToolTokens) return tools

  const latestUserText =
    [...messages]
      .reverse()
      .find((m) => m.role === 'user')
      ?.content?.toString()
      .toLowerCase() ?? ''

  const scored = entries.map(([name, def]) => {
    const tokens = name.toLowerCase().split(/[_-]+/)
    let score = 0
    if (latestUserText.includes(name.toLowerCase())) score += 5
    for (const tok of tokens) {
      if (tok.length >= 3 && latestUserText.includes(tok)) score += 2
    }
    if (name === 'read' || name === 'glob' || name === 'grep' || name === 'websearch') score += 1
    return { name, def, score }
  })
  scored.sort((a, b) => b.score - a.score)

  const compact: NonNullable<StreamOptions['tools']> = {}
  let usedTokens = 8
  for (const item of scored.slice(0, 6)) {
    const slimDef = {
      ...item.def,
      description: item.def.description.split('\n')[0].slice(0, 120),
    }
    const itemTokens = estimateConservativeTokens(JSON.stringify({ [item.name]: slimDef }))
    if (usedTokens + itemTokens > maxToolTokens) continue
    compact[item.name] = slimDef
    usedTokens += itemTokens
  }
  return Object.keys(compact).length > 0 ? compact : undefined
}

function fitMessagesToBudget(
  messages: GatewayMessage[],
  budgetTokens: number,
): GatewayMessage[] {
  if (messages.length === 0) return []

  // Pre-filter: strip assistant error notices and collapse duplicate user turns
  const sanitized: GatewayMessage[] = []
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      const raw = messageContentText(msg.content)
      const cleaned = stripAssistantErrorNotice(raw)
      if (!cleaned && (!msg.toolCalls || msg.toolCalls.length === 0)) {
        continue // Skip pure error assistant turn
      }
      if (cleaned !== raw) {
        sanitized.push({ ...msg, content: cleaned })
        continue
      }
    } else if (msg.role === 'user') {
      const userText = messageContentText(msg.content).trim()
      const prev = sanitized[sanitized.length - 1]
      if (prev && prev.role === 'user' && messageContentText(prev.content).trim() === userText) {
        continue // Deduplicate consecutive identical user turns
      }
    }
    sanitized.push(msg)
  }

  const effective = sanitized.length > 0 ? sanitized : [messages[messages.length - 1]!]
  const maxMsgsBudget = Math.max(180, budgetTokens)

  // Always keep the latest message (typically the active user turn), trimming it only if enormous.
  const keptReversed: GatewayMessage[] = []
  let usedTokens = 16 // generation prompt header overhead

  for (let i = effective.length - 1; i >= 0; i--) {
    const msg = effective[i]!
    const tokens = estimateMessageTokens(msg)
    if (keptReversed.length === 0) {
      if (tokens <= maxMsgsBudget) {
        keptReversed.push(msg)
        usedTokens += tokens
      } else {
        const allowedChars = Math.max(120, Math.floor((maxMsgsBudget - 32) * 2.5))
        keptReversed.push({
          ...msg,
          content: truncateMiddle(messageContentText(msg.content), allowedChars),
        })
        usedTokens = maxMsgsBudget
      }
      continue
    }
    if (usedTokens + tokens > maxMsgsBudget) {
      break
    }
    keptReversed.push(msg)
    usedTokens += tokens
  }

  const ordered = keptReversed.reverse()
  // Drop any orphaned leading `tool` messages after slicing old turns.
  while (ordered.length > 1 && ordered[0]?.role === 'tool') {
    ordered.shift()
  }
  return ordered
}

/**
 * Fit `StreamOptions` (`system`, `tools`, `messages`, `maxTokens`) cleanly inside a
 * local runtime's `n_ctx` so small models respond quickly without 400 overflow errors.
 */
export function fitLocalStreamOptions(
  opts: StreamOptions,
  info: LocalContextInfo,
): StreamOptions {
  const knownCtx = getModelContextWindow(info.modelId)
  const fallbackCtx = Math.min(knownCtx, info.modelId.toLowerCase().startsWith('ollama/') ? 8192 : 4096)
  const effectiveNCtx = info.nCtx && info.nCtx >= 512 ? info.nCtx : fallbackCtx
  const defaultMaxTokens = Math.min(768, Math.max(256, Math.floor(effectiveNCtx * 0.2)))
  const maxAllowedOut = Math.max(256, Math.floor(effectiveNCtx * 0.35))
  const maxTokens = Math.min(
    opts.maxTokens && opts.maxTokens > 0 ? opts.maxTokens : defaultMaxTokens,
    maxAllowedOut,
  )
  const rawInputBudget = Math.max(384, Math.floor((effectiveNCtx - maxTokens) * 0.85))
  const inputBudget =
    info.maxPromptTokensOverride !== undefined
      ? Math.max(256, Math.min(rawInputBudget, info.maxPromptTokensOverride))
      : rawInputBudget

  let nextTools = opts.tools
  if (info.supportsTools === false || (info.maxPromptTokensOverride !== undefined && info.maxPromptTokensOverride < 1800)) {
    nextTools = undefined
  } else if (nextTools && Object.keys(nextTools).length > 0) {
    nextTools = selectCompactTools(nextTools, opts.messages, Math.floor(inputBudget * 0.3))
  }

  const toolsDropped = Boolean(opts.tools && Object.keys(opts.tools).length > 0) && !nextTools
  const toolsTokens = nextTools ? estimateConservativeTokens(JSON.stringify(nextTools)) : 0
  const maxSystemTokens = Math.min(700, Math.max(160, Math.floor((inputBudget - toolsTokens) * 0.35)))
  const nextSystem = opts.system
    ? compactLocalSystemPrompt(opts.system, maxSystemTokens, { toolsDropped })
    : opts.system
  const systemTokens = nextSystem ? estimateConservativeTokens(nextSystem) : 0
  const remainingForMessages = Math.max(180, inputBudget - toolsTokens - systemTokens)
  const nextMessages = fitMessagesToBudget(opts.messages, remainingForMessages)

  return {
    ...opts,
    ...(nextSystem !== undefined ? { system: nextSystem } : {}),
    tools: nextTools,
    messages: nextMessages,
    maxTokens,
  }
}
