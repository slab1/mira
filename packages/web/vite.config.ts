import { defineConfig, createLogger } from 'vite'
import solid from 'vite-plugin-solid'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolve, join, dirname } from 'node:path'

const logger = createLogger()
const originalLoggerError = logger.error.bind(logger)
logger.error = (msg, options) => {
  const errMsg = String((options?.error as Error | undefined)?.message ?? '')
  const errCode = (options?.error as { code?: string } | undefined)?.code ?? ''
  const text = `${msg} ${errMsg} ${errCode}`
  if (
    (text.includes('ws proxy socket error') ||
      text.includes('ws proxy error') ||
      text.includes('http proxy error')) &&
    (text.includes('ECONNRESET') ||
      text.includes('ECONNREFUSED') ||
      text.includes('EPIPE') ||
      text.includes('writeAfterFIN'))
  ) {
    return
  }
  originalLoggerError(msg, options)
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../..')

function miraPortFallback(): string {
  const cands = [
    join(REPO_ROOT, '.mira/port'),
    join(REPO_ROOT, 'packages/server/.mira/port'),
    '.mira/port',
    '../.mira/port',
    '../../.mira/port',
    resolve('.mira/port'),
    resolve('../.mira/port'),
    resolve('../../.mira/port'),
  ]
  for (const p of cands) {
    try {
      if (existsSync(p)) {
        const raw = readFileSync(p, 'utf-8').trim()
        const n = Number(raw)
        if (Number.isFinite(n) && n > 0 && n <= 65535) return String(n)
      }
    } catch {}
  }
  return '4096'
}

// First-run token correspondence: the server auto-creates ~/.mira/mira.env
// on first boot. Inject its MIRA_TOKEN as the web dev fallback so the
// frontend authenticates without manual copy-paste. An explicit
// VITE_MIRA_TOKEN and sessionStorage `mira_token` still take precedence
// (see client getToken order).
const PLACEHOLDER_TOKENS = new Set([
  'dev-local-token-not-secret',
  'change-me-to-a-long-random-secret',
])

function miraEnvToken(): string {
  const override = process.env.MIRA_DIR?.trim()
  const cands = override
    ? [join(override, 'mira.env')]
    : [
        resolve(REPO_ROOT, '.mira/mira.env'),
        resolve(REPO_ROOT, 'packages/server/.mira/mira.env'),
        ...(process.env.XDG_CONFIG_HOME?.trim()
          ? [join(process.env.XDG_CONFIG_HOME.trim(), 'mira', 'mira.env')]
          : []),
        join(homedir(), '.mira', 'mira.env'),
        '/root/.mira/mira.env',
      ]
  for (const p of cands) {
    try {
      if (!existsSync(p)) continue
      const raw = readFileSync(p, 'utf-8')
      for (const line of raw.split('\n')) {
        const m = line.match(/^\s*MIRA_TOKEN\s*=\s*(.*)\s*$/)
        if (!m) continue
        const tok = (m[1] ?? '').replace(/^(['"])(.*)\1$/, '$2').trim()
        if (tok && !PLACEHOLDER_TOKENS.has(tok)) return tok
      }
    } catch {}
  }
  return ''
}

function isPlaceholderToken(tok: string): boolean {
  return !tok || PLACEHOLDER_TOKENS.has(tok) || /^MY_[A-Z0-9_]+$/.test(tok)
}

// Dev-server only: resolve the active token matching the server's precedence:
// explicit process.env.MIRA_TOKEN → repo .mira/mira.env → ~/.mira/mira.env.
// This is NEVER injected into client bundles; the vite middleware that uses it
// is restricted to loopback or exact hosted dev-preview hosts below.
function resolveActiveToken(): string {
  const serverEnvToken = process.env.MIRA_TOKEN?.trim() || ''
  if (!isPlaceholderToken(serverEnvToken)) return serverEnvToken
  const fileToken = miraEnvToken()
  if (!isPlaceholderToken(fileToken)) return fileToken
  const viteEnvToken = process.env.VITE_MIRA_TOKEN?.trim() || ''
  if (!isPlaceholderToken(viteEnvToken)) return viteEnvToken
  return ''
}

// Dev-server API target: MIRA_DEV_API (full URL) or MIRA_DEV_PORT (port only).
// vite.config runs in Node, so plain process.env is available.
const API_TARGET =
  process.env.MIRA_DEV_API && !process.env.MIRA_DEV_API.includes('example.com')
    ? process.env.MIRA_DEV_API
    : `http://127.0.0.1:${process.env.MIRA_DEV_PORT ?? miraPortFallback()}`

const IS_HOSTED_PREVIEW = Boolean(
  process.env.DISABLE_HMR === 'true' ||
  process.env.GOOGLE_RUNTIME ||
  process.env.K_SERVICE ||
  process.env.NG_ALLOWED_HOSTS ||
  process.env.CLOUD_RUN_TIMEOUT_SECONDS,
)

const HMR_CONFIG = IS_HOSTED_PREVIEW
  ? false
  : process.env.MIRA_HMR_HOST || process.env.MIRA_WEB_HMR_PORT
    ? {
        ...(process.env.MIRA_HMR_HOST ? { host: process.env.MIRA_HMR_HOST } : {}),
        ...(process.env.MIRA_WEB_HMR_PORT ? { port: Number(process.env.MIRA_WEB_HMR_PORT) } : {}),
      }
    : true

const disableHmrClientPlugin = {
  name: 'mira-disable-hmr-client-connect',
  apply: 'serve' as const,
  enforce: 'post' as const,
  transform(code: string, id: string) {
    if (HMR_CONFIG !== false) return null
    if (!id.endsWith('/client/client.mjs') && !id.endsWith('\\client\\client.mjs')) return null
    const needle = 'transport.connect(createHMRHandler(handleMessage));'
    if (!code.includes(needle)) return null
    return {
      code: code.replace(needle, '/* hmr disabled in hosted preview */ void 0;'),
      map: null,
    }
  },
}

const bypassSpaNavigation = (req: any) => {
  const accept = String(req?.headers?.accept ?? '')
  const hasAuth = Boolean(req?.headers?.authorization)
  if (
    (req?.method === 'GET' || req?.method === 'HEAD') &&
    accept.includes('text/html') &&
    !hasAuth
  ) {
    return '/index.html'
  }
}

const TRANSIENT_PROXY_ERROR_RE =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|socket hang up/i

const httpProxyOpts = {
  target: API_TARGET,
  changeOrigin: true,
  timeout: 0,
  proxyTimeout: 0,
  configure: (proxy: any) => {
    proxy.on('error', (err: Error & { code?: string }, _req: any, res: any) => {
      const code = String(err?.code ?? '')
      const msg = String(err?.message ?? err)
      const isTransient =
        TRANSIENT_PROXY_ERROR_RE.test(code) || TRANSIENT_PROXY_ERROR_RE.test(msg)
      if (!res || res.writableEnded) return
      if (isTransient && typeof res.writeHead === 'function' && !res.headersSent) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Retry-After': '1',
        })
        res.end(
          JSON.stringify({
            ok: false,
            code: 'SERVER_STARTING',
            error: 'Mira server is starting or restarting — retrying shortly.',
          }),
        )
        return
      }
      if (res.headersSent && typeof res.end === 'function') {
        try {
          res.end()
        } catch {}
      }
    })
  },
}

const proxyConfig = {
  // Proxy API + WebSocket to Mira server (IPv4 — server binds 127.0.0.1).
  // changeOrigin: true forwards the Origin/Authorization headers so the
  // server's auth gate sees the bearer token the browser sent.
  '/me': { ...httpProxyOpts },
  '/orgs': { ...httpProxyOpts },
  '/session': { ...httpProxyOpts },
  '/tools': { ...httpProxyOpts },
  '/permission': { ...httpProxyOpts },
  '/health': { ...httpProxyOpts },
  '/skills': { ...httpProxyOpts },
  '/mcp': { ...httpProxyOpts },
  '/dev': { ...httpProxyOpts },
  '/learning': { ...httpProxyOpts },
  '/knowledge': { ...httpProxyOpts },
  '/finding': { ...httpProxyOpts },
  '/goal': { ...httpProxyOpts },
  '/repo': { ...httpProxyOpts },
  '/coordination': { ...httpProxyOpts },
  '/job': {
    ...httpProxyOpts,
    bypass: (req: any) => {
      if (String(req?.url ?? '').startsWith('/jobs')) return bypassSpaNavigation(req)
    },
  },
  '/guardrails': { ...httpProxyOpts },
  '/config': { ...httpProxyOpts },
  '/provider': { ...httpProxyOpts },
  '/providers': { ...httpProxyOpts },
  '/commands': { ...httpProxyOpts },
  '/agents': { ...httpProxyOpts },
  '/admin': { ...httpProxyOpts },
  '/workspaces': { ...httpProxyOpts },
  '/workspace': { ...httpProxyOpts },
  '/sandbox': { ...httpProxyOpts },
  '/voice': { ...httpProxyOpts },
  '/complete': { ...httpProxyOpts },
  '/autocomplete': { ...httpProxyOpts },
  '/terminal': {
    target: API_TARGET,
    changeOrigin: true,
    ws: true,
    rewriteWsOrigin: true,
    configure: (proxy: any) => {
      proxy.on('error', () => {})
      proxy.on('proxyReqWs', (_proxyReq: any, _req: any, socket: any) => {
        socket.on('error', () => {})
      })
    },
  },
  '/metrics': { ...httpProxyOpts },
  '/dashboard': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/evolution': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/engines': { ...httpProxyOpts },
  '/shadow': { ...httpProxyOpts },
  '/canary': { ...httpProxyOpts },
  '/memory': { ...httpProxyOpts },
  '/models': { ...httpProxyOpts },
  '/gateway': { ...httpProxyOpts },
  '/eval': { ...httpProxyOpts },
  '/community': { ...httpProxyOpts },
  '/manager': { ...httpProxyOpts },
  '/webhooks': { ...httpProxyOpts },
  '/v1': { ...httpProxyOpts },
  '/symbol': { ...httpProxyOpts },
  '/jobs': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/task': { ...httpProxyOpts },
  '/files': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/artifacts': { ...httpProxyOpts },
  '/changes': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/missions': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/playbooks': { ...httpProxyOpts, bypass: bypassSpaNavigation },
  '/cost': { ...httpProxyOpts },
  '/research': { ...httpProxyOpts },
  '/review': { ...httpProxyOpts },
  '/ws': {
    target: API_TARGET,
    ws: true,
    changeOrigin: true,
    rewriteWsOrigin: true,
    configure: (proxy: any) => {
      // Gracefully ignore writeAfterFIN during watch restart (HMR reconnect)
      // and ECONNREFUSED/ECONNRESET while the server is (re)starting or client disconnects.
      proxy.on('error', (err: Error & { code?: string }) => {
        const msg = String(err?.message ?? err)
        const code = (err as { code?: string })?.code
        if (
          msg.includes('writeAfterFIN') ||
          code === 'ECONNRESET' ||
          code === 'ECONNREFUSED' ||
          msg.includes('ECONNREFUSED') ||
          msg.includes('ECONNRESET') ||
          msg.includes('read ECONNRESET')
        )
          return
      })
      proxy.on('proxyReqWs', (_proxyReq: any, _req: any, socket: any) => {
        socket.on('error', (err: any) => {
          if (err?.code === 'ECONNRESET' || String(err?.message || '').includes('ECONNRESET')) {
            return
          }
        })
      })
    },
  },
}

const DEV_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function isLoopbackIp(raw: string | undefined): boolean {
  const ip = String(raw ?? '')
    .trim()
    .toLowerCase()
  if (!ip) return false
  if (ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1') return true
  const v4 = ip.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!v4) return false
  return v4.slice(1).every((oct) => Number(oct) >= 0 && Number(oct) <= 255)
}

function hostnameFromHostHeader(raw: string): string {
  const host = raw.trim().toLowerCase()
  if (!host) return ''
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end > 0 ? host.slice(1, end) : ''
  }
  return host.replace(/:\d+$/, '')
}

