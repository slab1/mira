import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { clearTokenOn401, createSocket, ensureToken, getToken, setToken } from '../api/client'

class MemoryStorage implements Storage {
  values = new Map<string, string>()
  get length() {
    return this.values.size
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null
  }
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
const originalWindow = globalThis.window

beforeEach(() => {
  globalThis.sessionStorage = new MemoryStorage()
  globalThis.localStorage = new MemoryStorage()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.sessionStorage = originalSessionStorage
  globalThis.localStorage = originalLocalStorage
  globalThis.window = originalWindow
})

function installWindow(search = ''): void {
  globalThis.window = {
    location: {
      protocol: 'http:',
      host: '127.0.0.1:3000',
      hostname: '127.0.0.1',
      origin: 'http://127.0.0.1:3000',
      search,
    },
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true
    },
  } as any
}

describe('token storage & clear marker', () => {
  // Keep this test first: it exercises the fresh-tab state (no clear marker yet).
  test('discovers a same-origin dev token when no token is set', async () => {
    installWindow()
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      ({
        json: async () =>
          String(input).includes('/auth/token') ? { token: 'discovered-token' } : {},
      }) as Response) as typeof fetch

    expect(await ensureToken()).toBe('discovered-token')
    expect(getToken()).toBe('discovered-token')
  })

  test('401 clears the token and blocks auto-discovery until an explicit token is entered', async () => {
    installWindow()
    setToken('rejected-token')
    expect(getToken()).toBe('rejected-token')

    clearTokenOn401()
    expect(getToken()).toBe('')
    expect(globalThis.sessionStorage.getItem('mira_token')).toBeNull()
    expect(globalThis.sessionStorage.getItem('mira_token_origin')).toBeNull()

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return { json: async () => ({ token: 'rediscovered-token' }) } as Response
    }) as unknown as typeof fetch
    expect(await ensureToken()).toBe('')
    expect(fetchCalls).toBe(0)
    expect(getToken()).toBe('')

    setToken('replacement-token')
    expect(getToken()).toBe('replacement-token')
  })

  test('tokens are never persisted to localStorage (sessionStorage only)', () => {
    installWindow()
    setToken('tab-scoped-secret')
    setToken('tab-scoped-secret')
    expect(globalThis.sessionStorage.getItem('mira_token')).toBe('tab-scoped-secret')
    expect(globalThis.localStorage.getItem('mira_token')).toBeNull()
    expect(globalThis.localStorage.getItem('mira_token_origin')).toBeNull()
    expect(globalThis.localStorage.getItem('mira_token_cleared')).toBeNull()
  })

  test('legacy localStorage token is purged and never read back', () => {
    installWindow()
    globalThis.localStorage.setItem('mira_token', 'legacy-persisted-token')
    getToken()
    expect(globalThis.localStorage.getItem('mira_token')).toBeNull()
    expect(globalThis.sessionStorage.getItem('mira_token')).toBeNull()
  })

  test('setToken suppresses duplicate mira:token-change when token is unchanged', () => {
    const events: string[] = []
    globalThis.window = {
      dispatchEvent(ev: CustomEvent<{ token: string }>) {
        if (ev?.type === 'mira:token-change') events.push(ev.detail?.token ?? '')
        return true
      },
      addEventListener() {},
      removeEventListener() {},
      location: {
        protocol: 'http:',
        host: '127.0.0.1:3000',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:3000',
        search: '',
      },
      localStorage: globalThis.localStorage,
      sessionStorage: globalThis.sessionStorage,
    } as any

    setToken('tok-abc')
    setToken('tok-abc')
    expect(events).toEqual(['tok-abc'])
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
    globalThis.WebSocket = FakeSocket as any
    installWindow()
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
    }
  })
})
