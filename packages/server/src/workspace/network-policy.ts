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

export function normalizeHostname(raw: string): string {
  const lowered = raw.trim().toLowerCase().replace(/\.+$/, '')
  return lowered.startsWith('[') && lowered.endsWith(']') ? lowered.slice(1, -1) : lowered
}

export function isHostInAllowlist(host: string, allowedHosts: readonly string[]): boolean {
  const normalizedHost = normalizeHostname(host)
  if (!normalizedHost) return false
  return allowedHosts.some((rawAllowed) => {
    const allowed = normalizeHostname(rawAllowed)
    if (!allowed) return false
    if (allowed.startsWith('*.')) {
      const base = allowed.slice(2)
      return Boolean(base) && normalizedHost.endsWith(`.${base}`)
    }
    return normalizedHost === allowed
  })
}

export function resolveNetworkPolicy(input: {
  mode?: NetworkMode
  allowedHosts?: string[]
}): NetworkPolicySpec {
  const mode = input.mode ?? 'none'
  const envHosts = (process.env.MIRA_ALLOWED_EGRESS_HOSTS ?? '')
    .split(',')
    .map((h) => normalizeHostname(h))
    .filter(Boolean)
  const hosts = [
    ...new Set([...(input.allowedHosts ?? []).map((h) => normalizeHostname(h)).filter(Boolean), ...envHosts]),
  ]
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

  const host = normalizeHostname(parsed.hostname)
  // Enforce allowedHosts in `allowlist` mode always, and in `local-proxy` mode whenever
  // an allowlist is configured — ensuring proxy, browser, and backend agree on host policy.
  if (policy.mode === 'allowlist' || (policy.mode === 'local-proxy' && policy.allowedHosts.length > 0)) {
    if (!isHostInAllowlist(host, policy.allowedHosts)) {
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

/**
 * Wrap a command executed inside an isolated container/bwrap namespace so the
 * loopback proxy bridge (127.0.0.1:3128 -> /run/mira-proxy.sock) is started when
 * the socket is mounted. Never falls back to direct network access; exits non-zero
 * if `requireBridge` is true and socat or the socket is missing.
 */
export function wrapCommandWithProxyBridge(
  command: string,
  hasProxySocket: boolean,
  opts?: { requireBridge?: boolean },
): string {
  if (!hasProxySocket) return command
  const requireBridge = opts?.requireBridge ?? process.env.MIRA_EGRESS_PROXY_REQUIRED === '1'
  const missingAction = requireBridge
    ? 'echo "[mira] egress proxy bridge required but socat or /run/mira-proxy.sock is missing" >&2; exit 125;'
    : 'echo "[mira] warning: egress proxy bridge unavailable (socat or socket missing); network remains isolated" >&2;'
  return [
    `if command -v socat >/dev/null 2>&1 && [ -S ${CONTAINER_EGRESS_SOCKET_PATH} ]; then`,
    `socat TCP-LISTEN:${SANDBOX_LOOPBACK_PROXY_PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${CONTAINER_EGRESS_SOCKET_PATH} >/dev/null 2>&1 &`,
    '_MIRA_BRIDGE_PID=$!;',
    'trap "kill $_MIRA_BRIDGE_PID >/dev/null 2>&1 || true" EXIT INT TERM;',
    `else ${missingAction} fi;`,
    command,
  ].join(' ')
}
