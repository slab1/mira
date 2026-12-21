import { createRoot } from 'solid-js'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

const {
  WS_CLOSE_UNAUTHORIZED,
  MAX_WS_EVENT_BYTES,
  validateBusEvent,
  createSocket,
  createTerminalSocket,
  rpc,
  setApiUrl,
  setToken,
  getToken,
} = (await import('../src/rpc/client.ts?real')) as typeof import('../src/rpc/client')
const { createSessionStore } = await import('../src/stores/session')

const originalWebSocket = globalThis.WebSocket
const originalFetch = globalThis.fetch
const originalLocalStorage = globalThis.localStorage

beforeEach(() => {
  const store = new Map<string, string>()
  globalThis.localStorage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => {
      store.delete(k)
    },
    setItem: (k: string, v: string) => {
      store.set(k, String(v))
    },
  } as Storage
})

afterEach(() => {
  globalThis.WebSocket = originalWebSocket
  globalThis.fetch = originalFetch
  globalThis.localStorage = originalLocalStorage
})

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  url: string
  readyState = FakeWebSocket.CONNECTING
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data } as MessageEvent)
  }

  emitClose(code: number, reason = '') {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code, reason } as CloseEvent)
  }
}

describe('TUI RT-1 / AUTH-1 WebSocket validation and 1008 handling', () => {
  test('validateBusEvent enforces size and schema contract', () => {
    expect(validateBusEvent('')).toBeNull()
    expect(validateBusEvent('not-json')).toBeNull()
    expect(validateBusEvent('[]')).toBeNull()
    expect(validateBusEvent(JSON.stringify({ payload: {} }))).toBeNull()
    expect(validateBusEvent(JSON.stringify({ type: 'session.updated', sequence: -1 }))).toBeNull()
    expect(validateBusEvent(JSON.stringify({ type: 'session.updated', sequence: 'bad' }))).toBeNull()

    const oversized = JSON.stringify({
      type: 'message.updated',
      payload: 'x'.repeat(MAX_WS_EVENT_BYTES + 64),
    })
    expect(validateBusEvent(oversized)).toBeNull()

    const valid = validateBusEvent(
      JSON.stringify({
        type: 'session.updated',
        sessionID: 'sess-1',
        sequence: 7,
        timestamp: 12345,
        payload: { ok: true },
      }),
    )
    expect(valid).toEqual({
      type: 'session.updated',
      sessionID: 'sess-1',
      sequence: 7,
      timestamp: 12345,
      payload: { ok: true },
    })
  })

  test('createSocket filters invalid frames and notifies unauthorized on 1008', () => {
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    setApiUrl('http://127.0.0.1:4096')
    setToken('secret-token')

    const received: string[] = []
    const unauthorizedEvents: Array<{ code: number; reason: string }> = []
    let closedCount = 0

    const sockClient = createSocket({
      event: (ev) => received.push(ev.type),
      unauthorized: (info) => unauthorizedEvents.push(info),
      close: () => {
        closedCount++
      },
    })
    sockClient.connect()
    const rawWs = FakeWebSocket.instances[0]!
    rawWs.emitOpen()
    expect(rawWs.sent[0]).toBe(JSON.stringify({ type: 'auth', token: 'secret-token' }))

    rawWs.emitMessage('invalid json')
    rawWs.emitMessage(JSON.stringify({ payload: { missingType: true } }))
    rawWs.emitMessage(JSON.stringify({ type: 'server.heartbeat', sequence: 1, timestamp: 1 }))
    expect(received).toEqual(['server.heartbeat'])

    rawWs.emitClose(WS_CLOSE_UNAUTHORIZED, 'expired bearer')
    expect(unauthorizedEvents).toEqual([{ code: 1008, reason: 'expired bearer' }])
    expect(closedCount).toBe(1)
  })

  test('createTerminalSocket reports 1008 unauthorized close', () => {
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    setApiUrl('http://127.0.0.1:4096')
    setToken('tok-term')

    const reasons: string[] = []
    const closes: Array<{ code: number; reason: string; unauthorized: boolean } | undefined> = []
    const term = createTerminalSocket({
      onUnauthorized: (r) => reasons.push(r),
      onClose: (info) => closes.push(info),
    })
    term.connect()
    const rawWs = FakeWebSocket.instances[0]!
    rawWs.emitOpen()
    rawWs.emitClose(1008, 'revoked')
    expect(reasons).toEqual(['revoked'])
    expect(closes).toEqual([{ code: 1008, reason: 'revoked', unauthorized: true }])
    expect(getToken()).toBe('')
  })

  test('createSessionStore stops reconnects after 1008 unauthorized close', async () => {
    let connectCalls = 0
    let handlers: Record<string, (arg?: unknown) => void> = {}
    const fakeSock = {
      ws: { readyState: FakeWebSocket.CLOSED } as unknown as WebSocket,
      connect: () => {
        connectCalls++
        return fakeSock.ws
      },
      disconnect: () => {},
      send: () => {},
      reconnect: () => fakeSock.ws,
    }

    let store!: ReturnType<typeof createSessionStore>
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      store = createSessionStore(
        rpc,
        ((h: Record<string, (arg?: unknown) => void>) => {
          handlers = h
          return fakeSock
        }) as unknown as typeof createSocket,
      )
    })

    try {
      expect(connectCalls).toBe(1)
      handlers.unauthorized?.({ code: 1008, reason: 'token expired' })
      expect(store.state.connected).toBe(false)
      expect(store.state.error).toContain('Authentication rejected (1008)')
    } finally {
      dispose()
    }
  })

  test('rpc.denyPatch posts to /evolution/deny/:id and /evolution/generations/:id/reject', async () => {
    setApiUrl('http://127.0.0.1:4096')
    setToken('op-token')
    const calls: Array<{ url: string; body: string; auth: string | null }> = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        body: String(init?.body ?? ''),
        auth: headers.get('Authorization'),
      })
      return new Response(JSON.stringify({ ok: true, denied: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    await rpc.denyPatch('prop-42', { source: 'approval', reason: 'Too broad' })
    await rpc.denyPatch('gen_7', { source: 'generation', reason: 'Regressed latency' })

    expect(calls).toHaveLength(2)
    expect(calls[0]!.url).toContain('/evolution/deny/prop-42')
    expect(calls[0]!.auth).toBe('Bearer op-token')
    expect(JSON.parse(calls[0]!.body)).toEqual({ reason: 'Too broad' })
    expect(calls[1]!.url).toContain('/evolution/generations/gen_7/reject')
    expect(JSON.parse(calls[1]!.body)).toEqual({ reason: 'Regressed latency' })
  })
})
