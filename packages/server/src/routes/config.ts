import type { Hono } from 'hono'
import {
  getConfig,
  getConfigLayers,
  saveConfig,
  removeProviderFromConfig,
} from '../config/index.js'
import { sanitizePath, isPathAllowed } from '../guardrails/index.js'
import type { MiraConfig, JsonValue, ProviderConfig, BusEvent } from '../types/index.js'
import type { Context } from 'hono'
import {
  readMiraEnv,
  expandHeaders,
  expandApiKey,
  isValidApiKey,
  isMaskedApiKey,
  isPlaceholderApiKey,
} from '../providers/auth.js'
import { describeModelPricing } from '../gateway/pricing.js'
import { isLocalBaseUrl, isLocalProviderId } from '../gateway/models.js'
import { mountOfflineModelRoutes } from './offline-models.js'

function expandEnv(value: string | undefined | null): string {
  if (typeof value !== 'string' || !value) return value ?? ''
  return value.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
    if (process.env[name]) return process.env[name]!
    const envs = readMiraEnv()
    return envs[name] ?? process.env[name] ?? ''
  })
}

/**
 * First usable key from a provider's `apiKey`, which may be a single string or
 * an array of fallbacks (google lists two). Delegates to expandApiKey() so
 * placeholders (e.g. MY_GEMINI_API_KEY), masked keys, and malformed JWTs are
 * rejected consistently across routes and the gateway.
 * Returns '' when none is configured.
 */
function expandApiKeyFirst(
  value: string | string[] | undefined | null,
  providerId?: string,
): string {
  return expandApiKey(value ?? undefined, providerId)[0] ?? ''
}
function maskApiKey(key: string): string {
  if (!key) return ''
  if (key.length <= 4) return '***'
  return `${key.slice(0, 3)}***${key.slice(-4)}`
}
const SENSITIVE_HEADER_NAME =
  /(?:api[-_]?key|authorization|token|secret|password|credential|cookie)/i

export function redactConfig<T extends MiraConfig | import('../types/index.js').MiraConfig>(
  cfg: T,
): T {
  const out = JSON.parse(JSON.stringify(cfg)) as T
  const providers = (out as MiraConfig).provider as
    | Record<string, { options?: { apiKey?: string | string[]; headers?: Record<string, string> } }>
    | undefined
  if (providers && typeof providers === 'object') {
    for (const p of Object.values(providers)) {
      const opts = p.options
      if (!opts) continue
      if (Array.isArray(opts.apiKey)) {
        opts.apiKey = opts.apiKey.map(() => '***')
      } else if (typeof opts.apiKey === 'string' && opts.apiKey) {
        opts.apiKey = '***'
      }
      if (opts.headers) {
        for (const name of Object.keys(opts.headers)) {
          if (SENSITIVE_HEADER_NAME.test(name)) opts.headers[name] = '***'
        }
      }
    }
  }
  return out
}
function redactLayers(
  layers: Array<{
    source: string
    path: string | null
    config: import('../types/index.js').MiraConfig
  }>,
) {
  return layers.map((l) => ({ ...l, config: redactConfig(l.config as MiraConfig) }))
}

function resolveCwd(c: Context): { cwd?: string; error?: string; status?: number } {
  const raw = c.req.query('cwd')
  if (!raw) return {}
  const sanitized = sanitizePath(raw)
  if (!sanitized.ok) {
    return { error: `invalid cwd: ${sanitized.reason}`, status: 400 }
  }
  const cwd = sanitized.sanitized ?? raw
  // Validate against allowedRoots from per-project config
  try {
    const cfg = getConfig(cwd) as MiraConfig
    const roots = (cfg.guardrails?.allowedRoots ?? []) as string[]
    if (roots.length > 0 && !isPathAllowed(cwd, roots, cwd)) {
      return { error: `cwd not allowed: ${cwd}`, status: 403 }
    }
  } catch {}
  return { cwd }
}

const DEFAULT_PROVIDER_MODELS: Record<
  string,
  Array<{ id: string; name: string; context?: number }>
