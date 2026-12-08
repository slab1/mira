// @ts-nocheck
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { RealtimeLayer, type GapInfo } from '../realtime/websocket'
import { api, createSocket, type BusEvent } from '../api/client'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  },
}))

const { createAppStore } = await import('../stores/app')

const originalWebSocket = globalThis.WebSocket
const originalFetch = globalThis.fetch
const originalWindow = globalThis.window
const originalDocument = globalThis.document

class MockWebSocket {
  static OPEN = 1
  static CLOSED = 3
  readyState = 1
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: ((err: unknown) => void) | null = null
  constructor(public url: string) {
    captureSocket(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
}

let lastSocket: MockWebSocket | null = null
function captureSocket(sock: MockWebSocket) {
  lastSocket = sock
}

afterEach(() => {
  const iv = (globalThis.window as { __miraCostIv?: ReturnType<typeof setInterval> } | undefined)?.__miraCostIv
  if (iv) clearInterval(iv)
  globalThis.WebSocket = originalWebSocket
  globalThis.fetch = originalFetch
  globalThis.window = originalWindow
  globalThis.document = originalDocument
  lastSocket = null
})

describe('CHT-06: WebSocket sequence gap, reset reconciliation & SSE resume', () => {
  test('RealtimeLayer emits onGap and sends sync request on sequence skip and restart reset', () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:4096', host: '127.0.0.1:4096', protocol: 'http:' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: () => {},
      dispatchEvent: () => true,
    } as unknown as Window & typeof globalThis

    const gaps: GapInfo[] = []
    const rt = new RealtimeLayer({
      url: 'ws://127.0.0.1:4096/ws',
      onGap: (info) => gaps.push(info),
    })
    rt.connect()
    expect(lastSocket).not.toBeNull()

    lastSocket!.onmessage?.({
      data: JSON.stringify({ type: 'message.created', sequence: 1, payload: { id: 'm1' }, timestamp: 100 }),
    })
    // Skip sequence 2 and 3
    lastSocket!.onmessage?.({
      data: JSON.stringify({ type: 'message.updated', sequence: 4, payload: { id: 'm1' }, timestamp: 101 }),
    })

    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toEqual({ expected: 2, received: 4, missing: [2, 3], reset: false })
    expect(lastSocket!.sent.some((s) => s.includes('"type":"sync"') && s.includes('"sinceSequence":1'))).toBe(
      true,
    )

    // Simulate server restart resetting sequence back to 1
    lastSocket!.onmessage?.({
      data: JSON.stringify({
        type: 'server.heartbeat',
        sequence: 1,
        payload: { connected: true, sequence: 1 },
        timestamp: 200,
      }),
    })
    expect(gaps).toHaveLength(2)
    expect(gaps[1]?.reset).toBe(true)
    expect(gaps[1]?.received).toBe(1)

    rt.disconnect()
  })

  test('createSocket detects heartbeat gaps and createAppStore reconciles session via REST', async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
    globalThis.document = {
      visibilityState: 'hidden',
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Document
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:4096', host: '127.0.0.1:4096', protocol: 'http:' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      addEventListener: () => {},
      dispatchEvent: () => true,
    } as unknown as Window & typeof globalThis

    let messageCalls = 0
    let todoCalls = 0
    let permCalls = 0

    const mockApi = {
      listSessions: async () => [{ id: 'sess-1', title: 'Test', createdAt: '0', updatedAt: '0' }],
      getMessages: async () => {
        messageCalls++
        return [{ id: 'm1', sessionId: 'sess-1', role: 'assistant', content: 'synced', createdAt: '0' }]
      },
      getTodos: async () => {
        todoCalls++
        return []
      },
      listPendingPermissions: async () => {
        permCalls++
        return { pending: [] }
      },
      getQueue: async () => [],
      devHealth: async () => ({}),
      getConfig: async () => ({}),
      getSession: async () => null,
    }

    const store = createAppStore(mockApi as any, createSocket)
    await store.selectSession('sess-1')
    const baseMsgs = messageCalls
    const baseTodos = todoCalls
    const basePerms = permCalls

    store.socket.connect()
    // Deliver seq 5 cleanly
    lastSocket!.onmessage?.({
      data: JSON.stringify({ type: 'server.heartbeat', sequence: 5, payload: {}, timestamp: Date.now() } satisfies BusEvent),
    })
    // Reconnect heartbeat jumps to seq 9 -> missed events 6..9 while offline
    lastSocket!.onmessage?.({
      data: JSON.stringify({ type: 'server.heartbeat', sequence: 9, payload: {}, timestamp: Date.now() } satisfies BusEvent),
    })

    await new Promise((r) => setTimeout(r, 20))
    expect(messageCalls).toBeGreaterThan(baseMsgs)
    expect(todoCalls).toBeGreaterThan(baseTodos)
    expect(permCalls).toBeGreaterThan(basePerms)
    store.socket.disconnect()
  })

  test('api.streamPrompt automatically resumes via GET /session/:id/stream using Last-Event-ID', async () => {
    const encoder = new TextEncoder()
    const seenUrls: string[] = []
    const seenLastEventIds: Array<string | null> = []

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      seenUrls.push(url)
      const headers = new Headers(init?.headers)
      seenLastEventIds.push(headers.get('Last-Event-ID'))

      if (url.includes('/prompt')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('id: st-1:1\nevent: text_delta\ndata: {"delta":"Hello "}\n\n'))
            // Close without emitting terminal stream_status
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }

      if (url.includes('/stream')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('id: st-1:2\nevent: text_delta\ndata: {"delta":"World"}\n\n'))
            controller.enqueue(
              encoder.encode('id: st-1:3\nevent: stream_status\ndata: {"status":"completed"}\n\n'),
            )
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }

      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let text = ''
    const events: string[] = []
    await api.streamPrompt('sess-resume', 'hi', {
      onChunk: (chunk) => {
        text += chunk
      },
      onEvent: (ev) => {
        events.push(ev.type)
      },
    })

    expect(text).toBe('Hello World')
    expect(events).toEqual(['text_delta', 'text_delta', 'stream_status'])
    expect(seenUrls.some((u) => u.includes('/session/sess-resume/stream'))).toBe(true)
    expect(seenLastEventIds).toContain('st-1:1')
  })
})
