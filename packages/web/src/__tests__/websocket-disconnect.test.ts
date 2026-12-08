import { afterEach, describe, expect, test } from 'bun:test'
import { createRealtimeLayer } from '../realtime/websocket'

const originalWebSocket = globalThis.WebSocket
const originalWindow = globalThis.window

class FakeWebSocket {
  static OPEN = 1
  static CLOSED = 3
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: ((err: unknown) => void) | null = null
  constructor(public url: string) {}
  send() {}
  close() {
    this.readyState = 3
    this.onclose?.()
  }
}

afterEach(() => {
  globalThis.WebSocket = originalWebSocket
  globalThis.window = originalWindow
})

describe('socket disconnect()', () => {
  test('an intentional disconnect does not schedule a reconnect', async () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    const timers: unknown[] = []
    globalThis.window = {
      location: { origin: 'http://x', host: 'x', protocol: 'http:' },
      setTimeout: (fn: () => void, ms: number) => {
        timers.push([fn, ms])
        return timers.length
      },
      addEventListener: () => {},
    } as unknown as Window & typeof globalThis

    const rt = createRealtimeLayer({ url: 'ws://x/ws' })
    rt.connect()
    rt.disconnect()
    expect(timers).toHaveLength(0)
  })
})

describe('api createSocket().disconnect()', () => {
  test('close handlers see no socket (so the store cannot schedule a reconnect)', async () => {
    const { createSocket } = await import('../api/client')
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    globalThis.window = {
      location: { origin: 'http://x', host: 'x', protocol: 'http:' },
      addEventListener: () => {},
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    } as unknown as Window & typeof globalThis
    let wsDuringClose: unknown = 'unset'
    const sock = createSocket({
      close: () => {
        wsDuringClose = sock.ws
      },
    })
    sock.connect()
    sock.disconnect()
    expect(wsDuringClose).toBeNull()
  })
})
