/**
 * Gateway — Subgateway
 *
 * Isolated Gateway instance per lane (default, cheap, vision, local, compaction, agent:ask, etc.)
 * Own provider/model/fallback/rateLimit/costCap/retry/timeout/stats/circuitBreaker.
 * Implements fetch+SSE, retry, fallback chain, TokenBucket, SubgatewayStatsCollector, SubgatewayError, circuit breaker.
 */

import type { MiraConfig } from '../types/index.js'
import type { Gateway, GatewayChunk, GatewayMessage, StreamOptions, GatewayStats } from './types.js'
import { ProviderError } from './errors.js'
import { ProviderRegistry } from '../providers/registry.js'
import {
  KeyRing,
  classifyError,
  chatCompletionsUrl,
  isApiKeyAuthError,
  isValidApiKey,
} from '../providers/auth.js'
import { liveOpenAIStream } from './stream.js'
import { observeStreamOutcome, peekFirstChunkOrFail } from './stream-failover.js'
import { backoffWithJitter, parseRetryAfter } from './retry.js'
import { summarizeWithFallback, extractiveFallback } from './summarize.js'
import { listModels as listModelsWithCache, isTrustedLocalProviderEndpoint } from './models.js'
import { buildRegistry } from './provider.js'
import { TokenBucket } from './rate-limiter.js'
import { SubgatewayStatsCollector } from './stats.js'
import { CircuitBreaker } from '../providers/circuit-breaker.js'
import { getGlobalRateLimiter } from '../providers/distributed-rate-limiter.js'
import { priceFor } from '../providers/pricing.js'
import { GlobalBus } from '../bus/index.js'
import { isBlockedFetchUrl } from '../guardrails/index.js'
import {
  isUnsupportedKwargs400,
  markChatTemplateKwargsRejected,
  shouldSendDisableThinking,
  stripExplicitReasoning,
} from './thinking.js'

export class SubgatewayError extends ProviderError {
  lane: string
  constructor(opts: {
    message: string
    code?: string
    provider?: string
    status?: number
    lane: string
    remediation?: string
    retryable?: boolean
  }) {
    super({
      message: opts.message,
      code: opts.code as never,
      provider: opts.provider,
      status: opts.status,
      remediation: opts.remediation,
      retryable: opts.retryable,
    })
    this.name = 'SubgatewayError'
    this.lane = opts.lane
  }
}

export interface SubgatewayConfig {
  provider?: string
  model?: string
  fallback?: string[]
  rateLimit?: { rps?: number; burst?: number }
  costCap?: { perTask?: number; perSession?: number }
  retry?: { maxAttempts?: number; baseMs?: number; maxMs?: number }
  timeout?: number
  circuitBreaker?: { failureThreshold?: number; resetTimeoutMs?: number }
  enabled?: boolean
}

export interface SubgatewayOptions {
  lane: string
  config: SubgatewayConfig
  globalConfig: MiraConfig
  registry?: ProviderRegistry
}

type CircuitState = 'closed' | 'open' | 'half-open'

async function readResponseTextWithTimeout(
  response: Response,
  timeout: Promise<never>,
  onReader: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  onReader(reader)
  const decoder = new TextDecoder()
  let text = ''
  while (true) {
    const result = await Promise.race([reader.read(), timeout])
    if (result.done) break
    text += decoder.decode(result.value, { stream: true })
  }
  return text + decoder.decode()
}

/** Read the optional global costCap (not part of the base MiraConfig type). */
function readGlobalCostCap(
  config: MiraConfig,
): { perTask?: number; perSession?: number } | undefined {
  if (!('costCap' in config)) return undefined
  const cc: unknown = config.costCap
  if (typeof cc !== 'object' || cc === null || Array.isArray(cc)) return undefined
  if (!('perTask' in cc) && !('perSession' in cc)) return undefined
  const perTask: unknown = 'perTask' in cc ? cc.perTask : undefined
  const perSession: unknown = 'perSession' in cc ? cc.perSession : undefined
  return {
    ...(typeof perTask === 'number' ? { perTask } : {}),
    ...(typeof perSession === 'number' ? { perSession } : {}),
  }
}

async function* trackedStream(
  iter: AsyncIterable<GatewayChunk>,
  onUsage: (u: { input: number; output: number }) => void,
  sessionID?: string,
  subConfig?: { costCap?: { perTask?: number; perSession?: number } },
  globalConfig?: { costCap?: { perTask?: number; perSession?: number } },
  lane?: string,
): AsyncIterable<GatewayChunk> {
  for await (const chunk of iter) {
    const u =
      chunk?.type === 'finish'
        ? (chunk as { usage?: unknown }).usage
        : chunk?.type === 'usage-report'
          ? (chunk as { usage?: unknown }).usage
          : null
    if (u && typeof u === 'object') {
      const input =
        Number(
          (u as Record<string, unknown>).inputTokens ??
            (u as Record<string, unknown>).prompt_tokens ??
            (u as Record<string, unknown>).promptTokens ??
            0,
        ) || 0
      const output =
        Number(
          (u as Record<string, unknown>).outputTokens ??
            (u as Record<string, unknown>).completion_tokens ??
            (u as Record<string, unknown>).completionTokens ??
            0,
        ) || 0
      if (input || output) {
        if (chunk.type === 'finish')
          (chunk as { usage: unknown }).usage = { inputTokens: input, outputTokens: output }
        onUsage({ input, output })
      }
    }
    yield chunk
  }
  // G-31: Reconcile estimated vs actual cost after stream completion
  if (sessionID) {
    const estimated = sessionEstimatedCosts.get(sessionID)
    const actual = sessionCosts.get(sessionID)
    const est = estimated?.estimatedCostUSD ?? 0
    const act = actual?.costUSD ?? 0
    const delta = act - est
    if (Math.abs(delta) > 0.0001) {
      GlobalBus.publish({
        type: 'cost.reconciled' as unknown as import('../types/index.js').BusEventType,
        sessionID,
        payload: {
          sessionID,
          estimatedCostUSD: est,
          actualCostUSD: act,
          deltaUSD: delta,
          deltaPct: est > 0 ? Math.round((delta / est) * 10000) / 100 : 0,
        },
        timestamp: Date.now(),
      })
    }
    // Enforce cost caps AFTER stream completes (actual cost may exceed estimates)
    const cap = subConfig?.costCap ?? readGlobalCostCap(globalConfig as MiraConfig)
    if (cap) {
      if (cap.perTask !== undefined && act > cap.perTask) {
        GlobalBus.publish({
          type: 'server.error',
          sessionID,
          payload: {
            error: `Cost cap exceeded on lane "${lane ?? 'unknown'}": $${act.toFixed(4)} > $${cap.perTask.toFixed(4)} per-task (actual)`,
            source: 'cost-cap',
            lane: lane ?? 'unknown',
            cap: cap.perTask,
            current: act,
          },
          timestamp: Date.now(),
        })
      }
      if (cap.perSession !== undefined && sessionID) {
        if (act > cap.perSession) {
          GlobalBus.publish({
            type: 'server.error',
            sessionID,
            payload: {
              error: `Cost cap exceeded for session: $${act.toFixed(4)} > $${cap.perSession.toFixed(4)} per-session (actual)`,
              source: 'cost-cap',
              lane: lane ?? 'unknown',
              cap: cap.perSession,
              current: act,
            },
            timestamp: Date.now(),
          })
        }
      }
    }
  }
}

