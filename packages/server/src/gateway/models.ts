/**
 * Gateway — Model listing with cache
 *
 * OpenRouter + provider-native, TTL 5min.
 */

import { ProviderError } from './errors.js'
import { isValidApiKey } from '../providers/auth.js'
import { getModelContextWindow } from './local-context.js'

export interface ModelInfo {
  id: string
  name: string
  context: number
}

export interface DiscoveredLocalProvider {
  id: string
  name: string
  baseURL: string
  status: 'local'
  reachable: boolean
  models: ModelInfo[]
}

const LOCAL_PROVIDER_IDS = new Set([
  'ollama',
  'lmstudio',
  'local',
  'omlx',
  'vllm',
  'llama-server',
  'llama-embed',
  'mlx-lm',
])
const OPPORTUNISTIC_LOCAL_IDS = new Set(['colibri', 'instinct'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isLocalProviderId(providerKey: string): boolean {
  return LOCAL_PROVIDER_IDS.has(providerKey.trim().toLowerCase())
}

/** True only when baseURL is an explicit HTTP(S) loopback URL (prevents SSRF to non-loopback hosts). */
export function isLocalBaseUrl(baseURL?: string | null): boolean {
  const raw = (baseURL ?? '').trim()
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * True ONLY when both the provider identity is a known local runtime (or explicitly
 * configured with a local kind) AND its resolved target URL points to loopback.
 * Cloud providers (e.g. openrouter) remain strictly blocked from loopback URLs.
 */
export function isTrustedLocalProviderEndpoint(
  providerKey: string,
  baseURL?: string | null,
  kind?: string,
): boolean {
  const key = providerKey.trim().toLowerCase()
  const k = (kind ?? '').trim().toLowerCase()
  const isLocalKind =
    isLocalProviderId(key) ||
    OPPORTUNISTIC_LOCAL_IDS.has(key) ||
    (k.length > 0 && (isLocalProviderId(k) || OPPORTUNISTIC_LOCAL_IDS.has(k)))
  return isLocalKind && isLocalBaseUrl(baseURL)
}

interface CacheEntry {
  models: ModelInfo[]
  expiresAt: number
}

const TTL_MS = 5 * 60 * 1000
const cache = new Map<string, CacheEntry>()

const NON_CHAT_MODEL_RE =
  /starcoder|embed|retriever|rerank|nvclip|nemoguard|safety[-_]?guard|content[-_]?safety|video[-_]?detector|ising-calibration|cosmos-reason2|whisper|\btts\b|-tts$|transcribe|robotics|computer-use|-image$|nano-banana|lyria|antigravity|deep-research|sdxl|flux|bria|gemma-3-(?:4b|12b)-it/i

const NVIDIA_PREFERRED_ORDER = [
  'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/deepseek-ai/deepseek-v4.1-flash',
  'nvidia/mistralai/mistral-large-4-1t-a52b',
  'nvidia/meta/muse-glimmer-30b',
]

const GOOGLE_PREFERRED_ORDER = [
  'google/gemini-2.5-flash',
  'google/gemini-2.5-pro',
  'google/gemini-2.0-flash',
  'google/gemini-flash-latest',
  'google/gemini-pro-latest',
  'google/gemini-2.5-flash-lite',
]

function sortByPreference(models: ModelInfo[], preferred: string[]): ModelInfo[] {
  const rank = new Map(preferred.map((id, i) => [id.toLowerCase(), i]))
  return [...models].sort((a, b) => {
    const ai = rank.get(a.id.toLowerCase())
    const bi = rank.get(b.id.toLowerCase())
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1
    return 0
  })
}

export function clearModelsCache(providerKey?: string) {
  if (!providerKey) {
    cache.clear()
    return
  }
  const prefix = `${providerKey}:`
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) cache.delete(k)
  }
}

export async function listModels(opts: {
  baseURL: string
  apiKey: string
  headers: Record<string, string>
  providerKey: string
  modelID?: string
  bypassCache?: boolean
  allowAq?: boolean
}): Promise<ModelInfo[]> {
  const cacheKey = `${opts.providerKey}:${opts.baseURL}`
  const cached = cache.get(cacheKey)
  if (!opts.bypassCache && cached && Date.now() < cached.expiresAt) return cached.models

  const key = opts.providerKey.toLowerCase()
  const defaultBaseByProvider: Record<string, string> = {
    google: 'https://generativelanguage.googleapis.com/v1beta',
    anthropic: 'https://api.anthropic.com',
    openrouter: 'https://openrouter.ai/api/v1',
    deepseek: 'https://api.deepseek.com',
    nvidia: 'https://integrate.api.nvidia.com/v1',
    openai: 'https://api.openai.com/v1',
    ollama: 'http://127.0.0.1:11434/v1',
    lmstudio: 'http://127.0.0.1:1234/v1',
    vllm: 'http://127.0.0.1:8000/v1',
    omlx: 'http://127.0.0.1:1234/v1',
    local: 'http://127.0.0.1:11434/v1',
    'llama-server': 'http://127.0.0.1:11450/v1',
    'llama-embed': 'http://127.0.0.1:11451/v1',
    'mlx-lm': 'http://127.0.0.1:11450/v1',
  }
  const base = (opts.baseURL || defaultBaseByProvider[key] || 'https://api.openai.com/v1').replace(/\/$/, '')
  const isLocal =
    isLocalBaseUrl(base) || (isLocalProviderId(key) && (!opts.baseURL || isLocalBaseUrl(opts.baseURL)))

  const aqBypass = Boolean(opts.allowAq && opts.apiKey.trim().startsWith('AQ.'))
  if (!isLocal && !aqBypass && !isValidApiKey(opts.apiKey)) {
    throw new ProviderError({
      message: `No valid API key configured for provider "${opts.providerKey}"`,
      code: 'NO_API_KEY',
      provider: opts.providerKey,
    })
  }

  // 1. Anthropic: test or return known models if 200/models
  if (key === 'anthropic' || base.includes('anthropic.com')) {
    try {
      const res = await fetch(`${base}/v1/models`, {
        headers: {
          'x-api-key': opts.apiKey,
          'anthropic-version': '2023-06-01',
          ...opts.headers,
        },
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) {
        const data = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> }
        const models = (data.data ?? []).map((m) => ({
          id: m.id?.startsWith(`${opts.providerKey}/`) ? m.id : `anthropic/${m.id}`,
          name: m.display_name ?? m.id ?? '',
          context: 200_000,
        }))
        if (models.length) {
          cache.set(cacheKey, { models, expiresAt: Date.now() + TTL_MS })
          return models
        }
      } else if (res.status === 401 || res.status === 403) {
        throw new ProviderError({
          message: `Invalid API key for Anthropic (HTTP ${res.status})`,
          code: 'UNAUTHORIZED',
          provider: opts.providerKey,
        })
      }
    } catch (e) {
      if (e instanceof ProviderError) throw e
    }
    // Static fallback for Anthropic if models endpoint fails
    const staticModels = [
      { id: 'anthropic/claude-sonnet-4-20250514', name: 'Claude Sonnet 4', context: 200_000 },
      { id: 'anthropic/claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', context: 200_000 },
      { id: 'anthropic/claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', context: 200_000 },
    ]
    cache.set(cacheKey, { models: staticModels, expiresAt: Date.now() + TTL_MS })
    return staticModels
  }

  // 2. Google Gemini: test or return models via v1beta/models?key=
  if (key === 'google' || base.includes('googleapis.com')) {
    try {
      const modelsBase = base.replace(/\/openai$/i, '')
      const url = `${modelsBase.includes('v1beta') ? modelsBase : `${modelsBase}/v1beta`}/models?key=${opts.apiKey}`
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
      if (res.ok) {
        const data = (await res.json()) as {
          models?: Array<{
            name?: string
            displayName?: string
            inputTokenLimit?: number
            supportedGenerationMethods?: string[]
          }>
        }
        const rawModels = (data.models ?? [])
          .filter((m) => {
            if (!m.name?.includes('gemini')) return false
            if (
              Array.isArray(m.supportedGenerationMethods) &&
              !m.supportedGenerationMethods.includes('generateContent')
            ) {
              return false
            }
            const rawId = m.name.replace(/^models\//, '')
            return !NON_CHAT_MODEL_RE.test(rawId)
          })
          .map((m) => {
            const rawId = m.name?.replace(/^models\//, '') ?? ''
            const isPro = rawId.includes('pro')
            return {
              id: `google/${rawId}`,
              name: m.displayName ?? rawId,
              context: m.inputTokenLimit ?? (isPro ? 2_000_000 : 1_048_576),
            }
          })
        if (rawModels.length) {
          const models = sortByPreference(rawModels, GOOGLE_PREFERRED_ORDER)
          cache.set(cacheKey, { models, expiresAt: Date.now() + TTL_MS })
          return models
        }
      } else if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new ProviderError({
          message: `Invalid API key for Google Gemini (HTTP ${res.status})`,
          code: 'UNAUTHORIZED',
          provider: opts.providerKey,
        })
      }
    } catch (e) {
      if (e instanceof ProviderError) throw e
    }
    const staticGemini = [
      { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', context: 1_048_576 },
      { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', context: 2_000_000 },
      { id: 'google/gemini-2.0-flash', name: 'Gemini 2.0 Flash', context: 1_048_576 },
      { id: 'google/gemini-2.0-flash-lite', name: 'Gemini 2.0 Flash Lite', context: 1_048_576 },
    ]
    cache.set(cacheKey, { models: staticGemini, expiresAt: Date.now() + TTL_MS })
    return staticGemini
  }

  // 3. OpenRouter & Standard OpenAI-Compatible Endpoints (/v1/models or /models)
  const authHeaders: Record<string, string> = opts.apiKey.trim()
    ? { Authorization: `Bearer ${opts.apiKey}`, ...opts.headers }
    : { ...opts.headers }
  const endpoints = [`${base}/models`, base.endsWith('/v1') ? `${base.slice(0, -3)}/v1/models` : `${base}/v1/models`]
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        headers: authHeaders,
        signal: AbortSignal.timeout(isLocal ? 2_500 : 10_000),
      })
      if (res.ok) {
        const data = (await res.json()) as {
          data?: Array<{ id?: string; name?: string; context_length?: number; contextLength?: number }>
        }
        const rawList = data.data ?? (Array.isArray(data) ? data : [])
        const isNvidia = key === 'nvidia' || base.includes('nvidia.com')
        const mapped = (rawList as Array<{ id?: string; name?: string; context_length?: number; contextLength?: number }>)
          .map((m) => {
            const rawId = m.id ?? ''
            const isLlamaCpp = key === 'llama-server' || key === 'llama-embed'
            const normalizedRaw = isLlamaCpp ? (rawId.replace(/\\/g, '/').split('/').pop() ?? rawId) : rawId
            const id = !normalizedRaw
              ? ''
              : key === 'openrouter'
                ? (normalizedRaw.startsWith('openrouter/') ? normalizedRaw : `openrouter/${normalizedRaw}`)
                : isNvidia
                  ? (normalizedRaw.startsWith(`${opts.providerKey}/${opts.providerKey}/`)
                      ? normalizedRaw
                      : `${opts.providerKey}/${normalizedRaw}`)
                  : (normalizedRaw.startsWith(`${opts.providerKey}/`) ? normalizedRaw : `${opts.providerKey}/${normalizedRaw}`)
            const cleanName = isLlamaCpp
              ? ((m.name ?? normalizedRaw).replace(/\\/g, '/').split('/').pop() ?? normalizedRaw)
              : (m.name ?? normalizedRaw)
            return {
              id,
              name: cleanName,
              context: getModelContextWindow(
                id,
                (m.context_length ?? m.contextLength) as number | undefined,
              ),
            }
          })
        const filtered = mapped.filter((m) => m.id && m.id !== `${opts.providerKey}/` && !NON_CHAT_MODEL_RE.test(m.id))
        const sorted = isNvidia ? sortByPreference(filtered, NVIDIA_PREFERRED_ORDER) : filtered
        const models = sorted.slice(0, 100)
        if (models.length) {
          cache.set(cacheKey, { models, expiresAt: Date.now() + TTL_MS })
          return models
        }
      } else if (res.status === 401 || res.status === 403) {
        throw new ProviderError({
          message: `Unauthorized for provider "${opts.providerKey}" (HTTP ${res.status}): Invalid API key`,
          code: 'UNAUTHORIZED',
          provider: opts.providerKey,
        })
      }
    } catch (e) {
      if (e instanceof ProviderError) throw e
    }
  }

  // 4. Ollama native /api/tags fallback for local runtimes
  if (isLocal && (key === 'ollama' || key === 'local' || base.includes(':11434'))) {
    const rootBase = base.replace(/\/v1$/i, '')
    try {
      const res = await fetch(`${rootBase}/api/tags`, {
        headers: opts.headers,
        signal: AbortSignal.timeout(2_000),
      })
      if (res.ok) {
        const data = (await res.json()) as {
          models?: Array<{ name?: string; model?: string; details?: { parameter_size?: string } }>
        }
        const models = (data.models ?? [])
          .map((m) => {
            const rawId = (m.name ?? m.model ?? '').trim()
            if (!rawId) return null
            const id = rawId.startsWith(`${opts.providerKey}/`) ? rawId : `${opts.providerKey}/${rawId}`
            const suffix = m.details?.parameter_size ? ` (${m.details.parameter_size})` : ''
            return {
              id,
              name: `${rawId}${suffix}`,
              context: getModelContextWindow(id),
            }
          })
          .filter((m): m is ModelInfo => Boolean(m))
          .slice(0, 100)
        if (models.length) {
          cache.set(cacheKey, { models, expiresAt: Date.now() + TTL_MS })
          return models
        }
      }
    } catch {
      // ignore local probe failure
    }
  }

  // If cache had stale data, return it
  if (cached) return cached.models

  throw new ProviderError({
    message: `Failed to list models for provider "${opts.providerKey}" — check API key and baseURL`,
    code: 'PROVIDER_ERROR',
    provider: opts.providerKey,
  })
}

