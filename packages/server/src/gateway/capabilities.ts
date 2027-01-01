/**
 * Gateway — Capability-Slot Routing Contract (Phase 1)
 *
 * Decouples callers from specific model vendors/providers by mapping work to
 * abstract capability slots:
 *   - chat       — interactive conversation and tool orchestration
 *   - reasoning  — complex planning, architecture, and debugging
 *   - embed      — semantic vectors (returns unavailable + keyword fallback when offline)
 *   - compact    — transcript/context summarization and compaction
 *   - classify   — fast intent/risk/relevance classification
 *   - extract    — structured field/entity extraction
 *
 * Each slot resolves through a unified fallback chain (default:
 * `cloud -> local -> offline`, overridable via `MIRA_FALLBACK_ORDER`).
 *
 * Honesty & secret-safety rules:
 *   - Never exposes, logs, or returns API keys, tokens, or auth headers.
 *   - Never reports a remote cloud slot available without a valid API key.
 *   - Never pretends a chat model is an embedder when no embedding model exists.
 */

import type { MiraConfig } from '../types/index.js'
import { isValidApiKey, PROVIDER_ENV_FALLBACKS, readMiraEnv } from '../providers/auth.js'
import {
  discoverLocalProviders,
  isLocalBaseUrl,
  isLocalProviderId,
  type DiscoveredLocalProvider,
} from './models.js'
import {
  detectOfflineModels,
  resetOfflineModelCache,
  type OfflineInventory,
} from './offline-models.js'

export const CAPABILITY_SLOTS = [
  'chat',
  'reasoning',
  'embed',
  'compact',
  'classify',
  'extract',
  'vision',
] as const

export type CapabilitySlot = (typeof CAPABILITY_SLOTS)[number]

export const FALLBACK_TIERS = ['cloud', 'local', 'offline'] as const
export type FallbackTier = (typeof FALLBACK_TIERS)[number]

export const CAPABILITY_SLOT_POLICIES = ['auto', 'local-only', 'cloud-first'] as const
export type CapabilitySlotPolicy = (typeof CAPABILITY_SLOT_POLICIES)[number]

export const DEFAULT_FALLBACK_ORDER: readonly FallbackTier[] = ['cloud', 'local', 'offline']
export const OFFLINE_MODEL_ID = 'offline/mira-local'

const OPPORTUNISTIC_LOCAL_IDS = new Set(['colibri', 'instinct'])
const EMBED_MODEL_RE = /embed|bge|e5-|nomic|mxbai|snowflake|gte-|jina-embed/i
const VISION_MODEL_RE = /vision|\bvl\b|vl-|llava|moondream|qwen.*vl|minicpm-v|pixtral/i
const SMALL_MODEL_RE = /flash|mini|haiku|small|bolt|lite|instant|nano|\be4b\b|\b[1-8]b\b/i

const SLOT_ENV_KEYS: Record<CapabilitySlot, readonly string[]> = {
  chat: ['MIRA_CAP_CHAT_MODEL'],
  reasoning: ['MIRA_CAP_REASONING_MODEL'],
  embed: ['MIRA_CAP_EMBED_MODEL', 'MIRA_EMBEDDING_MODEL'],
  compact: ['MIRA_CAP_COMPACT_MODEL', 'MIRA_SMALL_MODEL'],
  classify: ['MIRA_CAP_CLASSIFY_MODEL'],
  extract: ['MIRA_CAP_EXTRACT_MODEL'],
  vision: ['MIRA_VISION_MODEL', 'MIRA_CAP_VISION_MODEL'],
}

const CLOUD_PROVIDER_PRIORITY = [
  'nvidia',
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'deepseek',
] as const

