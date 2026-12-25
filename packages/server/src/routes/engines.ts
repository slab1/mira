/**
 * Engine Routes — exposes EngineRegistry (15 modular engines) via Hono.
 *
 * Security & Governance:
 * - Supports optional auth/RBAC deps matching Mira's route conventions (`requireAuth`, `resolveOwner`, `resolveRole`).
 * - Privileged mutations (`upgrade`, `rollback`) require `admin` role when role resolution is active.
 * - `benchmark` requires at least `operator` role when role resolution is active.
 * - Upgrades pass the candidate artifact atomically into `registry.upgrade(id, candidate)` instead of mutating shared staged state.
 * - Emits structured `Bus` events (`engine.health`, `engine.benchmark`, `engine.upgrade`, `engine.rollback`) when `bus` is wired.
 */

import type { Context, Hono } from 'hono'
import { isProduction } from '../auth/dev-mode.js'
import { roleAtLeast, type Role } from '../auth/roles.js'
import type { Bus } from '../bus/index.js'
import type { CandidateArtifact } from '../engines/artifact-upgrade.js'
import { enrichEngineHealthReport } from '../engines/diagnostics.js'
import type { BenchmarkReport, EngineRegistry, HealthReport } from '../engines/registry.js'
import type { JsonValue } from '../types/index.js'

export interface EngineRouteDeps {
  registry: EngineRegistry
  bus?: Bus
  requireAuth?: boolean
  resolveOwner?: (token: string) => string | undefined
  resolveRole?: (token: string) => Role
  getRoutingInfo?: () => { primary: string; fallback: string }
}

function bearerOf(header: string | undefined): string {
  if (!header) return ''
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  return m ? m[1].trim() : ''
}

