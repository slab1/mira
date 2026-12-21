/**
 * Slack relay token separation & channel allowlist policy.
 *
 * Keeps the Slack bridge isolated from the master `MIRA_TOKEN` by default
 * (matching least-privilege relay token separation):
 *   1. `MIRA_SLACK_RELAY_TOKEN` (preferred dedicated per-channel token)
 *   2. `MIRA_API_KEY` (scoped per-user API key)
 *   3. `MIRA_TOKEN` ONLY when `MIRA_SLACK_ALLOW_MASTER_TOKEN=1` is set explicitly.
 */

export interface SlackRelayAuthResult {
  token: string
  source: 'relay' | 'api-key' | 'master-opt-in' | 'none'
  error?: string
}

export function resolveSlackRelayToken(
  env: Record<string, string | undefined>,
): SlackRelayAuthResult {
  const relay = (env.MIRA_SLACK_RELAY_TOKEN ?? '').trim()
  if (relay) return { token: relay, source: 'relay' }

  const apiKey = (env.MIRA_API_KEY ?? '').trim()
  if (apiKey) return { token: apiKey, source: 'api-key' }

  const master = (env.MIRA_TOKEN ?? '').trim()
  if (master) {
    if (env.MIRA_SLACK_ALLOW_MASTER_TOKEN === '1') {
      return { token: master, source: 'master-opt-in' }
    }
    return {
      token: '',
      source: 'none',
      error:
        'Refusing to reuse master MIRA_TOKEN for Slack relay. Set MIRA_SLACK_RELAY_TOKEN (or scoped MIRA_API_KEY), or explicitly opt in with MIRA_SLACK_ALLOW_MASTER_TOKEN=1.',
    }
  }

  return { token: '', source: 'none' }
}

export function parseAllowedChannels(raw?: string): Set<string> | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  const ids = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return ids.length > 0 ? new Set(ids) : null
}

export function isSlackChannelAllowed(
  channelId: string | undefined,
  allowedChannels: Set<string> | null,
): boolean {
  if (!allowedChannels) return true
  if (!channelId) return false
  return allowedChannels.has(channelId.trim())
}