const HOSTED_DEV_ALLOWED_HOSTS = new Set(
  (process.env.NG_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h && !h.includes('*')),
)

// Modeled on the server's isLoopbackTokenRequest(): real socket peer + Host +
// Origin + Sec-Fetch-Site, and reject any proxied/forwarded request. In the
// hosted dev preview (IS_HOSTED_PREVIEW with NODE_ENV !== 'production'), the
// container nginx rewrites Host to localhost:3000 and preserves the real host in
// X-Forwarded-Host after verifying user auth; allow ONLY exact allowlisted
// preview hosts or loopback requests where every forwarding hop is loopback.
function isLoopbackDevTokenRequest(req: any): boolean {
  if (process.env.NODE_ENV === 'production' || process.env.MIRA_STRICT_AUTH === '1') return false
  if (!isLoopbackIp(req?.socket?.remoteAddress)) return false
  const headers = req?.headers ?? {}
  if (
    String(headers['sec-fetch-site'] ?? '')
      .trim()
      .toLowerCase() === 'cross-site'
  ) {
    return false
  }
  const host = hostnameFromHostHeader(String(headers.host ?? ''))
  if (!host) return false
  const rawForwardedHost = String(headers['x-forwarded-host'] ?? '')
    .split(',')[0]
    .trim()
  const forwardedHost = rawForwardedHost ? hostnameFromHostHeader(rawForwardedHost) : ''
  const forwardedFor = String(headers['x-forwarded-for'] ?? '').trim()
  const realIp = String(headers['x-real-ip'] ?? '').trim()
  const hasForwarded = Boolean(
    forwardedFor || headers.forwarded || rawForwardedHost || realIp,
  )
  const allLoopbackHops = (() => {
    if (headers.forwarded) return false
    if (realIp && !isLoopbackIp(realIp)) return false
    if (!forwardedFor) return true
    const hops = forwardedFor
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean)
    return hops.length > 0 && hops.every((h) => isLoopbackIp(h))
  })()
  const origin = String(headers.origin ?? '').trim()
  const isLoopbackHostname = (h: string) =>
    DEV_LOOPBACK_HOSTS.has(h) || isLoopbackIp(h) || h === 'localhost'

  if (!hasForwarded && isLoopbackHostname(host)) {
    if (origin) {
      try {
        const u = new URL(origin)
        const h = u.hostname.toLowerCase()
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !isLoopbackHostname(h)) {
          return false
        }
      } catch {
        return false
      }
    }
    return true
  }

  if (IS_HOSTED_PREVIEW) {
    const effectiveHost = forwardedHost || host
    if (HOSTED_DEV_ALLOWED_HOSTS.size > 0 && HOSTED_DEV_ALLOWED_HOSTS.has(effectiveHost)) {
      if (origin) {
        try {
          const u = new URL(origin)
          const h = u.hostname.toLowerCase()
          if (
            (u.protocol !== 'http:' && u.protocol !== 'https:') ||
            !HOSTED_DEV_ALLOWED_HOSTS.has(h)
          ) {
            return false
          }
        } catch {
          return false
        }
      }
      return true
    }
    if (allLoopbackHops && isLoopbackHostname(effectiveHost) && isLoopbackHostname(host)) {
      if (origin) {
        try {
          const u = new URL(origin)
          const h = u.hostname.toLowerCase()
          if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !isLoopbackHostname(h)) {
            return false
          }
        } catch {
          return false
        }
      }
      return true
    }
  }

  return false
}