function isCandidateLike(value: unknown): value is CandidateArtifact {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function mountEngineRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: EngineRouteDeps,
) {
  const { registry, bus } = deps
  const strictAuth = deps.requireAuth ?? (Boolean(deps.resolveOwner) || isProduction())

  const checkAccess = (
    c: Context<{ Variables: { requestId: string } }>,
    minRole?: Role,
  ):
    { ok: true; owner?: string; role?: Role } | { ok: false; status: 401 | 403; error: string } => {
    const token = bearerOf(c.req.header('Authorization'))

    if (deps.resolveOwner) {
      if (!token) {
        if (strictAuth) return { ok: false, status: 401, error: 'Authentication required' }
        return { ok: true }
      }
      const owner = deps.resolveOwner(token)
      if (!owner) {
        return { ok: false, status: 401, error: 'Invalid or expired credentials' }
      }
      const role = deps.resolveRole?.(token)
      if (minRole && role && !roleAtLeast(role, minRole)) {
        return { ok: false, status: 403, error: `Insufficient role: requires ${minRole}` }
      }
      return { ok: true, owner, role }
    }

    if (strictAuth) {
      return { ok: false, status: 401, error: 'Authentication required' }
    }
    return { ok: true }
  }

  const publish = (
    type: 'engine.health' | 'engine.benchmark' | 'engine.upgrade' | 'engine.rollback',
    payload: JsonValue,
  ) => {
    if (!bus) return
    try {
      bus.publish({
        type,
        payload,
        timestamp: Date.now(),
      })
    } catch {}
  }

  const routingInfo = () => {
    const info = deps.getRoutingInfo?.()
    return {
      primary: info?.primary?.trim() || 'openrouter',
      fallback: info?.fallback?.trim() || 'colibri',
    }
  }

  // GET /engines — list all engines
  app.get('/engines', (c) => {
    const auth = checkAccess(c)
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const { primary, fallback } = routingInfo()
    const engines = registry.list().map((e) => {
      const priorVersion = registry.priorOf(e.id) ?? null
      return {
        id: e.id,
        version: e.version,
        capabilities: e.capabilities,
        priorVersion,
        canRollback: priorVersion !== null,
      }
    })
    return c.json({
      ok: true,
      status: 'Implemented — 15 modular engines governed by EngineRegistry',
      count: engines.length,
      engines,
      primary,
      fallback,
      hardware: 'no local hardware required (colibri opportunistic)',
      timestamp: Date.now(),
    })
  })

  // GET /engines/:id/health
  app.get('/engines/:id/health', async (c) => {
    const auth = checkAccess(c)
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const id = c.req.param('id')
    const eng = registry.get(id)
    if (!eng) {
      if (id === 'registry') {
        const health = await registry.healthAll()
        const count = Object.keys(health).length
        const hasIssue = Object.values(health).some(
          (h) => h.status === 'unhealthy' || h.status === 'degraded',
        )
        const status = count === 0 ? 'unhealthy' : hasIssue ? 'degraded' : 'healthy'
        const report = enrichEngineHealthReport(
          {
            id: 'registry',
            version: '1.0.0',
            status,
            latencyMs: 0,
            message: `${count} modular engines governed`,
            timestamp: Date.now(),
            capabilities: ['registry-core', 'modular-discovery', 'versioning', 'rollback-control'],
          },
          health,
        )
        publish('engine.health', report as unknown as JsonValue)
        return c.json({ ok: true, id: 'registry', health: report })
      }
      return c.json({ error: 'not found', id }, 404)
    }
    let rawReport: HealthReport
    try {
      rawReport = await eng.health()
    } catch (e) {
      rawReport = {
        id,
        version: eng.version,
        status: 'unhealthy' as const,
        latencyMs: 0,
        message: String(e).slice(0, 500),
        timestamp: Date.now(),
        capabilities: eng.capabilities,
      }
    }
    const report = enrichEngineHealthReport(rawReport)
    publish('engine.health', report as unknown as JsonValue)
    return c.json({ ok: true, id, health: report })
  })

  // POST /engines/:id/benchmark
  app.post('/engines/:id/benchmark', async (c) => {
    const auth = checkAccess(c, 'operator')
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const id = c.req.param('id')
    const eng = registry.get(id)
    if (!eng) return c.json({ error: 'not found', id }, 404)
    let report: BenchmarkReport
    try {
      report = await eng.benchmark()
    } catch (e) {
      return c.json({ ok: false, id, error: String(e).slice(0, 500) }, 500)
    }
    const details =
      report.details && typeof report.details === 'object' && !Array.isArray(report.details)
        ? (report.details as Record<string, unknown>)
        : undefined
    const unavailable = details?.unavailable === true || details?.measured === false
    const passed = !unavailable && report.successRate >= 0.5
    const checks = Array.isArray(details?.checks) ? details.checks : undefined
    const enrichedReport = {
      ...report,
      passed,
      durationMs: report.latencyMs,
      scorePct: Math.round(report.successRate * 100),
      message:
        typeof details?.reason === 'string'
          ? details.reason
          : `${passed ? 'Benchmark passed' : 'Benchmark below threshold'} (${Math.round(report.successRate * 100)}% success, ${report.latencyMs}ms)`,
      ...(checks ? { checks } : {}),
    }
    publish('engine.benchmark', enrichedReport as unknown as JsonValue)
    return c.json({ ok: true, id, benchmark: enrichedReport })
  })

  // POST /engines/:id/upgrade
  app.post('/engines/:id/upgrade', async (c) => {
    const auth = checkAccess(c, 'admin')
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const id = c.req.param('id')
    const eng = registry.get(id)
    if (!eng) return c.json({ error: 'not found', id }, 404)
    try {
      const body = (await c.req.json().catch(() => null)) as {
        candidate?: unknown
      } | null
      let candidate: CandidateArtifact | undefined
      if (body && body.candidate !== undefined) {
        if (!isCandidateLike(body.candidate)) {
          return c.json(
            {
              ok: false,
              id,
              upgrade: { upgraded: false, reason: 'candidate must be an object' },
            },
            400,
          )
        }
        candidate = body.candidate
      }
      const result = await registry.upgrade(id, candidate)
      publish('engine.upgrade', {
        ...result,
        actor: auth.owner ?? null,
      } as unknown as JsonValue)
      return c.json({ ok: result.upgraded, id, upgrade: result }, result.upgraded ? 200 : 409)
    } catch (e) {
      return c.json({ error: String(e).slice(0, 500), id }, 500)
    }
  })

  // POST /engines/:id/rollback
  app.post('/engines/:id/rollback', async (c) => {
    const auth = checkAccess(c, 'admin')
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const id = c.req.param('id')
    const eng = registry.get(id)
    if (!eng) return c.json({ error: 'not found', id }, 404)
    if (!registry.priorOf(id)) {
      return c.json(
        { ok: false, error: 'no successful upgrade to roll back', id, rolledBack: false },
        409,
      )
    }
    const fromVersion = eng.version
    try {
      await registry.rollback(id)
    } catch (e) {
      return c.json({ error: String(e).slice(0, 500), id }, 500)
    }
    const payload = {
      id,
      fromVersion,
      toVersion: eng.version,
      priorVersion: registry.priorOf(id) ?? null,
      rolledBack: true,
      actor: auth.owner ?? null,
      timestamp: Date.now(),
    }
    publish('engine.rollback', payload as unknown as JsonValue)
    return c.json({ ok: true, id, rolledBack: true, version: eng.version })
  })

  // GET /engines/health — aggregated healthAll
  app.get('/engines/health', async (c) => {
    const auth = checkAccess(c)
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const health = await registry.healthAll()
    const count = Object.keys(health).length
    const hasIssue = Object.values(health).some(
      (h) => h.status === 'unhealthy' || h.status === 'degraded',
    )
    const status = count === 0 ? 'unhealthy' : hasIssue ? 'degraded' : 'healthy'
    const enrichedHealth: Record<string, unknown> = {}
    for (const [k, rep] of Object.entries(health)) {
      enrichedHealth[k] = enrichEngineHealthReport(rep)
    }
    enrichedHealth['registry'] = enrichEngineHealthReport(
      {
        id: 'registry',
        version: '1.0.0',
        status,
        latencyMs: 0,
        message: `${count} modular engines governed`,
        timestamp: Date.now(),
        capabilities: ['registry-core', 'modular-discovery', 'versioning', 'rollback-control'],
      },
      health,
    )
    publish('engine.health', {
      id: 'registry',
      count,
      status,
      timestamp: Date.now(),
    } as unknown as JsonValue)
    return c.json({ ok: true, count, health: enrichedHealth, timestamp: Date.now() })
  })

  // GET /engines/:id — single-engine descriptor (version + rollback availability)
  // Declared after /engines/health so the aggregate route is never shadowed.
  app.get('/engines/:id', (c) => {
    const auth = checkAccess(c)
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status)
    const id = c.req.param('id')
    const eng = registry.get(id)
    if (!eng) return c.json({ error: 'not found', id }, 404)
    const priorVersion = registry.priorOf(id) ?? null
    return c.json({
      ok: true,
      engine: {
        id: eng.id,
        version: eng.version,
        capabilities: eng.capabilities,
        priorVersion,
        canRollback: priorVersion !== null,
      },
    })
  })
}
