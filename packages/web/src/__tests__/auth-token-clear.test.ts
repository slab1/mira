// @ts-nocheck
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { clearTokenOn401, createSocket, ensureToken, getToken, setToken } from '../api/client'

class MemoryStorage {
  values = new Map<string, string>()
  getItem(key: string) {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value))
  }
  removeItem(key: string) {
    this.values.delete(key)
  }
  clear() {
    this.values.clear()
  }
}

const originalFetch = globalThis.fetch
const originalSessionStorage = globalThis.sessionStorage
const originalLocalStorage = globalThis.localStorage

beforeEach(() => {
  globalThis.sessionStorage = new MemoryStorage()
  globalThis.localStorage = new MemoryStorage()
  setToken('')
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.sessionStorage = originalSessionStorage
  globalThis.localStorage = originalLocalStorage
})

describe('token clear marker', () => {
  test('401 prevents a rejected VITE_MIRA_TOKEN fallback from being reused', async () => {
    const env = import.meta.env as Record<string, string | undefined>
    const prevEnvToken = env.VITE_MIRA_TOKEN
    env.VITE_MIRA_TOKEN = 'rejected-env-token'
    try {
      expect(import.meta.env.VITE_MIRA_TOKEN).toBe('rejected-env-token')
      setToken('rejected-env-token')
      clearTokenOn401()

      expect(getToken()).toBe('')
      globalThis.fetch = async () => ({ json: async () => ({}) }) as Response
      expect(await ensureToken()).toBe('')
      expect(getToken()).toBe('')
    } finally {
      if (prevEnvToken === undefined) delete env.VITE_MIRA_TOKEN
      else env.VITE_MIRA_TOKEN = prevEnvToken
    }
  })

  test('explicit token replacement clears the marker and becomes active', () => {
    clearTokenOn401()
    setToken('replacement-token')
    expect(getToken()).toBe('replacement-token')
  })

  test('discovered token replaces the rejected fallback and clears the marker', async () => {
    clearTokenOn401()
    globalThis.fetch = async (input: RequestInfo | URL) =>
      ({
        json: async () =>
          String(input).includes('/auth/token') ? { token: 'discovered-token' } : {},
      }) as Response

    expect(await ensureToken()).toBe('discovered-token')
    expect(getToken()).toBe('discovered-token')
  })

  test('setToken suppresses duplicate mira:token-change when token is unchanged', () => {
    const events: string[] = []
    const origWindow = globalThis.window
    globalThis.window = {
      dispatchEvent(ev: CustomEvent<{ token: string }>) {
        if (ev?.type === 'mira:token-change') events.push(ev.detail?.token ?? '')
        return true
      },
      addEventListener() {},
      removeEventListener() {},
      location: { protocol: 'http:', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    } as any

    try {
      setToken('tok-abc')
      setToken('tok-abc')
      expect(events).toEqual(['tok-abc'])
    } finally {
      globalThis.window = origWindow
    }
  })

  test('createSocket avoids duplicate CONNECTING sockets and ignores stale close/error after reconnect', () => {
    const created: FakeSocket[] = []
    class FakeSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = FakeSocket.CONNECTING
      onopen: (() => void) | null = null
      onmessage: ((e: unknown) => void) | null = null
      onclose: (() => void) | null = null
      onerror: ((e: unknown) => void) | null = null
      sent: string[] = []
      constructor(public url: string) {
        created.push(this)
      }
      send(data: string) {
        this.sent.push(data)
      }
      close() {
        this.readyState = FakeSocket.CLOSED
        this.onclose?.()
      }
    }

    const origWS = globalThis.WebSocket
    const origWindow = globalThis.window
    globalThis.WebSocket = FakeSocket as any
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true
      },
      localStorage: globalThis.localStorage,
      sessionStorage: globalThis.sessionStorage,
      location: { protocol: 'http:', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    } as any
    let closeCount = 0
    let errorCount = 0

    try {
      const sock = createSocket({
        close: () => {
          closeCount += 1
        },
        error: () => {
          errorCount += 1
        },
      })

      const first = sock.connect() as unknown as FakeSocket
      const second = sock.connect() as unknown as FakeSocket
      expect(created.length).toBe(1)
      expect(second).toBe(first)

      const third = sock.reconnect() as unknown as FakeSocket
      expect(created.length).toBe(2)
      expect(third).not.toBe(first)
      // Late close/error events on replaced first socket must not fire handlers
      first.onclose?.()
      first.onerror?.(new Error('stale'))
      expect(closeCount).toBe(0)
      expect(errorCount).toBe(0)

      sock.disconnect()
      expect(closeCount).toBe(1)
      expect(sock.ws).toBeNull()
    } finally {
      globalThis.WebSocket = origWS
      globalThis.window = origWindow
    }
  })
})
