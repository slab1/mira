/**
 * Mira Session Helpers
 *
 * Helper functions for session and prompt management.
 */

import type { LoopMessage } from './types.js'
import type { Gateway } from '../gateway/index.js'
import type { GatewayRouter } from '../gateway/router.js'
import type { SubgatewayRegistry } from '../gateway/registry.js'
import { stripAssistantErrorNotice, stripExplicitReasoning } from '../gateway/thinking.js'
import { getConfig } from '../config/index.js'

/** Max chars kept verbatim for any single tool result placed into LLM prompt context. */
export const MAX_TOOL_RESULT_CHARS = 8_000

/** Max chars kept per older tool result once summarized out of the recent tail. */
export const OLD_TOOL_TRACE_MAX_CHARS = 500

/** Max contiguous read-only tool calls dispatched concurrently in a single wave. */
export const MAX_PARALLEL_TOOL_CALLS = 8

/**
 * Tools that are verified read-only, non-mutating, and safe to execute concurrently
 * when an LLM emits multiple tool calls in a single turn.
 *
 * Excluded intentionally:
 * - session_fork (mutates DB by creating a child session)
 * - diagnose (isReadOnly: false; runs build/test subprocesses with side effects)
 * - lsp (checked conditionally via isReadOnlyParallelTool because operation="rename" mutates files)
 */
export const READ_ONLY_PARALLEL_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'memory_search',
  'finding_list',
  'session_list',
  'findCallers',
  'findDependencies',
  'findDependents',
  'analyzeRemoval',
  'getRepoMap',
  'analyzeImpact',
  'websearch',
  'webfetch',
  'tool_search',
  'think',
])

/**
 * Returns true only when a tool call is guaranteed safe to execute concurrently
 * with other read-only calls. Fails closed for `lsp` when args are missing or
 * specify a mutating `rename` operation.
 */
export function isReadOnlyParallelTool(name: string, args?: unknown): boolean {
  if (READ_ONLY_PARALLEL_TOOLS.has(name)) return true
  if (name === 'lsp') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false
    const a = args as Record<string, unknown>
    const op = typeof a.operation === 'string' ? a.operation.trim().toLowerCase() : ''
    const action = typeof a.action === 'string' ? a.action.trim().toLowerCase() : ''
    if (!op && !action) return false
    return op !== 'rename' && action !== 'rename'
  }
  return false
}

/**
 * Extract a Retry-After hint (seconds, HTTP-date, or numeric ms) from common
 * provider error shapes (Error.retryAfter, Error.retryAfterMs, Fetch Headers,
 * or plain case-insensitive header maps).
 */
export function extractRetryAfterHeader(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  const e = err as {
    retryAfter?: unknown
    retryAfterMs?: unknown
    headers?: unknown
  }
  if (typeof e.retryAfter === 'string' && e.retryAfter.trim()) {
    return e.retryAfter.trim()
  }
  if (typeof e.retryAfter === 'number' && Number.isFinite(e.retryAfter) && e.retryAfter >= 0) {
    return String(e.retryAfter)
  }
  if (
    typeof e.retryAfterMs === 'number' &&
    Number.isFinite(e.retryAfterMs) &&
    e.retryAfterMs >= 0
  ) {
    return String(e.retryAfterMs / 1000)
  }
  const h = e.headers
  if (h && typeof h === 'object') {
    const maybeHeaders = h as { get?: (name: string) => string | null }
    if (typeof maybeHeaders.get === 'function') {
      const val = maybeHeaders.get('retry-after')
      if (typeof val === 'string' && val.trim()) return val.trim()
    } else {
      for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
        if (k.toLowerCase() === 'retry-after') {
          if (typeof v === 'string' && v.trim()) return v.trim()
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return String(v)
        }
      }
    }
  }
  return null
}

/**
 * Sleep for `ms` milliseconds, resolving immediately with `false` if `signal`
 * aborts so cancellation never stalls behind retry backoff timers.
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Truncate oversized tool output while preserving the head (setup/imports/header)
 * and tail (errors/summary/final lines).
 */
