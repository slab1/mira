/**
 * Gateway — GatewayRouter
 *
 * Resolves lane precedence and delegates to SubgatewayRegistry.
 * Precedence (highest first):
 *   1. summarize → compaction lane
 *   2. vision → vision lane (image_url content or model contains vision)
 *   3. agent binding (agent:ask → agent:ask lane, etc.)
 *   4. model prefix (deepseek/cheap → cheap lane)
 *   5. cheap tier (autoModel tier cheap)
 *   6. default
 *
 * Also provides delegating Gateway impl (facade).
 */

import type { MiraConfig } from '../types/index.js'
import type { Gateway, GatewayMessage, StreamOptions, GatewayStats, GatewayChunk } from './types.js'
import type { SubgatewayRegistry } from './registry.js'
import { getAgentTemplates } from '../agents/templates.js'
import {
  resolveCapability as resolveCapabilitySlot,
  type CapabilitySlot,
  type CapabilityDeps,
  type ResolvedCapability,
} from './capabilities.js'
import { generateOfflineReply, isOfflineLocalModel } from '../session/offline.js'
import { extractiveFallback } from './summarize.js'
import { ProviderError } from './errors.js'
import {
  defaultDualLocalModelRunner,
  getMicroRunnerDefaults,
  type LocalRunnerStatus,
} from './local-runner.js'
import {
  fitLocalStreamOptions,
  isBoundedLocalModel,
  parseContextOverflowError,
} from './local-context.js'

export interface RouteContext {
  model?: string
  slot?: CapabilitySlot
  agent?: string | null
  messages?: GatewayMessage[]
  task?: 'summarize' | 'stream' | 'complete' | 'vision'
  cheapTier?: boolean
}

/** Nvidia auto-pick catalog — cheapest/fastest → reasoning → fallback */
export const NVIDIA_AUTO_MODELS = {
  flash: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
  pro: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
  llama: 'nvidia/nvidia/nemotron-3.5-bolt-e4b',
  // Vision stays on openai, anthropic as generic fallback
  vision: 'openai/gpt-4o',
  anthropicFallback: 'anthropic/claude-sonnet-4',
} as const

/**
 * Health-aware auto-pick for nvidia primary.
 * Picks cheapest/fastest healthy nvidia model that satisfies capability.
 * - default/cheap/compaction/local/agent:ask → flash
 * - reasoning (lane or task hint) → pro
 * - if nvidia provider is down/degraded with high failureCount, fall back to llama then anthropic
 */
export function pickNvidiaAutoModel(
  lane: string,
  task: string | undefined,
  registry: {
    providersHealth?: () => Record<
      string,
      { status: string; state: string; failureCount: number; latencyMs: number }
    >
  },
  capability: 'reasoning' | 'default' = 'default',
): string {
  // Vision lane never auto-picks nvidia
  if (lane === 'vision' || task === 'vision') return NVIDIA_AUTO_MODELS.vision

  let provs: Record<
    string,
    { status: string; state: string; failureCount: number; latencyMs: number }
  > = {}
  try {
    provs = registry.providersHealth?.() ?? {}
  } catch {}

  const nvidiaHealth = provs['nvidia'] ?? provs['Nvidia']
  const nvidiaConfigured = nvidiaHealth && nvidiaHealth.status !== 'missing-key'

  if (nvidiaConfigured) {
    const degraded =
      nvidiaHealth.status === 'down' ||
      nvidiaHealth.state === 'OPEN' ||
      nvidiaHealth.failureCount >= 5

    if (capability === 'reasoning' || lane.includes('reasoning')) {
      if (!degraded) return NVIDIA_AUTO_MODELS.pro
      return NVIDIA_AUTO_MODELS.llama
    }
    if (!degraded) return NVIDIA_AUTO_MODELS.flash
  }

  // If nvidia is missing API key or down, pick the healthiest configured provider
  const candidateProviders = ['anthropic', 'openai', 'google', 'openrouter', 'deepseek']
  for (const p of candidateProviders) {
    const h = provs[p]
    if (h && h.status !== 'missing-key' && h.status !== 'down') {
      if (p === 'anthropic') return 'anthropic/claude-sonnet-4'
      if (p === 'openai') return 'openai/gpt-4o'
      if (p === 'google') return 'google/gemini-3.5-flash-lite'
      if (p === 'openrouter') return 'openrouter/anthropic/claude-sonnet-4'
      if (p === 'deepseek') return 'deepseek/deepseek-chat'
    }
  }

  return 'anthropic/claude-sonnet-4'
}

