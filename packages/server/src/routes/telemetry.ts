/**
 * Telemetry & Trace Replay Routes
 *
 * Exposes GenAI (`gen_ai.*`) traces, span waterfalls, deterministic trace replay,
 * and versioned multi-dimension cost attribution with strict RBAC + ownership checks.
 */

import type { Hono, Context } from 'hono'
import { z } from 'zod'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import type { Role } from '../auth/roles.js'
import { sessionVisibleTo } from '../auth/session-access.js'
import { sessions } from '../storage/schema.js'
import { eq } from 'drizzle-orm'
import { getGenAITracer, type GenAITraceRecord } from '../telemetry/genai-tracer.js'
import { getCostTracker, PRICING_CATALOG_VERSION } from '../cost/tracker.js'
import type { BusEventType } from '../types/index.js'

export interface TelemetryRouteDeps {
  db: MiraDB
  bus?: Bus
  resolveOwner?: (token: string) => string | undefined
  resolveRole?: (token: string) => Role
  bearerOf?: (header?: string) => string
  orgOfOwner?: (owner: string | null | undefined) => string | undefined
  OWNERSHIP_ENABLED?: boolean | (() => boolean)
}

const replayBodySchema = z
  .object({
    overrideModel: z.string().min(1).max(160).optional(),
  })
  .optional()

export function mountTelemetryRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: TelemetryRouteDeps,
) {
  const tracer = getGenAITracer(deps.db)

  const callerIdentity = (c: Context) => {
    const bearer = deps.bearerOf ? deps.bearerOf(c.req.header('Authorization')) : ''
    const owner = deps.resolveOwner && bearer ? deps.resolveOwner(bearer) : undefined
    const role: Role = deps.resolveRole && bearer ? deps.resolveRole(bearer) : 'operator'
    const ownershipOn =
      typeof deps.OWNERSHIP_ENABLED === 'function'
        ? deps.OWNERSHIP_ENABLED()
        : Boolean(deps.OWNERSHIP_ENABLED)
    return { bearer, owner, role, ownershipOn }
  }

  const canAccessSession = async (sessionId: string | undefined, owner: string | undefined, ownershipOn: boolean): Promise<boolean> => {
    if (!ownershipOn || !owner) return true
    if (!sessionId) return true
    const row = await deps.db.query.sessions.findFirst({
      where: eq(sessions.id, sessionId),
    })
    if (!row) return false
    return sessionVisibleTo(
      { ownerID: row.ownerID ?? null, orgID: row.orgID ?? null },
      owner,
      deps.orgOfOwner ?? (() => undefined),
    )
  }

  // GET /telemetry/traces?sessionID=xxx&limit=50
  app.get('/telemetry/traces', async (c) => {
    const sessionId = c.req.query('sessionID') ?? c.req.query('sessionId') ?? undefined
    const limitRaw = Number(c.req.query('limit') ?? 30)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 30
    const { owner, ownershipOn } = callerIdentity(c)

    if (sessionId && !(await canAccessSession(sessionId, owner, ownershipOn))) {
      return c.json({ error: 'session not found' }, 404)
    }

    const raw = tracer.listTraces({ sessionId, limit: limit * 2 })
    const visible: GenAITraceRecord[] = []
    for (const tr of raw) {
      if (await canAccessSession(tr.sessionId, owner, ownershipOn)) {
        visible.push(tr)
      }
      if (visible.length >= limit) break
    }
    return c.json({ traces: visible, count: visible.length })
  })

  // GET /telemetry/traces/:traceId
  app.get('/telemetry/traces/:traceId', async (c) => {
    const traceId = c.req.param('traceId')
    if (!traceId) return c.json({ error: 'traceId required' }, 400)
    const tr = tracer.getTrace(traceId)
    if (!tr) return c.json({ error: 'trace not found' }, 404)
    const { owner, ownershipOn } = callerIdentity(c)
    if (!(await canAccessSession(tr.sessionId, owner, ownershipOn))) {
      return c.json({ error: 'trace not found' }, 404)
    }
    const snapshot = tracer.getReplaySnapshot(traceId)
    return c.json({
      trace: tr,
      hasReplaySnapshot: Boolean(snapshot),
      snapshotSummary: snapshot
        ? {
            systemPromptHash: snapshot.systemPromptHash,
            gitHead: snapshot.gitHead ?? null,
            toolCallsCount: snapshot.toolCalls.length,
            retrievedMemoryCount: snapshot.retrievedMemoryIds.length,
            capturedAt: snapshot.capturedAt,
          }
        : null,
    })
  })

  // POST /telemetry/traces/:traceId/replay
  app.post('/telemetry/traces/:traceId/replay', async (c) => {
    const { owner, role, ownershipOn } = callerIdentity(c)
    if (role === 'viewer') {
      return c.json({ error: 'Viewer role cannot execute trace replay' }, 403)
    }
    const traceId = c.req.param('traceId')
    if (!traceId) return c.json({ error: 'traceId required' }, 400)
    const tr = tracer.getTrace(traceId)
    if (!tr) return c.json({ error: 'trace not found' }, 404)
    if (!(await canAccessSession(tr.sessionId, owner, ownershipOn))) {
      return c.json({ error: 'trace not found' }, 404)
    }

    const bodyRaw = await c.req.json().catch(() => undefined)
    const parsed = replayBodySchema.safeParse(bodyRaw)
    if (!parsed.success) {
      return c.json({ error: 'invalid replay parameters' }, 400)
    }

    const report = tracer.replayTrace(traceId, {
      overrideModel: parsed.data?.overrideModel,
    })
    if (!report) {
      return c.json({ error: 'replay snapshot unavailable for this trace' }, 404)
    }

    deps.bus?.publish({
      type: 'telemetry.trace.replayed' as BusEventType,
      sessionID: report.sessionId,
      payload: {
        traceId: report.traceId,
        replayModel: report.replayModel,
        deterministicMatch: report.deterministicMatch,
        costDeltaUSD: report.costDeltaUSD,
      },
      timestamp: Date.now(),
    })

    return c.json(report)
  })

  // GET /telemetry/cost?tenantId=default&period=day|week|month|all
  app.get('/telemetry/cost', async (c) => {
    const tenantId = c.req.query('tenantId')?.trim() || 'default'
    const periodParam = c.req.query('period')
    const period: 'day' | 'week' | 'month' | 'all' =
      periodParam === 'day' || periodParam === 'week' || periodParam === 'month' ? periodParam : 'all'
    const tracker = getCostTracker()
    const report = tracker.getCostReport(tenantId, period)
    const attribution = tracker.getAttributionBreakdown(tenantId, period)
    const circuitBreaker = tracker.checkBudgetCircuitBreaker(tenantId)
    return c.json({
      pricingVersion: PRICING_CATALOG_VERSION,
      report,
      attribution,
      circuitBreaker,
    })
  })
}
