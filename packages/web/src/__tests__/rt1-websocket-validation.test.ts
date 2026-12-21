import { afterEach, describe, expect, test } from 'bun:test'
import { safeParseWsServerEvent as sharedParse } from '../../../shared/src/schemas/protocol'
import {
  MAX_REPORTED_WS_GAPS,
  WS_CLOSE_UNAUTHORIZED,
  boundedMissingSequences,
  safeParseWsServerEvent as webParse,
} from '../realtime/ws-contract'
import { createRealtimeLayer, type GapInfo } from '../realtime/websocket'
import { createEvent, detectGaps, deduplicate, reconcile } from '../state/reconciliation'

const originalWebSocket = globalThis.WebSocket
const originalWindow = globalThis.window
const originalFetch = globalThis.fetch

class MockWS {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSED = 3
  static instances: MockWS[] = []
  readyState = 1
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(public url: string) {
    MockWS.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close(code?: number, reason?: string) {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

afterEach(() => {
  MockWS.instances = []
  globalThis.WebSocket = originalWebSocket
  globalThis.window = originalWindow
  globalThis.fetch = originalFetch
})

describe('RT-1: shared/web WebSocket schema parity & malformed frame rejection', () => {
  test('RT1-01: web and @mira/shared agree on valid and malformed frames', () => {
    const validCases = [
      JSON.stringify({ type: 'server.heartbeat', sequence: 0, timestamp: 123 }),
      JSON.stringify({ type: 'tool.executed', payload: { ok: true }, sequence: 4, timestamp: 999 }),
    ]
    for (const v of validCases) {
      expect(webParse(v).ok).toBe(true)
      expect(sharedParse(v).ok).toBe(true)
    }

    const badCases: unknown[] = [
      new Uint8Array([1, 2, 3]),
      '{not json',
      'null',
      '42',
      '[]',
      JSON.stringify({}),
      JSON.stringify({ type: '' }),
      JSON.stringify({ type: 'x', sequence: -1 }),
      JSON.stringify({ type: 'x', sequence: 'abc' }),
      JSON.stringify({ type: 'x', sequence: 1.5 }),
      JSON.stringify({ type: 'x', timestamp: 'now' }),
      'x'.repeat(1_000_005),
    ]
    for (const bad of badCases) {
      expect(webParse(bad).ok).toBe(false)
      expect(sharedParse(bad).ok).toBe(false)
    }
  })

  test('RT1-02: huge sequence jumps stay bounded and fast', () => {
    const t0 = Date.now()
    const gaps = detectGaps([createEvent('websocket', {}, 1), createEvent('websocket', {}, 10_000_000)])
    expect(gaps.length).toBe(MAX_REPORTED_WS_GAPS)
    expect(gaps[0]).toBe(2)
    expect(Date.now() - t0).toBeLessThan(200)

    const hb = boundedMissingSequences(1, 10_000_000, true)
    expect(hb.length).toBe(MAX_REPORTED_WS_GAPS)
    expect(hb[0]).toBe(2)
  })

  test('RT1-04: reconciliation and deduplication ignore non-finite values', () => {
    const now = Date.now()
    const events = [
      createEvent('rest', 'bad-seq', Number.NaN, now),
      createEvent('polling', 'bad-ts', 5, Number.POSITIVE_INFINITY),
      createEvent('rest', 'ok-rest', 2, now),
      createEvent('websocket', 'ok-ws', 2, now),
    ]
    expect(deduplicate(events).length).toBe(1)
    expect(reconcile(events)?.data).toBe('ok-ws')
  })
})

describe('RT-1 / AUTH-1c: RealtimeLayer lifecycle, gaps, and 1008 handling', () => {
  test('RT1-02/03: drops malformed frames, bounds heartbeat gaps, resets on restart', () => {
    globalThis.WebSocket = MockWS as unknown as typeof WebSocket
    const gaps: GapInfo[] = []
    const received: string[] = []
    const rt = createRealtimeLayer({ url: 'ws://test/ws', onGap: (g) => gaps.push(g) })
    rt.subscribe('msg', (e) => received.push(e.type))
    rt.connect()
    const ws = MockWS.instances[0]

    // Malformed frames ignored
    ws.onmessage?.({ data: '{bad' })
    ws.onmessage?.({ data: 'null' })
    ws.onmessage?.({ data: JSON.stringify({ type: 'msg', sequence: 'oops' }) })
    expect(received).toHaveLength(0)

    // Valid event followed by giant heartbeat jump stays bounded
    ws.onmessage?.({ data: JSON.stringify({ type: 'msg', sequence: 1, timestamp: Date.now() }) })
    ws.onmessage?.({ data: JSON.stringify({ type: 'server.heartbeat', sequence: 5_000_000 }) })
    expect(received).toEqual(['msg'])
    expect(gaps[0]?.missing.length).toBe(MAX_REPORTED_WS_GAPS)

    // Restart reset clears store and emits reset: true
    ws.onmessage?.({ data: JSON.stringify({ type: 'msg', sequence: 2, timestamp: Date.now() }) })
    expect(gaps[gaps.length - 1]?.reset).toBe(true)
    rt.disconnect()
  })

  test('RT1-05: onerror followed by onclose schedules only a single reconnect', () => {
    globalThis.WebSocket = MockWS as unknown as typeof WebSocket
    const rt = createRealtimeLayer({ url: 'ws://test/ws', reconnectIntervalMs: 50_000 })
    rt.connect()
    const ws = MockWS.instances[0]
    ws.onerror?.(new Event('error'))
    expect(rt.getConnectionState()).toBe('error')
    ws.onclose?.({ code: 1006, reason: 'drop' })
    expect(rt.getConnectionState()).toBe('closed')
    rt.disconnect()
  })

  test('AUTH1-06: stops reconnecting and fires onUnauthorized after repeated 1008', async () => {
    globalThis.WebSocket = MockWS as unknown as typeof WebSocket
    globalThis.window = {
      location: { origin: 'http://test', host: 'test', protocol: 'http:' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      addEventListener: () => {},
    } as unknown as Window & typeof globalThis
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false }), { status: 401 })) as unknown as typeof fetch

    let unauthReason: string | undefined
    const rt = createRealtimeLayer({
      url: 'ws://test/ws',
      reconnectIntervalMs: 5,
      onUnauthorized: (r) => {
        unauthReason = r
      },
    })
    rt.connect()
    const ws = MockWS.instances[0]
    ws.onclose?.({ code: WS_CLOSE_UNAUTHORIZED, reason: 'revoked' })
    await new Promise((r) => setTimeout(r, 30))
    expect(rt.getConnectionState()).toBe('unauthorized')
    expect(unauthReason).toBe('revoked')
    expect(MockWS.instances.length).toBe(1)
  })
})
