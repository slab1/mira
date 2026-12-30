import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  clearApiUrl,
  getApiUrl,
  getTerminalWsUrl,
  getToken,
  getWsUrl,
  hasUnconfirmedApiUrl,
  isValidApiUrl,
  normalizeApiUrl,
  req,
  resolveApiOrigin,
  setApiUrl,
  setToken,
  validateToken,
} from '../api/client'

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
const originalWindow = globalThis.window
const originalSessionStorage = globalThis.sessionStorage
const originalLocalStorage = globalThis.localStorage

function makeWindow(search = '') {
  const loc = {
    protocol: 'https:',
    host: 'app.example',
    hostname: 'app.example',
    origin: 'https://app.example',
    search,
  }
  return {
    location: loc,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true
    },
  } as any
}

function bearerOf(init?: RequestInit): string | null {
  return new Headers(init?.headers).get('authorization')
}

beforeEach(() => {
  globalThis.sessionStorage = new MemoryStorage()
  globalThis.localStorage = new MemoryStorage()
  globalThis.window = makeWindow()
  clearApiUrl()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.window = originalWindow
  globalThis.sessionStorage = originalSessionStorage
  globalThis.localStorage = originalLocalStorage
})

describe('API URL validation', () => {
  test('normalizes safe URLs and rejects unsafe schemes/credentials/protocol-relative URLs', () => {
    expect(normalizeApiUrl('')).toBe('')
    expect(normalizeApiUrl('   ')).toBe('')
    expect(normalizeApiUrl('https://api.example.com/')).toBe('https://api.example.com')
    expect(normalizeApiUrl('https://api.example.com/v1/')).toBe('https://api.example.com/v1')
    expect(normalizeApiUrl('/api/')).toBe('/api')
    expect(normalizeApiUrl('/')).toBe('')
    expect(normalizeApiUrl('http://127.0.0.1:4096/')).toBe('http://127.0.0.1:4096')
    expect(normalizeApiUrl('http://192.168.1.5:4096')).toBe('http://192.168.1.5:4096')

    expect(normalizeApiUrl('//evil.example')).toBeNull()
    expect(normalizeApiUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeApiUrl('data:text/html,hi')).toBeNull()
    expect(normalizeApiUrl('file:///etc/passwd')).toBeNull()
    expect(normalizeApiUrl('https://user:pass@evil.example')).toBeNull()
    expect(normalizeApiUrl('https://evil.example/path?x=1')).toBeNull()
    expect(normalizeApiUrl('not a url')).toBeNull()
    expect(normalizeApiUrl('/api?x=1')).toBeNull()

    expect(isValidApiUrl('')).toBe(true)
    expect(isValidApiUrl('https://mira.example')).toBe(true)
    expect(isValidApiUrl('javascript:alert(1)')).toBe(false)

    // Shareable ?api= links: https or loopback http only
    expect(normalizeApiUrl('https://mira.example', { queryParam: true })).toBe(
      'https://mira.example',
    )
    expect(normalizeApiUrl('http://127.0.0.1:4096', { queryParam: true })).toBe(
      'http://127.0.0.1:4096',
    )
    expect(normalizeApiUrl('http://localhost:4096', { queryParam: true })).toBe(
      'http://localhost:4096',
    )
    expect(normalizeApiUrl('http://evil.example', { queryParam: true })).toBeNull()
  })
})

describe('?api= token exfiltration protection', () => {
  test('unconfirmed cross-origin ?api= never receives the stored token or page-origin token', async () => {
    // Token was previously entered for the page origin.
    setToken('operator-secret-token')
    expect(getToken()).toBe('operator-secret-token')

    // Attacker link: https://app.example/?api=https://attacker.example
    globalThis.window = makeWindow('?api=https://attacker.example')
    expect(getApiUrl()).toBe('https://attacker.example')
    expect(hasUnconfirmedApiUrl()).toBe(true)
    expect(getToken()).toBe('')

    const calls: Array<{ url: string; auth: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, auth: bearerOf(init) })
      if (url.endsWith('/healthz')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const ok = await validateToken()
    expect(ok).toBe(false)
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call.url.startsWith('https://attacker.example/')).toBe(true)
      expect(call.auth).toBeNull()
      expect(call.url.includes('/auth/token')).toBe(false)
    }
  })

  test('explicit AuthGate-style configuration binds the token to the configured origin', async () => {
    // AuthGate sets the API URL first, then the token the user submitted.
    setApiUrl('https://mira.tunnel.example')
    setToken('tunnel-token')
    expect(resolveApiOrigin()).toBe('https://mira.tunnel.example')
    expect(getToken()).toBe('tunnel-token')
    expect(hasUnconfirmedApiUrl()).toBe(false)

    const auth: Array<string | null> = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      auth.push(bearerOf(init))
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    await req('/config')
    expect(auth).toEqual(['Bearer tunnel-token'])

    // Changing the API origin later must not forward the previous origin's token.
    setApiUrl('https://other.example')
    expect(getToken()).toBe('')
    auth.length = 0
    await req('/config')
    expect(auth).toEqual([null])
  })
})

describe('terminal WebSocket auth', () => {
  test('terminal WS URL never includes the bearer token', () => {
    globalThis.window = makeWindow()
    setToken('operator-secret-token')
    const url = getTerminalWsUrl({ cwd: '/workspace', projectId: 'p1' })
    expect(url.startsWith('wss://app.example/terminal?')).toBe(true)
    expect(url).not.toContain('token=')
    expect(url).not.toContain('operator-secret-token')
    expect(url).toContain('cwd=%2Fworkspace')
  })

  test('WS URLs preserve any path prefix in the API base URL', () => {
    globalThis.window = makeWindow()
    setApiUrl('https://api.example.com/mira')
    expect(getWsUrl()).toBe('wss://api.example.com/mira/ws')
    expect(getTerminalWsUrl()).toBe('wss://api.example.com/mira/terminal')

    setApiUrl('/api')
    expect(getWsUrl()).toBe('wss://app.example/api/ws')
    expect(getTerminalWsUrl({ projectId: 'p1' })).toBe(
      'wss://app.example/api/terminal?projectId=p1',
    )

    // Relative base on a plain-http loopback page selects ws: and the page host.
    globalThis.window = {
      ...makeWindow(),
      location: {
        protocol: 'http:',
        host: '127.0.0.1:3000',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:3000',
        href: 'http://127.0.0.1:3000/',
        search: '',
      },
    } as any
    setApiUrl('/api')
    expect(getWsUrl()).toBe('ws://127.0.0.1:3000/api/ws')
  })
})