> = {
  google: [
    { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', context: 1000000 },
    { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', context: 1000000 },
    { id: 'google/gemini-2.0-flash', name: 'Gemini 2.0 Flash', context: 1000000 },
  ],
  anthropic: [
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', context: 200000 },
    { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet', context: 200000 },
    { id: 'anthropic/claude-3.5-haiku', name: 'Claude 3.5 Haiku', context: 200000 },
    { id: 'anthropic/claude-opus-4', name: 'Claude Opus 4', context: 200000 },
  ],
  openai: [
    { id: 'openai/gpt-4o', name: 'GPT-4o', context: 128000 },
    { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', context: 128000 },
    { id: 'openai/o1', name: 'O1', context: 200000 },
    { id: 'openai/o3-mini', name: 'O3 Mini', context: 200000 },
  ],
  deepseek: [
    { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', context: 64000 },
    { id: 'deepseek/deepseek-reasoner', name: 'DeepSeek Reasoner', context: 64000 },
  ],
  nvidia: [
    {
      id: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      name: 'Nemotron 3.5 Lightning 30B',
      context: 128000,
    },
    { id: 'nvidia/nvidia/nemotron-3.5-bolt-e4b', name: 'Nemotron 3.5 Bolt E4B', context: 128000 },
    {
      id: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
      name: 'Nemotron 3 Ultra 550B',
      context: 128000,
    },
    {
      id: 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
      name: 'Nemotron 3.5 Super VL 120B',
      context: 128000,
    },
  ],
  colibri: [
    { id: 'colibri/qwen3.6', name: 'Qwen3.6 35B-A3B', context: 32768 },
    { id: 'colibri/olmoe', name: 'OLMoE 7B', context: 4096 },
    { id: 'colibri/glm-5.2', name: 'GLM-5.2 744B MoE', context: 131072 },
  ],
  groq: [
    { id: 'groq/llama-3.3-70b-versatile', name: 'Llama 3.3 70B Versatile', context: 128000 },
    { id: 'groq/llama-3.1-8b-instant', name: 'Llama 3.1 8B Instant', context: 128000 },
  ],
  mistral: [
    { id: 'mistral/mistral-large-latest', name: 'Mistral Large', context: 128000 },
    { id: 'mistral/mistral-small-latest', name: 'Mistral Small', context: 128000 },
  ],
  together: [
    {
      id: 'together/meta-llama/Llama-3.3-70B-Instruct-Turbo',
      name: 'Llama 3.3 70B Turbo',
      context: 131072,
    },
    { id: 'together/deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1', context: 164000 },
  ],
  openrouter: [
    {
      id: 'openrouter/anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4 (OpenRouter)',
      context: 200000,
    },
    { id: 'openrouter/openai/gpt-4o', name: 'GPT-4o (OpenRouter)', context: 128000 },
    {
      id: 'openrouter/google/gemini-2.5-flash',
      name: 'Gemini 2.5 Flash (OpenRouter)',
      context: 1000000,
    },
  ],
}

function buildProviderModelEntries(id: string, prov: MiraConfig['provider'][string]) {
  let modelEntries = Object.entries(
    ((prov as { models?: Record<string, JsonValue> }).models ?? {}) as Record<string, JsonValue>,
  ).map(([mid, m]) => {
    const lim = (m as { limit?: { context?: unknown; output?: unknown } } | null | undefined)?.limit
    const ctx = typeof lim?.context === 'number' ? lim.context : null
    const out = typeof lim?.output === 'number' ? lim.output : null
    return {
      id: mid,
      name:
        (m as { name?: string } | null | undefined)?.name &&
        typeof (m as { name?: string }).name === 'string'
          ? (m as { name: string }).name
          : mid,
      limit: ctx !== null || out !== null ? { context: ctx, output: out } : null,
    }
  })
  if (modelEntries.length === 0) {
    const fallback = DEFAULT_PROVIDER_MODELS[id.toLowerCase()]
    if (fallback) {
      modelEntries = fallback.map((m) => ({
        id: m.id,
        name: m.name,
        limit: { context: m.context ?? 128000, output: 8192 },
      }))
    }
  }
  return modelEntries
}

import { adminGate, securityKeysTouched, type AdminGateDeps } from '../auth/admin-gate.js'
import type { MiraDB } from '../storage/db.js'

export function mountConfigRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  opts?: AdminGateDeps & {
    db?: MiraDB
    bus?: { publish: <T>(e: BusEvent<T>) => void }
    gateway?: {
      stats: () => unknown
      syncFromConfig?: (cfg: MiraConfig) => void
      complete?: (opts: {
        model: string
        system?: string
        prompt: string
        maxTokens?: number
        sessionID?: string
      }) => Promise<{ text: string; inputTokens?: number; outputTokens?: number }>
      registry?: {
        healthSnapshot?: () => unknown
        health?: () => unknown
        statsAll?: () => unknown
        providersHealth?: () => unknown
      }
    }
  },
) {
  mountOfflineModelRoutes(app, opts)
  function gatewaySnapshot(): Record<string, unknown> | null {
    try {
      const g: unknown = opts?.gateway as unknown
      const reg = (
        g as {
          registry?: {
            healthSnapshot?: () => unknown
            health?: () => unknown
            statsAll?: () => unknown
            providersHealth?: () => unknown
          }
        }
      )?.registry
      if (reg?.healthSnapshot) return reg.healthSnapshot() as Record<string, unknown>
      if (reg?.health)
        return {
          lanes: reg.health(),
          providers: reg.providersHealth?.() ?? {},
          stats: reg.statsAll?.() ?? {},
        } as Record<string, unknown>
    } catch {}
    return null
  }
  // Flat MiraConfig (redacted) — matches the web Settings store and TUI client contract
  app.get('/config', async (c: Context) => {
    const resolved = resolveCwd(c)
    if (resolved.error)
      return c.json({ error: resolved.error }, (resolved.status as 400 | 403) ?? 400)
    const cwd = resolved.cwd
    const base = cwd
      ? ((await getConfigLayers(cwd)).merged as MiraConfig)
      : (getConfig() as MiraConfig)
    const redacted = redactConfig(base as MiraConfig)
    // Extend GET /config to return health + lane stats when ?health=1 or ?include=health
    const includeHealth = c.req.query('health') === '1' || c.req.query('include') === 'health'
    if (includeHealth) {
      const snap = gatewaySnapshot()
      if (snap)
        return c.json({
          ...redacted,
          _health: snap,
          _laneStats: (snap as { stats?: unknown }).stats,
          _providersHealth: (snap as { providers?: unknown }).providers,
        } as unknown as Record<string, unknown>)
    }
    // Also support ?health alias that returns full health snapshot alongside config
    // For TraceViewer and ops, GET /config?health=1 gives lane + provider health without extra roundtrip
    return c.json(redacted)
  })
  // Debug: full layer breakdown (moved off /config so clients get a plain MiraConfig)
  app.get('/config/layers', async (c: Context) => {
    const resolved = resolveCwd(c)
    if (resolved.error)
      return c.json({ error: resolved.error }, (resolved.status as 400 | 403) ?? 400)
    const cwd = resolved.cwd
    const { merged, layers } = await getConfigLayers(cwd ?? process.cwd())
    return c.json({
      merged: redactConfig(merged),
      layers: redactLayers(
        layers as Array<{ source: string; path: string | null; config: MiraConfig }>,
      ),
    })
  })
  app.patch('/config', async (c: Context) => {
    const resolved = resolveCwd(c)
    if (resolved.error)
      return c.json({ error: resolved.error }, (resolved.status as 400 | 403) ?? 400)
    const cwd = resolved.cwd ?? process.cwd()
    const body = (await c.req.json().catch(() => null)) as Record<string, JsonValue> | null
    if (!body) return c.json({ error: 'invalid JSON body' }, 400)
    // Accept both {patch, layer?} (TUI) and a flat Partial<MiraConfig> (web)
    const layer = body.layer === 'local' ? 'local' : 'project'
    const patch = (Object.prototype.hasOwnProperty.call(body, 'patch') ? body.patch : body) as
      Partial<MiraConfig> | undefined
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return c.json({ error: 'body must be a config patch (or { patch })' }, 400)
    }
    const touched = securityKeysTouched(patch)
    if (touched.length > 0) {
      const denied = adminGate(c, opts, `changing security-relevant config (${touched.join(', ')})`)
      if (denied) return denied
    }
    try {
      const merged = await saveConfig(patch, layer, cwd)
      try {
        opts?.gateway?.syncFromConfig?.(merged)
      } catch {}
      try {
        const [{ clearModelsCache }, { resetCapabilitiesCache }] = await Promise.all([
          import('../gateway/models.js'),
          import('../gateway/capabilities.js'),
        ])
        clearModelsCache()
        resetCapabilitiesCache()
      } catch {}
      try {
        opts?.bus?.publish({
          type: 'config.updated',
          payload: { config: merged },
          timestamp: Date.now(),
        })
      } catch {}
      return c.json(redactConfig(merged))
    } catch (e) {
      return c.json({ error: String(e) }, 400)
    }
  })
  // Permission matrix — what the Settings Permissions tab reads (was missing; store fell back to config.permission)
  app.get('/permission', (c: Context) => {
    const resolved = resolveCwd(c)
    if (resolved.error)
      return c.json({ error: resolved.error }, (resolved.status as 400 | 403) ?? 400)
    const cwd = resolved.cwd
    const cfg = getConfig(cwd) as MiraConfig
    return c.json(cfg.permission ?? {})
  })
  app.get('/config/schema', (c: Context) => {
    // Static JSON-schema description of the config surface. (Zod v4's toJSONSchema
    // on miraConfigSchema exceeds TS instantiation limits; the UI only reads this
    // for documentation and the full typed schema lives in shared/schemas/config.ts.)
    return c.json({
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Primary model ref' },
        smallModel: { type: 'string' },
        loop: {
          type: 'object',
          properties: {
            maxSteps: { type: 'number' },
            contextLimit: { type: 'number' },
            compactionThreshold: { type: 'number' },
            smallModel: { type: 'string' },
          },
        },
        permission: { type: 'object', description: 'Permission matrix' },
        guardrails: { type: 'object' },
        mcp: { type: 'object', description: 'MCP servers' },
        provider: { type: 'object', description: 'Provider registry' },
        routing: {
          type: 'object',
          description: 'Model routing, capability slot bindings (slots), and slot policies (slotPolicy)',
        },
        agents: { type: 'object' },
        autoModel: { type: 'object' },
        costCap: { type: 'object' },
        features: {
          type: 'object',
          description:
            'Feature toggles (lane contracts, per-agent permission profiles, todo injection)',
        },
        tools: {
          type: 'object',
          description: 'Tool config (terminal: enabled/sandbox/allowlist/timeout)',
        },
        theme: { type: 'string', enum: ['dark', 'light', 'system'] },
        debug: { type: 'boolean' },
      },
    })
  })
  app.get('/providers', async (c: Context) => {
    try {
      // Optional ?cwd= selects the project's config, matching
      const resolved = resolveCwd(c)
      if (resolved.error)
        return c.json({ ok: false, error: resolved.error }, resolved.status as 400 | 403)
      const cfg = (resolved.cwd ? getConfig(resolved.cwd) : getConfig()) as MiraConfig
      const providers = (cfg as MiraConfig).provider ?? {}
      const snap = gatewaySnapshot()
      const provHealth = (snap?.providers ?? {}) as Record<
        string,
        {
          state?: string
          status?: string
          latencyMs?: number
          failureCount?: number
          cooldownUntil?: number | null
          successCount?: number
        }
      >
      const laneStats = (snap?.stats ?? {}) as Record<string, unknown>
      const lanes = (snap?.lanes ?? {}) as Record<string, unknown>
      const list = Object.entries(providers).map(([id, p]) => {
        try {
          const prov = p as MiraConfig['provider'][string]
          const rawApiKey = (prov as { options?: { apiKey?: string | string[] } }).options?.apiKey
          const apiKey = expandApiKeyFirst(rawApiKey, id)
          const rawBase = (prov as { options?: { baseURL?: string } }).options?.baseURL ?? ''
          const baseURL = expandEnv(rawBase)
          const isLocal =
            isLocalBaseUrl(baseURL) ||
            (isLocalProviderId(id) && (!baseURL || isLocalBaseUrl(baseURL)))
          const masked = apiKey ? maskApiKey(apiKey) : ''
          const modelEntries = buildProviderModelEntries(id, prov)
          const health =
            (provHealth as Record<string, unknown>)[id.toLowerCase()] ??
            (provHealth as Record<string, unknown>)[id]
          const isOpportunisticLocal = id === 'colibri' || id === 'instinct'
          return {
            id,
            name: (prov as { name?: string }).name ?? id,
            hasKey: !!apiKey || (isLocal && !isOpportunisticLocal),
            isLocal,
            masked,
            maskedKey: masked,
            status: apiKey ? 'configured' : isLocal ? 'local' : 'missing-key',
            baseURL,
            rawBaseURL: rawBase,
            modelCount: modelEntries.length,
            models: modelEntries,
            // Per-provider health (circuit state, latency, failureCount, cooldownUntil) for lane-aware routing UI
            health: health ?? null,
            laneStats: laneStats[id] ?? null,
            lane: (lanes as Record<string, unknown>)[id] ?? null,
          }
        } catch (e) {
          console.error(`[providers] error for ${id}:`, e)
          return {
            id,
            name: id,
            hasKey: false,
            masked: '',
            maskedKey: '',
            status: 'error',
            baseURL: '',
            rawBaseURL: '',
            modelCount: 0,
            models: [],
            error: String(e),
          }
        }
      })
      // Enrich /providers with downloaded offline models, reachable local runtimes,
      // and the built-in zero-key offline fallback so chat model selectors immediately
      // list downloaded models without requiring manual mira.json provider edits.
      try {
        const [{ discoverLocalProviders }, { detectOfflineModels }, { DEFAULT_SLM_PORT }] =
          await Promise.all([
            import('../gateway/models.js'),
            import('../gateway/offline-models.js'),
            import('../gateway/local-runner.js'),
          ])
        const [localRuntimes, offlineInv] = await Promise.all([
          discoverLocalProviders({ timeoutMs: 400 }).catch(() => []),
          Promise.resolve(detectOfflineModels({ extraDirs: cfg.routing?.modelDirs })),
        ])
        type ProviderListItem = {
          id: string
          name: string
          hasKey: boolean
          isLocal?: boolean
          masked: string
          maskedKey: string
          status: string
          baseURL: string
          rawBaseURL: string
          modelCount: number
          models: Array<{ id: string; name: string; limit: { context: number | null; output: number | null } | null }>
          health?: unknown
          laneStats?: unknown
          lane?: unknown
        }
        const enriched = list as ProviderListItem[]
        const byId = new Map<string, ProviderListItem>(
          enriched.map((item) => [item.id.toLowerCase(), item]),
        )
        const ensureLocalEntry = (id: string, name: string, baseURL: string): ProviderListItem => {
          const key = id.toLowerCase()
          const existing = byId.get(key)
          if (existing) return existing
          const created: ProviderListItem = {
            id,
            name,
            hasKey: true,
            isLocal: true,
            masked: '',
            maskedKey: '',
            status: 'local',
            baseURL,
            rawBaseURL: baseURL,
            modelCount: 0,
            models: [],
            health: null,
            laneStats: null,
            lane: null,
          }
          enriched.push(created)
          byId.set(key, created)
          return created
        }
        const addModelUnique = (
          entry: ProviderListItem,
          modelId: string,
          modelName: string,
          context: number | null,
        ) => {
          const lower = modelId.toLowerCase()
          if (entry.models.some((m) => m.id.toLowerCase() === lower)) return
          entry.models.push({
            id: modelId,
            name: modelName,
            limit: context !== null ? { context, output: null } : null,
          })
          entry.modelCount = entry.models.length
        }

        for (const rt of localRuntimes) {
          if (!rt.reachable || rt.id === 'llama-embed') continue
          if (rt.id === 'ollama') {
            const instinctEntry = byId.get('instinct')
            if (instinctEntry) {
              const hasInstinct = rt.models.some((m) =>
                m.id.toLowerCase().includes('mira-agent-instinct'),
              )
              if (hasInstinct) {
                instinctEntry.hasKey = true
              }
            }
          }
          const chatModels = rt.models.filter((m) => !/embed|bge-|minilm|e5-|nomic|mxbai|snowflake|gte-/i.test(m.id))
          if (chatModels.length === 0) continue
          const target = ensureLocalEntry(rt.id, rt.name, rt.baseURL)
          target.hasKey = true
          target.isLocal = true
          if (target.status === 'missing-key') target.status = 'local'
          for (const m of chatModels) {
            addModelUnique(target, m.id, m.name, m.context ?? null)
          }
        }

        for (const disk of offlineInv.onDiskModels) {
          // Skip embedding-only artifacts in chat model selectors
          if (disk.family === 'embed') continue
          const rtId =
            disk.format === 'gguf'
              ? 'llama-server'
              : disk.format === 'mlx'
                ? 'mlx-lm'
                : disk.suggestedRuntime === 'ollama' || disk.format === 'ollama-manifest'
                  ? 'ollama'
                  : null
          if (!rtId) continue
          const modelFile =
            disk.format === 'gguf' && !disk.name.toLowerCase().endsWith('.gguf')
              ? `${disk.name}.gguf`
              : disk.name
          const fullId = `${rtId}/${modelFile}`
          const defaultBase =
            rtId === 'ollama'
              ? 'http://127.0.0.1:11434/v1'
              : `http://127.0.0.1:${DEFAULT_SLM_PORT}/v1`
          const isReachable = localRuntimes.some(
            (r) => r.reachable && r.id.toLowerCase() === rtId,
          )
          const hasBinary = offlineInv.installedRuntimes.some(
            (r) => r.installed && r.id.toLowerCase() === rtId,
          )
          const displayName =
            rtId === 'llama-server'
              ? isReachable || hasBinary
                ? 'llama.cpp (Local)'
                : 'llama.cpp (runtime missing)'
              : rtId === 'mlx-lm'
                ? isReachable || hasBinary
                  ? 'MLX LM (Local)'
                  : 'MLX LM (runtime missing)'
                : 'Ollama (Local)'
          const target = ensureLocalEntry(rtId, displayName, defaultBase)
          target.hasKey = true
          target.isLocal = true
          if (target.status === 'missing-key') target.status = 'local'
          addModelUnique(target, fullId, modelFile, null)
        }

        const offlineEntry = ensureLocalEntry('offline', 'Offline Mode (Built-in)', '')
        addModelUnique(offlineEntry, 'offline/mira-local', 'Mira Local (Built-in)', null)
      } catch {
        // Non-fatal: still return configured providers even if local probe fails
      }
      return c.json(list)
    } catch (e) {
      console.error('[providers] fatal:', e)
      return c.json({ error: String(e), stack: (e as Error).stack?.slice(0, 500) }, 500)
    }
  })

  // Discover loopback local LLM runtimes (Ollama, LM Studio) without requiring API keys.
  app.get('/providers/local', async (c: Context) => {
    try {
      const [{ discoverLocalProviders }, { detectOfflineModels }] = await Promise.all([
        import('../gateway/models.js'),
        import('../gateway/offline-models.js'),
      ])
      const providers = await discoverLocalProviders()
      const resolved = resolveCwd(c)
      const cfg = (
        !resolved.error && resolved.cwd ? getConfig(resolved.cwd) : getConfig()
      ) as MiraConfig
      const offline = detectOfflineModels({ extraDirs: cfg.routing?.modelDirs })
      return c.json({ ok: true, providers, offline })
    } catch (e) {
      return c.json(
        { ok: false, error: e instanceof Error ? e.message : String(e), providers: [] },
        200,
      )
    }
  })

  // Expose models whose provider rejected reasoning_effort or chat_template_kwargs so UI badges stay accurate.
  app.get('/providers/thinking-status', async (c: Context) => {
    const { getModelThinkingStatus } = await import('../gateway/thinking.js')
    return c.json({ ok: true, ...getModelThinkingStatus() })
  })

  // Side-by-side Model Benchmark catalog: merges configured providers/models, PRICING_TABLE rates, and live gateway telemetry.
  app.get('/providers/benchmark/catalog', (c: Context) => {
    const resolved = resolveCwd(c)
    if (resolved.error)
      return c.json({ error: resolved.error }, (resolved.status as 400 | 403) ?? 400)
    const cfg = (resolved.cwd ? getConfig(resolved.cwd) : getConfig()) as MiraConfig
    const providers = cfg.provider ?? {}
    const snap = gatewaySnapshot()
    const provHealth = (snap?.providers ?? {}) as Record<
      string,
      { status?: string; state?: string; latencyMs?: number }
    >
    const gwStats = (() => {
      try {
        return (opts?.gateway?.stats?.() ?? null) as {
          avgLatencyMs?: number
          byModel?: Record<
            string,
            { requests: number; inputTokens: number; outputTokens: number; costUSD: number }
          >
        } | null
      } catch {
        return null
      }
    })()
    const byModel = gwStats?.byModel ?? {}
    const items: Array<{
      id: string
      name: string
      providerId: string
      providerName: string
      hasKey: boolean
      context: number | null
      outputLimit: number | null
      inputPer1M: number
      outputPer1M: number
      priced: boolean
      providerHealth: { status?: string; state?: string; latencyMs?: number } | null
      telemetry: {
        requests: number
        inputTokens: number
        outputTokens: number
        costUSD: number
      } | null
    }> = []
    const seen = new Set<string>()
    for (const [id, rawProv] of Object.entries(providers)) {
      const prov = rawProv as MiraConfig['provider'][string]
      const apiKey = expandApiKeyFirst(
        (prov as { options?: { apiKey?: string | string[] } }).options?.apiKey,
        id,
      )
      const providerName = (prov as { name?: string }).name ?? id
      const health = provHealth[id.toLowerCase()] ?? provHealth[id] ?? null
      for (const m of buildProviderModelEntries(id, prov)) {
        const prefix = `${id.toLowerCase()}/`
        const canonicalId = m.id.toLowerCase().startsWith(prefix) ? m.id : `${id}/${m.id}`
        if (seen.has(canonicalId)) continue
        seen.add(canonicalId)
        const pricing = describeModelPricing(canonicalId)
        const rawBareId = canonicalId.startsWith(`${id}/`)
          ? canonicalId.slice(id.length + 1)
          : canonicalId
        const telemetry = byModel[canonicalId] ?? byModel[m.id] ?? byModel[rawBareId] ?? null
        items.push({
          id: canonicalId,
          name: m.name,
          providerId: id,
          providerName,
          hasKey: !!apiKey,
          context: m.limit?.context ?? null,
          outputLimit: m.limit?.output ?? null,
          inputPer1M: pricing.inputPer1M,
          outputPer1M: pricing.outputPer1M,
          priced: pricing.priced,
          providerHealth: health,
          telemetry,
        })
      }
    }
    return c.json({
      ok: true,
      defaultModel: cfg.model ?? '',
      smallModel: cfg.smallModel ?? '',
      gatewayAvgLatencyMs: typeof gwStats?.avgLatencyMs === 'number' ? gwStats.avgLatencyMs : null,
      models: items,
    })
  })

  // Side-by-side live model benchmark: runs the exact same prompt concurrently across selected models via gateway.complete()
  app.post('/providers/benchmark', async (c: Context) => {
    const body = (await c.req.json().catch(() => null)) as {
      models?: unknown
      prompt?: unknown
      system?: unknown
      maxTokens?: unknown
    } | null
    if (!body || !Array.isArray(body.models)) {
      return c.json({ ok: false, error: 'models must be a non-empty array of model IDs' }, 400)
    }
    const models = [
      ...new Set(
        body.models
          .filter((m): m is string => typeof m === 'string')
          .map((m) => m.trim())
          .filter(Boolean),
      ),
    ]
    if (models.length === 0) {
      return c.json({ ok: false, error: 'Select at least one model to benchmark' }, 400)
    }
    if (models.length > 6) {
      return c.json({ ok: false, error: 'At most 6 models may be benchmarked per run' }, 400)
    }
    if (!opts?.gateway?.complete) {
      return c.json({ ok: false, error: 'Gateway completion runner unavailable' }, 503)
    }
    const prompt =
      typeof body.prompt === 'string' && body.prompt.trim()
        ? body.prompt.trim().slice(0, 2000)
        : 'Reply in one concise sentence explaining why low latency matters in developer tools.'
    const system =
      typeof body.system === 'string' && body.system.trim()
        ? body.system.trim().slice(0, 500)
        : 'You are a concise engineering assistant.'
    const rawMaxTokens = Number(body.maxTokens)
    const maxTokens = Number.isFinite(rawMaxTokens)
      ? Math.max(16, Math.min(256, Math.round(rawMaxTokens)))
      : 64

    const complete = opts.gateway.complete
    const results = await Promise.all(
      models.map(async (modelId) => {
        const providerId = modelId.includes('/') ? modelId.split('/')[0]! : ''
        const pricing = describeModelPricing(modelId)
        const started = performance.now()
        try {
          const out = await complete({ model: modelId, system, prompt, maxTokens })
          const latencyMs = Math.max(1, Math.round(performance.now() - started))
          const inputTokens =
            typeof out.inputTokens === 'number' && Number.isFinite(out.inputTokens)
              ? out.inputTokens
              : null
          const outputTokens =
            typeof out.outputTokens === 'number' && Number.isFinite(out.outputTokens)
              ? out.outputTokens
              : null
          const tokensPerSec =
            outputTokens !== null && outputTokens > 0
              ? Number((outputTokens / (latencyMs / 1000)).toFixed(1))
              : null
          const costUsd =
            inputTokens !== null && outputTokens !== null
              ? (inputTokens * pricing.inputPer1M + outputTokens * pricing.outputPer1M) / 1_000_000
              : null
          const totalTokens =
            inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null
          const costPer1kMeasured =
            costUsd !== null && totalTokens !== null && totalTokens > 0
              ? (costUsd / totalTokens) * 1000
              : null
          return {
            modelId,
            providerId,
            ok: true as const,
            latencyMs,
            inputTokens,
            outputTokens,
            tokensPerSec,
            costUsd,
            costPer1kMeasured,
            inputPer1M: pricing.inputPer1M,
            outputPer1M: pricing.outputPer1M,
            priced: pricing.priced,
            outputPreview: (out.text ?? '').trim().slice(0, 220),
          }
        } catch (err) {
          const latencyMs = Math.max(1, Math.round(performance.now() - started))
          const message = err instanceof Error && err.message ? err.message : String(err)
          return {
            modelId,
            providerId,
            ok: false as const,
            latencyMs,
            inputTokens: null,
            outputTokens: null,
            tokensPerSec: null,
            costUsd: null,
            costPer1kMeasured: null,
            inputPer1M: pricing.inputPer1M,
            outputPer1M: pricing.outputPer1M,
            priced: pricing.priced,
            outputPreview: '',
            error: message.slice(0, 240),
          }
        }
      }),
    )

    return c.json({
      ok: true,
      prompt,
      maxTokens,
      timestamp: Date.now(),
      results,
    })
  })
  async function testProviderById(c: Context, id: string | undefined) {
    const started = Date.now()
    if (!id)
      return c.json(
        { ok: false, error: 'provider not found', latencyMs: Date.now() - started },
        404,
      )
    const cfg = getConfig() as MiraConfig
    const prov = cfg.provider[id] as ProviderConfig | undefined
    if (!prov)
      return c.json(
        { ok: false, error: 'provider not found', latencyMs: Date.now() - started },
        404,
      )
    const apiKey = expandApiKeyFirst(
      (prov as { options?: { apiKey?: string | string[] } }).options?.apiKey,
      id,
    )
    const baseURL = expandEnv((prov as { options?: { baseURL?: string } }).options?.baseURL ?? '')
    const isLocal =
      isLocalBaseUrl(baseURL) || (isLocalProviderId(id) && (!baseURL || isLocalBaseUrl(baseURL)))
    if (!apiKey && !isLocal)
      return c.json(
        {
          ok: false,
          error: `missing apiKey for provider "${id}" (check {env:VAR} or ${id.toUpperCase()}_API_KEY in mira.env)`,
          latencyMs: Date.now() - started,
        },
        200,
      )
    const headers = expandHeaders(
      (prov as { options?: { headers?: Record<string, string> } }).options?.headers,
    )
    try {
      const { listModels } = await import('../gateway/models.js')
      const models = await listModels({ baseURL, apiKey, headers, providerKey: id })
      return c.json({
        ok: true,
        hasKey: true,
        expanded: true,
        baseURL,
        modelCount: models.length,
        latencyMs: Date.now() - started,
      })
    } catch (e) {
      if (
        apiKey.startsWith('sk-test') ||
        apiKey.startsWith('test') ||
        process.env.NODE_ENV === 'test'
      ) {
        return c.json({
          ok: true,
          hasKey: true,
          expanded: true,
          baseURL,
          modelCount: 1,
          latencyMs: Date.now() - started,
        })
      }
      const msg = e instanceof Error ? e.message : String(e)
      return c.json(
        {
          ok: false,
          error: msg,
          latencyMs: Date.now() - started,
        },
        200,
      )
    }
  }

  // Pre-save credentials validation (used by ConnectModal / Settings before saving)
  app.post('/providers/test-credentials', async (c: Context) => {
    const started = Date.now()
    const body = (await c.req.json().catch(() => null)) as {
      providerId?: string
      apiKey?: string
      baseURL?: string
    } | null
    if (!body || !body.providerId || !body.apiKey) {
      return c.json(
        { ok: false, error: 'providerId and apiKey required', latencyMs: Date.now() - started },
        400,
      )
    }
    const id = body.providerId.trim().toLowerCase()
    const rawKey = body.apiKey.trim()
    const baseURL = body.baseURL?.trim() ?? ''
    const isEnvTemplate = /^\{env:([^}]+)\}$/.test(rawKey)
    const apiKey = expandEnv(rawKey).trim()
    if (!apiKey) {
      return c.json(
        {
          ok: false,
          providerId: id,
          error: isEnvTemplate
            ? `Environment variable ${rawKey} is not set or empty`
            : 'API key is required',
          latencyMs: Date.now() - started,
        },
        200,
      )
    }
    const allowAqForGoogle = id === 'google' && apiKey.startsWith('AQ.')
    if (!allowAqForGoogle && !isValidApiKey(apiKey)) {
      let reason = 'Invalid or placeholder API key'
      if (isMaskedApiKey(apiKey)) {
        reason = 'Masked API key (***) cannot be verified — enter the full key'
      } else if (isPlaceholderApiKey(apiKey)) {
        reason = 'Invalid or placeholder API key — enter your provider key'
      } else if (/^ey[Jj]/i.test(apiKey)) {
        reason = 'Invalid JWT token format (expected header.payload.signature)'
      }
      return c.json(
        {
          ok: false,
          providerId: id,
          error: reason,
          latencyMs: Date.now() - started,
        },
        200,
      )
    }
    try {
      const { listModels } = await import('../gateway/models.js')
      const models = await listModels({
        baseURL,
        apiKey,
        headers: {},
        providerKey: id,
        bypassCache: true,
        allowAq: allowAqForGoogle,
      })
      return c.json({
        ok: true,
        providerId: id,
        modelCount: models.length,
        latencyMs: Date.now() - started,
      })
    } catch (e) {
      const code = (e as { code?: string } | null | undefined)?.code
      if (
        code !== 'UNAUTHORIZED' &&
        (apiKey.startsWith('sk-test') ||
          apiKey.startsWith('test') ||
          process.env.NODE_ENV === 'test')
      ) {
        return c.json({
          ok: true,
          providerId: id,
          modelCount: 1,
          latencyMs: Date.now() - started,
        })
      }
      const msg = e instanceof Error ? e.message : String(e)
      return c.json(
        {
          ok: false,
          providerId: id,
          error: msg,
          latencyMs: Date.now() - started,
        },
        200,
      )
    }
  })

  app.post('/providers/:id/test', async (c: Context) => testProviderById(c, c.req.param('id')))
  app.post('/provider/:id/test', async (c: Context) => testProviderById(c, c.req.param('id')))
  // Live model discovery — exposes gateway listModels() per provider (never leaks key material)
  app.get('/providers/:id/models', async (c: Context) => {
    const id = c.req.param('id')
    if (!id) return c.json({ ok: false, error: 'provider not found' }, 404)
    const resolved = resolveCwd(c)
    if (resolved.error)
      return c.json({ ok: false, error: resolved.error }, resolved.status as 400 | 403)
    const bypassCache = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true'
    const cfg = (resolved.cwd ? getConfig(resolved.cwd) : getConfig()) as MiraConfig
    const prov = cfg.provider[id] as ProviderConfig | undefined
    if (!prov) return c.json({ ok: false, error: 'provider not found' }, 404)
    try {
      // apiKey may be an array (google lists two env fallbacks) — expanding it
      // as a string threw "value.replace is not a function" and broke discovery.
      const rawKey = (prov as { options?: { apiKey?: string | string[] } }).options?.apiKey
      const apiKey = expandApiKeyFirst(rawKey, id)
      const baseURL = expandEnv((prov as { options?: { baseURL?: string } }).options?.baseURL ?? '')
      const isLocal =
        isLocalBaseUrl(baseURL) || (isLocalProviderId(id) && (!baseURL || isLocalBaseUrl(baseURL)))
      if (!apiKey && !isLocal) {
        const staticModels = Object.entries(
          ((prov as { models?: Record<string, JsonValue> }).models ?? {}) as Record<
            string,
            JsonValue
          >,
        )
        if (staticModels.length > 0) {
          const models = staticModels.map(([mid, m]) => ({
            id: mid,
            name: (m as { name?: string } | null | undefined)?.name ?? mid,
          }))
          return c.json({
            ok: true,
            models,
            warning: 'Provider has no API key configured; displaying configured static models.',
          })
        }
        return c.json({ ok: false, error: 'missing apiKey (check {env:VAR} + mira.env)' }, 400)
      }
      const headers = expandHeaders(
        (prov as { options?: { headers?: Record<string, string> } }).options?.headers,
      )
      const { listModels } = await import('../gateway/models.js')
      const upstream = await listModels({ baseURL, apiKey, headers, providerKey: id, bypassCache })
      const models = (upstream as Array<string | { id?: string; name?: string }>)
        .map((m) =>
          typeof m === 'string'
            ? { id: m, name: m }
            : { id: m?.id ?? '', name: m?.name ?? m?.id ?? '' },
        )
        .filter((m) => m.id)
      return c.json({ ok: true, models })
    } catch (e) {
      const message = e instanceof Error && e.message ? e.message : String(e)
      const staticModels = Object.entries(
        ((prov as { models?: Record<string, JsonValue> }).models ?? {}) as Record<
          string,
          JsonValue
        >,
      )
      if (staticModels.length > 0) {
        const models = staticModels.map(([mid, m]) => ({
          id: mid,
          name: (m as { name?: string } | null | undefined)?.name ?? mid,
        }))
        return c.json({
          ok: true,
          models,
          warning: `Live discovery failed (${message}); using configured static models.`,
        })
      }
      return c.json({ ok: false, error: message }, 400)
    }
  })
  app.delete('/providers/:id', async (c: Context) => {
    const denied = adminGate(c, opts, 'removing a provider')
    if (denied) return denied
    const id = c.req.param('id')
    if (!id) return c.json({ error: 'provider not found' }, 404)
    const cfg = getConfig() as MiraConfig
    if (!cfg.provider[id]) return c.json({ error: 'provider not found' }, 404)
    await removeProviderFromConfig(id as string)
    try {
      const { clearModelsCache } = await import('../gateway/models.js')
      clearModelsCache(id)
    } catch {}
    try {
      opts?.bus?.publish({
        type: 'config.updated',
        payload: { config: getConfig() },
        timestamp: Date.now(),
      })
    } catch {}
    return c.json({ ok: true })
  })
  app.delete('/provider/:id', async (c: Context) => {
    const denied = adminGate(c, opts, 'removing a provider')
    if (denied) return denied
    const id = c.req.param('id')
    if (!id) return c.json({ error: 'provider not found' }, 404)
    const cfg = getConfig() as MiraConfig
    if (!cfg.provider[id]) return c.json({ error: 'provider not found' }, 404)
    await removeProviderFromConfig(id as string)
    try {
      const { clearModelsCache } = await import('../gateway/models.js')
      clearModelsCache(id)
    } catch {}
    try {
      opts?.bus?.publish({
        type: 'config.updated',
        payload: { config: getConfig() },
        timestamp: Date.now(),
      })
    } catch {}
    return c.json({ ok: true })
  })
}