const CLOUD_DEFAULTS: Record<string, Partial<Record<CapabilitySlot, string>>> = {
  nvidia: {
    chat: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    reasoning: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
    embed: 'nvidia/nvidia/nv-embedqa-e5-v5',
    compact: 'nvidia/nvidia/nemotron-3.5-bolt-e4b',
    classify: 'nvidia/nvidia/nemotron-3.5-bolt-e4b',
    extract: 'nvidia/nvidia/nemotron-3.5-bolt-e4b',
    vision: 'nvidia/meta/llama-3.2-90b-vision-instruct',
  },
  anthropic: {
    chat: 'anthropic/claude-sonnet-4',
    reasoning: 'anthropic/claude-sonnet-4',
    compact: 'anthropic/claude-3-5-haiku-20241022',
    classify: 'anthropic/claude-3-5-haiku-20241022',
    extract: 'anthropic/claude-3-5-haiku-20241022',
    vision: 'anthropic/claude-sonnet-4',
  },
  openai: {
    chat: 'openai/gpt-4o-mini',
    reasoning: 'openai/gpt-4o',
    embed: 'openai/text-embedding-3-small',
    compact: 'openai/gpt-4o-mini',
    classify: 'openai/gpt-4o-mini',
    extract: 'openai/gpt-4o-mini',
    vision: 'openai/gpt-4o',
  },
  google: {
    chat: 'google/gemini-3.5-flash-lite',
    reasoning: 'google/gemini-2.5-pro',
    embed: 'google/text-embedding-004',
    compact: 'google/gemini-3.5-flash-lite',
    classify: 'google/gemini-3.5-flash-lite',
    extract: 'google/gemini-3.5-flash-lite',
    vision: 'google/gemini-3.5-flash-lite',
  },
  openrouter: {
    chat: 'openrouter/anthropic/claude-sonnet-4',
    reasoning: 'openrouter/anthropic/claude-sonnet-4',
    embed: 'openrouter/openai/text-embedding-3-small',
    compact: 'openrouter/google/gemini-2.5-flash-lite',
    classify: 'openrouter/google/gemini-2.5-flash-lite',
    extract: 'openrouter/google/gemini-2.5-flash-lite',
    vision: 'openrouter/openai/gpt-4o',
  },
  deepseek: {
    chat: 'deepseek/deepseek-chat',
    reasoning: 'deepseek/deepseek-reasoner',
    compact: 'deepseek/deepseek-chat',
    classify: 'deepseek/deepseek-chat',
    extract: 'deepseek/deepseek-chat',
  },
}

export type CapabilityMode = 'llm' | 'rule-based' | 'extractive' | 'keyword-fallback'

export interface CapabilityHealthEntry {
  status?: string
  state?: string
}

export interface CapabilityCandidate {
  tier: FallbackTier
  provider: string
  model: string | null
  available: boolean
  mode: CapabilityMode
  reason?: string
}

export interface ResolvedCapability {
  slot: CapabilitySlot
  tier: FallbackTier
  provider: string
  model: string | null
  available: boolean
  mode: CapabilityMode
  isRuleBasedFallback: boolean
  source: 'env' | 'config' | 'cloud' | 'local' | 'offline'
  policy: CapabilitySlotPolicy
  savedModel: string | null
  note?: string
  fallbackOrder: FallbackTier[]
  candidates: CapabilityCandidate[]
}

export interface CapabilitiesSnapshot {
  ok: true
  fallbackOrder: FallbackTier[]
  localRuntimes: Array<{
    id: string
    name: string
    baseURL: string
    reachable: boolean
    modelCount: number
  }>
  offlineModels: OfflineInventory
  slots: Record<CapabilitySlot, ResolvedCapability>
  timestamp: number
}

export interface CapabilityDeps {
  config: MiraConfig
  env?: Record<string, string | undefined>
  /** Pre-discovered local runtimes (used by tests to avoid loopback network calls). */
  localProviders?: DiscoveredLocalProvider[]
  /** Pre-scanned offline model inventory (used by tests to avoid filesystem scans). */
  offlineInventory?: OfflineInventory
  /** Live provider health / circuit breaker state from SubgatewayRegistry. */
  providersHealth?: Record<string, CapabilityHealthEntry>
  /** Timeout for loopback local discovery when `localProviders` is omitted. */
  localTimeoutMs?: number
}

/** Parse `MIRA_FALLBACK_ORDER` (comma-separated tiers), defaulting to `cloud -> local -> offline`. */
export function parseFallbackOrder(raw?: string | null): FallbackTier[] {
  const value = (raw ?? '').trim()
  if (!value) return [...DEFAULT_FALLBACK_ORDER]
  const seen = new Set<FallbackTier>()
  const out: FallbackTier[] = []
  for (const part of value.split(',')) {
    const tier = part.trim().toLowerCase() as FallbackTier
    if ((FALLBACK_TIERS as readonly string[]).includes(tier) && !seen.has(tier)) {
      seen.add(tier)
      out.push(tier)
    }
  }
  return out.length > 0 ? out : [...DEFAULT_FALLBACK_ORDER]
}