/** Per-session cost tracker — shared across all Subgateway instances */
const sessionCosts = new Map<
  string,
  { costUSD: number; inputTokens: number; outputTokens: number; requests: number }
>()

/** Per-session estimated cost tracker — tracks pre-flight estimates for reconciliation (G-31) */
const sessionEstimatedCosts = new Map<
  string,
  { estimatedCostUSD: number; inputTokens: number; outputTokens: number; requests: number }
>()

export function getSessionCost(sessionID: string) {
  return sessionCosts.get(sessionID) ?? { costUSD: 0, inputTokens: 0, outputTokens: 0, requests: 0 }
}

export function getSessionEstimatedCost(sessionID: string) {
  return (
    sessionEstimatedCosts.get(sessionID) ?? {
      estimatedCostUSD: 0,
      inputTokens: 0,
      outputTokens: 0,
      requests: 0,
    }
  )
}

export function getAllSessionCosts() {
  return new Map(sessionCosts)
}

/** Reconcile estimated vs actual cost after stream completion — emits cost.reconciled event */
export function reconcileSessionCost(sessionID: string): {
  estimated: number
  actual: number
  delta: number
} {
  const estimated = sessionEstimatedCosts.get(sessionID)
  const actual = sessionCosts.get(sessionID)
  if (!estimated && !actual) return { estimated: 0, actual: 0, delta: 0 }
  const est = estimated?.estimatedCostUSD ?? 0
  const act = actual?.costUSD ?? 0
  const delta = act - est
  if (Math.abs(delta) > 0.0001) {
    GlobalBus.publish({
      type: 'cost.reconciled' as unknown as import('../types/index.js').BusEventType,
      sessionID,
      payload: {
        sessionID,
        estimatedCostUSD: est,
        actualCostUSD: act,
        deltaUSD: delta,
        deltaPct: est > 0 ? Math.round((delta / est) * 10000) / 100 : 0,
      },
      timestamp: Date.now(),
    })
  }
  return { estimated: est, actual: act, delta }
}

export class Subgateway implements Gateway {
  readonly lane: string
  readonly statsCollector: SubgatewayStatsCollector
  // Mutable: recreated in syncConfig when rate-limit settings change
  rateLimiter: TokenBucket
  private registry: ProviderRegistry
  private globalConfig: MiraConfig
  private subConfig: SubgatewayConfig

  // circuit breaker — per-lane isolation using shared CircuitBreaker class
  private breaker: CircuitBreaker

  // cost tracking per lane
  private costUSD = 0

  constructor(opts: SubgatewayOptions) {
    this.lane = opts.lane
    this.subConfig = opts.config
    this.globalConfig = opts.globalConfig
    this.registry = opts.registry ?? buildRegistry(opts.globalConfig)
    this.statsCollector = new SubgatewayStatsCollector(opts.lane)
    const rps = opts.config.rateLimit?.rps ?? 10
    const burst = opts.config.rateLimit?.burst ?? rps * 2
    this.rateLimiter = new TokenBucket({ rps, burst })
    this.breaker = new CircuitBreaker({
      failureThreshold: opts.config.circuitBreaker?.failureThreshold ?? 5,
      resetTimeoutMs: opts.config.circuitBreaker?.resetTimeoutMs ?? 30_000,
    })
  }

  /** Update config (called by Registry.syncFromConfig) */
  syncConfig(subConfig: SubgatewayConfig, globalConfig: MiraConfig): void {
    this.subConfig = subConfig
    this.globalConfig = globalConfig
    this.registry = buildRegistry(globalConfig)
    const rps = subConfig.rateLimit?.rps ?? 10
    const burst = subConfig.rateLimit?.burst ?? rps * 2
    if (rps !== this.rateLimiter.config.rps || burst !== this.rateLimiter.config.burst) {
      this.rateLimiter = new TokenBucket({ rps, burst })
    }
    // recreate breaker if threshold changed
    const ft = subConfig.circuitBreaker?.failureThreshold ?? 5
    const rt = subConfig.circuitBreaker?.resetTimeoutMs ?? 30_000
    if (ft !== this.breaker.config.failureThreshold || rt !== this.breaker.config.resetTimeoutMs) {
      this.breaker = new CircuitBreaker({ failureThreshold: ft, resetTimeoutMs: rt })
    }
  }

  private checkCircuit(): void {
    if (!this.breaker.canAttempt()) {
      const waitMs = this.breaker.getTimeUntilReset()
      throw new SubgatewayError({
        message: `Circuit breaker open for lane "${this.lane}" — retry after ${Math.ceil(waitMs / 1000)}s`,
        code: 'CIRCUIT_OPEN',
        lane: this.lane,
        status: 503,
        retryable: true,
      })
    }
  }

  private recordSuccess(): void {
    this.breaker.recordSuccess()
  }

  private recordFailure(): void {
    this.breaker.recordFailure()
  }

  /**
   * Mirror a lane outcome onto the PROVIDER-level circuit breaker.
   *
   * The lane breaker (above) is per-lane; `ProviderRegistry.isHealthy()` /
   * `getHealth()` and the health-aware routers read a separate provider-level
   * store. Without this bridge nothing ever recorded a provider failure, so
   * every provider reported `healthy` forever: the health endpoints were
   * decorative and provider-aware routing never degraded.
   *
   * Called with the candidate that actually served/failed, so the right
   * provider is blamed.
   */
  private recordProviderOutcome(providerKey: string, ok: boolean, t0?: number): void {
    try {
      // Feed real latency so ProviderRegistry.getHealth() stops reporting 0 —
      // it feeds the `degraded` state and the health endpoints.
      const latency = typeof t0 === 'number' ? Date.now() - t0 : undefined
      if (ok) {
        this.registry.recordSuccess(providerKey, latency)
        void getGlobalRateLimiter().recordSuccess(`provider:${providerKey}`).catch(() => {})
      } else {
        this.registry.recordFailure(providerKey, latency)
      }
    } catch {
      /* health bookkeeping must never break a request */
    }
  }

  private checkRateLimit(): void {
    const res = this.rateLimiter.consumeOrDelay(1)
    if (!res.allowed) {
      throw new SubgatewayError({
        message: `Rate limited on lane "${this.lane}" — retry after ${res.retryAfterMs}ms`,
        code: 'RATE_LIMITED',
        lane: this.lane,
        status: 429,
        retryable: true,
      })
    }
  }