export function truncateToolOutput(text: string, maxChars = MAX_TOOL_RESULT_CHARS): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 100) return text.slice(0, maxChars)
  const omittedApprox = text.length - maxChars
  const marker = `\n...[truncated ${omittedApprox} chars]...\n`
  const budget = Math.max(20, maxChars - marker.length)
  const headLen = Math.floor(budget * 0.65)
  const tailLen = budget - headLen
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(-tailLen) : ''}`
}

/**
 * Prune explicit internal reasoning blocks (<think>/<reasoning>, including
 * unclosed tails or template-prefilled closing fragments) from all assistant
 * messages—including tool-calling turns—without touching toolCalls, toolResults,
 * or non-assistant messages.
 */
export function pruneReasoning(messages: LoopMessage[]): LoopMessage[] {
  return messages.map((m) => {
    if (m.role !== 'assistant') {
      return m
    }
    if (typeof m.content === 'string' && m.content) {
      const sanitized = stripAssistantErrorNotice(m.content)
      const cleaned = stripExplicitReasoning(sanitized)
      return cleaned !== m.content ? { ...m, content: cleaned } : m
    }
    if (Array.isArray(m.content)) {
      let changed = false
      const nextParts = m.content.map((part) => {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
          const sanitized = stripAssistantErrorNotice(part.text)
          const cleaned = stripExplicitReasoning(sanitized)
          if (cleaned !== part.text) {
            changed = true
            return { ...part, text: cleaned }
          }
        }
        return part
      })
      return changed ? { ...m, content: nextParts } : m
    }
    return m
  })
}

/**
 * Summarize tool traces outside the recent tail to reduce context size.
 * Works for both live in-loop messages (with toolResults) and reloaded history (content only).
 */
export function summarizeToolTraces(messages: LoopMessage[], stepCount: number): LoopMessage[] {
  if (stepCount < 3 || messages.length <= 10) return messages

  // Always preserve at least the recent tail of active tool interactions verbatim so the LLM
  // can see tool outputs, validation errors, and doom-loop adjustment guidance.
  let preserveStart = Math.max(0, messages.length - 8)
  // Align preserveStart cleanly on a non-tool boundary so tool results never become orphaned
  while (preserveStart > 0 && messages[preserveStart]?.role === 'tool') {
    preserveStart--
  }
  // Never split right after an assistant message that had toolCalls without its following tool results
  if (
    preserveStart > 0 &&
    messages[preserveStart - 1]?.role === 'assistant' &&
    messages[preserveStart - 1]?.toolCalls?.length
  ) {
    preserveStart--
  }

  const head = messages.slice(0, preserveStart)
  const tail = messages.slice(preserveStart)
  if (head.length === 0) return messages

  const summarized: LoopMessage[] = []
  let toolCallBuffer: LoopMessage[] = []

  const flushBuffer = () => {
    if (toolCallBuffer.length === 0) return
    const callNamesById = new Map<string, string>()
    for (const m of toolCallBuffer) {
      for (const tc of m.toolCalls ?? []) {
        callNamesById.set(tc.id, tc.name)
      }
    }
    const toolNames = toolCallBuffer
      .flatMap((m) => m.toolCalls?.map((tc) => tc.name) ?? [])
      .join(', ')
    const results: string[] = []
    for (const m of toolCallBuffer) {
      if (m.toolResults?.length) {
        for (const tr of m.toolResults) {
          results.push(
            `${tr.name}: ${truncateToolOutput(JSON.stringify(tr.result ?? null), OLD_TOOL_TRACE_MAX_CHARS)}`,
          )
        }
      } else if (m.role === 'tool') {
        const name = (m.toolCallID && callNamesById.get(m.toolCallID)) || 'tool'
        const raw =
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? null)
        if (raw) {
          results.push(`${name}: ${truncateToolOutput(raw, OLD_TOOL_TRACE_MAX_CHARS)}`)
        }
      }
    }
    summarized.push({
      role: 'assistant',
      content: results.length
        ? `[Earlier Tool Execution Summary: ${toolNames || 'tools'}] Results: ${results.join('; ')}`
        : `[Earlier Tool Execution Summary: ${toolNames || 'tools'}]`,
    })
    toolCallBuffer = []
  }

  for (const msg of head) {
    if (msg.toolCalls?.length || msg.toolResults?.length || msg.role === 'tool') {
      toolCallBuffer.push(msg)
    } else {
      flushBuffer()
      summarized.push(msg)
    }
  }
  flushBuffer()

  return [...summarized, ...tail]
}

/**
 * Get the gateway router from gateway if available.
 */
export function getRouter(gateway: Gateway): GatewayRouter | null {
  return (gateway as unknown as { router?: GatewayRouter }).router ?? null
}

/**
 * Get the subgateway registry from gateway if available.
 */
export function getRegistry(gateway: Gateway): SubgatewayRegistry | null {
  return (gateway as unknown as { registry?: SubgatewayRegistry }).registry ?? null
}

/**
 * Type guard for GatewayRouter
 */
export function isGatewayRouter(value: unknown): value is GatewayRouter {
  return typeof value === 'object' && value !== null && 'route' in value
}

/**
 * Type guard for SubgatewayRegistry
 */
export function isSubgatewayRegistry(value: unknown): value is SubgatewayRegistry {
  return typeof value === 'object' && value !== null && 'get' in value
}

/**
 * Resolve the lane for a session based on model and configuration.
 */
export function resolveLane(modelID: string, configOverrides?: Partial<{ lane: string }>): string {
  const cfg = getConfig()
  const routing = cfg.routing as Record<string, unknown> | undefined
  const laneMapping = routing?.laneModel as Record<string, string> | undefined

  // Check overrides first
  if (configOverrides?.lane) {
    return configOverrides.lane
  }

  // Check lane mapping
  if (laneMapping?.[modelID]) {
    return laneMapping[modelID]
  }

  // Default lane
  return (routing?.defaultLane as string) ?? 'default'
}

/**
 * Get the cost cap for a lane.
 */
export function laneCostCap(lane: string): number {
  const cfg = getConfig()
  const routing = cfg.routing as Record<string, unknown> | undefined
  const caps = routing?.laneCostCaps as Record<string, number> | undefined
  return caps?.[lane] ?? Infinity
}

/**
 * Get the model for a tier.
 */
export function tierModel(tier: string | undefined, fallbackSmall?: string): string {
  const cfg = getConfig()
  const tierModels = (cfg as unknown as Record<string, unknown>).tierModels as
    Record<string, string> | undefined
  if (tier && tierModels?.[tier]) {
    return tierModels[tier]
  }
  return fallbackSmall ?? cfg.smallModel ?? cfg.model
}

/**
 * Built-in USD-per-million-token prices as [input, output]. Only prices that were verified
 * against the provider's published list belong here; everything else must be supplied through
 * MIRA_MODEL_PRICING or config `modelPricing`, otherwise cost is reported as unknown.
 */
const DEFAULT_MODEL_PRICING: Record<string, [number, number]> = {
  'google/gemini-3.5-flash-lite': [0.3, 2.5], // ai.google.dev/pricing, 2026-12
}

function pricingTable(): Record<string, [number, number]> {
  const cfg = getConfig()
  const fromCfg = (cfg as unknown as Record<string, unknown>).modelPricing as
    Record<string, [number, number]> | undefined
  let fromEnv: Record<string, [number, number]> = {}
  const raw = process.env.MIRA_MODEL_PRICING
  if (raw) {
    try {
      fromEnv = JSON.parse(raw) as Record<string, [number, number]>
    } catch {
      console.warn('[cost] MIRA_MODEL_PRICING is not valid JSON; ignored')
    }
  }
  return { ...DEFAULT_MODEL_PRICING, ...fromCfg, ...fromEnv }
}

function lookupPrice(modelID: string): [number, number] | undefined {
  const t = pricingTable()
  const lower = modelID.toLowerCase()
  const hit = t[modelID] ?? t[lower]
  if (hit) return hit
  // tolerate a provider prefix mismatch, e.g. "gemini-3.5-flash-lite" vs "google/gemini-3.5-flash-lite"
  const tail = lower.split('/').pop() ?? lower
  for (const [k, v] of Object.entries(t))
    if ((k.toLowerCase().split('/').pop() ?? k) === tail) return v
  return undefined
}

/** True when Mira has a price for this model (cost figures are real, not a silent $0). */
export function hasPriceForModel(modelID: string): boolean {
  return lookupPrice(modelID) !== undefined
}

const warnedUnpriced = new Set<string>()

/**
 * Get the price for a model. Unpriced models return [0, 0] for backwards compatibility, but
 * callers should check hasPriceForModel: lane cost caps and budgets cannot trigger on $0.
 */
export function priceForModel(modelID: string): [number, number] {
  const hit = lookupPrice(modelID)
  if (!hit && !warnedUnpriced.has(modelID)) {
    warnedUnpriced.add(modelID)
    console.warn(
      `[cost] no price for model "${modelID}": cost recorded as $0 and cost caps will not apply. ` +
        'Set MIRA_MODEL_PRICING=\'{"<model>":[inputPerM,outputPerM]}\'.',
    )
  }
  return hit ?? [0, 0]
}

/**
 * Estimate the cost in USD for a model call.
 */
export function estimateCostUSD(
  modelID: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const [inputPrice, outputPrice] = priceForModel(modelID)
  return (inputTokens * inputPrice + outputTokens * outputPrice) / 1_000_000
}

/**
 * Get the set of retired models.
 */
export function getRetiredModels(): Set<string> {
  const cfg = getConfig()
  const routing = cfg.routing as Record<string, unknown> | undefined
  const retired = routing?.retiredModels as string[] | undefined
  return new Set(retired?.map((m) => m.toLowerCase()) ?? [])
}

/**
 * Check if a model is retired.
 */
export function isRetired(modelID: string): boolean {
  const lower = modelID.toLowerCase()
  const retired = getRetiredModels()
  if (retired.has(lower)) return true
  for (const r of retired) {
    if (lower.includes(r) || r.includes(lower)) return true
  }
  return false
}

import { getAgentTemplates } from '../agents/templates.js'
import { buildRegistry } from '../gateway/provider.js'

/**
 * Resolve the effective model to use.
 */
export function resolveEffectiveModel(input: {
  model?: string
  explicitModel?: string
  sessionModel?: string
  smallModel?: string
  agent?: string | null
  task?: string
}): string {
  const cfg = getConfig()

  // 1. Explicit model
  let candidate: string | undefined = input.explicitModel ?? input.model

  // 2. Agent template model
  if (!candidate && input.agent) {
    try {
      const templates = getAgentTemplates()
      const tmpl = templates[input.agent as keyof typeof templates]
      if (tmpl?.model) {
        candidate = tmpl.model
      }
    } catch {}
  }

  // 3. Session model
  if (!candidate && input.sessionModel) {
    candidate = input.sessionModel
  }

  // 4. Config default — if its provider has no key but another configured fallback does,
  //    prefer the keyed one so a Google-only (or OpenRouter-less) install works out of the box.
  if (!candidate) {
    candidate = cfg.model
    try {
      const reg = buildRegistry(cfg)
      let defaultKeyless = false
      try {
        reg.resolve(cfg.model)
      } catch (e) {
        // resolve() throws NO_API_KEY when the default's provider has no credentials
        defaultKeyless = (e as { code?: string })?.code === 'NO_API_KEY'
      }
      if (defaultKeyless) {
        let foundKeyed: string | null = null
        const fallbacks = (cfg.routing?.fallbacks as string[] | undefined) ?? []
        for (const fb of fallbacks) {
          if (isRetired(fb)) continue
          try {
            const r = reg.resolve(fb)
            if (reg.hasKey(r.providerKey)) {
              foundKeyed = `${r.providerKey}/${r.modelID}`
              break
            }
          } catch {
            continue
          }
        }
        if (!foundKeyed) {
          for (const provKey of reg.keys()) {
            if (!reg.hasKey(provKey) || !reg.isHealthy(provKey)) continue
            const prov = reg.getProvider(provKey)
            for (const modelKey of Object.keys(prov?.models ?? {})) {
              const fullId = modelKey.startsWith(`${provKey}/`)
                ? modelKey
                : `${provKey}/${modelKey}`
              if (!isRetired(fullId)) {
                foundKeyed = fullId
                break
              }
            }
            if (foundKeyed) break
          }
        }
        if (foundKeyed) candidate = foundKeyed
      }
    } catch {}
  }

  // If candidate is retired, fall back to configured fallbacks (preferring keyed providers)
  if (isRetired(candidate)) {
    const fallbacks = (cfg.routing?.fallbacks as string[] | undefined) ?? []
    const candidates = [...fallbacks, cfg.model].filter((m) => m && !isRetired(m))
    let keyedFallback: string | null = null
    let firstResolvable: string | null = null
    try {
      const reg = buildRegistry(cfg)
      for (const fb of candidates) {
        try {
          const r = reg.resolve(fb)
          const canonical = `${r.providerKey}/${r.modelID}`
          if (!firstResolvable) firstResolvable = canonical
          if (reg.hasKey(r.providerKey)) {
            keyedFallback = canonical
            break
          }
        } catch {
          continue
        }
      }
      if (!keyedFallback) {
        for (const provKey of reg.keys()) {
          if (!reg.hasKey(provKey) || !reg.isHealthy(provKey)) continue
          const prov = reg.getProvider(provKey)
          for (const modelKey of Object.keys(prov?.models ?? {})) {
            const fullId = modelKey.startsWith(`${provKey}/`) ? modelKey : `${provKey}/${modelKey}`
            if (!isRetired(fullId)) {
              keyedFallback = fullId
              break
            }
          }
          if (keyedFallback) break
        }
      }
    } catch {}
    candidate = keyedFallback ?? firstResolvable ?? candidates[0] ?? cfg.model
  }

  return resolveModelViaGateway(candidate)
}

/**
 * Resolve model via gateway.
 */
export function resolveModelViaGateway(candidate: string): string {
  const cfg = getConfig()
  const routing = cfg.routing as Record<string, unknown> | undefined
  const aliases = routing?.aliases as Record<string, string> | undefined

  let model = candidate
  if (aliases?.[model]) {
    model = aliases[model]
  }

  try {
    const reg = buildRegistry(cfg)
    const resolved = reg.resolve(model)
    return `${resolved.providerKey}/${resolved.modelID}`
  } catch {
    return model
  }
}
