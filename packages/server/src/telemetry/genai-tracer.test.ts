import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { resetGenAITracer, getGenAITracer } from './genai-tracer.js'
import { initLangfuse } from './langfuse.js'
import { mountTelemetryRoutes } from '../routes/telemetry.js'
import { getCostTracker, resetCostTracker, PRICING_CATALOG_VERSION } from '../cost/tracker.js'
import { Bus } from '../bus/index.js'

describe('GenAI Telemetry, PII Redaction, Replay, & Cost Attribution', () => {
  let db: ReturnType<typeof createDatabase>
  const savedCapture = process.env.MIRA_TELEMETRY_CAPTURE_CONTENT

  beforeEach(async () => {
    delete process.env.MIRA_TELEMETRY_CAPTURE_CONTENT
    resetGenAITracer()
    resetCostTracker()
    db = createDatabase(':memory:')
    await migrate(db)
  })

  afterEach(() => {
    if (savedCapture === undefined) delete process.env.MIRA_TELEMETRY_CAPTURE_CONTENT
    else process.env.MIRA_TELEMETRY_CAPTURE_CONTENT = savedCapture
    resetGenAITracer()
    resetCostTracker()
    try {
      db.sqlite.close()
    } catch {}
  })

  test('redacts prompts, completions, and secret tokens when captureContent=false', () => {
    const lf = initLangfuse(db)
    const handle = lf.trace('agent.turn', {
      sessionId: 'sess_redact',
      agent: 'build',
      model: 'claude-sonnet-4',
    })
    const span = handle.span('tool.call', {
      'gen_ai.tool.name': 'bash',
      'gen_ai.prompt': 'secret prompt body',
      'gen_ai.completion': 'secret completion output',
      command: 'curl -H "Authorization: Bearer sk-1234567890abcdef1234567890" https://api.example.com',
    })
    handle.endSpan(span, { status: 'ok' })
    handle.end({ inputTokens: 1200, outputTokens: 400, status: 'ok' })

    const loaded = getGenAITracer(db).getTrace(handle.traceId)
    expect(loaded).toBeTruthy()
    expect(loaded?.scrubbed).toBe(true)
    expect(loaded?.captureContent).toBe(false)
    const toolSpan = loaded?.spans.find((s) => s.name === 'tool.call')
    expect(toolSpan).toBeTruthy()
    expect(String(toolSpan?.attributes['gen_ai.prompt'])).toContain('[REDACTED')
    expect(String(toolSpan?.attributes['gen_ai.completion'])).toContain('[REDACTED')
    expect(String(toolSpan?.attributes['command'])).not.toContain('sk-1234567890abcdef1234567890')
  })

  test('saves replay snapshot and computes deterministic model-override cost delta', () => {
    const tracer = getGenAITracer(db)
    const tr = tracer.startTrace({
      traceId: 'tr_replay_1',
      sessionId: 'sess_r1',
      agent: 'architect',
      model: 'claude-opus-4',
    })
    const sp = tracer.startSpan(tr.traceId, 'tool.call', { 'gen_ai.tool.name': 'read' })
    tracer.endSpan(sp, { status: 'ok' })
    tracer.finishTrace(tr.traceId, { inputTokens: 10000, outputTokens: 5000, status: 'ok' })
    tracer.saveReplaySnapshot({
      traceId: tr.traceId,
      sessionId: 'sess_r1',
      model: 'claude-opus-4',
      agent: 'architect',
      systemPrompt: 'You are Mira.',
      userPrompt: 'Analyze server auth with token sk-ant-api03-secretvalue123456789',
      retrievedMemoryIds: ['mem_1'],
      toolCalls: [
        {
          step: 1,
          tool: 'read',
          args: { path: 'packages/server/src/index.ts' },
          result: { ok: true },
          isError: false,
          durationMs: 14,
        },
      ],
      finalOutputPreview: 'Done.',
      inputTokens: 10000,
      outputTokens: 5000,
      costUSD: 0.525,
    })

    const snap = tracer.getReplaySnapshot(tr.traceId)
    expect(snap).toBeTruthy()
    expect(snap?.userPrompt).not.toContain('sk-ant-api03-secretvalue123456789')

    const exactReplay = tracer.replayTrace(tr.traceId)
    expect(exactReplay).toBeTruthy()
    expect(exactReplay?.deterministicMatch).toBe(true)
    expect(exactReplay?.mode).toBe('deterministic-dry-run')
    expect(exactReplay?.totalSteps).toBe(1)

    const projected = tracer.replayTrace(tr.traceId, {
      overrideModel: 'google/gemini-3.5-flash-lite',
    })
    expect(projected).toBeTruthy()
    expect(projected?.deterministicMatch).toBe(false)
    expect(projected?.mode).toBe('model-projection')
    expect(projected?.totalSteps).toBe(1)
    expect(projected?.costDeltaUSD).toBeLessThan(0)
  })

  test('telemetry HTTP routes enforce viewer RBAC on replay and expose cost attribution', async () => {
    const tracer = getGenAITracer(db)
    const tr = tracer.startTrace({
      traceId: 'tr_http_1',
      sessionId: 'sess_http_1',
      agent: 'build',
      model: 'google/gemini-3.5-flash-lite',
    })
    tracer.finishTrace(tr.traceId, { inputTokens: 2000, outputTokens: 500, status: 'ok' })
    tracer.saveReplaySnapshot({
      traceId: tr.traceId,
      sessionId: 'sess_http_1',
      model: 'google/gemini-3.5-flash-lite',
      systemPrompt: 'sys',
      userPrompt: 'hello',
      retrievedMemoryIds: [],
      toolCalls: [{ step: 1, tool: 'grep', args: { pattern: 'foo' }, isError: false, durationMs: 9 }],
      inputTokens: 2000,
      outputTokens: 500,
      costUSD: 0.0135,
    })

    getCostTracker({ dbPath: ':memory:' }).attributeModelCost({
      tenantId: 'default',
      model: 'google/gemini-3.5-flash-lite',
      agent: 'build',
      sessionId: 'sess_http_1',
      inputTokens: 2000,
      outputTokens: 500,
    })

    const bus = new Bus()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountTelemetryRoutes(app, {
      db,
      bus,
      bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : ''),
      resolveRole: (t) => (t === 'viewer-tok' ? 'viewer' : 'operator'),
      OWNERSHIP_ENABLED: false,
    })

    const listRes = await app.request('/telemetry/traces')
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { traces: Array<{ traceId: string }> }
    expect(listJson.traces.some((t) => t.traceId === 'tr_http_1')).toBe(true)

    const viewerReplay = await app.request('/telemetry/traces/tr_http_1/replay', {
      method: 'POST',
      headers: { Authorization: 'Bearer viewer-tok' },
      body: JSON.stringify({}),
    })
    expect(viewerReplay.status).toBe(403)

    const okReplay = await app.request('/telemetry/traces/tr_http_1/replay', {
      method: 'POST',
      headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ overrideModel: 'gpt-4o-mini' }),
    })
    expect(okReplay.status).toBe(200)
    const replayJson = (await okReplay.json()) as { traceId: string; replayModel: string }
    expect(replayJson.traceId).toBe('tr_http_1')
    expect(replayJson.replayModel).toBe('gpt-4o-mini')

    const costRes = await app.request('/telemetry/cost?tenantId=default&period=all')
    expect(costRes.status).toBe(200)
    const costJson = (await costRes.json()) as {
      pricingVersion: string
      attribution: { byModel: Record<string, { usd: number }>; byAgent: Record<string, { usd: number }> }
      circuitBreaker: { tripped: boolean; thresholdPct: number }
    }
    expect(costJson.pricingVersion).toBe(PRICING_CATALOG_VERSION)
    expect(costJson.attribution.byModel['google/gemini-3.5-flash-lite']?.usd).toBeGreaterThan(0)
    expect(costJson.attribution.byAgent['build']?.usd).toBeGreaterThan(0)
    expect(costJson.circuitBreaker.tripped).toBe(false)
  })
})