  private checkCostCap(
    estimatedInputTokens: number,
    estimatedOutputTokens: number,
    modelID?: string,
    sessionID?: string,
  ): void {
    const cap = this.subConfig.costCap ?? readGlobalCostCap(this.globalConfig)
    if (!cap) return
    const current = this.statsCollector.snapshot().costUSD
    // Check already-over-cap (per-task)
    if (cap.perTask !== undefined && current > cap.perTask) {
      GlobalBus.publish({
        type: 'server.error',
        sessionID,
        payload: {
          error: `Cost cap exceeded on lane "${this.lane}": $${current.toFixed(4)} > $${cap.perTask.toFixed(4)} per-task`,
          source: 'cost-cap',
          lane: this.lane,
          cap: cap.perTask,
          current,
        },
        timestamp: Date.now(),
      })
      throw new SubgatewayError({
        message: `Cost cap exceeded on lane "${this.lane}": $${current.toFixed(4)} > $${cap.perTask.toFixed(4)} per-task`,
        code: 'COST_CAP_EXCEEDED',
        lane: this.lane,
        status: 402,
      })
    }
    // Check per-session cap
    if (cap.perSession !== undefined && sessionID) {
      const sess = getSessionCost(sessionID)
      if (sess.costUSD > cap.perSession) {
        GlobalBus.publish({
          type: 'server.error',
          sessionID,
          payload: {
            error: `Cost cap exceeded for session: $${sess.costUSD.toFixed(4)} > $${cap.perSession.toFixed(4)} per-session`,
            source: 'cost-cap',
            lane: this.lane,
            cap: cap.perSession,
            current: sess.costUSD,
          },
          timestamp: Date.now(),
        })
        throw new SubgatewayError({
          message: `Cost cap exceeded for session: $${sess.costUSD.toFixed(4)} > $${cap.perSession.toFixed(4)} per-session`,
          code: 'COST_CAP_EXCEEDED',
          lane: this.lane,
          status: 402,
        })
      }
    }
    // Estimate cost for this request before making it
    if (modelID && estimatedInputTokens + estimatedOutputTokens > 0) {
      const [inputPrice, outputPrice] = priceFor(modelID)
      const estimatedCost =
        (estimatedInputTokens * inputPrice + estimatedOutputTokens * outputPrice) / 1_000_000
      // G-31: Track estimated cost for reconciliation with actual provider usage
      if (sessionID) {
        const est = sessionEstimatedCosts.get(sessionID) ?? {
          estimatedCostUSD: 0,
          inputTokens: 0,
          outputTokens: 0,
          requests: 0,
        }
        est.estimatedCostUSD += estimatedCost
        est.inputTokens += estimatedInputTokens
        est.outputTokens += estimatedOutputTokens
        est.requests++
        sessionEstimatedCosts.set(sessionID, est)
      }
      if (cap.perTask !== undefined && current + estimatedCost > cap.perTask) {
        GlobalBus.publish({
          type: 'server.error',
          sessionID,
          payload: {
            error: `Cost cap would be exceeded on lane "${this.lane}": $${current.toFixed(4)} + $${estimatedCost.toFixed(4)} > $${cap.perTask.toFixed(4)} per-task (model ${modelID})`,
            source: 'cost-cap',
            lane: this.lane,
            cap: cap.perTask,
            current,
            estimatedCost,
          },
          timestamp: Date.now(),
        })
        throw new SubgatewayError({
          message: `Cost cap would be exceeded on lane "${this.lane}": $${current.toFixed(4)} + $${estimatedCost.toFixed(4)} > $${cap.perTask.toFixed(4)} per-task (model ${modelID})`,
          code: 'COST_CAP_EXCEEDED',
          lane: this.lane,
          status: 402,
        })
      }
      if (cap.perSession !== undefined && sessionID) {
        const sess = getSessionCost(sessionID)
        if (sess.costUSD + estimatedCost > cap.perSession) {
          GlobalBus.publish({
            type: 'server.error',
            sessionID,
            payload: {
              error: `Cost cap would be exceeded for session: $${sess.costUSD.toFixed(4)} + $${estimatedCost.toFixed(4)} > $${cap.perSession.toFixed(4)} per-session (model ${modelID})`,
              source: 'cost-cap',
              lane: this.lane,
              cap: cap.perSession,
              current: sess.costUSD,
              estimatedCost,
            },
            timestamp: Date.now(),
          })
          throw new SubgatewayError({
            message: `Cost cap would be exceeded for session: $${sess.costUSD.toFixed(4)} + $${estimatedCost.toFixed(4)} > $${cap.perSession.toFixed(4)} per-session (model ${modelID})`,
            code: 'COST_CAP_EXCEEDED',
            lane: this.lane,
            status: 402,
          })
        }
      }
    }
  }

  /** Estimate tokens from messages: ~4 chars per token heuristic */
  private estimateTokens(
    messages: GatewayMessage[],
    maxTokens?: number,
  ): { input: number; output: number } {
    let chars = 0
    for (const m of messages) {
      if (typeof m.content === 'string') chars += m.content.length
      else if (Array.isArray(m.content)) {
        for (const p of m.content as Array<{ text?: string }>) chars += p.text?.length ?? 0
      }
      chars += m.role.length
    }
    const input = Math.ceil(chars / 4)
    const output = maxTokens ?? 1024
    return { input, output }
  }

  private resolveModelID(requestedModel: string): string {
    return this.qualifyWithLaneProvider(this.resolveModelIDRaw(requestedModel))
  }

  /**
   * Apply `subgateways.<lane>.provider` to a model that carries no provider
   * prefix.
   *
   * The field was declared ("Provider key for this lane") and set in
   * config/defaults.ts, but never read: an unprefixed lane model resolved
   * through the global `defaultProvider` instead of the provider the lane
   * actually names. An already-prefixed model is left alone — an explicit
   * prefix in the model string is more specific than the lane default.
   */
  private qualifyWithLaneProvider(modelID: string): string {
    const laneProvider = this.subConfig.provider
    if (!modelID) return modelID
    // Already provider-qualified (e.g. "openai/gpt-4o") → leave it.
    if (modelID.includes('/')) {
      const prefix = modelID.split('/')[0].toLowerCase()
      if (this.registry.keys().some((k) => k.toLowerCase() === prefix)) return modelID
    }
    // If another provider explicitly owns this unprefixed model (e.g. anthropic/claude-sonnet-4),
    // prefer the owning provider instead of blindly prepending the lane provider (e.g. nvidia/).
    const targetLower = modelID.toLowerCase()
    const owners = this.registry.keys().filter((k) => {
      const models = this.registry.getProvider(k)?.models
      if (!models) return false
      return (
        Object.prototype.hasOwnProperty.call(models, modelID) ||
        Object.keys(models).some((m) => m.toLowerCase() === targetLower)
      )
    })
    if (owners.length > 0) {
      const owner = owners.find((k) => this.registry.hasKey(k)) ?? owners[0]
      return `${owner}/${modelID}`
    }
    if (!laneProvider) return modelID
    return `${laneProvider}/${modelID}`
  }

  private resolveModelIDRaw(requestedModel: string): string {
    if (!requestedModel || requestedModel === 'auto') {
      const laneModel = this.subConfig.model
      if (laneModel) {
        // Check health of the lane's provider — if down, prefer first healthy fallback
        try {
          const providerKey = laneModel.split('/')[0]
          const health = this.registry.getHealth(providerKey)
          if (health && health.status === 'down') {
            for (const fb of this.subConfig.fallback ?? []) {
              try {
                const fbHealth = this.registry.getHealth(fb.split('/')[0])
                if (!fbHealth || fbHealth.status !== 'down') return fb
              } catch {}
            }
          }
        } catch {}
      }
      return laneModel ?? requestedModel
    }
    // Lane model is fallback only when no explicit model requested
    // For dedicated lanes (compaction/vision/cheap), lane model takes precedence only if requested is empty
    return requestedModel || this.subConfig.model!
  }

