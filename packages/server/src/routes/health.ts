import type { Hono, Context } from 'hono'
import type { MiraConfig, JsonValue } from '../types/index.js'
import type { Bus } from '../bus/index.js'
import { DURATION_BUCKETS_SECONDS } from '../metrics.js'
import type { GatewayStats } from '../gateway/types.js'
import { describeCapabilities } from '../gateway/capabilities.js'
import { getConfig } from '../config/index.js'
import { isProduction } from '../auth/dev-mode.js'
import { choosePeerIP } from '../rate-limit.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', ''])

function normalizePeerIp(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase()
  if (!trimmed) return ''
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  // Strip IPv4-mapped IPv6 prefix (::ffff:127.0.0.1 -> 127.0.0.1)
  return unbracketed.startsWith('::ffff:') ? unbracketed.slice(7) : unbracketed
}

function isLoopbackIp(raw: string | null | undefined): boolean {
  const ip = normalizePeerIp(raw)
  if (!ip) return false
  if (ip === '::1') return true
  if (ip === '127.0.0.1') return true
  const v4 = ip.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!v4) return false
  return v4.slice(1).every((oct) => {
    const n = Number(oct)
    return n >= 0 && n <= 255
  })
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    return host === 'localhost' || isLoopbackIp(host)
  } catch {
    return false
  }
}

export function isLoopbackTokenRequest(
  c: Context,
  getBunServer?: () => ReturnType<typeof Bun.serve> | null,
): boolean {
  if (isProduction()) return false
  if (process.env.MIRA_STRICT_AUTH === '1') return false
  const bindHost = (process.env.HOST ?? '').trim().toLowerCase()
  if (bindHost && !LOOPBACK_HOSTS.has(bindHost)) return false

  // Reject cross-site browser requests and untrusted Origin headers.
  const fetchSite = (c.req.header('sec-fetch-site') ?? '').trim().toLowerCase()
  if (fetchSite === 'cross-site') return false
  const origin = (c.req.header('origin') ?? '').trim()
  if (origin && !isLoopbackOrigin(origin)) return false

  // Determine peer strictly from the real TCP socket address (never Host / forwarding headers alone).
  let socketPeer: string | null = null
  try {
    socketPeer = getBunServer?.()?.requestIP?.(c.req.raw as Request)?.address ?? null
  } catch {
    socketPeer = null
  }
  if (!socketPeer) return false

  const trustProxy = process.env.MIRA_TRUST_PROXY === '1'
  const forwardedFor = c.req.header('x-forwarded-for')
  const forwarded = c.req.header('forwarded')
  const forwardedHost = (c.req.header('x-forwarded-host') ?? '').trim()

  if (!trustProxy) {
    // Reject any forwarded/proxied headers and require socket peer to be loopback.
    if (forwardedFor || forwarded || forwardedHost) return false
    if (!isLoopbackIp(socketPeer)) return false
  } else {
    // Even with a trusted reverse proxy, socket peer itself AND every proxy hop
    // must be loopback — a client-injected left-most `127.0.0.1` in
    // `X-Forwarded-For: 127.0.0.1, 203.0.113.9` must never pass.
    if (!isLoopbackIp(socketPeer)) return false
    if (forwarded) return false
    if (forwardedFor) {
      const hops = forwardedFor
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean)
      if (hops.length === 0 || hops.some((hop) => !isLoopbackIp(hop))) return false
    }
    const realIp = (c.req.header('x-real-ip') ?? '').trim()
    if (realIp && !isLoopbackIp(realIp)) return false
    const clientIp = choosePeerIP({
      trustProxy: true,
      xForwardedFor: forwardedFor,
      xRealIp: realIp || undefined,
      socketPeer,
    })
    if (clientIp === 'unknown' || !isLoopbackIp(clientIp)) return false
  }

  // Defense-in-depth against DNS rebinding: Host (when sent) must also be loopback.
  const rawHost = (c.req.header('host') ?? '').split(',')[0].trim().toLowerCase()
  if (rawHost) {
    const bare = rawHost.startsWith('[')
      ? rawHost.replace(/\]:\d+$/, '').replace(/^\[|\]$/g, '')
      : rawHost.replace(/:\d+$/, '')
    if (!LOOPBACK_HOSTS.has(bare) && !isLoopbackIp(bare)) return false
  }
  return true
}

