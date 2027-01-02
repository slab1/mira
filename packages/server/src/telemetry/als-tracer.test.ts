import { describe, expect, test } from 'bun:test'
import { AsyncLocalTracer } from './als-tracer.js'

describe('AsyncLocalStorage Tracer (Gap 49)', () => {
  test('propagates trace context across nested async calls and records spans', async () => {
    const tracer = new AsyncLocalTracer()

    await tracer.runWithSpan('agent-turn', { sessionId: 's-100' }, async () => {
      const parentSpan = tracer.getCurrentSpan()
      expect(parentSpan).toBeDefined()
      expect(parentSpan?.name).toBe('agent-turn')

      await tracer.runWithSpan('tool-execution', { toolName: 'write' }, async () => {
        const childSpan = tracer.getCurrentSpan()
        expect(childSpan?.parentSpanId).toBe(parentSpan?.spanId)
        expect(childSpan?.traceId).toBe(parentSpan?.traceId)
      })
    })

    const spans = tracer.getRecordedSpans()
    expect(spans.length).toBe(2)
    expect(spans.find((s) => s.name === 'tool-execution')?.parentSpanId).toBeDefined()
  })
})
