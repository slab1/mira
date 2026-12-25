/**
 * Telemetry Bridge (OpenTelemetry GenAI + Langfuse)
 *
 * Replaces the legacy 11-line no-op stub. Initializes the shared GenAITracer
 * (persisting scrubbed `gen_ai.*` spans & deterministic replay snapshots to SQLite
 * and exporting to OTLP/Langfuse endpoints when configured) while maintaining
 * backward-compatible `initLangfuse()` / `initOtel()` return signatures.
 */

import type { JsonValue } from '../types/index.js'
import type { MiraDB } from '../storage/db.js'
import { getGenAITracer, type GenAITracer, type GenAISpanRecord } from './genai-tracer.js'

export interface TelemetryTraceHandle {
  traceId: string
  update: (data?: JsonValue) => void
  span: (
    name: string,
    attrs?: Record<string, string | number | boolean | null | undefined>,
    parentSpanId?: string,
  ) => GenAISpanRecord
  endSpan: (
    span: GenAISpanRecord,
    opts?: {
      status?: 'ok' | 'error'
      error?: string
      attributes?: Record<string, string | number | boolean | null | undefined>
    },
  ) => GenAISpanRecord
  end: (summary?: {
    inputTokens?: number
    outputTokens?: number
    costUSD?: number
    status?: 'ok' | 'error'
  }) => void
}

export interface TelemetryHandle {
  tracer: GenAITracer
  trace: (
    name: string,
    meta?: {
      sessionId?: string
      orgId?: string
      ownerId?: string
      agent?: string | null
      model?: string
    },
  ) => TelemetryTraceHandle
  flush: () => Promise<{ exported: number; destination: 'otlp' | 'langfuse' | 'local' }>
}

export function initLangfuse(db?: MiraDB | null): TelemetryHandle {
  const tracer = getGenAITracer(db)
  return {
    tracer,
    trace(name, meta) {
      const started = tracer.startTrace({
        sessionId: meta?.sessionId,
        orgId: meta?.orgId,
        ownerId: meta?.ownerId,
        agent: meta?.agent,
        model: meta?.model ?? 'unknown',
        operationName: name,
      })
      const rootSpan = tracer.startSpan(started.traceId, 'agent.turn', {
        'gen_ai.operation.name': name,
        ...(meta?.model ? { 'gen_ai.request.model': meta.model } : {}),
        ...(meta?.sessionId ? { 'mira.session_id': meta.sessionId } : {}),
      })
      let lastInputTokens = 0
      let lastOutputTokens = 0
      let lastCostUSD: number | undefined
      return {
        traceId: started.traceId,
        update(data) {
          if (data && typeof data === 'object' && !Array.isArray(data)) {
            const rec = data as Record<string, JsonValue>
            if (typeof rec.inputTokens === 'number') lastInputTokens = rec.inputTokens
            if (typeof rec.outputTokens === 'number') lastOutputTokens = rec.outputTokens
            if (typeof rec.costUSD === 'number') lastCostUSD = rec.costUSD
            tracer.endSpan(rootSpan, {
              attributes: rec as Record<string, string | number | boolean | null | undefined>,
            })
          }
        },
        span(spanName, attrs, parentSpanId) {
          return tracer.startSpan(started.traceId, spanName, attrs, parentSpanId ?? rootSpan.spanId)
        },
        endSpan(span, opts) {
          return tracer.endSpan(span, opts)
        },
        end(summary) {
          tracer.endSpan(rootSpan, {
            status: summary?.status ?? 'ok',
            attributes: {
              ...(summary?.inputTokens !== undefined
                ? { 'gen_ai.usage.input_tokens': summary.inputTokens }
                : {}),
              ...(summary?.outputTokens !== undefined
                ? { 'gen_ai.usage.output_tokens': summary.outputTokens }
                : {}),
            },
          })
          tracer.finishTrace(started.traceId, {
            inputTokens: summary?.inputTokens ?? lastInputTokens,
            outputTokens: summary?.outputTokens ?? lastOutputTokens,
            costUSD: summary?.costUSD ?? lastCostUSD,
            status: summary?.status ?? 'ok',
          })
          void tracer.flush().catch(() => {})
        },
      }
    },
    flush: () => tracer.flush(),
  }
}

export function initOtel(db?: MiraDB | null): TelemetryHandle {
  return initLangfuse(db)
}

export { getGenAITracer, resetGenAITracer, GenAITracer } from './genai-tracer.js'
export type {
  GenAISpanKind,
  GenAISpanRecord,
  GenAITraceRecord,
  TraceReplayReport,
  TraceReplaySnapshot,
} from './genai-tracer.js'
