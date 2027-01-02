import type { Hono, Context } from 'hono'
import { cors } from 'hono/cors'
import type { JsonValue } from '../types/index.js'
import { MetricsCollector } from '../metrics.js'
import {
  RATE_LIMIT_CAPACITY,
  RATE_LIMIT_SSE_CAPACITY,
  choosePeerIP,
  isSSERoute,
} from '../rate-limit.js'
import { isProduction } from '../auth/dev-mode.js'
import { createProtocolVersionMiddleware } from './protocol-version.js'

export interface MiddlewareDeps {
  CORS_ORIGIN_LIST: string[]
  REQUIRED_TOKEN: string
  API_KEY_OWNERS: Map<string, string>
  resolveOwner: (t: string) => string | undefined
  /** RBAC (P3.1): role for a bearer token */
  resolveRole?: (t: string) => import('../auth/roles.js').Role
  bearerOf: (h?: string) => string
  /** Mutable ref — set by Bun.serve fetch handler */
  getBunServer: () => ReturnType<typeof Bun.serve> | null
}

export function mountMiddleware(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: MiddlewareDeps,
) {
  const {
    CORS_ORIGIN_LIST,
    REQUIRED_TOKEN,
    API_KEY_OWNERS,
    resolveOwner,
    resolveRole,
    bearerOf,
    getBunServer,
  } = deps

  // Metrics collector — bounded cardinality (LRU-evicted) + real per-route histograms.
  const metrics = new MetricsCollector()

  // API schema versioning & backward-compatible client negotiation (Gap 18)
  app.use('*', createProtocolVersionMiddleware())

  // Security: CORS origin allowlist
  // When the list is empty (dev/default), reflect any localhost/127.0.0.1 origin so
  // a Vite dev server on a different port can reach the API directly.
  // When an explicit list is configured (prod), only origins in the list are
  // allowed; localhost is denied unless MIRA_ALLOW_LOCALHOST=1.
  const isVscodeOrigin = (origin: string): boolean =>
    !/[\r\n\s]/.test(origin) &&
    (origin.startsWith('vscode-webview://') ||
      origin.startsWith('vscode-file://') ||
      origin.startsWith('vscode:'))
  const isLocalDevOrigin = (origin: string): boolean => {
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
  const normalizedAllowSet = new Set(
    CORS_ORIGIN_LIST.map((o) => {
      try {
        return new URL(o).origin
      } catch {
        return o
      }
    }),
  )
  const corsOrigin =
    CORS_ORIGIN_LIST.length > 0
      ? {
          // Prod: allow only origins in CORS_ORIGIN_LIST (normalized) or
          // localhost when explicitly gated by MIRA_ALLOW_LOCALHOST=1.
          // vscode-webview:// always allowed. Return normalized origin to prevent header-smuggling.
          origin: (origin: string | undefined) => {
            if (!origin) return ''
            if (isVscodeOrigin(origin)) return origin
            // No hosting-provider wildcards here: anyone can publish a page on
            // *.run.app / *.trycloudflare.com / *.github.dev, so only the explicit
            // allowlist (or MIRA_ALLOW_LOCALHOST=1) is trusted in production.
            let normalized: string
            try {
              normalized = new URL(origin).origin
            } catch {
              return ''
            }
            if (normalizedAllowSet.has(normalized)) return normalized
            if (isLocalDevOrigin(origin) && process.env.MIRA_ALLOW_LOCALHOST === '1')
              return normalized
            return ''
          },
        }
      : {
          // Dev default (empty list): reflect localhost + vscode via normalized origin.
          // Tunnel wildcards require explicit opt-in (MIRA_ALLOW_TUNNEL_ORIGINS=1).
          // Preserve header-smuggling protection by returning u.origin.
          origin: (origin: string | undefined) => {
            if (!origin) return ''
            if (isVscodeOrigin(origin)) return origin
            const allowTunnels = process.env.MIRA_ALLOW_TUNNEL_ORIGINS === '1'
            try {
              const u = new URL(origin)
              const h = u.hostname.toLowerCase()
              if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1') {
                return u.origin
              }
              if (
                allowTunnels &&
                (h.endsWith('.run.app') ||
                  h.endsWith('.trycloudflare.com') ||
                  h.endsWith('.github.dev') ||
                  h.endsWith('.app.github.dev'))
              ) {
                return u.origin
              }
            } catch {}
            if (!isLocalDevOrigin(origin)) return ''
            try {
              const u = new URL(origin)
              return u.origin
            } catch {
              return ''
            }
          },
        }
  app.use('*', cors(corsOrigin))

  // Assign a stable request id once per request and baseline HTTP security headers
  app.use('*', (c: Context, next: () => Promise<void>) => {
    const requestId = c.get('requestId') ?? crypto.randomUUID()
    c.set('requestId', requestId)
    c.header('X-Request-Id', requestId)
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Frame-Options', 'DENY')
    c.header(
      'Content-Security-Policy',
      process.env.MIRA_WEB_CSP?.trim() ||
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob: data:; connect-src 'self' https: wss: http: ws:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    )
    return next()
  })

  // OpenTelemetry tracer middleware
  let cachedTracer: {
    startSpan: (
      name: string,
      opts?: JsonValue,
    ) => { setAttribute: (k: string, v: JsonValue) => void; end: () => void }
  } | null = null
  let otelFailed = false
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    import('@opentelemetry/api')
      .then(({ trace }) => {
        cachedTracer = trace.getTracer('mira-server') as typeof cachedTracer
      })
      .catch(() => {
        otelFailed = true
      })
  }
  app.use('*', async (c: Context, next: () => Promise<void>) => {
    if (!cachedTracer || otelFailed) return await next()
    const tracer = cachedTracer
    const span = tracer.startSpan('http.request', {
      attributes: {
        'http.method': c.req.method,
        'http.route': c.req.path,
        request_id: c.get('requestId'),
      },
    })
    try {
      await next()
      span.setAttribute('http.status_code', c.res.status)
    } finally {
      span.end()
    }
  })

  // Security: optional bearer-token gate
  // /webhooks/github is HMAC-signed (X-Hub-Signature-256), not bearer-authed.
  // /healthz stays public so orchestrators and uptime probes need no credential.
  // /metrics is deliberately NOT public: it exposes per-route request counts,
  // latency histograms, gateway spend (gateway_cost_total) and active_sessions.
  // Scrapers must send a bearer token. Deployments with no credentials configured
  // are unaffected — the whole gate below is skipped when REQUIRED_TOKEN is empty
  // and no API keys are issued.
  const PUBLIC_PATHS = new Set(
    isProduction() || process.env.MIRA_STRICT_AUTH === '1'
      ? ['/healthz', '/webhooks/github']
      : ['/healthz', '/webhooks/github', '/auth/token', '/__mira/token'],
  )
  const isPublicUiPath = (p: string) => {
    // Normalize traversal: /assets/../session -> /session (not public) (P3-5)
    let normalized = p
    try {
      normalized = new URL(`http://x${p}`).pathname
    } catch {}
    // Decode and re-normalize to catch encoded traversal
    try {
      const decoded = decodeURIComponent(normalized)
      if (decoded !== normalized) normalized = new URL(`http://x${decoded}`).pathname
    } catch {}
    if (normalized.includes('..')) return false
    return (
      normalized === '/' ||
      normalized.startsWith('/assets/') ||
      // Production web build is served under Vite `base: '/mira/'` — its
      // <script>/<link> tags cannot carry bearer tokens, so the whole
      // subtree must be public (2026-09-21: assets 401'd → black screen).
      normalized === '/mira' ||
      normalized.startsWith('/mira/') ||
      normalized === '/favicon.ico' ||
      normalized === '/robots.txt' ||
      normalized === '/vite.svg'
    )
  }
  if (REQUIRED_TOKEN || API_KEY_OWNERS.size > 0) {
    app.use('*', async (c: Context, next: () => Promise<void>) => {
      // Normalize pathname via URL to prevent /assets/../session bypass (P3-5)
      let normalizedPath = c.req.path
      try {
        normalizedPath = new URL(c.req.url).pathname
      } catch {}
      if (PUBLIC_PATHS.has(normalizedPath) || isPublicUiPath(normalizedPath)) return await next()
      const bearer = bearerOf(c.req.header('Authorization'))
      if (!resolveOwner(bearer)) return c.json({ error: 'unauthorized' }, 401)
      // RBAC (P3.1): viewer is read-only — block mutating methods. GET/HEAD/
      // OPTIONS pass so viewers can read everything; writes 403.
      if (
        resolveRole &&
        resolveRole(bearer) === 'viewer' &&
        !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)
      ) {
        return c.json({ error: 'forbidden: viewer role is read-only' }, 403)
      }
      await next()
    })
  }

  // Body-size limit
  const MAX_BODY_BYTES = Number(process.env.MIRA_MAX_BODY_BYTES ?? 5 * 1024 * 1024)
  // voice.ts accepts up to 15MB decoded audio; allow overhead for base64 JSON / multipart.
  const MAX_VOICE_BODY_BYTES = Math.max(MAX_BODY_BYTES, 22 * 1024 * 1024)
  const bodyExceedsLimit = async (
    body: ReadableStream<Uint8Array> | null,
    limit: number,
  ): Promise<boolean> => {
    if (!body) return false
    const reader = body.getReader()
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return false
        total += value.byteLength
        if (total > limit) return true
      }
    } catch {
      return false
    } finally {
      try {
        await reader.cancel()
      } catch {}
    }
  }
  app.use('*', async (c: Context, next: () => Promise<void>) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return await next()
    const path = new URL(c.req.url).pathname
    const effectiveLimit =
      c.req.method === 'POST' && path === '/voice/transcribe'
        ? MAX_VOICE_BODY_BYTES
        : MAX_BODY_BYTES
    const cl = c.req.header('content-length')
    if (cl && Number(cl) > effectiveLimit) {
      return c.json({ error: 'payload too large', limit: effectiveLimit }, 413)
    }
    if (!cl) {
      if (path.startsWith('/health') || path === '/metrics') return await next()
      const body = c.req.raw.body
      if (body && (await bodyExceedsLimit(body, effectiveLimit))) {
        return c.json({ error: 'payload too large', limit: effectiveLimit }, 413)
      }
    }
    await next()
  })

  // Rate limiting — token bucket per IP, 100 req/min
  const RATE_LIMIT_WINDOW_MS = 60_000
  const RATE_LIMIT_SKIP = new Set(['/health', '/dev/health', '/healthz', '/metrics'])
  const rateLimitBuckets = new Map<string, { tokens: number; last: number }>()
  const RATE_LIMIT_BUCKET_TTL_MS = 10 * 60_000
  const rateLimitCleanup = setInterval(() => {
    const cutoff = Date.now() - RATE_LIMIT_BUCKET_TTL_MS
    for (const [ip, bucket] of rateLimitBuckets) {
      if (bucket.last < cutoff) rateLimitBuckets.delete(ip)
    }
  }, 60_000)
  rateLimitCleanup.unref?.()
  const TRUST_PROXY = process.env.MIRA_TRUST_PROXY === '1'
  function peerAddress(c: Context): string {
    return choosePeerIP({
      trustProxy: TRUST_PROXY,
      xForwardedFor: c.req.header('x-forwarded-for'),
      xRealIp: c.req.header('x-real-ip'),
      socketPeer: (() => {
        try {
          const ip = getBunServer()?.requestIP?.(c.req.raw as Request)
          return ip?.address ?? null
        } catch {
          return null
        }
      })(),
    })
  }
  function sseRoute(c: Context): boolean {
    return isSSERoute(c.req.method, c.req.path)
  }
  app.use('*', async (c: Context, next: () => Promise<void>) => {
    const path = new URL(c.req.url).pathname
    if (RATE_LIMIT_SKIP.has(path)) return await next()
    const sse = sseRoute(c)
    const key = (sse ? 'sse:' : '') + peerAddress(c)
    const capacity = sse ? RATE_LIMIT_SSE_CAPACITY : RATE_LIMIT_CAPACITY
    const now = Date.now()
    let bucket = rateLimitBuckets.get(key)
    if (!bucket) {
      bucket = { tokens: capacity, last: now }
      rateLimitBuckets.set(key, bucket)
    }
    const elapsed = now - bucket.last
    if (elapsed > 0) {
      const refill = (elapsed / RATE_LIMIT_WINDOW_MS) * capacity
      bucket.tokens = Math.min(capacity, bucket.tokens + refill)
      bucket.last = now
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      await next()
      c.res.headers.set('X-RateLimit-Limit', String(capacity))
      c.res.headers.set('X-RateLimit-Remaining', String(Math.floor(bucket.tokens)))
    } else {
      const refillPerMs = capacity / RATE_LIMIT_WINDOW_MS
      const retryAfterSec = Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerMs / 1000))
      const res = c.json({ error: 'Too Many Requests' }, 429)
      res.headers.set('Retry-After', String(retryAfterSec))
      res.headers.set('X-RateLimit-Limit', String(capacity))
      res.headers.set('X-RateLimit-Remaining', '0')
      return res
    }
  })

  // Metrics middleware
  const metricPath = (p: string): string =>
    p
      .split('/')
      .map((seg) =>
        seg.length > 16 || /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(seg) ? ':id' : seg,
      )
      .join('/')
  app.use('*', async (c: Context, next: () => Promise<void>) => {
    const start = Date.now()
    await next()
    const durationSec = (Date.now() - start) / 1000
    const method = c.req.method
    const path = metricPath(c.req.path)
    const status = c.res.status
    metrics.record(method, path, status, durationSec)
    if (method === 'POST' && path === '/session' && status === 201) metrics.activeSessions += 1
    if (method === 'DELETE' && path.startsWith('/session/') && status === 200)
      metrics.activeSessions = Math.max(0, metrics.activeSessions - 1)
  })

  // Error handler
  app.onError((err: Error, c: Context) => {
    if (c.get('requestId')) c.header('X-Request-Id', c.get('requestId'))
    console.error(`[mira] ${c.req.method} ${c.req.path} error:`, err)
    return c.json({ error: 'internal error' }, 500)
  })

  return { metrics, rateLimitCleanup }
}