export class GatewayRouter {
  constructor(
    private registry: SubgatewayRegistry,
    private config: MiraConfig,
  ) {}

  syncConfig(config: MiraConfig): void {
    this.config = config
  }

  getConfig(): MiraConfig {
    return this.config
  }

  async resolveCapability(
    slot: CapabilitySlot,
    depsOverrides?: Partial<CapabilityDeps>,
  ): Promise<ResolvedCapability> {
    let providersHealth: CapabilityDeps['providersHealth']
    try {
      const reg = this.registry as unknown as {
        providersHealth?: () => CapabilityDeps['providersHealth']
      }
      providersHealth = reg.providersHealth?.()
    } catch {}
    return resolveCapabilitySlot(slot, {
      config: this.config,
      providersHealth,
      localTimeoutMs: 250,
      ...depsOverrides,
    })
  }

  /**
   * Is a lane enabled? `subgateways.<lane>.enabled === false` disables it.
   * The field was declared in the schema and defaulted to `true` for every lane
   * in config/defaults.ts, but nothing ever read it — so a user could not turn a
   * lane off. Lanes with no explicit `enabled` are enabled (back-compatible).
   */
  private isLaneEnabled(lane: string): boolean {
    const lanes = (
      this.config as MiraConfig & {
        subgateways?: Record<string, { enabled?: boolean } | undefined>
      }
    ).subgateways
    return lanes?.[lane]?.enabled !== false
  }

  /**
   * Honor a disabled lane: if the chosen lane is switched off, fall back to
   * `default` (and only if `default` itself is enabled). A disabled lane must
   * never serve traffic.
   */
  private pickEnabledLane(lane: string): string {
    if (this.isLaneEnabled(lane)) return lane
    return this.isLaneEnabled('default') ? 'default' : lane
  }

  resolve(ctx: RouteContext): string {
    return this.pickEnabledLane(this.resolveRaw(ctx))
  }

  private resolveRaw(ctx: RouteContext): string {
    // 0. Explicit routing.lanes overrides for this task win over everything
    // below (`routing.lanes: { summarize: 'cheap' }`). The field was declared
    // in the schema and documented but never read, so a user's lane map was
    // silently ignored. Applied first so it is a true override.
    const lanes = (this.config as MiraConfig & { routing?: { lanes?: Record<string, string> } })
      .routing?.lanes
    const override = ctx.task ? lanes?.[ctx.task] : undefined
    if (override) return override

    // 1. summarize / compact slot → compaction
    if (ctx.task === 'summarize' || ctx.slot === 'compact') return 'compaction'

    // 1b. complete → cheap (autocomplete)
    if (ctx.task === 'complete' && (!ctx.slot || ctx.slot === 'classify' || ctx.slot === 'extract')) {
      // keep vision/explicit model checks below unless already local/explicit
      if (!ctx.model) return 'cheap'
    }

    // 2. vision → vision
    if (ctx.task === 'vision') return 'vision'
    if (ctx.messages?.some((m) => typeof m.content === 'string' && m.content.includes('image_url')))
      return 'vision'
    // Also check if model contains vision hint
    if (ctx.model && /vision|gpt-4o|claude.*vision|gemini.*vision/i.test(ctx.model)) return 'vision'
    // Check messages for image_url parts (GatewayMessage content may be stringified)
    if (
      ctx.messages?.some((m) => {
        const c: unknown = m.content
        if (typeof c === 'string' && c.includes('image_url')) return true
        if (
          Array.isArray(c) &&
          c.some((p: unknown) => (p as { type?: string })?.type === 'image_url')
        )
          return true
        return false
      })
    )
      return 'vision'

    // 3. agent binding
    if (ctx.agent) {
      const lane = `agent:${ctx.agent}`
      // If registry has this lane, use it; otherwise fallback to default agent handling
      // Check if agent exists in templates or config
      const templates = (() => {
        try {
          return getAgentTemplates()
        } catch {
          return {} as Record<string, unknown>
        }
      })()
      if (lane in templates || this.registry.get(lane)) {
        // Only route to agent lane if it exists or is ask (always exists)
        if (this.registry.lanes().includes(lane)) return lane
        // For known agents, still route to agent:xxx even if not explicitly in registry (registry creates it)
        if (ctx.agent in templates) return lane
      }
      // Fallback: if agent has cheap model, route to cheap
      const tpl = (templates as Record<string, { model?: string }>)[ctx.agent]
      if (tpl?.model && /deepseek|haiku|flash|cheap/i.test(tpl.model)) return 'cheap'
    }

    // 4. model prefix → local first (so local names like ollama/qwen-mini stay local), then cheap tier
    if (ctx.model) {
      const m = ctx.model.toLowerCase()
      if (
        m.startsWith('local/') ||
        m.startsWith('llama-server/') ||
        m.startsWith('llama-embed/') ||
        m.startsWith('mlx-lm/') ||
        m.startsWith('offline/') ||
        m.startsWith('ollama/') ||
        m.startsWith('lmstudio/') ||
        m.startsWith('vllm/') ||
        m.startsWith('omlx/') ||
        m.startsWith('colibri/') ||
        m.startsWith('instinct/') ||
        m.includes('llama-server') ||
        m.includes('mira-local') ||
        m.includes('ollama') ||
        m.includes('lmstudio') ||
        m.endsWith('.gguf')
      ) {
        return 'local'
      }
      if (
        m.includes('deepseek') ||
        m.includes('haiku') ||
        m.includes('flash') ||
        m.includes('cheap') ||
        m.includes('mini')
      ) {
        return 'cheap'
      }
    }

    if (ctx.task === 'complete') return 'cheap'
    if (ctx.slot === 'classify' || ctx.slot === 'extract') return 'cheap'

    // 5. cheap tier via autoModel
    if (ctx.cheapTier) return 'cheap'
    try {
      const cfg = this.config as MiraConfig & { autoModel?: { enabled?: boolean; tier?: string } }
      if (cfg.autoModel?.enabled && cfg.autoModel.tier === 'cheap') return 'cheap'
    } catch {}

    // 6. default
    return 'default'
  }