export function mountHealthRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: {
    GIT_SHA: string
    STARTED_AT: string
    tools: { count(): number }
    mcp: { count(): number }
    config: MiraConfig
    bus: Bus
    learning: { scheduler: { status(): JsonValue } }
    gateway: { stats(): GatewayStats }
    metrics: {
      httpRequestsTotal: Map<string, number>
      durationsByRoute: Map<string, number[]>
      durationSumByRoute: Map<string, number>
      httpRequestDurationSecondsSum: number
      httpRequestDurationSecondsCount: number
      activeSessions: number
    }
    TERMINAL_ENABLED: boolean
    TERMINAL_SANDBOX: boolean
    REQUIRED_TOKEN: string
    API_KEY_OWNERS: Map<string, string>
    CORS_ORIGIN_LIST: string[]
    getBunServer?: () => ReturnType<typeof Bun.serve> | null
  },
) {
  const { GIT_SHA, STARTED_AT } = deps
  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      version: '0.1.0',
      sha: GIT_SHA,
      startedAt: STARTED_AT,
      uptime: process.uptime(),
    }),
  )
  const handleDevTokenRequest = (c: Context) => {
    if (!isLoopbackTokenRequest(c, deps.getBunServer)) {
      return c.json({ ok: false, error: 'token endpoint is restricted to local development' }, 403)
    }
    c.header('Cache-Control', 'no-store')
    return c.json({
      ok: true,
      token: deps.REQUIRED_TOKEN || process.env.MIRA_TOKEN || '',
    })
  }
  app.get('/auth/token', handleDevTokenRequest)
  app.get('/__mira/token', handleDevTokenRequest)
  // Non-blocking colibri probe for /health (800ms cap, never fails health).
  // Skips loopback probing unless MIRA_COLIBRI_ENABLED=1 or COLI_BASE_URL is explicitly set
  // so unconfigured environments do not collide with unrelated local services.
  async function colibriStatus(): Promise<{ ok: boolean; baseURL: string; latencyMs?: number; error?: string }> {
    const defaultBase = process.env.COLI_BASE_URL?.trim() || 'http://127.0.0.1:8088/v1'
    try {
      const configuredBase =
        (deps.config as unknown as { provider?: Record<string, { options?: { baseURL?: string } }> }).provider
          ?.colibri?.options?.baseURL
      const raw = process.env.COLI_BASE_URL?.trim() || configuredBase || defaultBase
      const base = String(raw).replace(/\/$/, '').replace(/\/v1$/, '')
      const probeEnabled =
        process.env.MIRA_COLIBRI_ENABLED === '1' || Boolean(process.env.COLI_BASE_URL?.trim())
      if (!probeEnabled) {
        return { ok: false, baseURL: `${base}/v1`, error: 'disabled' }
      }
      const url = `${base}/v1/models`
      const t0 = Date.now()
      const ctl = new AbortController()
      const to = setTimeout(() => ctl.abort(), 800)
      try {
        const r = await fetch(url, { signal: ctl.signal })
        clearTimeout(to)
        return { ok: r.ok, baseURL: `${base}/v1`, latencyMs: Date.now() - t0, ...(r.ok ? {} : { error: `${r.status}` }) }
      } catch (e) {
        clearTimeout(to)
        const msg = e instanceof Error ? e.message : String(e)
        const isAbort = msg.includes('abort')
        return { ok: false, baseURL: `${base}/v1`, error: isAbort ? 'timeout' : 'unreachable' }
      }
    } catch {
      return { ok: false, baseURL: defaultBase, error: 'unreachable' }
    }
  }

  app.get('/health', async (c) => {
    const colibri = await colibriStatus()
    const mem = process.memoryUsage()
    const memoryRssMB = Math.round(mem.rss / (1024 * 1024))
    const warnMB = Number(process.env.MIRA_MEMORY_WARN_MB) || 2048
    return c.json({
      ok: true,
      version: '0.1.0',
      sha: GIT_SHA,
      startedAt: STARTED_AT,
      tools: deps.tools.count(),
      mcp: deps.mcp.count(),
      providers: Object.keys(deps.config.provider).length,
      colibri,
      terminal: { enabled: deps.TERMINAL_ENABLED, sandbox: deps.TERMINAL_SANDBOX },
      ws: {
        auth: !!(deps.REQUIRED_TOKEN || deps.API_KEY_OWNERS.size),
        cors: deps.CORS_ORIGIN_LIST.length ? deps.CORS_ORIGIN_LIST : ['*'],
      },
      uptime: process.uptime(),
      memory: mem,
      memoryRssMB,
      memoryPressure: memoryRssMB >= warnMB,
    })
  })
  // Helpers: extract lane/provider health if gateway is a routing gateway (has registry)
  function gatewayHealthSnapshot(): {
    lanes?: Record<string, unknown>
    providers?: Record<string, unknown>
    stats?: Record<string, unknown>
    costCap?: unknown
  } | null {
    try {
      const gwAny = deps.gateway as unknown as {
        registry?: {
          healthSnapshot?: () => {
            lanes: Record<string, unknown>
            providers: Record<string, unknown>
            stats: Record<string, unknown>
            costCap?: unknown
          }
          health?: () => Record<string, unknown>
          providersHealth?: () => Record<string, unknown>
          statsAll?: () => Record<string, unknown>
        }
      }
      if (gwAny.registry?.healthSnapshot) return gwAny.registry.healthSnapshot()
      if (gwAny.registry?.health) {
        return {
          lanes: gwAny.registry.health(),
          providers: (gwAny.registry.providersHealth?.() ?? {}) as Record<string, unknown>,
          stats: (gwAny.registry.statsAll?.() ?? {}) as Record<string, unknown>,
        }
      }
    } catch {}
    return null
  }

  app.get('/dev/health', (c) => {
    const snap = gatewayHealthSnapshot()
    return c.json({
      ok: true,
      version: '0.1.0',
      sha: GIT_SHA,
      startedAt: STARTED_AT,
      tools: deps.tools.count(),
      mcp: deps.mcp.count(),
      providers: Object.keys(deps.config.provider).length,
      terminal: { enabled: deps.TERMINAL_ENABLED, sandbox: deps.TERMINAL_SANDBOX },
      busHistory: deps.bus.recent(5).length,
      learning: deps.learning.scheduler.status(),
      gateway: deps.gateway.stats(),
      // Lane-aware gateway health (per-lane circuit, latency, failureCount, cooldownUntil, rateLimit, costCap)
      ...(snap
        ? {
            lanes: snap.lanes,
            providersHealth: snap.providers,
            laneStats: snap.stats,
            costCap: snap.costCap ?? (deps.config as unknown as { costCap?: unknown }).costCap,
          }
        : {}),
      uptime: process.uptime(),
    })
  })

  // Production standout: health per lane + per provider (circuit, latency, failureCount, cooldown, rateLimit)
  function gatewayHealthResponse() {
    const snap = gatewayHealthSnapshot()
    const stats = deps.gateway.stats()
    const costCap = (deps.config as unknown as { costCap?: unknown }).costCap
    const cfg = deps.config as MiraConfig & {
      model?: string
      routing?: { defaultProvider?: string; defaultModel?: string; lanes?: Record<string, string> }
      subgateways?: Record<string, { model?: string; enabled?: boolean }>
    }
    const resolvedAutoModel = (() => {
      try {
        const gwAny = deps.gateway as unknown as {
          router?: { resolveModel?: (ctx: { model?: string; task?: 'stream' }) => string }
        }
        return gwAny.router?.resolveModel?.({ model: 'auto', task: 'stream' }) ?? null
      } catch {
        return null
      }
    })()
    const routing = {
      model: cfg.model ?? 'auto',
      defaultProvider: cfg.routing?.defaultProvider ?? null,
      defaultModel: cfg.routing?.defaultModel ?? null,
      lanes: cfg.routing?.lanes ?? {},
      subgateways: Object.fromEntries(
        Object.entries(cfg.subgateways ?? {}).map(([k, v]) => [
          k,
          { model: v?.model ?? null, enabled: v?.enabled !== false },
        ]),
      ),
    }
    if (!snap) {
      return {
        ok: true,
        gateway: stats,
        costCap,
        routing,
        resolvedAutoModel,
        lanes: {} as Record<string, unknown>,
        providers: {} as Record<string, unknown>,
        timestamp: Date.now(),
      }
    }
    return {
      ok: true,
      gateway: stats,
      costCap: snap.costCap ?? costCap,
      routing,
      resolvedAutoModel,
      lanes: snap.lanes,
      providers: snap.providers,
      laneStats: snap.stats,
      timestamp: Date.now(),
    }
  }

  // Canonical: GET /gateway/health  — lane + provider health with circuit/rateLimit/costCap
  app.get('/gateway/health', (c) => c.json(gatewayHealthResponse()))
  // Capability-slot routing status (chat, reasoning, embed, compact, classify, extract) — secret-free
  app.get('/gateway/capabilities', async (c) => {
    const reg = (
      deps.gateway as {
        registry?: { providersHealth?: () => Record<string, { status?: string; state?: string }> }
      }
    )?.registry
    const liveConfig = (() => {
      try {
        return (getConfig() || deps.config) as MiraConfig
      } catch {
        return deps.config
      }
    })()
    return c.json(
      await describeCapabilities({
        config: liveConfig,
        providersHealth: reg?.providersHealth?.(),
      }),
    )
  })
  // Aliases required by spec: GET /provider/health and GET /providers/health
  app.get('/provider/health', (c) => c.json(gatewayHealthResponse()))
  app.get('/providers/health', (c) => c.json(gatewayHealthResponse()))
  // Back-compat singular alias for /provider/health when plural is expected
  app.get('/provider', (c) => c.json(gatewayHealthResponse()))
  app.get('/dev/cost', (c) => {
    const stats = deps.gateway.stats()
    const costCap = (deps.config as any).costCap
    return c.json({
      ok: true,
      gateway: {
        costUSD: stats.costUSD,
        requests: stats.requests,
        inputTokens: stats.inputTokens,
        outputTokens: stats.outputTokens,
        byModel: stats.byModel,
      },
      costCap,
      activeSessions: deps.metrics.activeSessions,
      timestamp: Date.now(),
    })
  })
  app.get('/metrics', async (c) => {
    const gatewayStats = deps.gateway.stats() as { costUSD: number }
    const cost = gatewayStats.costUSD
    const activeSessions = deps.metrics.activeSessions
    let out = ''
    out += '# HELP http_requests_total Total HTTP requests\n# TYPE http_requests_total counter\n'
    for (const [key, val] of deps.metrics.httpRequestsTotal) {
      const parts = key.split(' ')
      const method = parts[0]
      const status = parts[parts.length - 1]
      const route = parts.slice(1, -1).join(' ')
      out += `http_requests_total{method="${method}",route="${route}",status="${status}"} ${val}\n`
    }
    out +=
      '# HELP http_request_duration_seconds HTTP request duration seconds\n# TYPE http_request_duration_seconds histogram\n'
    // Real per-route histogram: cumulative bucket counts reflect the actual latency
    // distribution (not a degenerate flat line). +Inf bucket is implicit; emitted
    // explicitly as `sum`-independent count for Prometheus correctness.
    for (const [routeKey, buckets] of deps.metrics.durationsByRoute) {
      const parts = routeKey.split(' ')
      const method = parts[0]
      const route = parts.slice(1).join(' ')
      let cumulative = 0
      for (let i = 0; i < DURATION_BUCKETS_SECONDS.length; i++) {
        cumulative += buckets[i] ?? 0
        out += `http_request_duration_seconds_bucket{method="${method}",route="${route}",le="${DURATION_BUCKETS_SECONDS[i]}"} ${cumulative}\n`
      }
      cumulative += buckets[DURATION_BUCKETS_SECONDS.length] ?? 0
      out += `http_request_duration_seconds_bucket{method="${method}",route="${route}",le="+Inf"} ${cumulative}\n`
      const routeSum = deps.metrics.durationSumByRoute.get(routeKey) ?? 0
      out += `http_request_duration_seconds_sum{method="${method}",route="${route}"} ${routeSum}\n`
      out += `http_request_duration_seconds_count{method="${method}",route="${route}"} ${cumulative}\n`
    }
    out += `http_request_duration_seconds_sum ${deps.metrics.httpRequestDurationSecondsSum}\n`
    out += `http_request_duration_seconds_count ${deps.metrics.httpRequestDurationSecondsCount}\n`
    out += '# HELP active_sessions Number of active sessions\n# TYPE active_sessions gauge\n'
    out += `active_sessions ${activeSessions}\n`
    out += '# HELP gateway_cost_total Total gateway cost USD\n# TYPE gateway_cost_total counter\n'
    out += `gateway_cost_total ${cost}\n`
    return c.text(out, 200, { 'Content-Type': 'text/plain; version=0.0.4' })
  })
}