function providerIdFromModel(modelId: string): string {
  const idx = modelId.indexOf('/')
  return (idx > 0 ? modelId.slice(0, idx) : '').trim().toLowerCase()
}

function expandTemplateInEnv(
  value: string,
  env: Record<string, string | undefined>,
  allowMiraEnv: boolean,
): string {
  if (!value) return value
  return value.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
    if (env[name]) return env[name]!
    if (allowMiraEnv) {
      const envs = readMiraEnv()
      return envs[name] ?? ''
    }
    return ''
  })
}

function resolveRawApiKey(
  rawKey: unknown,
  providerId: string | undefined,
  env: Record<string, string | undefined>,
  allowMiraEnv: boolean,
): string {
  if (Array.isArray(rawKey)) {
    for (const item of rawKey) {
      if (typeof item === 'string') {
        const expanded = expandTemplateInEnv(item, env, allowMiraEnv)
        if (isValidApiKey(expanded)) return expanded
      }
    }
  } else if (typeof rawKey === 'string') {
    const expanded = expandTemplateInEnv(rawKey, env, allowMiraEnv)
    if (isValidApiKey(expanded)) return expanded
  }
  if (providerId) {
    const key = providerId.toLowerCase()
    const envVars = PROVIDER_ENV_FALLBACKS[key] ?? [`${key.toUpperCase()}_API_KEY`]
    for (const envVar of envVars) {
      const direct = env[envVar]
      if (direct && isValidApiKey(direct)) return direct
      if (allowMiraEnv) {
        const fileVal = readMiraEnv()[envVar]
        if (fileVal && isValidApiKey(fileVal)) return fileVal
      }
    }
  }
  return ''
}

function isKeyedProvider(
  config: MiraConfig,
  providerId: string,
  env: Record<string, string | undefined>,
  allowMiraEnv: boolean,
): boolean {
  const key = providerId.toLowerCase()
  const entry = Object.entries(config.provider ?? {}).find(([k]) => k.toLowerCase() === key)?.[1]
  if (!entry) return false
  return isValidApiKey(resolveRawApiKey(entry.options?.apiKey, key, env, allowMiraEnv))
}

function isConfiguredLocalProvider(config: MiraConfig, providerId: string): boolean {
  const key = providerId.toLowerCase()
  if (isLocalProviderId(key) || OPPORTUNISTIC_LOCAL_IDS.has(key)) return true
  const entry = Object.entries(config.provider ?? {}).find(([k]) => k.toLowerCase() === key)?.[1]
  return Boolean(entry?.options?.baseURL && isLocalBaseUrl(entry.options.baseURL))
}

/** Classify a model id into `offline`, `local`, or `cloud`. */
export function tierForModelId(modelId: string, config?: MiraConfig): FallbackTier {
  const id = modelId.trim()
  const provider = providerIdFromModel(id)
  if (provider === 'offline' || id.toLowerCase() === OFFLINE_MODEL_ID) return 'offline'
  if (isLocalProviderId(provider) || OPPORTUNISTIC_LOCAL_IDS.has(provider)) return 'local'
  if (config) {
    const entry = Object.entries(config.provider ?? {}).find(
      ([k]) => k.toLowerCase() === provider,
    )?.[1]
    if (entry?.options?.baseURL && isLocalBaseUrl(entry.options.baseURL)) return 'local'
  }
  return 'cloud'
}

function envOverrideForSlot(
  slot: CapabilitySlot,
  env: Record<string, string | undefined>,
): string | null {
  for (const key of SLOT_ENV_KEYS[slot]) {
    const val = (env[key] ?? '').trim()
    if (val) return val
  }
  return null
}

function isCircuitOpenInHealth(
  providerId: string,
  providersHealth?: Record<string, CapabilityHealthEntry>,
  isLocal = false,
): boolean {
  if (!providersHealth) return false
  const key = providerId.toLowerCase()
  const entry =
    providersHealth[providerId] ??
    providersHealth[key] ??
    Object.entries(providersHealth).find(([k]) => k.toLowerCase() === key)?.[1]
  if (!entry) return false
  if (entry.state === 'OPEN') return true
  if (!isLocal && entry.status === 'down') return true
  return false
}

