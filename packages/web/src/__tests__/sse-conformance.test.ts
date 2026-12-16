// @ts-nocheck
import { describe, expect, test } from 'bun:test'
import { consumeWebSseResponse } from '../api/client'
import { SSE_CONFORMANCE_VECTORS } from '../../../shared/src/utils/sse'

describe('web SSE consumer conforms to the shared contract', () => {
  for (const v of SSE_CONFORMANCE_VECTORS) {
    test(v.name, async () => {
      const enc = new TextEncoder()
      const res = new Response(
        new ReadableStream({
          start(c) {
            for (const fr of v.frames) c.enqueue(enc.encode(fr))
            c.close()
          },
        }),
      )
      const delivered: string[] = []
      const progress = { sawTerminal: false }
      await consumeWebSseResponse(
        res,
        { onChunk: () => {}, onEvent: (e) => delivered.push(e.type) },
        progress,
      )
      expect(delivered).toEqual(v.expected.delivered)
      expect(progress.lastEventId).toBe(v.expected.lastEventId)
      expect(progress.streamId).toBe(v.expected.streamId)
      expect(progress.sawTerminal).toBe(v.expected.sawTerminal)
    })
  }
})
