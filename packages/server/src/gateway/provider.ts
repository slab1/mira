/**
 * Gateway — Provider helpers
 *
 * Env expansion + model resolution via ProviderRegistry.
 */

import type { MiraConfig } from '../types/index.js'
import type { ProviderConfig } from '../providers/types.js'
import { ProviderRegistry } from '../providers/registry.js'
import { RateLimiter } from '../providers/rate-limiter.js'
import { DEFAULT_EMBED_PORT, DEFAULT_SLM_PORT } from './local-runner.js'

// Re-export from providers/auth.ts — single source of truth for env expansion
export { expandEnv, expandEnvArray, expandHeaders } from '../providers/auth.js'

/**
 * Build a ProviderRegistry from MiraConfig.
 * Mirrors the logic previously in gateway/index.ts buildRegistry.
 *
 * Provider keys are normalized to lowercase and merged case-insensitively:
 * "Nvidia" + "nvidia" → single "nvidia" entry (the one with an apiKey wins).
 * This prevents case-duplicate providers from shadowing configured keys
 * during longest-prefix model resolution.
 */
export function buildRegistry(config: MiraConfig): ProviderRegistry {
  const providerMap: Record<string, ProviderConfig> = {}
  for (const [k, v] of Object.entries(config.provider ?? {})) {
    const key = k.toLowerCase()
    const entry: ProviderConfig = {
      npm: v.npm,
      name: v.name ?? k,
      options: {
        baseURL: v.options?.baseURL ?? '',
        apiKey: (v.options?.apiKey ?? '') as string | string[],
        headers: v.options?.headers,
        timeout: v.options?.timeout,
        kind: v.options?.kind,
      },
      models: (v.models as any) ?? {},
    }
    const existing = providerMap[key]
    if (!existing) {
      providerMap[key] = entry
      continue
    }
    // Case-duplicate: prefer the entry that actually has an apiKey configured.
    const hasConfiguredKey = (val: unknown): boolean => {
      if (Array.isArray(val)) {
        return val.some((v) => typeof v === 'string' && Boolean(v.trim()) && !/^\*+$/.test(v.trim()))
      }
      return typeof val === 'string' && Boolean(val.trim()) && !/^\*+$/.test(val.trim())
    }
    const existingHasKey = hasConfiguredKey(existing.options.apiKey)
    const entryHasKey = hasConfiguredKey(entry.options.apiKey)
    if (entryHasKey && !existingHasKey) {
      providerMap[key] = entry
    } else if (entryHasKey && existingHasKey) {
      // Both have keys — keep the first, but merge any models the second adds.
      providerMap[key] = {
        ...existing,
        models: { ...(existing.models ?? {}), ...(entry.models ?? {}) },
      }
    }
  }
  const DEFAULT_LOCAL_PROVIDERS: Record<string, ProviderConfig> = {
    ollama: {
      npm: '@ai-sdk/openai-compatible',
      name: 'Ollama (Local)',
      options: { baseURL: 'http://127.0.0.1:11434/v1', apiKey: '', timeout: 180_000, kind: 'ollama' },
      models: {},
    },
    lmstudio: {
      npm: '@ai-sdk/openai-compatible',
      name: 'LM Studio (Local)',
      options: { baseURL: 'http://127.0.0.1:1234/v1', apiKey: '', timeout: 180_000, kind: 'lmstudio' },
      models: {},
    },
    vllm: {
      npm: '@ai-sdk/openai-compatible',
      name: 'vLLM (Local)',
      options: { baseURL: 'http://127.0.0.1:8000/v1', apiKey: '', timeout: 180_000, kind: 'vllm' },
      models: {},
    },
    'llama-server': {
      npm: '@ai-sdk/openai-compatible',
      name: 'llama.cpp (Local)',
      options: {
        baseURL: `http://127.0.0.1:${DEFAULT_SLM_PORT}/v1`,
        apiKey: '',
        timeout: 180_000,
        kind: 'llama-server',
      },
      models: {},
    },
    'llama-embed': {
      npm: '@ai-sdk/openai-compatible',
      name: 'llama.cpp Embed (Local)',
      options: {
        baseURL: `http://127.0.0.1:${DEFAULT_EMBED_PORT}/v1`,
        apiKey: '',
        timeout: 60_000,
        kind: 'llama-embed',
      },
      models: {},
    },
    'mlx-lm': {
      npm: '@ai-sdk/openai-compatible',
      name: 'MLX LM (Local)',
      options: {
        baseURL: `http://127.0.0.1:${DEFAULT_SLM_PORT}/v1`,
        apiKey: '',
        timeout: 180_000,
        kind: 'mlx-lm',
      },
      models: {},
    },
  }
  for (const [id, def] of Object.entries(DEFAULT_LOCAL_PROVIDERS)) {
    if (!providerMap[id]) {
      providerMap[id] = def
    }
  }
  const routing = (
    config as MiraConfig & {
      routing?: {
        aliases?: Record<string, string>
        fallbacks?: string[]
        defaultProvider?: string
        providerRateLimit?: { rps?: number; burst?: number }
      }
    }
  ).routing
  // Per-provider token bucket. The RateLimiter existed but no caller ever passed
  // one, so the registry's rate-limit branch could not fire; this is the single
  // construction point every consumer goes through, so wiring it here makes the
  // capability real. Tunable via routing.providerRateLimit in mira.json.
  const rl = routing?.providerRateLimit
  const rateLimiter = new RateLimiter({
    refillRate: rl?.rps ?? 100 / 60,
    capacity: rl?.burst ?? rl?.rps ?? 20,
  })
  return new ProviderRegistry(providerMap, {
    aliases: routing?.aliases,
    fallbacks: routing?.fallbacks,
    defaultProvider: routing?.defaultProvider,
    rateLimiter,
  })
}

/**
 * Resolve a model string to a provider candidate.
 * Thin wrapper over registry.resolve for gateway consumers.
 */
export function resolveModel(registry: ProviderRegistry, model: string) {
  return registry.resolve(model)
}

export function resolveWithFallbacks(registry: ProviderRegistry, model: string) {
  return registry.resolveWithFallbacks(model)
}