function findCloudCandidate(
  slot: CapabilitySlot,
  config: MiraConfig,
  env: Record<string, string | undefined>,
  allowMiraEnv: boolean,
  providersHealth?: Record<string, CapabilityHealthEntry>,
): CapabilityCandidate | null {
  const configuredKeys = new Set<string>()
  for (const [rawKey, entry] of Object.entries(config.provider ?? {})) {
    const key = rawKey.toLowerCase()
    if (isConfiguredLocalProvider(config, key)) continue
    if (isValidApiKey(resolveRawApiKey(entry.options?.apiKey, key, env, allowMiraEnv))) {
      configuredKeys.add(key)
    }
  }

  for (const p of CLOUD_PROVIDER_PRIORITY) {
    if (!configuredKeys.has(p)) continue
    if (isCircuitOpenInHealth(p, providersHealth, false)) continue
    const model = CLOUD_DEFAULTS[p]?.[slot]
    if (model) {
      return { tier: 'cloud', provider: p, model, available: true, mode: 'llm' }
    }
  }

  // Fallback to any other keyed cloud provider that lists a model.
  for (const [rawKey, entry] of Object.entries(config.provider ?? {})) {
    const key = rawKey.toLowerCase()
    if (!configuredKeys.has(key)) continue
    if (isCircuitOpenInHealth(key, providersHealth, false)) continue
    const modelIds = Object.keys(entry.models ?? {})
    if (modelIds.length === 0) continue
    if (slot === 'embed') {
      const embedModel = modelIds.find((m) => EMBED_MODEL_RE.test(m))
      if (!embedModel) continue
      const fullId = embedModel.startsWith(`${key}/`) ? embedModel : `${key}/${embedModel}`
      return { tier: 'cloud', provider: key, model: fullId, available: true, mode: 'llm' }
    }
    if (slot === 'vision') {
      const visionModel = modelIds.find((m) => VISION_MODEL_RE.test(m))
      if (!visionModel) continue
      const fullId = visionModel.startsWith(`${key}/`) ? visionModel : `${key}/${visionModel}`
      return { tier: 'cloud', provider: key, model: fullId, available: true, mode: 'llm' }
    }
    const chosen =
      slot === 'compact' || slot === 'classify' || slot === 'extract'
        ? (modelIds.find((m) => SMALL_MODEL_RE.test(m)) ?? modelIds[0])
        : modelIds[0]
    const fullId = chosen.startsWith(`${key}/`) ? chosen : `${key}/${chosen}`
    return { tier: 'cloud', provider: key, model: fullId, available: true, mode: 'llm' }
  }

  // Finally check configured top-level model / smallModel on a keyed custom cloud provider.
  if (slot !== 'embed' && slot !== 'vision') {
    const configuredModel =
      slot === 'compact' || slot === 'classify' || slot === 'extract'
        ? (config.smallModel ?? config.model)
        : config.model
    if (configuredModel && configuredModel !== 'auto') {
      const p = providerIdFromModel(configuredModel)
      if (p && configuredKeys.has(p) && !isCircuitOpenInHealth(p, providersHealth, false)) {
        return { tier: 'cloud', provider: p, model: configuredModel, available: true, mode: 'llm' }
      }
    }
  }

  return null
}

