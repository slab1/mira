// @ts-nocheck
import { describe, expect, test } from 'bun:test'
// Real module instance, immune to mock.module of '../src/rpc/client' in other test files.
const { consumeTuiSseResponse } =
  (await import('../src/rpc/client.ts?real')) as typeof import('../src/rpc/client')
import { SSE_CONFORMANCE_VECTORS } from '../../shared/src/utils/sse'

describe('TUI SSE consumer conforms to the shared contract', () => {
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
      await consumeTuiSseResponse(res, { onEvent: (e) => delivered.push(e) }, progress)
      expect(delivered).toEqual(v.expected.delivered)
      expect(progress.lastEventId).toBe(v.expected.lastEventId)
      expect(progress.streamId).toBe(v.expected.streamId)
      expect(progress.sawTerminal).toBe(v.expected.sawTerminal)
    })
  }
})