  async stream(opts: StreamOptions): Promise<AsyncIterable<GatewayChunk>> {
    this.checkCircuit()
    this.checkRateLimit()
    const est = this.estimateTokens(opts.messages as GatewayMessage[], opts.maxTokens)
    // cost cap check with estimate before making the call
    const modelForCap = this.resolveModelID(opts.model)
    this.checkCostCap(est.input, est.output, modelForCap, opts.sessionID)

    const t0 = Date.now()
    const model = this.resolveModelID(opts.model)
    let candidates: ReturnType<ProviderRegistry['resolveWithFallbacks']>
    try {
      candidates = this.registry.resolveWithFallbacks(model)
    } catch (e) {
      if (e instanceof ProviderError)
        throw new SubgatewayError({
          message: e.message,
          code: e.code,
          provider: e.provider,
          lane: this.lane,
          status: e.status,
        })
      throw new SubgatewayError({
        message: String(e),
        code: 'PROVIDER_NOT_FOUND',
        lane: this.lane,
        provider: model,
      })
    }

    // Merge lane fallback with registry fallbacks
    if (this.subConfig.fallback?.length) {
      for (const fb of this.subConfig.fallback) {
        try {
          const r = this.registry.resolve(fb)
          const key = `${r.providerKey}:${r.modelID}`
          if (!candidates.some((c) => `${c.providerKey}:${c.modelID}` === key)) candidates.push(r)
        } catch {}
      }
    }

    const maxAttempts = this.subConfig.retry?.maxAttempts ?? 3
    const baseMs = this.subConfig.retry?.baseMs ?? 500
    const maxMs = this.subConfig.retry?.maxMs ?? 10_000
    // The LANE timeout is a per-lane policy (compaction/local are configured at
    // 180s because local models are slow); the provider timeout is a per-provider
    // default. When the lane sets one explicitly it must win — previously
    // `cand.timeout ?? timeout` never fell through (resolve() always returns a
    // number), so a 180s lane silently ran at the provider's 120s and timed out.
    const laneTimeout = this.subConfig.timeout
    const timeout = laneTimeout ?? candidates[0]?.timeout ?? 120_000

    // Trace fallback chain for observability — even before any failure so TraceViewer can render it
    const isModelSubstituted =
      candidates[0] &&
      `${candidates[0].providerKey}/${candidates[0].modelID}` !== model &&
      `${candidates[0].providerKey}:${candidates[0].modelID}` !== model
    if (candidates.length > 1 || isModelSubstituted) {
      GlobalBus.publish({
        type: 'gateway.fallback',
        sessionID: opts.sessionID,
        payload: {
          lane: this.lane,
          requestedModel: opts.model,
          resolvedModel: model,
          chain: candidates.map((c) => `${c.providerKey}/${c.modelID}`),
          primary: `${candidates[0].providerKey}/${candidates[0].modelID}`,
          fallbackCount: Math.max(0, candidates.length - 1),
          stage: 'configured',
          substituted: isModelSubstituted,
        },
        timestamp: Date.now(),
      })
    }

    let lastError: ProviderError | Error | null = null
    let lastErrorCand: (typeof candidates)[number] | undefined
    let firstLocalConnError: { err: Error; cand: (typeof candidates)[number] } | null = null
    const recordedFailureProviders = new Set<string>()
    for (const cand of candidates) {
      // Charge the per-provider token bucket once per candidate we actually try.
      // resolve() only peeked, so this is the single debit for the request.
      if (!this.registry.consumeRateLimit(cand.providerKey, cand.modelID)) {
        lastError = new SubgatewayError({
          message: `Rate limited for "${cand.providerKey}:${cand.modelID}" — provider budget exhausted`,
          code: 'RATE_LIMITED',
          provider: cand.providerKey,
          lane: this.lane,
          status: 429,
          retryable: true,
        })
        lastErrorCand = cand
        // fall through to the next candidate rather than failing outright
        continue
      }
      const allowKeylessLocal = isTrustedLocalProviderEndpoint(
        cand.providerKey,
        cand.baseURL,
        cand.kind,
      )
      const allKeys = this.registry.getAllKeys(cand.providerKey)
      const rawKeys = allKeys.length ? allKeys : [cand.apiKey]
      const keysToTry =
        allowKeylessLocal && rawKeys.every((k) => !isValidApiKey(k)) ? [''] : rawKeys
      // Try each key with retries before moving to next candidate
      let candidateFailed = false
      for (const key of keysToTry) {
        if (!allowKeylessLocal && !isValidApiKey(key)) {
          lastError = new SubgatewayError({
            message: `No API key configured for provider "${cand.providerKey}" (model "${opts.model}") lane "${this.lane}"`,
            code: 'NO_API_KEY',
            provider: cand.providerKey,
            lane: this.lane,
          })
          lastErrorCand = cand
          candidateFailed = true
          continue
        }
        let keyExhausted = false
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (opts.signal?.aborted) {
            throw new SubgatewayError({
              message: 'Aborted',
              code: 'ABORTED',
              provider: cand.providerKey,
              lane: this.lane,
              status: 499,
            })
          }
          let timer: ReturnType<typeof setTimeout> | null = null
          try {
            const rawIter = await liveOpenAIStream({
              baseURL: cand.baseURL,
              apiKey: key,
              headers: cand.headers,
              timeout: laneTimeout ?? cand.timeout ?? timeout,
              modelID: cand.modelID,
              allowKeylessLocal,
              opts,
            })
            // Confirm the first chunk arrives before committing to this provider;
            // pre-first-chunk errors (e.g. 200 OK followed by immediate 429/503/reset)
            // fall through to breaker failure recording and the next fallback candidate.
            const peeked = await peekFirstChunkOrFail(rawIter)
            const iter = observeStreamOutcome(peeked.stream, {
              onSuccess: () => {
                this.recordSuccess()
                this.recordProviderOutcome(cand.providerKey, true, t0)
              },
              onFailure: () => {
                if (!opts.signal?.aborted) {
                  this.recordFailure()
                  this.recordProviderOutcome(cand.providerKey, false, t0)
                }
              },
            })
            return trackedStream(
              iter,
              (usage) => {
                this.statsCollector.record(cand.modelID, usage.input, usage.output, Date.now() - t0)
                // Per-session cost tracking
                if (opts.sessionID) {
                  const [inputPrice, outputPrice] = priceFor(cand.modelID)
                  const cost = (usage.input * inputPrice + usage.output * outputPrice) / 1_000_000
                  const sess = sessionCosts.get(opts.sessionID) ?? {
                    costUSD: 0,
                    inputTokens: 0,
                    outputTokens: 0,
                    requests: 0,
                  }
                  sess.costUSD += cost
                  sess.inputTokens += usage.input
                  sess.outputTokens += usage.output
                  sess.requests++
                  sessionCosts.set(opts.sessionID, sess)
                }
                const cap = this.subConfig.costCap ?? readGlobalCostCap(this.globalConfig)
                if (cap?.perTask !== undefined) {
                  const cur = this.statsCollector.snapshot().costUSD
                  // Emit cost.warning at 80% and server.error when exceeded — both per-lane visible
                  if (cur >= cap.perTask * 0.8 && cur <= cap.perTask) {
                    GlobalBus.publish({
                      type: 'cost.warning',
                      sessionID: opts.sessionID,
                      payload: {
                        lane: this.lane,
                        cap: cap.perTask,
                        current: cur,
                        pct: Math.round((cur / cap.perTask) * 100),
                        source: 'cost-cap',
                        warning: `Lane "${this.lane}" at ${Math.round((cur / cap.perTask) * 100)}% of per-task cap $${cap.perTask.toFixed(4)}`,
                      },
                      timestamp: Date.now(),
                    })
                  }
                  if (cur > cap.perTask) {
                    GlobalBus.publish({
                      type: 'server.error',
                      sessionID: opts.sessionID,
                      payload: {
                        error: `Cost cap exceeded on lane "${this.lane}": $${cur.toFixed(4)} > $${cap.perTask.toFixed(4)} per-task`,
                        source: 'cost-cap',
                        lane: this.lane,
                        cap: cap.perTask,
                        current: cur,
                      },
                      timestamp: Date.now(),
                    })
                    // Also emit cost.warning on exceed for unified consumers
                    GlobalBus.publish({
                      type: 'cost.warning',
                      sessionID: opts.sessionID,
                      payload: {
                        lane: this.lane,
                        cap: cap.perTask,
                        current: cur,
                        pct: 100,
                        source: 'cost-cap',
                        error: `Cost cap exceeded on lane "${this.lane}"`,
                      },
                      timestamp: Date.now(),
                    })
                  }
                  // Per-session cap warning emitted via checkCostCap below — also surface here for stream-tracked costs
                  if (cap?.perSession !== undefined && opts.sessionID) {
                    const sess = getSessionCost(opts.sessionID)
                    if (sess.costUSD >= cap.perSession * 0.8 && sess.costUSD <= cap.perSession) {
                      GlobalBus.publish({
                        type: 'cost.warning',
                        sessionID: opts.sessionID,
                        payload: {
                          lane: this.lane,
                          cap: cap.perSession,
                          current: sess.costUSD,
                          pct: Math.round((sess.costUSD / cap.perSession) * 100),
                          source: 'cost-cap',
                          scope: 'perSession',
                        },
                        timestamp: Date.now(),
                      })
                    }
                  }
                } else if (cap?.perSession !== undefined && opts.sessionID) {
                  // perSession-only cap: emit warning based on session cost
                  const sess = getSessionCost(opts.sessionID)
                  if (sess.costUSD >= cap.perSession * 0.8 && sess.costUSD <= cap.perSession) {
                    GlobalBus.publish({
                      type: 'cost.warning',
                      sessionID: opts.sessionID,
                      payload: {
                        lane: this.lane,
                        cap: cap.perSession,
                        current: sess.costUSD,
                        pct: Math.round((sess.costUSD / cap.perSession) * 100),
                        source: 'cost-cap',
                        scope: 'perSession',
                      },
                      timestamp: Date.now(),
                    })
                  }
                }
              },
              opts.sessionID,
              this.subConfig,
              this.globalConfig,
              this.lane,
            )
          } catch (e) {
            const err = e as ProviderError & { retryAfter?: string | null; headers?: Headers }
            const msg = err.message ?? String(e)
            const status =
              err.status ??
              (() => {
                const m = msg.match(/\b(\d{3})\b/)
                return m ? Number(m[1]) : undefined
              })()
            const isRotatable = KeyRing.isRotatableError(status, msg)
            const cls = classifyError(status ?? 0, msg)
            const isLocalConnRefused =
              allowKeylessLocal && /ECONNREFUSED|connection refused/i.test(msg)
            const retryable = isLocalConnRefused ? false : (err.retryable ?? cls === 'retryable')

            const hasNextKey = keysToTry.indexOf(key) < keysToTry.length - 1
            const isRateLimit = status === 429 || /\b429\b|rate.?limit/i.test(msg)
            const isAuthError = status === 401 || isApiKeyAuthError(msg)

            // Rotate immediately only when another key exists, or fail immediately on non-retryable auth errors.
            // A single-key 429 must fall through to Retry-After / exponential backoff first.
            if (isRotatable && (hasNextKey || isAuthError || !retryable)) {
              lastError = new SubgatewayError({
                message: msg,
                code: isRateLimit
                  ? 'RATE_LIMITED'
                  : isAuthError
                    ? 'UNAUTHORIZED'
                    : 'PROVIDER_ERROR',
                provider: cand.providerKey,
                lane: this.lane,
                status,
              })
              lastErrorCand = cand
              keyExhausted = true
              break
            }

            if (!retryable || attempt === maxAttempts - 1) {
              lastError =
                isRateLimit && !(e instanceof SubgatewayError)
                  ? new SubgatewayError({
                      message: msg,
                      code: 'RATE_LIMITED',
                      provider: cand.providerKey,
                      lane: this.lane,
                      status,
                    })
                  : (e as Error)
              lastErrorCand = cand
              if (isLocalConnRefused && !firstLocalConnError) {
                firstLocalConnError = { err: lastError, cand }
              }
              keyExhausted = true
              break
            }
            const retryAfterHeader = err.retryAfter ?? err.headers?.get?.('retry-after') ?? null
            const parsed = parseRetryAfter(retryAfterHeader)
            const delay = parsed !== null ? parsed : backoffWithJitter(attempt, baseMs, maxMs)
            if (isRateLimit) {
              void getGlobalRateLimiter()
                .recordRateLimitResponse(`provider:${cand.providerKey}`, delay)
                .catch(() => {})
            }
            await new Promise<void>((resolve, reject) => {
              timer = setTimeout(resolve, delay)
              if (opts.signal) {
                const onAbort = () => {
                  if (timer) clearTimeout(timer)
                  reject(
                    new SubgatewayError({
                      message: 'Aborted',
                      code: 'ABORTED',
                      provider: cand.providerKey,
                      lane: this.lane,
                      status: 499,
                    }),
                  )
                }
                if (opts.signal!.aborted) {
                  if (timer) clearTimeout(timer)
                  reject(
                    new SubgatewayError({
                      message: 'Aborted',
                      code: 'ABORTED',
                      provider: cand.providerKey,
                      lane: this.lane,
                      status: 499,
                    }),
                  )
                  return
                }
                opts.signal!.addEventListener('abort', onAbort, { once: true })
              }
            })
              .catch((abortErr) => {
                throw abortErr
              })
              .finally(() => {
                if (timer) clearTimeout(timer)
              })
          } finally {
            if (timer) clearTimeout(timer)
          }
        }
        // If key was rotatable, continue to next key; otherwise break candidate
        if (
          keyExhausted &&
          lastError instanceof ProviderError &&
          (lastError.code === 'RATE_LIMITED' || lastError.code === 'UNAUTHORIZED')
        ) {
          // Check if more keys remain
          const remaining = keysToTry.slice(keysToTry.indexOf(key) + 1)
          if (remaining.length > 0) continue
        }
        if (lastError) {
          candidateFailed = true
          // Blame the provider at most once per request for actual provider outages;
          // cancelled requests and model-specific 404/410s must not trip the provider breaker.
          const lastErrStatus = (lastError as { status?: number }).status ?? 0
          const lastErrMsg = lastError instanceof Error ? lastError.message : String(lastError)
          const isAbort = lastError instanceof SubgatewayError && lastError.code === 'ABORTED'
          const isModelUnavailable =
            (lastErrStatus === 404 || lastErrStatus === 410) &&
            classifyError(lastErrStatus, lastErrMsg) === 'fallback'
          if (!isAbort && !isModelUnavailable && !recordedFailureProviders.has(cand.providerKey)) {
            recordedFailureProviders.add(cand.providerKey)
            this.recordProviderOutcome(cand.providerKey, false, t0)
          }
          break
        }
      }
      if (candidateFailed && lastError) {
        // Advance to the next candidate unless the failure is the caller's own
        // doing. Previously only 401/429 advanced, so a 500/502/503/504 or a
        // network failure aborted the request even though fallbacks were
        // configured — failover existed on paper only.
        //
        // `shouldFallback` (providers/registry.ts) is the single taxonomy:
        //   retryable  → 429/5xx/408/504/timeout/ECONN  → try next candidate
        //   401/404/400 → the request itself is wrong; another provider won't fix it
        // Aborts are the caller's own cancellation and must never be retried.
        const isAbort = lastError instanceof SubgatewayError && lastError.code === 'ABORTED'
        const isAuthOrQuota =
          lastError instanceof ProviderError &&
          (lastError.code === 'RATE_LIMITED' ||
            lastError.code === 'UNAUTHORIZED' ||
            lastError.code === 'NO_API_KEY')
        // `shouldFallback` reads only .status/.message/.code, so it classifies a
        // raw network Error correctly too (status 0 + message regex).
        const shouldAdvance =
          !isAbort && (isAuthOrQuota || ProviderRegistry.shouldFallback(lastError as ProviderError))
        if (shouldAdvance) {
          // Fallback chain: primary failed with rotatable error — emit trace for viewer
          if (candidates.length > 1) {
            const failedCand = cand
            const nextCand = candidates[candidates.indexOf(cand) + 1]
            if (nextCand) {
              GlobalBus.publish({
                type: 'gateway.fallback',
                sessionID: opts.sessionID,
                payload: {
                  lane: this.lane,
                  requestedModel: opts.model,
                  resolvedModel: model,
                  from: `${failedCand.providerKey}/${failedCand.modelID}`,
                  to: `${nextCand.providerKey}/${nextCand.modelID}`,
                  reason: lastError.message,
                  code:
                    lastError instanceof ProviderError
                      ? lastError.code
                      : ('PROVIDER_ERROR' as const),
                  chain: candidates.map((c) => `${c.providerKey}/${c.modelID}`),
                },
                timestamp: Date.now(),
              })
            }
          }
          continue
        }
        // Non-rotatable fallback: still emit if we had multiple candidates and are about to fail
        if (candidates.length > 1) {
          GlobalBus.publish({
            type: 'gateway.fallback',
            sessionID: opts.sessionID,
            payload: {
              lane: this.lane,
              requestedModel: opts.model,
              resolvedModel: model,
              from: `${cand.providerKey}/${cand.modelID}`,
              chain: candidates.map((c) => `${c.providerKey}/${c.modelID}`),
              reason: lastError.message,
              terminal: true,
            },
            timestamp: Date.now(),
          })
        }
        break
      }
    }