function findLocalCandidate(
  slot: CapabilitySlot,
  localProviders: DiscoveredLocalProvider[],
  providersHealth?: Record<string, CapabilityHealthEntry>,
): CapabilityCandidate | null {
  const reachable = localProviders.filter(
    (p) => p.reachable && p.models.length > 0 && !isCircuitOpenInHealth(p.id, providersHealth, true),
  )
  for (const rt of reachable) {
    if (slot === 'embed') {
      const embedModel = rt.models.find((m) => EMBED_MODEL_RE.test(m.id) || EMBED_MODEL_RE.test(m.name))
      if (embedModel) {
        return {
          tier: 'local',
          provider: rt.id,
          model: embedModel.id,
          available: true,
          mode: 'llm',
        }
      }
      continue
    }
    if (slot === 'vision') {
      const visionModel = rt.models.find(
        (m) => VISION_MODEL_RE.test(m.id) || VISION_MODEL_RE.test(m.name),
      )
      if (visionModel) {
        return {
          tier: 'local',
          provider: rt.id,
          model: visionModel.id,
          available: true,
          mode: 'llm',
        }
      }
      continue
    }
    const nonEmbed = rt.models.filter((m) => !EMBED_MODEL_RE.test(m.id))
    const pool = nonEmbed.length > 0 ? nonEmbed : rt.models
    const picked =
      slot === 'compact' || slot === 'classify' || slot === 'extract'
        ? (pool.find((m) => SMALL_MODEL_RE.test(m.id) || SMALL_MODEL_RE.test(m.name)) ?? pool[0])
        : pool[0]
    if (picked) {
      return {
        tier: 'local',
        provider: rt.id,
        model: picked.id,
        available: true,
        mode: 'llm',
      }
    }
  }
  return null
}

function offlineCandidate(slot: CapabilitySlot): CapabilityCandidate {
  if (slot === 'embed') {
    return {
      tier: 'offline',
      provider: 'offline',
      model: null,
      available: false,
      mode: 'keyword-fallback',
      reason: 'keyword-fallback',
    }
  }
  if (slot === 'vision') {
    return {
      tier: 'offline',
      provider: 'offline',
      model: null,
      available: false,
      mode: 'rule-based',
      reason: 'no-offline-vision-model',
    }
  }
  if (slot === 'compact') {
    return {
      tier: 'offline',
      provider: 'offline',
      model: OFFLINE_MODEL_ID,
      available: true,
      mode: 'extractive',
      reason: 'extractive-fallback',
    }
  }
  return {
    tier: 'offline',
    provider: 'offline',
    model: OFFLINE_MODEL_ID,
    available: true,
    mode: 'rule-based',
    reason: slot === 'reasoning' ? 'limited-rule-based' : 'rule-based-fallback',
  }
}

let cachedLocalProviders: { value: DiscoveredLocalProvider[]; expiresAt: number } | null = null
const LOCAL_CACHE_TTL_MS = 5_000

async function probeCustomLoopbackProvider(
  providerId: string,
  name: string,
  baseURL: string,
  timeoutMs: number,
): Promise<DiscoveredLocalProvider> {
  const cleanBase = baseURL.replace(/\/$/, '')
  try {
    const res = await fetch(`${cleanBase}/models`, { signal: AbortSignal.timeout(timeoutMs) })
    if (res.ok) {
      const data = (await res.json()) as {
        data?: Array<{ id?: string; name?: string; context_length?: number; contextLength?: number }>
      }
      const models = (data.data ?? [])
        .map((m) => {
          const raw = (m.id ?? '').trim()
          if (!raw) return null
          const id = raw.startsWith(`${providerId}/`) ? raw : `${providerId}/${raw}`
          return {
            id,
            name: m.name ?? raw,
            context: (m.context_length ?? m.contextLength ?? 32_768) as number,
          }
        })
        .filter((m): m is { id: string; name: string; context: number } => Boolean(m))
      return {
        id: providerId,
        name,
        baseURL,
        status: 'local',
        reachable: true,
        models,
      }
    }
  } catch {
    // loopback endpoint not reachable
  }
  return {
    id: providerId,
    name,
    baseURL,
    status: 'local',
    reachable: false,
    models: [],
  }
}