const DEFAULT_LOCAL_RUNTIMES: Array<{ id: string; name: string; baseURL: string; tagsURL?: string }> = [
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    baseURL: 'http://127.0.0.1:11434/v1',
    tagsURL: 'http://127.0.0.1:11434/api/tags',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (Local)',
    baseURL: 'http://127.0.0.1:1234/v1',
  },
  {
    id: 'llama-server',
    name: 'llama.cpp Server (SLM Slot)',
    baseURL: 'http://127.0.0.1:11450/v1',
  },
  {
    id: 'llama-embed',
    name: 'llama.cpp Server (Embed Slot)',
    baseURL: 'http://127.0.0.1:11451/v1',
  },
]

/**
 * Probe loopback local model runtimes (Ollama, LM Studio) without requiring dummy API keys.
 * Strictly restricted to hardcoded loopback addresses to prevent SSRF.
 */
export async function discoverLocalProviders(opts?: {
  timeoutMs?: number
}): Promise<DiscoveredLocalProvider[]> {
  if (process.env.MIRA_DISABLE_LOCAL_PROBE === '1') {
    return DEFAULT_LOCAL_RUNTIMES.map((rt) => ({
      id: rt.id,
      name: rt.name,
      baseURL: rt.baseURL,
      status: 'local',
      reachable: false,
      models: [],
    }))
  }
  const timeoutMs = Math.max(250, Math.min(opts?.timeoutMs ?? 1200, 5000))
  const results = await Promise.all(
    DEFAULT_LOCAL_RUNTIMES.map(async (rt): Promise<DiscoveredLocalProvider> => {
      try {
        if (rt.tagsURL) {
          const res = await fetch(rt.tagsURL, { signal: AbortSignal.timeout(timeoutMs) })
          if (res.ok) {
            const data = (await res.json()) as {
              models?: Array<{ name?: string; model?: string; details?: { parameter_size?: string } }>
            }
            const models: ModelInfo[] = (data.models ?? [])
              .map((m) => {
                const raw = (m.name ?? m.model ?? '').trim()
                if (!raw) return null
                const id = `${rt.id}/${raw}`
                return {
                  id,
                  name: m.details?.parameter_size ? `${raw} (${m.details.parameter_size})` : raw,
                  context: getModelContextWindow(id),
                }
              })
              .filter((m): m is ModelInfo => Boolean(m))
            return {
              id: rt.id,
              name: rt.name,
              baseURL: rt.baseURL,
              status: 'local',
              reachable: true,
              models,
            }
          }
        }
        const res = await fetch(`${rt.baseURL}/models`, { signal: AbortSignal.timeout(timeoutMs) })
        if (res.ok) {
          const data = (await res.json()) as {
            data?: Array<{ id?: string; name?: string; context_length?: number; contextLength?: number }>
          }
          const models: ModelInfo[] = (data.data ?? [])
            .map((m) => {
              const raw = (m.id ?? '').trim()
              if (!raw) return null
              const isLlamaCpp = rt.id === 'llama-server' || rt.id === 'llama-embed'
              const cleanRaw = isLlamaCpp ? (raw.replace(/\\/g, '/').split('/').pop() ?? raw) : raw
              const id = cleanRaw.startsWith(`${rt.id}/`) ? cleanRaw : `${rt.id}/${cleanRaw}`
              const cleanName = isLlamaCpp
                ? ((m.name ?? cleanRaw).replace(/\\/g, '/').split('/').pop() ?? cleanRaw)
                : (m.name ?? cleanRaw)
              return {
                id,
                name: cleanName,
                context: getModelContextWindow(id, (m.context_length ?? m.contextLength) as number | undefined),
              }
            })
            .filter((m): m is ModelInfo => Boolean(m))
          return {
            id: rt.id,
            name: rt.name,
            baseURL: rt.baseURL,
            status: 'local',
            reachable: true,
            models,
          }
        }
      } catch {
        // runtime not listening on loopback
      }
      return {
        id: rt.id,
        name: rt.name,
        baseURL: rt.baseURL,
        status: 'local',
        reachable: false,
        models: [],
      }
    }),
  )
  return results
}
