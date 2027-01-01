/**
 * Which tier is serving a model call: cloud, local (loopback runtime) or offline (built-in,
 * no model weights). Reported in engine health, eval evidence and proposal summaries so a
 * silent fallback to a weaker tier cannot skew results unnoticed.
 */
import { isLocalBaseUrl, isLocalProviderId } from './models.js'
import { isOfflineLocalModel } from '../session/offline.js'

export type ModelTier = 'cloud' | 'local' | 'offline' | 'unknown'

export function modelTierOf(opts: {
  model?: string | null
  providerKey?: string | null
  baseURL?: string | null
}): ModelTier {
  const model = (opts.model ?? '').trim()
  if (model && isOfflineLocalModel(model)) return 'offline'
  const provider = (opts.providerKey ?? model.split('/')[0] ?? '').trim()
  if ((provider && isLocalProviderId(provider)) || isLocalBaseUrl(opts.baseURL)) return 'local'
  if (!model && !provider) return 'unknown'
  if (model === 'auto') return 'unknown'
  return 'cloud'
}

/** Tiers weaker than cloud that a reviewer should see flagged. */
export const isReducedTier = (t: ModelTier): boolean => t === 'local' || t === 'offline'