async function getLocalProviders(deps: CapabilityDeps): Promise<DiscoveredLocalProvider[]> {
  if (deps.localProviders !== undefined) return deps.localProviders
  const now = Date.now()
  let value: DiscoveredLocalProvider[]
  if (cachedLocalProviders && now < cachedLocalProviders.expiresAt) {
    value = [...cachedLocalProviders.value]
  } else {
    value = await discoverLocalProviders({ timeoutMs: deps.localTimeoutMs ?? 400 })
    cachedLocalProviders = { value, expiresAt: now + LOCAL_CACHE_TTL_MS }
  }
  // If any saved routing slot targets an explicit loopback provider (such as colibri)
  // that discoverLocalProviders() does not cover by default, probe it directly.
  const slots = deps.config?.routing?.slots ?? {}
  const customTimeout = Math.max(200, Math.min(deps.localTimeoutMs ?? 400, 2000))
  for (const rawSlotModel of Object.values(slots)) {
    const modelId = (rawSlotModel ?? '').trim()
    if (!modelId) continue
    const pid = providerIdFromModel(modelId)
    if (!pid || value.some((p) => p.id.toLowerCase() === pid)) continue
    const provEntry = Object.entries(deps.config?.provider ?? {}).find(
      ([k]) => k.toLowerCase() === pid,
    )?.[1]
    const base = (provEntry?.options?.baseURL ?? '').trim()
    if (!base || !isLocalBaseUrl(base) || base.includes(':11434')) continue
    value.push(await probeCustomLoopbackProvider(pid, provEntry?.name ?? pid, base, customTimeout))
  }
  return value
}

/** Resolve one capability slot against the configured fallback order. */
export async function resolveCapability(
  slot: CapabilitySlot,
  deps: CapabilityDeps,
): Promise<ResolvedCapability> {
  const allowMiraEnv = deps.env === undefined
  const env = deps.env ?? process.env
  const fallbackOrder = parseFallbackOrder(env.MIRA_FALLBACK_ORDER)
  const localProviders = await getLocalProviders(deps)
  return resolveCapabilitySync(
    slot,
    deps.config,
    localProviders,
    env,
    allowMiraEnv,
    fallbackOrder,
    deps.providersHealth,
  )
}

function normalizeSlotPolicy(raw: unknown): CapabilitySlotPolicy {
  return raw === 'local-only' || raw === 'cloud-first' || raw === 'auto' ? raw : 'auto'
}

function effectiveOrderForPolicy(
  policy: CapabilitySlotPolicy,
  baseOrder: FallbackTier[],
): FallbackTier[] {
  if (policy === 'local-only') return ['local', 'offline']
  if (policy === 'cloud-first') return ['cloud', 'local', 'offline']
  return baseOrder
}

function localModelMatches(
  models: Array<{ id: string; name: string }>,
  savedModelId: string,
  providerId: string,
): boolean {
  const wantFull = savedModelId.trim().toLowerCase()
  const wantBare = wantFull.startsWith(`${providerId}/`) ? wantFull.slice(providerId.length + 1) : wantFull
  const wantBase = wantBare.replace(/\\/g, '/').split('/').pop() ?? wantBare
  const wantWithLatest = wantBare.includes(':') ? wantBare : `${wantBare}:latest`
  for (const m of models) {
    const id = m.id.trim().toLowerCase()
    const bare = id.startsWith(`${providerId}/`) ? id.slice(providerId.length + 1) : id
    const base = bare.replace(/\\/g, '/').split('/').pop() ?? bare
    if (
      id === wantFull ||
      bare === wantBare ||
      base === wantBase ||
      bare === wantWithLatest ||
      `${bare}:latest` === wantBare
    ) {
      return true
    }
  }
  return false
}

