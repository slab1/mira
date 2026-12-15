/**
 * PITBE — Network Egress Policy
 *
 * Defaults to no outbound network (`none`) for isolated agent workloads and
 * strictly validates allowlisted destinations against SSRF / metadata endpoints.
 */

import { isBlockedFetchUrl } from '../guardrails/index.js'

export type NetworkMode = 'none' | 'allowlist' | 'local-proxy'

export interface NetworkPolicySpec {
  mode: NetworkMode
  allowedHosts: readonly string[]
}

export function resolveNetworkPolicy(input: {
  mode?: NetworkMode
  allowedHosts?: string[]
}): NetworkPolicySpec {
  const mode = input.mode ?? 'none'
  const envHosts = (process.env.MIRA_ALLOWED_EGRESS_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
  const hosts = [...new Set([...(input.allowedHosts ?? []).map((h) => h.trim().toLowerCase()), ...envHosts])]
  return { mode, allowedHosts: hosts }
}

export function validateOutboundAccess(
  targetUrl: string,
  policy: NetworkPolicySpec = { mode: 'none', allowedHosts: [] },
): { allowed: boolean; reason?: string } {
  if (policy.mode === 'none') {
    return { allowed: false, reason: 'Outbound network access is disabled by workspace network policy' }
  }

  const ssrfReason = isBlockedFetchUrl(targetUrl)
  if (ssrfReason) {
    return { allowed: false, reason: ssrfReason }
  }

  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return { allowed: false, reason: 'Invalid URL' }
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (policy.mode === 'allowlist') {
    const matched = policy.allowedHosts.some(
      (allowed) => host === allowed || (allowed.startsWith('*.') && host.endsWith(allowed.slice(1))),
    )
    if (!matched) {
      return {
        allowed: false,
        reason: `Host "${parsed.hostname}" is not in the workspace egress allowlist`,
      }
    }
  }

  return { allowed: true }
}

export const CONTAINER_EGRESS_SOCKET_PATH = '/run/mira-proxy.sock'
export const SANDBOX_LOOPBACK_PROXY_PORT = 3128

export function dockerNetworkFlags(policy: NetworkPolicySpec): string[] {
  if (policy.mode === 'none' || policy.mode === 'allowlist') {
    // Container egress stays disabled at network namespace level unless routed via controlled proxy.
    return ['--network', 'none']
  }
  return ['--network', 'none']
}

/**
 * Environment variables injected into an isolated container when a host
 * Unix-socket egress proxy is bind-mounted at `CONTAINER_EGRESS_SOCKET_PATH`.
 */
export function sandboxProxyEnv(
  policy: NetworkPolicySpec,
  hasSocketMount: boolean,
): Record<string, string> {
  if (!hasSocketMount || policy.mode === 'none') return {}
  const proxyUrl = `http://127.0.0.1:${SANDBOX_LOOPBACK_PROXY_PORT}`
  return {
    MIRA_EGRESS_PROXY_SOCKET: CONTAINER_EGRESS_SOCKET_PATH,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
  }
}
