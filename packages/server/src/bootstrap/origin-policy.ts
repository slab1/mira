/**
 * Origin allow-list policy for browser/WebSocket requests, extracted from bootstrap/main.ts so the
 * production rules can be tested directly. Rules are unchanged:
 *  - no Origin header → rejected (blocks curl/websocat bypassing the allowlist)
 *  - VS Code webview origins and same-host origins → allowed
 *  - empty allowlist (dev): localhost plus common dev-tunnel hosts
 *  - explicit allowlist (prod): only listed origins; localhost only when MIRA_ALLOW_LOCALHOST=1
 */
const isVscodeOrigin = (origin: string): boolean =>
  !/[\r\n\s]/.test(origin) &&
  (origin.startsWith('vscode-webview://') ||
    origin.startsWith('vscode-file://') ||
    origin.startsWith('vscode:'))

export function isLocalDevOrigin(origin: string): boolean {
  try {
    const u = new URL(origin)
    const host = u.hostname
    return (
      (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') &&
      (u.protocol === 'http:' ||
        u.protocol === 'https:' ||
        u.protocol === 'ws:' ||
        u.protocol === 'wss:')
    )
  } catch {
    return false
  }
}

export function createOriginPolicy(corsOriginList: string[], env: NodeJS.ProcessEnv = process.env) {
  const normalizedAllowSet = new Set(
    corsOriginList.map((o) => {
      try {
        return new URL(o).origin
      } catch {
        return o
      }
    }),
  )

  function isOriginAllowed(origin: string | null | undefined, hostHeader?: string | null): boolean {
    if (!origin) return false
    if (isVscodeOrigin(origin)) return true
    try {
      const u = new URL(origin)
      const isWebProto =
        u.protocol === 'http:' ||
        u.protocol === 'https:' ||
        u.protocol === 'ws:' ||
        u.protocol === 'wss:'
      if (hostHeader && isWebProto) {
        const cleanHost = hostHeader.toLowerCase().trim()
        if (/^[a-z0-9.\-:\[\]]+$/.test(cleanHost) && u.host.toLowerCase() === cleanHost) {
          return true
        }
      }
      // Dev default (empty allowlist) trusts common dev-tunnel hosts. With an explicit allowlist
      // these are NOT trusted, since anyone can host a page on those domains.
      if (corsOriginList.length === 0) {
        const h = u.hostname.toLowerCase()
        if (
          h.endsWith('.run.app') ||
          h.endsWith('.trycloudflare.com') ||
          h.endsWith('.github.dev') ||
          h.endsWith('.app.github.dev')
        ) {
          return true
        }
      }
    } catch {}
    if (corsOriginList.length === 0) return isLocalDevOrigin(origin)
    try {
      const normalized = new URL(origin).origin
      if (normalizedAllowSet.has(normalized)) return true
    } catch {
      if (corsOriginList.includes(origin)) return true
      return false
    }
    if (env.MIRA_ALLOW_LOCALHOST === '1' && isLocalDevOrigin(origin)) return true
    return false
  }

  return { isOriginAllowed }
}