function resolveCapabilitySync(
  slot: CapabilitySlot,
  config: MiraConfig,
  localProviders: DiscoveredLocalProvider[],
  env: Record<string, string | undefined>,
  allowMiraEnv: boolean,
  fallbackOrder: FallbackTier[],
  providersHealth?: Record<string, CapabilityHealthEntry>,
): ResolvedCapability {
  const policy = normalizeSlotPolicy(config.routing?.slotPolicy?.[slot])
  const effectiveOrder = effectiveOrderForPolicy(policy, fallbackOrder)
  const savedSlotRaw = (config.routing?.slots?.[slot] ?? '').trim()
  const savedModel = savedSlotRaw || null
  const candidates: CapabilityCandidate[] = []

  // Build ordered tier candidates first so callers can inspect the full chain.
  for (const tier of effectiveOrder) {
    if (tier === 'cloud') {
      const c = findCloudCandidate(slot, config, env, allowMiraEnv, providersHealth)
      candidates.push(
        c ?? {
          tier: 'cloud',
          provider: 'none',
          model: null,
          available: false,
          mode: 'llm',
          reason: 'no-configured-key',
        },
      )
    } else if (tier === 'local') {
      const l = findLocalCandidate(slot, localProviders, providersHealth)
      candidates.push(
        l ?? {
          tier: 'local',
          provider: 'none',
          model: null,
          available: false,
          mode: 'llm',
          reason:
            slot === 'embed'
              ? 'no-local-embedding-model'
              : slot === 'vision'
                ? 'no-local-vision-model'
                : 'no-reachable-local-runtime',
        },
      )
    } else {
      candidates.push(offlineCandidate(slot))
    }
  }

  // 1. Explicit env override takes highest precedence when configured.
  const override = envOverrideForSlot(slot, env)
  if (override) {
    const tier = tierForModelId(override, config)
    const provider = providerIdFromModel(override) || (tier === 'offline' ? 'offline' : 'unknown')
    const available =
      tier === 'offline'
        ? true
        : tier === 'local'
          ? !isCircuitOpenInHealth(provider, providersHealth, true)
          : isKeyedProvider(config, provider, env, allowMiraEnv) &&
            !isCircuitOpenInHealth(provider, providersHealth, false)
    const mode: CapabilityMode =
      tier === 'offline'
        ? slot === 'embed'
          ? 'keyword-fallback'
          : slot === 'compact'
            ? 'extractive'
            : 'rule-based'
        : 'llm'
    const overrideCandidate: CapabilityCandidate = {
      tier,
      provider,
      model: override,
      available,
      mode,
      ...(available ? {} : { reason: 'missing-api-key' }),
    }
    return {
      slot,
      tier,
      provider,
      model: available ? override : null,
      available,
      mode,
      isRuleBasedFallback: tier === 'offline',
      source: 'env',
      policy,
      savedModel,
      ...(!available ? { note: 'explicit-override-missing-key' } : {}),
      fallbackOrder: effectiveOrder,
      candidates: [overrideCandidate, ...candidates],
    }
  }

  // 2. Persisted slot assignment in routing.slots[slot]
  let savedFallbackNote: string | undefined
  if (savedModel) {
    const tier = tierForModelId(savedModel, config)
    const provider = providerIdFromModel(savedModel) || (tier === 'offline' ? 'offline' : 'unknown')
    if (policy === 'local-only' && tier === 'cloud') {
      candidates.unshift({
        tier: 'cloud',
        provider,
        model: savedModel,
        available: false,
        mode: 'llm',
        reason: 'blocked-by-local-only-policy',
      })
      savedFallbackNote = 'saved-model-blocked-by-local-only'
    } else if (tier === 'offline') {
      const offline = offlineCandidate(slot)
      return {
        slot,
        tier: 'offline',
        provider: 'offline',
        model: offline.model,
        available: offline.available,
        mode: offline.mode,
        isRuleBasedFallback: true,
        source: 'config',
        policy,
        savedModel,
        ...(offline.reason ? { note: offline.reason } : {}),
        fallbackOrder: effectiveOrder,
        candidates: [offline, ...candidates],
      }
    } else if (tier === 'cloud') {
      const keyed = isKeyedProvider(config, provider, env, allowMiraEnv)
      const open = isCircuitOpenInHealth(provider, providersHealth, false)
      const available = keyed && !open
      const reason = !keyed ? 'saved-config-missing-key' : open ? 'saved-config-circuit-open' : undefined
      const savedCandidate: CapabilityCandidate = {
        tier: 'cloud',
        provider,
        model: savedModel,
        available,
        mode: 'llm',
        ...(reason ? { reason } : {}),
      }
      if (available) {
        return {
          slot,
          tier: 'cloud',
          provider,
          model: savedModel,
          available: true,
          mode: 'llm',
          isRuleBasedFallback: false,
          source: 'config',
          policy,
          savedModel,
          fallbackOrder: effectiveOrder,
          candidates: [savedCandidate, ...candidates],
        }
      }
      candidates.unshift(savedCandidate)
      savedFallbackNote = reason
    } else {
      // tier === 'local'
      const open = isCircuitOpenInHealth(provider, providersHealth, true)
      const rt = localProviders.find((p) => p.id.toLowerCase() === provider)
      const embedSlotRt =
        slot === 'embed' && provider === 'llama-server'
          ? localProviders.find((p) => p.id.toLowerCase() === 'llama-embed')
          : undefined
      const instinctBase = (
        Object.entries(config.provider ?? {}).find(([k]) => k.toLowerCase() === provider)?.[1]
          ?.options?.baseURL ?? ''
      ).toLowerCase()
      const candidateRts: DiscoveredLocalProvider[] = []
      if (embedSlotRt) candidateRts.push(embedSlotRt)
      if (rt) candidateRts.push(rt)
      if (candidateRts.length === 0 && provider === 'instinct' && instinctBase.includes(':11434')) {
        const ollamaRt = localProviders.find((p) => p.id.toLowerCase() === 'ollama')
        if (ollamaRt) candidateRts.push(ollamaRt)
      }
      let available = false
      let reason: string | undefined
      if (open) {
        reason = 'saved-config-circuit-open'
      } else if (candidateRts.length > 0) {
        const reachableRts = candidateRts.filter((candidate) => candidate.reachable)
        if (reachableRts.length === 0) {
          reason = 'local-runtime-unreachable'
        } else {
          const matchedRt = reachableRts.find((candidate) => {
            const matchProvider = candidate.id.toLowerCase()
            const matchModel =
              matchProvider === provider
                ? savedModel
                : savedModel.toLowerCase().startsWith(`${provider}/`)
                  ? savedModel.slice(provider.length + 1)
                  : savedModel
            return localModelMatches(candidate.models, matchModel, matchProvider)
          })
          if (matchedRt) {
            available = true
          } else {
            reason = 'saved-model-not-installed'
          }
        }
      } else {
        reason = 'local-runtime-unreachable'
      }

      const savedCandidate: CapabilityCandidate = {
        tier: 'local',
        provider,
        model: savedModel,
        available,
        mode: 'llm',
        ...(reason ? { reason } : {}),
      }
      if (available) {
        return {
          slot,
          tier: 'local',
          provider,
          model: savedModel,
          available: true,
          mode: 'llm',
          isRuleBasedFallback: false,
          source: 'config',
          policy,
          savedModel,
          fallbackOrder: effectiveOrder,
          candidates: [savedCandidate, ...candidates],
        }
      }
      candidates.unshift(savedCandidate)
      savedFallbackNote = reason
    }
  }

  // Otherwise pick the first available candidate in `effectiveOrder`.
  const winner = candidates.find((c) => c.available) ?? candidates[candidates.length - 1]
  return {
    slot,
    tier: winner.tier,
    provider: winner.provider,
    model: winner.model,
    available: winner.available,
    mode: winner.mode,
    isRuleBasedFallback: winner.tier === 'offline',
    source: winner.tier,
    policy,
    savedModel,
    ...(savedFallbackNote
      ? { note: `${savedFallbackNote}:${winner.reason ?? winner.tier}` }
      : winner.reason
        ? { note: winner.reason }
        : {}),
    fallbackOrder: effectiveOrder,
    candidates,
  }
}

