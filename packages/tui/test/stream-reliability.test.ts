import { afterEach, describe, expect, mock, test } from 'bun:test'
// Other TUI test files replace '../src/rpc/client' with mock.module, which is process-wide in
// bun and leaks into every later file (so this file's results depended on file order, and the
// CI runner's directory order differs from a local run). The query string loads a separate,
// real instance that mock.module does not match.
const { ApiError, rpc } =
  (await import('../src/rpc/client.ts?real')) as typeof import('../src/rpc/client')

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('TUI SSE stream reliability (REG-04, REG-06, REG-08, REG-09)', () => {
  test('streamPrompt sends Idempotency-Key, deduplicates replayed events after stream_resync_required, and finishes on completed status', async () => {
    const encoder = new TextEncoder()
    const seenKeys: Array<string | null> = []
    const seenLastIds: Array<string | null> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.includes('/prompt')) {
        seenKeys.push(headers.get('Idempotency-Key'))
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode('id: s-tui:1\nevent: text_delta\ndata: {"delta":"Part 1"}\n\n'),
            )
            c.close() // simulated transient disconnect
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream') && !url.includes('/stream/status')) {
        seenLastIds.push(headers.get('Last-Event-ID'))
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                'id: s-tui:3\nevent: stream_resync_required\ndata: {"stream_id":"s-tui","reason":"replay_window_expired"}\n\n',
              ),
            )
            c.enqueue(
              encoder.encode('id: s-tui:2\nevent: text_delta\ndata: {"delta":" Part 2"}\n\n'),
            )
            c.enqueue(encoder.encode('id: s-tui:2\nevent: text_delta\ndata: {"delta":" DUP"}\n\n'))
            c.enqueue(
              encoder.encode(
                'id: s-tui:3\nevent: stream_status\ndata: {"stream_id":"s-tui","status":"completed"}\n\n',
              ),
            )
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let text = ''
    const events: string[] = []
    await rpc.streamPrompt('sess-tui-1', 'hello', {
      onEvent: (event, data) => {
        events.push(event)
        if (event === 'text_delta' && typeof data === 'object' && data && !Array.isArray(data)) {
          text += String(data.delta ?? '')
        }
      },
    })

    expect(seenKeys[0]).toBeTruthy()
    expect(seenLastIds).toContain('s-tui:1')
    expect(text).toBe('Part 1 Part 2')
    expect(events).toEqual(['text_delta', 'stream_resync_required', 'text_delta', 'stream_status'])
  })

  test('REG-08: 404 resume checks stream status and throws STREAM_RECOVERY_EXHAUSTED when unverified', async () => {
    const encoder = new TextEncoder()
    let statusCalls = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/prompt')) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode('id: st-1:1\nevent: text_delta\ndata: {"delta":"partial"}\n\n'),
            )
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream/status')) {
        statusCalls++
        return new Response(
          JSON.stringify({ sessionId: 's-tui-404', activeStream: null, pendingQuestions: [] }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      }
      if (url.includes('/stream')) {
        return new Response('missing', { status: 404 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let caught: unknown
    try {
      await rpc.streamPrompt('s-tui-404', 'hello', { onEvent: () => {} })
    } catch (err) {
      caught = err
    }

    expect(statusCalls).toBe(1)
    expect(caught).toBeInstanceOf(ApiError)
    expect((caught as ApiError).code).toBe('STREAM_RECOVERY_EXHAUSTED')
  })

  test('attachStream confirms completed state via stream/status even if stream buffer was evicted', async () => {
    const seenEvents: string[] = []
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/stream/status')) {
        return new Response(
          JSON.stringify({
            sessionId: 's-attach',
            activeStream: {
              streamId: 'st-evicted',
              sessionId: 's-attach',
              messageId: 'm-1',
              status: 'completed',
              currentSequence: 12,
              earliestRetainedSeq: 13,
              startedAt: 1,
              updatedAt: 2,
            },
            pendingQuestions: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/stream')) {
        return new Response('not found', { status: 404 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    await rpc.attachStream('s-attach', {
      streamId: 'st-evicted',
      onEvent: (event) => {
        seenEvents.push(event)
      },
    })

    expect(seenEvents).toEqual(['stream_resync_required', 'stream_status'])
  })
})