const mountTokenMiddlewares = (middlewares: any) => {
  if (process.env.NODE_ENV === 'production') return
  const sendToken = (req: any, res: any) => {
    if (req?.method !== 'GET' && req?.method !== 'HEAD') {
      res.statusCode = 405
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
      return
    }
    if (!isLoopbackDevTokenRequest(req)) {
      res.statusCode = 403
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(
        JSON.stringify({ ok: false, error: 'token endpoint is restricted to local development' }),
      )
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify({ ok: true, token: resolveActiveToken() }))
  }
  middlewares.use('/auth/token', sendToken)
  middlewares.use('/__mira/token', sendToken)
}

// Bind loopback by default. Set MIRA_WEB_HOST=0.0.0.0 (or run in a detected
// hosted preview) to expose the dev/preview server on other interfaces.
const WEB_HOST = process.env.MIRA_WEB_HOST?.trim() || (IS_HOSTED_PREVIEW ? '0.0.0.0' : '127.0.0.1')
const WEB_CORS_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
const WEB_ALLOWED_HOSTS = process.env.MIRA_WEB_ALLOWED_HOSTS
  ? process.env.MIRA_WEB_ALLOWED_HOSTS.split(',')
      .map((h) => h.trim())
      .filter(Boolean)
  : true

export default defineConfig({
  root: __dirname,
  customLogger: logger,
  // Never expose VITE_MIRA_TOKEN (or any other VITE_* var) to the client.
  // Only VITE_API_URL is read via import.meta.env in web source.
  envPrefix: ['VITE_API_URL'],
  plugins: [
    solid(),
    disableHmrClientPlugin,
    {
      name: 'mira-auth-token-endpoint',
      apply: 'serve',
      configureServer(server: any) {
        mountTokenMiddlewares(server.middlewares)
      },
    } as any,
  ],
  // GitHub Pages serves project sites under /<repo>/ — assets must resolve there.
  // Env override keeps other hosts (tunnel, PaaS, same-origin) on "/".
  base: process.env.VITE_BASE ?? '/',
  server: {
    port: Number(process.env.MIRA_WEB_PORT ?? 3000),
    host: WEB_HOST,
    strictPort: false,
    hmr: HMR_CONFIG,
    cors: { origin: WEB_CORS_ORIGIN },
    allowedHosts: WEB_ALLOWED_HOSTS,
    proxy: proxyConfig,
  },
  preview: {
    port: Number(process.env.MIRA_WEB_PORT ?? 3000),
    host: WEB_HOST,
    strictPort: false,
    cors: { origin: WEB_CORS_ORIGIN },
    allowedHosts: WEB_ALLOWED_HOSTS,
    proxy: proxyConfig,
  },
  build: {
    outDir: 'dist',
    target: 'esnext',
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/solid-js')) return 'solid'
          if (id.includes('node_modules')) return 'vendor'
        },
      },
    },
  },
})