/** Return a secret-free snapshot of all capability slots and local runtime reachability. */
export async function describeCapabilities(deps: CapabilityDeps): Promise<CapabilitiesSnapshot> {
  const allowMiraEnv = deps.env === undefined
  const env = deps.env ?? process.env
  const fallbackOrder = parseFallbackOrder(env.MIRA_FALLBACK_ORDER)
  const localProviders = await getLocalProviders(deps)
  const offlineModels =
    deps.offlineInventory ??
    detectOfflineModels({ env, extraDirs: deps.config?.routing?.modelDirs })
  const slots = Object.fromEntries(
    CAPABILITY_SLOTS.map((slot) => [
      slot,
      resolveCapabilitySync(
        slot,
        deps.config,
        localProviders,
        env,
        allowMiraEnv,
        fallbackOrder,
        deps.providersHealth,
      ),
    ]),
  ) as Record<CapabilitySlot, ResolvedCapability>

  return {
    ok: true,
    fallbackOrder,
    localRuntimes: localProviders.map((rt) => ({
      id: rt.id,
      name: rt.name,
      baseURL: rt.baseURL,
      reachable: rt.reachable,
      modelCount: rt.models.length,
    })),
    offlineModels,
    slots,
    timestamp: Date.now(),
  }
}

/** Reset the cached local runtime probe result (tests / manual refresh). */
export function resetCapabilitiesCache(): void {
  cachedLocalProviders = null
  resetOfflineModelCache()
}