    this.recordFailure()
    if (lastError instanceof ProviderError) {
      if (lastError instanceof SubgatewayError) throw lastError
      throw new SubgatewayError({
        message: lastError.message,
        code: lastError.code,
        provider: lastError.provider,
        lane: this.lane,
        status: lastError.status,
      })
    }
    if (lastError) {
      const lastIsLocalConnRefused =
        lastErrorCand &&
        isTrustedLocalProviderEndpoint(lastErrorCand.providerKey, lastErrorCand.baseURL, lastErrorCand.kind) &&
        /ECONNREFUSED|connection refused/i.test(lastError.message)
      const primaryCand = candidates[0]
      const secondaryCand =
        firstLocalConnError &&
        lastIsLocalConnRefused &&
        lastErrorCand &&
        lastErrorCand.providerKey !== firstLocalConnError.cand.providerKey
          ? lastErrorCand
          : undefined
      const failingCand =
        firstLocalConnError && lastIsLocalConnRefused ? firstLocalConnError.cand : (lastErrorCand ?? primaryCand)
      const effectiveError =
        firstLocalConnError && lastIsLocalConnRefused ? firstLocalConnError.err : lastError
      const isLocalConnRefused =
        failingCand &&
        isTrustedLocalProviderEndpoint(failingCand.providerKey, failingCand.baseURL, failingCand.kind) &&
        /ECONNREFUSED|connection refused/i.test(effectiveError.message)
      if (isLocalConnRefused && failingCand) {
        const targetLabel =
          failingCand.providerKey === 'instinct'
            ? `Ollama for "${opts.model}"`
            : failingCand.providerKey === 'colibri'
              ? `Colibri`
              : failingCand.providerKey
        const fallbackNote = secondaryCand
          ? ` (fallback "${secondaryCand.providerKey}/${secondaryCand.modelID}" at ${secondaryCand.baseURL} also unreachable)`
          : primaryCand && primaryCand.providerKey !== failingCand.providerKey
            ? ` (after "${primaryCand.providerKey}/${primaryCand.modelID}" at ${primaryCand.baseURL} also failed)`
            : ''
        const remediation =
          failingCand.providerKey === 'instinct' || failingCand.baseURL.includes(':11434')
            ? `Start Ollama on ${failingCand.baseURL} (and ensure "${failingCand.modelID}" is pulled), or switch to a configured cloud model or offline/mira-local.`
            : failingCand.providerKey === 'colibri' || failingCand.baseURL.includes(':8088')
              ? `Start Colibri on ${failingCand.baseURL}, or switch to a configured cloud model or offline/mira-local.`
              : `Start the local server for "${failingCand.providerKey}" at ${failingCand.baseURL}, or switch to a configured cloud model or offline/mira-local.`
        throw new SubgatewayError({
          message: `Could not connect to local provider ${targetLabel} at ${failingCand.baseURL}${fallbackNote} (lane ${this.lane}): ${effectiveError.message}. ${remediation}`,
          code: 'PROVIDER_ERROR',
          provider: failingCand.providerKey,
          lane: this.lane,
          remediation,
          retryable: false,
        })
      }
      throw new SubgatewayError({
        message: `Gateway stream failed for ${opts.model} lane ${this.lane}: ${lastError.message}`,
        code: 'PROVIDER_ERROR',
        provider: failingCand?.providerKey,
        lane: this.lane,
        remediation: lastError.message,
      })
    }
    throw new SubgatewayError({
      message: `No provider available for model "${opts.model}" lane "${this.lane}" — no API key configured`,
      code: 'NO_API_KEY',
      provider: candidates[0]?.providerKey ?? 'openrouter',
      lane: this.lane,
    })
  }

  async complete(opts: {
    model: string
    slot?: import('./capabilities.js').CapabilitySlot
    system?: string
    prompt: string | import('./types.js').GatewayContentPart[]
    maxTokens?: number
    /** Optional — enables per-session cost tracking, matching stream(). */
    sessionID?: string
    disableThinking?: boolean
  }): Promise<{
    text: string
    inputTokens?: number
    outputTokens?: number
    model?: string
    provider?: string
    baseURL?: string
  }> {
    this.checkCircuit()
    this.checkRateLimit()
    const t0 = Date.now()
    const model = this.resolveModelID(opts.model)
    // Cost cap before the call (stream() does this; complete() used to bypass it
    // entirely, so the autocomplete/agent:ask lane was uncapped). Estimate the
    // prompt the same way stream() does (~4 chars/token) and assume maxTokens.
    const promptChars =
      typeof opts.prompt === 'string'
        ? opts.prompt.length
        : (opts.prompt as Array<{ text?: string }>).reduce((n, p) => n + (p?.text?.length ?? 0), 0)
    const capEstimate = {
      input: Math.ceil((promptChars + (opts.system?.length ?? 0)) / 4),
      output: opts.maxTokens ?? 1024,
    }
    this.checkCostCap(capEstimate.input, capEstimate.output, model, opts.sessionID)
    let candidates: ReturnType<ProviderRegistry['resolveWithFallbacks']>
    try {
      candidates = this.registry.resolveWithFallbacks(model)
    } catch (e) {
      if (e instanceof ProviderError)
        throw new SubgatewayError({
          message: e.message,
          code: e.code,
          provider: e.provider,
          lane: this.lane,
          status: e.status,
        })
      throw new SubgatewayError({
        message: String(e),
        code: 'PROVIDER_NOT_FOUND',
        provider: model,
        lane: this.lane,
      })
    }

    if (this.subConfig.fallback?.length) {
      for (const fb of this.subConfig.fallback) {
        try {
          const r = this.registry.resolve(fb)
          const key = `${r.providerKey}:${r.modelID}`
          if (!candidates.some((c) => `${c.providerKey}:${c.modelID}` === key)) candidates.push(r)
        } catch {}
      }
    }

    let lastError: Error | null = null
    for (const resolved of candidates) {
      const allowKeylessLocal = isTrustedLocalProviderEndpoint(
        resolved.providerKey,
        resolved.baseURL,
        resolved.kind,
      )
      if (!allowKeylessLocal && !isValidApiKey(resolved.apiKey)) {
        lastError = new SubgatewayError({
          message: `No API key configured for provider "${resolved.providerKey}" lane "${this.lane}"`,
          code: 'NO_API_KEY',
          provider: resolved.providerKey,
          lane: this.lane,
        })
        continue
      }
      if (!this.registry.consumeRateLimit(resolved.providerKey, resolved.modelID)) {
        lastError = new SubgatewayError({
          message: `Rate limited for "${resolved.providerKey}:${resolved.modelID}" — provider budget exhausted`,
          code: 'RATE_LIMITED',
          provider: resolved.providerKey,
          lane: this.lane,
          status: 429,
          retryable: true,
        })
        continue
      }
      const allKeys = this.registry.getAllKeys(resolved.providerKey)
      const rawKeys = allKeys.length ? allKeys : [resolved.apiKey]
      const keysToTry =
        allowKeylessLocal && rawKeys.every((k) => !isValidApiKey(k)) ? [''] : rawKeys
      const timeout = this.subConfig.timeout ?? resolved.timeout
      for (const key of keysToTry) {
        if (!allowKeylessLocal && !isValidApiKey(key)) continue
        try {
          const fetchUrl = chatCompletionsUrl(resolved.baseURL)
          const ssrfBlock = allowKeylessLocal ? null : isBlockedFetchUrl(fetchUrl)
          if (ssrfBlock) {
            throw new SubgatewayError({
              message: `Gateway SSRF blocked: ${ssrfBlock}`,
              code: 'PROVIDER_ERROR',
              provider: resolved.providerKey,
              lane: this.lane,
              status: 403,
            })
          }
          const controller = new AbortController()
          let res: Response | undefined
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
          let rejectTimeout!: (error: Error) => void
          const timeoutPromise = new Promise<never>((_, reject) => {
            rejectTimeout = reject
          })
          const timer = setTimeout(() => {
            rejectTimeout(new Error(`Provider request timed out after ${timeout}ms`))
            controller.abort()
            if (reader) void reader.cancel().catch(() => {})
            else if (res?.body) void res.body.cancel().catch(() => {})
          }, timeout)
          try {
            const authHeader: Record<string, string> = key.trim()
              ? { Authorization: `Bearer ${key}` }
              : {}
            const wantDisableThinking = opts.disableThinking ?? opts.slot !== 'reasoning'
            const sendKwargs = shouldSendDisableThinking({
              baseURL: resolved.baseURL,
              modelID: resolved.modelID,
              allowKeylessLocal,
              disableThinking: wantDisableThinking,
            })
            const reqHeaders: Record<string, string> = {
              'Content-Type': 'application/json',
              ...authHeader,
              'HTTP-Referer': 'https://mira.ai',
              'X-Title': 'Mira',
              ...resolved.headers,
            }
            const makePayload = (withKwargs: boolean) =>
              JSON.stringify({
                model: resolved.modelID,
                messages: [
                  ...(opts.system ? [{ role: 'system', content: opts.system }] : []),
                  { role: 'user', content: opts.prompt },
                ],
                max_tokens: opts.maxTokens ?? 1024,
                ...(withKwargs ? { chat_template_kwargs: { enable_thinking: false } } : {}),
              })
            res = await Promise.race([
              fetch(fetchUrl, {
                method: 'POST',
                headers: reqHeaders,
                body: makePayload(sendKwargs),
                signal: controller.signal,
              }),
              timeoutPromise,
            ])
            let responseText = await readResponseTextWithTimeout(
              res,
              timeoutPromise,
              (bodyReader) => {
                reader = bodyReader
              },
            )
            if (!res.ok && res.status === 400 && sendKwargs && isUnsupportedKwargs400(res.status, responseText)) {
              markChatTemplateKwargsRejected(resolved.baseURL, resolved.modelID)
              res = await Promise.race([
                fetch(fetchUrl, {
                  method: 'POST',
                  headers: reqHeaders,
                  body: makePayload(false),
                  signal: controller.signal,
                }),
                timeoutPromise,
              ])
              responseText = await readResponseTextWithTimeout(
                res,
                timeoutPromise,
                (bodyReader) => {
                  reader = bodyReader
                },
              )
            }
            if (!res.ok) {
              const txt = responseText.slice(0, 500)
              const status = res.status
              if (
                KeyRing.isRotatableError(status, txt) &&
                keysToTry.length > 1 &&
                key !== keysToTry[keysToTry.length - 1]
              ) {
                lastError = new Error(`Gateway ${status}: ${txt}`)
                continue
              }
              const isRateLimit = status === 429 || /\b429\b|rate.?limit/i.test(txt)
              const isAuthError = status === 401 || isApiKeyAuthError(txt)
              throw new SubgatewayError({
                message: `complete() ${status}: ${txt}`,
                code: isRateLimit
                  ? 'RATE_LIMITED'
                  : isAuthError
                    ? 'UNAUTHORIZED'
                    : 'PROVIDER_ERROR',
                provider: resolved.providerKey,
                lane: this.lane,
                status,
              })
            }
            const data = JSON.parse(responseText) as {
              choices?: Array<{ message?: { content?: string } }>
              usage?: { prompt_tokens?: number; completion_tokens?: number }
            }
            const rawText = data.choices?.[0]?.message?.content ?? ''
            const text = stripExplicitReasoning(rawText)
            this.statsCollector.record(
              resolved.modelID,
              data.usage?.prompt_tokens ?? 0,
              data.usage?.completion_tokens ?? 0,
              Date.now() - t0,
            )
            if (opts.sessionID) {
              const inTok = data.usage?.prompt_tokens ?? 0
              const outTok = data.usage?.completion_tokens ?? 0
              const [inputPrice, outputPrice] = priceFor(resolved.modelID)
              const cost = (inTok * inputPrice + outTok * outputPrice) / 1_000_000
              const sess = sessionCosts.get(opts.sessionID) ?? {
                costUSD: 0,
                inputTokens: 0,
                outputTokens: 0,
                requests: 0,
              }
              sess.costUSD += cost
              sess.inputTokens += inTok
              sess.outputTokens += outTok
              sess.requests++
              sessionCosts.set(opts.sessionID, sess)
            }
            this.recordSuccess()
            this.recordProviderOutcome(resolved.providerKey, true, t0)
            return {
              text,
              inputTokens: data.usage?.prompt_tokens,
              outputTokens: data.usage?.completion_tokens,
              model: `${resolved.providerKey}/${resolved.modelID}`,
              provider: resolved.providerKey,
              baseURL: resolved.baseURL,
            }
          } finally {
            clearTimeout(timer)
            if (reader) {
              try {
                reader.releaseLock()
              } catch {}
            }
          }
        } catch (e) {
          lastError = e as Error
          if (
            KeyRing.isRotatableError(undefined, (e as Error).message) &&
            key !== keysToTry[keysToTry.length - 1]
          )
            continue
        }
      }
      this.recordProviderOutcome(resolved.providerKey, false, t0)
    }

    this.recordFailure()
    if (lastError instanceof ProviderError) {
      if (lastError instanceof SubgatewayError) throw lastError
      throw new SubgatewayError({
        message: lastError.message,
        code: lastError.code,
        provider: lastError.provider,
        lane: this.lane,
        status: lastError.status,
      })
    }
    throw (
      lastError ??
      new SubgatewayError({
        message: 'complete() failed',
        code: 'PROVIDER_ERROR',
        provider: candidates[0]?.providerKey,
        lane: this.lane,
      })
    )
  }

  async summarize(messages: GatewayMessage[], smallModel?: string): Promise<string> {
    const model = this.qualifyWithLaneProvider(
      smallModel ?? this.subConfig.model ?? this.globalConfig.smallModel ?? this.globalConfig.model,
    )
    let resolved: ReturnType<ProviderRegistry['resolve']>
    try {
      resolved = this.registry.resolve(model)
    } catch (e) {
      if (e instanceof ProviderError)
        throw new SubgatewayError({
          message: e.message,
          code: e.code,
          provider: e.provider,
          lane: this.lane,
          status: e.status,
        })
      throw new SubgatewayError({
        message: String(e),
        code: 'PROVIDER_NOT_FOUND',
        provider: model,
        lane: this.lane,
      })
    }
    const allowKeylessLocal = isTrustedLocalProviderEndpoint(
      resolved.providerKey,
      resolved.baseURL,
      resolved.kind,
    )
    if (!resolved.apiKey && !allowKeylessLocal) {
      console.warn(
        `[subgateway:${this.lane}] summarize: no API key for ${resolved.providerKey}, using extractive fallback`,
      )
      return extractiveFallback(messages)
    }
    // Charge the per-provider token bucket for this actual dispatch (resolve()
    // only peeked, so this is the single debit).
    if (!this.registry.consumeRateLimit(resolved.providerKey, resolved.modelID)) {
      throw new SubgatewayError({
        message: `Rate limited for "${resolved.providerKey}:${resolved.modelID}" — provider budget exhausted`,
        code: 'RATE_LIMITED',
        provider: resolved.providerKey,
        lane: this.lane,
        status: 429,
        retryable: true,
      })
    }
    const allKeys = this.registry.getAllKeys(resolved.providerKey)
    try {
      const result = await summarizeWithFallback(
        messages,
        {
          baseURL: resolved.baseURL,
          apiKey: resolved.apiKey,
          headers: resolved.headers,
          timeout: resolved.timeout,
          modelID: resolved.modelID,
          providerKey: resolved.providerKey,
        },
        allKeys,
      )
      this.recordSuccess()
      return result
    } catch (e) {
      if (e instanceof ProviderError)
        throw new SubgatewayError({
          message: e.message,
          code: e.code,
          provider: e.provider,
          lane: this.lane,
          status: e.status,
        })
      console.warn(
        `[subgateway:${this.lane}] summarize failed, using extractive fallback:`,
        (e as Error).message,
      )
      return extractiveFallback(messages)
    }
  }

  async listModels(): Promise<Array<{ id: string; name: string; context: number }>> {
    let resolved: ReturnType<ProviderRegistry['resolve']>
    try {
      resolved = this.registry.resolve('openrouter/dummy')
    } catch (e) {
      if (e instanceof ProviderError)
        throw new SubgatewayError({
          message: e.message,
          code: e.code,
          provider: e.provider,
          lane: this.lane,
          status: e.status,
        })
      throw new SubgatewayError({
        message: String(e),
        code: 'PROVIDER_NOT_FOUND',
        provider: 'openrouter',
        lane: this.lane,
      })
    }
    if (!resolved.apiKey) {
      throw new SubgatewayError({
        message: 'No API key configured for provider "openrouter" — cannot list models',
        code: 'NO_API_KEY',
        provider: 'openrouter',
        lane: this.lane,
      })
    }
    return listModelsWithCache({
      baseURL: resolved.baseURL,
      apiKey: resolved.apiKey,
      headers: resolved.headers,
      providerKey: resolved.providerKey,
    })
  }

  stats(): GatewayStats {
    return this.statsCollector.snapshot()
  }

  health(): {
    lane: string
    circuit: CircuitState
    state: CircuitState
    failureCount: number
    successCount: number
    latencyMs: number
    cooldownUntil: number | null
    rateLimit: { rps: number; burst: number; available: number }
    stats: GatewayStats
    costCap?: { perTask?: number; perSession?: number }
  } {
    const state = this.breaker.getState()
    const circuit: CircuitState =
      state === 'CLOSED' ? 'closed' : state === 'OPEN' ? 'open' : 'half-open'
    const cap = this.subConfig.costCap ?? readGlobalCostCap(this.globalConfig)
    const stats = this.stats()
    const cooldownUntil = circuit === 'open' ? Date.now() + this.breaker.getTimeUntilReset() : null
    return {
      lane: this.lane,
      circuit,
      state: circuit,
      failureCount: this.breaker.getFailureCount(),
      successCount: this.breaker.getSuccessCount(),
      latencyMs: stats.avgLatencyMs,
      cooldownUntil,
      rateLimit: {
        rps: this.rateLimiter.config.rps,
        burst: this.rateLimiter.config.burst,
        available: Math.floor(this.rateLimiter.available),
      },
      stats,
      costCap: cap,
    }
  }

  /** For testing: force circuit open */
  _forceOpen(): void {
    // force open by recording failures up to threshold
    const needed = this.breaker.config.failureThreshold - this.breaker.getFailureCount()
    for (let i = 0; i < needed; i++) this.breaker.recordFailure()
    // ensure it's open
    if (this.breaker.getState() !== 'OPEN') {
      for (let i = 0; i < this.breaker.config.failureThreshold; i++) this.breaker.recordFailure()
    }
  }

  _resetCircuit(): void {
    this.breaker = new CircuitBreaker({
      failureThreshold: this.breaker.config.failureThreshold,
      resetTimeoutMs: this.breaker.config.resetTimeoutMs,
    })
  }
}
