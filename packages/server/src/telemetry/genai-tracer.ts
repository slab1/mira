/**
 * OpenTelemetry GenAI (gen_ai.*) Tracer & Deterministic Trace Replay Store
 *
 * Replaces Mira's placeholder telemetry stub with structured GenAI semantic-convention
 * spans (`agent.turn`, `agent.delegate`, `tool.call`, `mcp.request`, `codegraph.query`,
 * `rag.retrieve`, `sandbox.exec`, `canary.evaluate`), mandatory PII/secret redaction,
 * SQLite persistence, and deterministic trace replay snapshots.
 */

import type { Database } from 'bun:sqlite'
import type { MiraDB } from '../storage/db.js'
import { redactText, redactValue } from '../compliance/redact.js'
import { estimateCostUSD } from '../session/helpers.js'
import type { JsonValue } from '../types/index.js'

export type GenAISpanKind =
  | 'agent.turn'
  | 'agent.delegate'
  | 'tool.call'
  | 'mcp.request'
  | 'codegraph.query'
  | 'rag.retrieve'
  | 'sandbox.exec'
  | 'canary.evaluate'
  | (string & {})

export type GenAISpanAttributes = Record<string, string | number | boolean | null | undefined>

export interface GenAISpanRecord {
  spanId: string
  traceId: string
  parentSpanId?: string
  name: GenAISpanKind
  operationName: string
  startMs: number
  endMs?: number
  durationMs?: number
  status: 'ok' | 'error'
  error?: string
  attributes: Record<string, JsonValue>
}

export interface GenAITraceRecord {
  traceId: string
  sessionId?: string
  orgId?: string
  ownerId?: string
  agent?: string
  model: string
  operationName: string
  startMs: number
  endMs?: number
  durationMs?: number
  inputTokens: number
  outputTokens: number
  costUSD: number
  status: 'ok' | 'error' | 'running'
  scrubbed: boolean
  captureContent: boolean
  hasReplaySnapshot: boolean
  spans: GenAISpanRecord[]
}

export interface ReplayToolCallEntry {
  step: number
  tool: string
  args: JsonValue
  result?: JsonValue
  isError: boolean
  durationMs: number
}

export interface TraceReplaySnapshot {
  traceId: string
  sessionId: string
  model: string
  agent?: string | null
  gitHead?: string | null
  systemPromptHash: string
  systemPromptPreview?: string
  userPrompt: string
  retrievedMemoryIds: string[]
  toolCalls: ReplayToolCallEntry[]
  finalOutputPreview?: string
  inputTokens: number
  outputTokens: number
  costUSD: number
  capturedAt: number
}

export interface TraceReplayStepResult {
  step: number
  tool: string
  matchedOriginal: boolean
  isError: boolean
  durationMs: number
  argsSummary: JsonValue
  outputPreview?: JsonValue
}

export interface TraceReplayReport {
  traceId: string
  sessionId: string
  originalModel: string
  replayModel: string
  deterministicMatch: boolean
  originalCostUSD: number
  projectedCostUSD: number
  costDeltaUSD: number
  inputTokens: number
  outputTokens: number
  totalSteps: number
  errorSteps: number
  gitHead?: string | null
  retrievedMemoryIds: string[]
  steps: TraceReplayStepResult[]
  replayedAt: number
  mode: 'deterministic-dry-run' | 'model-projection'
}

export function isCaptureContentEnabled(): boolean {
  const raw = process.env.MIRA_TELEMETRY_CAPTURE_CONTENT?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function hashShort(text: string): string {
  // FNV-1a 32-bit deterministic non-crypto fingerprint for prompt identity
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `fnv_${(h >>> 0).toString(16).padStart(8, '0')}`
}

function scrubAttributes(
  attrs: GenAISpanAttributes,
  captureContent: boolean,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue
    if (!captureContent && (k === 'gen_ai.prompt' || k === 'gen_ai.completion' || k === 'input' || k === 'output')) {
      out[k] = typeof v === 'string' ? `[REDACTED:${v.length}c]` : '[REDACTED]'
      continue
    }
    out[k] = typeof v === 'string' ? redactText(v, { maxChars: 2000 }) : (v as JsonValue)
  }
  return redactValue(out, { maxChars: 2000 }) as Record<string, JsonValue>
}

