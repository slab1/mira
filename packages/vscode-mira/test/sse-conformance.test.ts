import { describe, expect, test } from 'bun:test'
import { consumeChatSseStream } from '../src/chatSse'
import { SSE_CONFORMANCE_VECTORS } from '../../shared/src/utils/sse'

// VS Code maps wire events to webview message types (text_delta -> delta) and does not surface
// event types it has no UI for. Everything else (cursor, stream id, dedupe, terminal) is the
// shared contract and is asserted unchanged.
const toWire = (t: string) => (t === 'delta' ? 'text_delta' : t)
const NOT_SURFACED = new Set(['some_future_event'])

describe('VS Code SSE consumer conforms to the shared contract', () => {
  for (const v of SSE_CONFORMANCE_VECTORS) {
    test(v.name, async () => {
      const enc = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (const fr of v.frames) c.enqueue(enc.encode(fr))
          c.close()
        },
      })
      const delivered: string[] = []
      const progress = { sawTerminal: false } as any
      await consumeChatSseStream(body, (e) => delivered.push(e.type), progress)
      expect(delivered.map(toWire)).toEqual(
        v.expected.delivered.filter((t) => !NOT_SURFACED.has(t)),
      )
      expect(progress.lastEventId).toBe(v.expected.lastEventId)
      expect(progress.streamId).toBe(v.expected.streamId)
      expect(progress.sawTerminal).toBe(v.expected.sawTerminal)
    })
  }
})