  /** Resolve model — auto picks nvidia/healthiest when model is empty or 'auto' */
  resolveModel(ctx: RouteContext): string {
    const model = ctx.model?.trim() ?? ''
    if (!model || model === 'auto') {
      const lane = this.resolve(ctx)
      const capability =
        ctx.slot === 'reasoning' || lane.includes('reasoning') ? 'reasoning' : 'default'
      return pickNvidiaAutoModel(
        lane,
        ctx.task,
        this.registry as unknown as {
          providersHealth: () => Record<
            string,
            { status: string; state: string; failureCount: number; latencyMs: number }
          >
        },
        capability,
      )
    }
    return ctx.model!
  }

  /** Resolve and get Subgateway instance */
  getGateway(ctx: RouteContext): Gateway {
    const lane = this.resolve(ctx)
    return this.registry.getOrDefault(lane)
  }

  /** For compaction: always use compaction lane */
  getCompactionGateway(): Gateway {
    return this.registry.getOrDefault('compaction')
  }

  /** For vision: always use vision lane */
  getVisionGateway(): Gateway {
    return this.registry.getOrDefault('vision')
  }
}

/**
 * Create a delegating Gateway facade that routes via GatewayRouter.
 * Keeps Gateway interface backward compat.
 */
export function createRoutingGateway(
  registry: SubgatewayRegistry,
  router: GatewayRouter,
): Gateway & { registry: SubgatewayRegistry; router: GatewayRouter } {
  async function resolveAutoModel(
    slot: CapabilitySlot,
    requestedModel: string | undefined,
    task: RouteContext['task'],
    messages?: GatewayMessage[],
    isVision = false,
  ): Promise<{ effectiveModel: string; resolvedCapability?: ResolvedCapability }> {
    const trimmed = requestedModel?.trim() ?? ''
    if (trimmed && trimmed !== 'auto') {
      return { effectiveModel: trimmed }
    }
    const cap = await router.resolveCapability(slot)
    if (cap.available && cap.model && cap.tier !== 'offline') {
      return { effectiveModel: cap.model, resolvedCapability: cap }
    }
    if (isVision) {
      return {
        effectiveModel: router.resolveModel({ model: requestedModel, slot, messages, task: 'vision' }),
        resolvedCapability: cap,
      }
    }
    return {
      effectiveModel: router.resolveModel({ model: requestedModel, slot, messages, task }),
      resolvedCapability: cap,
    }
  }

  function promptTextFromMessages(messages: GatewayMessage[]): string {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (!lastUser) return ''
    if (typeof lastUser.content === 'string') return lastUser.content
    if (Array.isArray(lastUser.content)) {
      return lastUser.content
        .map((p) => (p.type === 'text' ? p.text : ''))
        .filter(Boolean)
        .join('\n')
    }
    return ''
  }

  function offlineChunks(text: string): AsyncIterable<GatewayChunk> {
    return (async function* () {
      yield { type: 'text-delta', text }
      yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } }
    })()
  }

  async function ensureLocalRunnerForModel(modelId: string): Promise<LocalRunnerStatus | null> {
    if (process.env.MIRA_AUTO_START_LOCAL_RUNNER === '0') return null
    const slash = modelId.indexOf('/')
    if (slash <= 0) return null
    const provider = modelId.slice(0, slash).trim().toLowerCase()
    if (provider !== 'llama-server' && provider !== 'llama-embed' && provider !== 'mlx-lm') return null
    const bareModel = modelId.slice(slash + 1).trim()
    if (!bareModel) return null

    const runnerSlot = provider === 'llama-embed' ? 'embed' : 'slm'
    const targetRuntime = provider === 'mlx-lm' ? 'mlx-lm' : 'llama-server'
    const runner = defaultDualLocalModelRunner.runnerFor(runnerSlot)

    const current = await runner.status({ probe: true })
    // Already serving on loopback (either managed by Mira with this exact model, or started externally)
    if (
      current.healthy &&
      (!current.running || (current.runtime === targetRuntime && current.model === bareModel))
    ) {
      if (current.running) {
        runner.touch()
      }
      return current
    }
    if (!current.availableRuntimes?.[targetRuntime]) {
      const binLabel = targetRuntime === 'llama-server' ? 'llama-server (llama.cpp)' : 'mlx_lm.server (mlx-lm)'
      const installHint =
        targetRuntime === 'llama-server'
          ? 'Click Install Runtime here or on the System page (or switch to offline/mira-local).'
          : `Install ${binLabel} on PATH (or switch to offline/mira-local).`
      throw new ProviderError({
        message: `Local runtime "${targetRuntime}" is not installed on this host, so "${modelId}" cannot be started on ${current.baseURL}. ${installHint}`,
        code: 'PROVIDER_ERROR',
        provider,
        retryable: false,
        remediation:
          targetRuntime === 'llama-server'
            ? `Install the verified llama-server runtime from the System page (or this error card), place ${binLabel} on PATH, run an OpenAI-compatible server at ${current.baseURL}, or select offline/mira-local in the model picker.`
            : `Install ${binLabel} on PATH and restart Mira, run an OpenAI-compatible server at ${current.baseURL}, or select offline/mira-local in the model picker.`,
      })
    }

    const microDefaults = targetRuntime === 'llama-server' ? getMicroRunnerDefaults(bareModel, runnerSlot) : {}
    const extraDirs = router.getConfig()?.routing?.modelDirs
    let started: LocalRunnerStatus
    try {
      started = await runner.ensureRunning({
        runtime: targetRuntime,
        model: bareModel,
        extraDirs,
        ...microDefaults,
      })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new ProviderError({
        message: `Failed to start local runtime "${targetRuntime}" for "${modelId}": ${reason}`,
        code: 'PROVIDER_ERROR',
        provider,
        retryable: false,
        remediation: `Verify "${bareModel}" exists in your models directory and ${targetRuntime} can start on ${current.baseURL}.`,
      })
    }
    if (!started.healthy) {
      const detail = started.lastError ? `: ${started.lastError}` : ' (health probe timed out)'
      throw new ProviderError({
        message: `Local runtime "${targetRuntime}" did not become healthy for "${modelId}" on ${started.baseURL}${detail}`,
        code: 'PROVIDER_ERROR',
        provider,
        retryable: false,
        remediation: `Check ${targetRuntime} startup logs/flags or test starting it from the System page.`,
      })
    }
    return started
  }

  const facade: Gateway & { registry: SubgatewayRegistry; router: GatewayRouter } = {
    registry,
    router,
    async resolveCapability(slot: CapabilitySlot): Promise<ResolvedCapability> {
      return router.resolveCapability(slot)
    },
    async stream(opts: StreamOptions): Promise<AsyncIterable<GatewayChunk>> {
      const isVision = opts.messages.some((m) => {
        const c: unknown = m.content
        if (typeof c === 'string' && c.includes('image_url')) return true
        if (Array.isArray(c) && c.some((p: unknown) => (p as { type?: string })?.type === 'image_url'))
          return true
        return false
      })
      if (isOfflineLocalModel(opts.model)) {
        const reply = await generateOfflineReply(promptTextFromMessages(opts.messages as GatewayMessage[]))
        return offlineChunks(reply)
      }
      const slot: CapabilitySlot = opts.slot ?? 'chat'
      const { effectiveModel, resolvedCapability } = await resolveAutoModel(
        slot,
        opts.model,
        isVision ? 'vision' : 'stream',
        opts.messages as GatewayMessage[],
        isVision,
      )
      if (
        (!opts.model || opts.model === 'auto') &&
        resolvedCapability?.tier === 'offline' &&
        process.env.MIRA_OFFLINE_FALLBACK === '1' &&
        !isVision
      ) {
        const reply = await generateOfflineReply(promptTextFromMessages(opts.messages as GatewayMessage[]))
        return offlineChunks(reply)
      }
      const lane = router.resolve({
        model: effectiveModel,
        slot,
        messages: opts.messages as GatewayMessage[],
        task: isVision ? 'vision' : 'stream',
      })
      const runnerStatus = await ensureLocalRunnerForModel(effectiveModel)
      const gw = registry.getOrDefault(lane)
      const defaultDisableThinking =
        opts.disableThinking !== undefined
          ? opts.disableThinking
          : opts.reasoningEffort && opts.reasoningEffort !== 'none'
            ? false
            : slot !== 'reasoning'
      const baseStreamOpts: StreamOptions = {
        ...opts,
        model: effectiveModel,
        disableThinking: defaultDisableThinking,
      }
      const streamOpts = isBoundedLocalModel(effectiveModel)
        ? fitLocalStreamOptions(baseStreamOpts, {
            modelId: effectiveModel,
            nCtx: runnerStatus?.nCtx ?? null,
            supportsTools: runnerStatus?.supportsTools ?? null,
          })
        : baseStreamOpts
      try {
        return await gw.stream(streamOpts)
      } catch (err) {
        const overflow = parseContextOverflowError(err)
        if (!overflow) {
          const isAutoReq = !opts.model || opts.model === 'auto'
          const errMsg = err instanceof Error ? err.message : String(err)
          if (
            isAutoReq &&
            !isVision &&
            process.env.MIRA_OFFLINE_FALLBACK === '1' &&
            /ECONNREFUSED|connection refused/i.test(errMsg)
          ) {
            const reply = await generateOfflineReply(
              promptTextFromMessages(opts.messages as GatewayMessage[]),
            )
            return offlineChunks(reply)
          }
          throw err
        }
        const tightenedOpts = fitLocalStreamOptions(baseStreamOpts, {
          modelId: effectiveModel,
          nCtx: overflow.nCtx,
          supportsTools: false,
          maxPromptTokensOverride: Math.max(256, Math.floor(overflow.nCtx * 0.5)),
        })
        return await gw.stream(tightenedOpts)
      }
    },
    async complete(opts: {
      model: string
      slot?: CapabilitySlot
      system?: string
      prompt: string | import('./types.js').GatewayContentPart[]
      maxTokens?: number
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
      const isVision =
        Array.isArray(opts.prompt) &&
        opts.prompt.some((p) => (p as { type?: string }).type === 'image_url')
      const promptStr =
        typeof opts.prompt === 'string'
          ? opts.prompt
          : opts.prompt
              .map((p) => (p.type === 'text' ? p.text : ''))
              .filter(Boolean)
              .join('\n')
      if (isOfflineLocalModel(opts.model)) {
        const reply = await generateOfflineReply(promptStr)
        return { text: reply, inputTokens: 0, outputTokens: 0, model: 'offline/mira-local', provider: 'offline' }
      }
      const slot: CapabilitySlot = opts.slot ?? 'chat'
      const defaultDisableThinking = opts.disableThinking ?? slot !== 'reasoning'
      const { effectiveModel, resolvedCapability } = await resolveAutoModel(
        slot,
        opts.model,
        isVision ? 'vision' : 'complete',
        undefined,
        isVision,
      )
      if (
        (!opts.model || opts.model === 'auto') &&
        resolvedCapability?.tier === 'offline' &&
        process.env.MIRA_OFFLINE_FALLBACK === '1' &&
        !isVision
      ) {
        const reply = await generateOfflineReply(promptStr)
        return { text: reply, inputTokens: 0, outputTokens: 0, model: 'offline/mira-local', provider: 'offline' }
      }
      const lane = router.resolve({
        model: effectiveModel,
        slot,
        task: isVision ? 'vision' : 'complete',
      })
      const runnerStatus = await ensureLocalRunnerForModel(effectiveModel)
      const gw = registry.getOrDefault(lane)
      if (!isBoundedLocalModel(effectiveModel) || typeof opts.prompt !== 'string') {
        return gw.complete({ ...opts, model: effectiveModel, disableThinking: defaultDisableThinking })
      }
      const fitted = fitLocalStreamOptions(
        {
          model: effectiveModel,
          system: opts.system,
          messages: [{ role: 'user', content: opts.prompt }],
          maxTokens: opts.maxTokens,
          sessionID: opts.sessionID,
          disableThinking: defaultDisableThinking,
        },
        {
          modelId: effectiveModel,
          nCtx: runnerStatus?.nCtx ?? null,
          supportsTools: false,
        },
      )
      const fittedPrompt =
        typeof fitted.messages[0]?.content === 'string' ? fitted.messages[0].content : opts.prompt
      try {
        return await gw.complete({
          ...opts,
          model: effectiveModel,
          system: fitted.system,
          prompt: fittedPrompt,
          maxTokens: fitted.maxTokens,
          disableThinking: defaultDisableThinking,
        })
      } catch (err) {
        const overflow = parseContextOverflowError(err)
        if (!overflow) throw err
        const tighter = fitLocalStreamOptions(
          {
            model: effectiveModel,
            system: opts.system,
            messages: [{ role: 'user', content: opts.prompt }],
            maxTokens: opts.maxTokens,
            sessionID: opts.sessionID,
            disableThinking: defaultDisableThinking,
          },
          {
            modelId: effectiveModel,
            nCtx: overflow.nCtx,
            supportsTools: false,
            maxPromptTokensOverride: Math.max(256, Math.floor(overflow.nCtx * 0.5)),
          },
        )
        return gw.complete({
          ...opts,
          model: effectiveModel,
          system: tighter.system,
          prompt:
            typeof tighter.messages[0]?.content === 'string' ? tighter.messages[0].content : fittedPrompt,
          maxTokens: tighter.maxTokens,
          disableThinking: defaultDisableThinking,
        })
      }
    },
    async summarize(
      messages: GatewayMessage[],
      smallModel?: string,
      opts?: { slot?: CapabilitySlot },
    ): Promise<string> {
      const slot: CapabilitySlot = opts?.slot ?? 'compact'
      const pinned = smallModel?.trim()
      if (pinned && isOfflineLocalModel(pinned)) {
        return extractiveFallback(messages)
      }
      let effectiveModel = pinned && pinned !== 'auto' ? pinned : undefined
      if (!effectiveModel) {
        const cap = await router.resolveCapability(slot)
        if (cap.tier === 'offline' || !cap.available || !cap.model) {
          return extractiveFallback(messages)
        }
        effectiveModel = cap.model
      }
      const lane = router.resolve({
        model: effectiveModel,
        slot,
        messages,
        task: 'summarize',
      })
      await ensureLocalRunnerForModel(effectiveModel)
      const gw = registry.getOrDefault(lane)
      return gw.summarize(messages, effectiveModel)
    },
    async listModels(): Promise<Array<{ id: string; name: string; context: number }>> {
      const gw = registry.getOrDefault('default')
      return gw.listModels()
    },
    stats(): GatewayStats {
      // Aggregate stats across all lanes for backward compat
      const all = registry.statsAll()
      const agg: GatewayStats = {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUSD: 0,
        avgLatencyMs: 0,
        byModel: {},
      }
      let totalLatency = 0
      let totalReq = 0
      for (const s of Object.values(all)) {
        agg.requests += s.requests
        agg.inputTokens += s.inputTokens
        agg.outputTokens += s.outputTokens
        agg.costUSD += s.costUSD
        totalLatency += s.avgLatencyMs * s.requests
        totalReq += s.requests
        for (const [k, v] of Object.entries(s.byModel)) {
          if (!agg.byModel[k])
            agg.byModel[k] = { requests: 0, inputTokens: 0, outputTokens: 0, costUSD: 0 }
          agg.byModel[k].requests += v.requests
          agg.byModel[k].inputTokens += v.inputTokens
          agg.byModel[k].outputTokens += v.outputTokens
          agg.byModel[k].costUSD += v.costUSD
        }
      }
      agg.costUSD = Math.round(agg.costUSD * 1e6) / 1e6
      agg.avgLatencyMs = totalReq ? Math.round(totalLatency / totalReq) : 0
      return agg
    },
  }
  return facade
}