export class GenAITracer {
  private sqlite: Database | null = null
  private traces = new Map<string, GenAITraceRecord>()
  private snapshots = new Map<string, TraceReplaySnapshot>()
  private readonly maxMemoryTraces = 250
  private pendingOtlpBatch: Array<{ trace: GenAITraceRecord; span: GenAISpanRecord }> = []

  constructor(db?: MiraDB | { sqlite: Database } | null) {
    if (db?.sqlite) this.attachDB(db)
  }

  attachDB(db: MiraDB | { sqlite: Database }): void {
    this.sqlite = db.sqlite
    this.initSchema()
  }

  private initSchema(): void {
    const sqlite = this.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS telemetry_traces (
        trace_id TEXT PRIMARY KEY,
        session_id TEXT,
        org_id TEXT,
        owner_id TEXT,
        agent TEXT,
        model TEXT NOT NULL,
        operation_name TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER,
        duration_ms INTEGER,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        scrubbed INTEGER NOT NULL DEFAULT 1,
        capture_content INTEGER NOT NULL DEFAULT 0,
        has_replay_snapshot INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS telemetry_traces_session_idx ON telemetry_traces(session_id, start_ms DESC);
      CREATE TABLE IF NOT EXISTS telemetry_spans (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        name TEXT NOT NULL,
        operation_name TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER,
        duration_ms INTEGER,
        status TEXT NOT NULL DEFAULT 'ok',
        error TEXT,
        attributes_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS telemetry_spans_trace_idx ON telemetry_spans(trace_id, start_ms);
      CREATE TABLE IF NOT EXISTS telemetry_replay_snapshots (
        trace_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        model TEXT NOT NULL,
        agent TEXT,
        git_head TEXT,
        system_prompt_hash TEXT NOT NULL,
        system_prompt_preview TEXT,
        user_prompt TEXT NOT NULL,
        retrieved_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        final_output_preview TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        captured_at INTEGER NOT NULL
      );
    `)
  }

  private rememberTrace(rec: GenAITraceRecord): void {
    if (!this.traces.has(rec.traceId) && this.traces.size >= this.maxMemoryTraces) {
      const oldest = this.traces.keys().next().value
      if (oldest !== undefined) this.traces.delete(oldest)
    }
    this.traces.set(rec.traceId, rec)
  }

  startTrace(opts: {
    traceId?: string
    sessionId?: string
    orgId?: string
    ownerId?: string
    agent?: string | null
    model: string
    operationName?: string
  }): GenAITraceRecord {
    const captureContent = isCaptureContentEnabled()
    const traceId = opts.traceId ?? `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const rec: GenAITraceRecord = {
      traceId,
      sessionId: opts.sessionId,
      orgId: opts.orgId,
      ownerId: opts.ownerId,
      agent: opts.agent ?? undefined,
      model: opts.model,
      operationName: opts.operationName ?? 'agent.turn',
      startMs: Date.now(),
      inputTokens: 0,
      outputTokens: 0,
      costUSD: 0,
      status: 'running',
      scrubbed: true,
      captureContent,
      hasReplaySnapshot: false,
      spans: [],
    }
    this.rememberTrace(rec)
    if (this.sqlite) {
      try {
        this.sqlite
          .prepare(
            `INSERT OR REPLACE INTO telemetry_traces (
              trace_id, session_id, org_id, owner_id, agent, model, operation_name,
              start_ms, status, scrubbed, capture_content, has_replay_snapshot
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0)`,
          )
          .run(
            rec.traceId,
            rec.sessionId ?? null,
            rec.orgId ?? null,
            rec.ownerId ?? null,
            rec.agent ?? null,
            rec.model,
            rec.operationName,
            rec.startMs,
            rec.status,
            captureContent ? 1 : 0,
          )
      } catch {}
    }
    return rec
  }

  startSpan(
    traceId: string,
    name: GenAISpanKind,
    attrs: GenAISpanAttributes = {},
    parentSpanId?: string,
  ): GenAISpanRecord {
    const trace = this.traces.get(traceId) ?? this.startTrace({ traceId, model: String(attrs['gen_ai.request.model'] ?? 'unknown') })
    const scrubbedAttrs = scrubAttributes(
      {
        'gen_ai.operation.name': attrs['gen_ai.operation.name'] ?? name,
        'gen_ai.system': attrs['gen_ai.system'] ?? 'mira',
        ...(trace.model ? { 'gen_ai.request.model': trace.model } : {}),
        ...(trace.sessionId ? { 'mira.session_id': trace.sessionId } : {}),
        ...(trace.agent ? { 'mira.agent': trace.agent } : {}),
        ...attrs,
      },
      trace.captureContent,
    )
    const span: GenAISpanRecord = {
      spanId: `sp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      traceId,
      parentSpanId,
      name,
      operationName: String(scrubbedAttrs['gen_ai.operation.name'] ?? name),
      startMs: Date.now(),
      status: 'ok',
      attributes: scrubbedAttrs,
    }
    trace.spans.push(span)
    if (this.sqlite) {
      try {
        this.sqlite
          .prepare(
            `INSERT OR REPLACE INTO telemetry_spans (
              span_id, trace_id, parent_span_id, name, operation_name, start_ms, status, attributes_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            span.spanId,
            span.traceId,
            span.parentSpanId ?? null,
            span.name,
            span.operationName,
            span.startMs,
            span.status,
            JSON.stringify(span.attributes),
          )
      } catch {}
    }
    return span
  }

  endSpan(
    span: GenAISpanRecord,
    opts: { status?: 'ok' | 'error'; error?: string; attributes?: GenAISpanAttributes } = {},
  ): GenAISpanRecord {
    const trace = this.traces.get(span.traceId)
    const captureContent = trace?.captureContent ?? isCaptureContentEnabled()
    span.endMs = Date.now()
    span.durationMs = Math.max(0, span.endMs - span.startMs)
    span.status = opts.status ?? 'ok'
    if (opts.error) {
      span.error = redactText(opts.error, { maxChars: 1000 })
    }
    if (opts.attributes) {
      const cleaned = scrubAttributes(opts.attributes, captureContent)
      Object.assign(span.attributes, cleaned)
    }
    if (this.sqlite) {
      try {
        this.sqlite
          .prepare(
            `UPDATE telemetry_spans
             SET end_ms = ?, duration_ms = ?, status = ?, error = ?, attributes_json = ?
             WHERE span_id = ?`,
          )
          .run(
            span.endMs,
            span.durationMs,
            span.status,
            span.error ?? null,
            JSON.stringify(span.attributes),
            span.spanId,
          )
      } catch {}
    }
    if (trace) {
      this.pendingOtlpBatch.push({ trace, span })
      if (this.pendingOtlpBatch.length > 500) {
        this.pendingOtlpBatch.splice(0, this.pendingOtlpBatch.length - 500)
      }
    }
    return span
  }

  finishTrace(
    traceId: string,
    opts: {
      inputTokens?: number
      outputTokens?: number
      costUSD?: number
      status?: 'ok' | 'error'
    } = {},
  ): GenAITraceRecord | null {
    const trace = this.traces.get(traceId)
    if (!trace) return null
    trace.endMs = Date.now()
    trace.durationMs = Math.max(0, trace.endMs - trace.startMs)
    trace.inputTokens = opts.inputTokens ?? trace.inputTokens
    trace.outputTokens = opts.outputTokens ?? trace.outputTokens
    trace.costUSD =
      opts.costUSD ?? estimateCostUSD(trace.model, trace.inputTokens, trace.outputTokens)
    trace.status = opts.status ?? 'ok'

    if (this.sqlite) {
      try {
        this.sqlite
          .prepare(
            `UPDATE telemetry_traces
             SET end_ms = ?, duration_ms = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, status = ?
             WHERE trace_id = ?`,
          )
          .run(
            trace.endMs,
            trace.durationMs,
            trace.inputTokens,
            trace.outputTokens,
            trace.costUSD,
            trace.status,
            trace.traceId,
          )
      } catch {}
    }
    return trace
  }

  saveReplaySnapshot(snapshot: Omit<TraceReplaySnapshot, 'systemPromptHash' | 'capturedAt'> & {
    systemPrompt: string
  }): TraceReplaySnapshot {
    const capture = isCaptureContentEnabled()
    const cleanUserPrompt = capture
      ? redactText(snapshot.userPrompt, { maxChars: 8000 })
      : redactText(snapshot.userPrompt.slice(0, 600), { maxChars: 600 })
    const cleanFinalPreview = snapshot.finalOutputPreview
      ? redactText(snapshot.finalOutputPreview, { maxChars: 1200 })
      : undefined
    const cleanTools: ReplayToolCallEntry[] = snapshot.toolCalls.map((t) => ({
      step: t.step,
      tool: t.tool,
      args: redactValue(t.args, { maxChars: 1000 }) as JsonValue,
      result: t.result !== undefined ? (redactValue(t.result, { maxChars: 1000 }) as JsonValue) : undefined,
      isError: t.isError,
      durationMs: t.durationMs,
    }))
    const full: TraceReplaySnapshot = {
      traceId: snapshot.traceId,
      sessionId: snapshot.sessionId,
      model: snapshot.model,
      agent: snapshot.agent ?? null,
      gitHead: snapshot.gitHead ?? null,
      systemPromptHash: hashShort(snapshot.systemPrompt),
      systemPromptPreview: capture
        ? redactText(snapshot.systemPrompt, { maxChars: 1200 })
        : undefined,
      userPrompt: cleanUserPrompt,
      retrievedMemoryIds: [...snapshot.retrievedMemoryIds],
      toolCalls: cleanTools,
      finalOutputPreview: cleanFinalPreview,
      inputTokens: snapshot.inputTokens,
      outputTokens: snapshot.outputTokens,
      costUSD: snapshot.costUSD,
      capturedAt: Date.now(),
    }
    this.snapshots.set(full.traceId, full)
    if (this.snapshots.size > this.maxMemoryTraces) {
      const oldest = this.snapshots.keys().next().value
      if (oldest !== undefined) this.snapshots.delete(oldest)
    }
    const tr = this.traces.get(full.traceId)
    if (tr) tr.hasReplaySnapshot = true
    if (this.sqlite) {
      try {
        this.sqlite
          .prepare(
            `INSERT OR REPLACE INTO telemetry_replay_snapshots (
              trace_id, session_id, model, agent, git_head, system_prompt_hash,
              system_prompt_preview, user_prompt, retrieved_memory_ids_json,
              tool_calls_json, final_output_preview, input_tokens, output_tokens,
              cost_usd, captured_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            full.traceId,
            full.sessionId,
            full.model,
            full.agent ?? null,
            full.gitHead ?? null,
            full.systemPromptHash,
            full.systemPromptPreview ?? null,
            full.userPrompt,
            JSON.stringify(full.retrievedMemoryIds),
            JSON.stringify(full.toolCalls),
            full.finalOutputPreview ?? null,
            full.inputTokens,
            full.outputTokens,
            full.costUSD,
            full.capturedAt,
          )
        this.sqlite
          .prepare(`UPDATE telemetry_traces SET has_replay_snapshot = 1 WHERE trace_id = ?`)
          .run(full.traceId)
      } catch {}
    }
    return full
  }

  getTrace(traceId: string): GenAITraceRecord | null {
    const cached = this.traces.get(traceId)
    if (cached) return cached
    if (!this.sqlite) return null
    const row = this.sqlite
      .prepare(
        `SELECT trace_id, session_id, org_id, owner_id, agent, model, operation_name,
                start_ms, end_ms, duration_ms, input_tokens, output_tokens, cost_usd,
                status, scrubbed, capture_content, has_replay_snapshot
         FROM telemetry_traces WHERE trace_id = ?`,
      )
      .get(traceId) as Record<string, unknown> | undefined
    if (!row) return null
    const spanRows = this.sqlite
      .prepare(
        `SELECT span_id, trace_id, parent_span_id, name, operation_name, start_ms,
                end_ms, duration_ms, status, error, attributes_json
         FROM telemetry_spans WHERE trace_id = ? ORDER BY start_ms ASC`,
      )
      .all(traceId) as Array<Record<string, unknown>>
    return {
      traceId: String(row.trace_id),
      sessionId: row.session_id ? String(row.session_id) : undefined,
      orgId: row.org_id ? String(row.org_id) : undefined,
      ownerId: row.owner_id ? String(row.owner_id) : undefined,
      agent: row.agent ? String(row.agent) : undefined,
      model: String(row.model),
      operationName: String(row.operation_name),
      startMs: Number(row.start_ms),
      endMs: row.end_ms != null ? Number(row.end_ms) : undefined,
      durationMs: row.duration_ms != null ? Number(row.duration_ms) : undefined,
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      costUSD: Number(row.cost_usd ?? 0),
      status: (row.status as GenAITraceRecord['status']) ?? 'ok',
      scrubbed: Boolean(row.scrubbed),
      captureContent: Boolean(row.capture_content),
      hasReplaySnapshot: Boolean(row.has_replay_snapshot),
      spans: spanRows.map((s) => ({
        spanId: String(s.span_id),
        traceId: String(s.trace_id),
        parentSpanId: s.parent_span_id ? String(s.parent_span_id) : undefined,
        name: String(s.name),
        operationName: String(s.operation_name),
        startMs: Number(s.start_ms),
        endMs: s.end_ms != null ? Number(s.end_ms) : undefined,
        durationMs: s.duration_ms != null ? Number(s.duration_ms) : undefined,
        status: (s.status as 'ok' | 'error') ?? 'ok',
        error: s.error ? String(s.error) : undefined,
        attributes: safeParseJsonObject(String(s.attributes_json ?? '{}')),
      })),
    }
  }

  listTraces(opts: { sessionId?: string; limit?: number } = {}): GenAITraceRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200))
    if (this.sqlite) {
      try {
        const rows = opts.sessionId
          ? (this.sqlite
              .prepare(
                `SELECT trace_id FROM telemetry_traces WHERE session_id = ? ORDER BY start_ms DESC LIMIT ?`,
              )
              .all(opts.sessionId, limit) as Array<{ trace_id: string }>)
          : (this.sqlite
              .prepare(`SELECT trace_id FROM telemetry_traces ORDER BY start_ms DESC LIMIT ?`)
              .all(limit) as Array<{ trace_id: string }>)
        const out: GenAITraceRecord[] = []
        for (const r of rows) {
          const full = this.getTrace(r.trace_id)
          if (full) out.push(full)
        }
        if (out.length > 0) return out
      } catch {}
    }
    const items = [...this.traces.values()]
    const filtered = opts.sessionId ? items.filter((t) => t.sessionId === opts.sessionId) : items
    return filtered.sort((a, b) => b.startMs - a.startMs).slice(0, limit)
  }

  getReplaySnapshot(traceId: string): TraceReplaySnapshot | null {
    const cached = this.snapshots.get(traceId)
    if (cached) return cached
    if (!this.sqlite) return null
    const row = this.sqlite
      .prepare(`SELECT * FROM telemetry_replay_snapshots WHERE trace_id = ?`)
      .get(traceId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      traceId: String(row.trace_id),
      sessionId: String(row.session_id),
      model: String(row.model),
      agent: row.agent ? String(row.agent) : null,
      gitHead: row.git_head ? String(row.git_head) : null,
      systemPromptHash: String(row.system_prompt_hash),
      systemPromptPreview: row.system_prompt_preview ? String(row.system_prompt_preview) : undefined,
      userPrompt: String(row.user_prompt),
      retrievedMemoryIds: safeParseJsonArray(String(row.retrieved_memory_ids_json ?? '[]')),
      toolCalls: safeParseJsonArray(String(row.tool_calls_json ?? '[]')),
      finalOutputPreview: row.final_output_preview ? String(row.final_output_preview) : undefined,
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      costUSD: Number(row.cost_usd ?? 0),
      capturedAt: Number(row.captured_at ?? Date.now()),
    }
  }

  replayTrace(
    traceId: string,
    opts: { overrideModel?: string } = {},
  ): TraceReplayReport | null {
    const snap = this.getReplaySnapshot(traceId)
    if (!snap) return null
    const replayModel = opts.overrideModel?.trim() || snap.model
    const projectedCostUSD = estimateCostUSD(replayModel, snap.inputTokens, snap.outputTokens)
    const steps: TraceReplayStepResult[] = snap.toolCalls.map((call) => ({
      step: call.step,
      tool: call.tool,
      matchedOriginal: true,
      isError: call.isError,
      durationMs: call.durationMs,
      argsSummary: call.args,
      outputPreview: call.result,
    }))
    return {
      traceId: snap.traceId,
      sessionId: snap.sessionId,
      originalModel: snap.model,
      replayModel,
      deterministicMatch: replayModel === snap.model,
      originalCostUSD: snap.costUSD,
      projectedCostUSD,
      costDeltaUSD: Number((projectedCostUSD - snap.costUSD).toFixed(6)),
      inputTokens: snap.inputTokens,
      outputTokens: snap.outputTokens,
      totalSteps: steps.length,
      errorSteps: steps.filter((s) => s.isError).length,
      gitHead: snap.gitHead,
      retrievedMemoryIds: snap.retrievedMemoryIds,
      steps,
      replayedAt: Date.now(),
      mode: replayModel === snap.model ? 'deterministic-dry-run' : 'model-projection',
    }
  }

  /** Flush buffered spans to optional OTLP HTTP / Langfuse backends if configured. */
  async flush(): Promise<{ exported: number; destination: 'otlp' | 'langfuse' | 'local' }> {
    const batch = this.pendingOtlpBatch.splice(0, this.pendingOtlpBatch.length)
    if (batch.length === 0) return { exported: 0, destination: 'local' }

    const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
    if (otlpEndpoint) {
      try {
        const url = `${otlpEndpoint.replace(/\/$/, '')}/v1/traces`
        await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [
                    { key: 'service.name', value: { stringValue: 'mira-server' } },
                    { key: 'telemetry.sdk.name', value: { stringValue: 'mira-genai-tracer' } },
                  ],
                },
                scopeSpans: [
                  {
                    scope: { name: 'mira.genai', version: '1.0.0' },
                    spans: batch.map(({ span }) => ({
                      traceId: span.traceId,
                      spanId: span.spanId,
                      parentSpanId: span.parentSpanId,
                      name: span.name,
                      startTimeUnixNano: String(span.startMs * 1_000_000),
                      endTimeUnixNano: String((span.endMs ?? span.startMs) * 1_000_000),
                      status: { code: span.status === 'error' ? 2 : 1, message: span.error },
                      attributes: Object.entries(span.attributes).map(([key, value]) => ({
                        key,
                        value:
                          typeof value === 'number'
                            ? { doubleValue: value }
                            : typeof value === 'boolean'
                              ? { boolValue: value }
                              : { stringValue: String(value ?? '') },
                      })),
                    })),
                  },
                ],
              },
            ],
          }),
        })
        return { exported: batch.length, destination: 'otlp' }
      } catch {
        // Never crash agent execution on telemetry collector outage
      }
    }

    const lfPub = process.env.LANGFUSE_PUBLIC_KEY?.trim()
    const lfSec = process.env.LANGFUSE_SECRET_KEY?.trim()
    if (lfPub && lfSec) {
      try {
        const host = (process.env.LANGFUSE_HOST ?? 'https://cloud.langfuse.com').replace(/\/$/, '')
        const basic = Buffer.from(`${lfPub}:${lfSec}`).toString('base64')
        await fetch(`${host}/api/public/ingestion`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Basic ${basic}`,
          },
          body: JSON.stringify({
            batch: batch.map(({ trace, span }) => ({
              id: span.spanId,
              type: 'span-create',
              timestamp: new Date(span.startMs).toISOString(),
              body: {
                id: span.spanId,
                traceId: trace.traceId,
                parentObservationId: span.parentSpanId,
                name: span.name,
                startTime: new Date(span.startMs).toISOString(),
                endTime: new Date(span.endMs ?? span.startMs).toISOString(),
                metadata: span.attributes,
                level: span.status === 'error' ? 'ERROR' : 'DEFAULT',
                statusMessage: span.error,
              },
            })),
          }),
        })
        return { exported: batch.length, destination: 'langfuse' }
      } catch {}
    }

    return { exported: batch.length, destination: 'local' }
  }
}

function safeParseJsonObject(raw: string): Record<string, JsonValue> {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, JsonValue>
    }
  } catch {}
  return {}
}

function safeParseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed as T[]
  } catch {}
  return []
}

let sharedTracer: GenAITracer | null = null

export function getGenAITracer(db?: MiraDB | { sqlite: Database } | null): GenAITracer {
  if (!sharedTracer) {
    sharedTracer = new GenAITracer(db)
  } else if (db?.sqlite) {
    sharedTracer.attachDB(db)
  }
  return sharedTracer
}

export function resetGenAITracer(): void {
  sharedTracer = null
}
