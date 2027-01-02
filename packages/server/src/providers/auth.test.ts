import { describe, test, expect, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isValidApiKey,
  isMaskedApiKey,
  isPlaceholderApiKey,
  isApiKeyAuthError,
  KeyRing,
  expandApiKey,
} from './auth.js'
import { mountConfigRoutes } from '../routes/config.js'
import { resetConfigCache } from '../config/index.js'

describe('providers/auth key validation & placeholder rejection', () => {
  test('rejects template placeholder keys, masked keys, env references, and malformed JWTs', () => {
    const invalid = [
      '',
      '   ',
      '***',
      '*****',
      'MY_***_KEY',
      'nva***1234',
      '{env:NVIDIA_API_KEY}',
      'MY_GEMINI_API_KEY',
      'YOUR_OPENAI_API_KEY',
      'YOUR_API_KEY',
      'your-secret-api-key-share-with-team',
      'change-me',
      'replace-me',
      '<YOUR_API_KEY>',
      '[API_KEY]',
      'sk-...',
      'nvapi-xxxx',
      'eyJhbGciOiJIUzI1NiJ9broken',
      'eyjheader.payloadwithoutsignature',
    ]
    for (const k of invalid) {
      expect(isValidApiKey(k)).toBe(false)
    }
    expect(isMaskedApiKey('MY_***_KEY')).toBe(true)
    expect(isPlaceholderApiKey('MY_GEMINI_API_KEY')).toBe(true)
  })

  test('accepts real-looking keys and unit-test dummy keys', () => {
    const valid = [
      'k',
      'k-aaa',
      'gkey-value',
      'sk-test',
      'nvapi-test-123456',
      'nvapi-AbCdEf1234567890_xyz',
      'AIzaSyDummyTestKey12345',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123',
      'mock-gemini-key-for-testing-12345',
    ]
    for (const k of valid) {
      expect(isValidApiKey(k)).toBe(true)
    }
  })

  test('recognizes NVIDIA Invalid JWT serialization error as auth/rotatable error', () => {
    const msg =
      'Gateway 401: {"status":401,"title":"Unauthorized","detail":"Invalid JWT serialization: Missing dot delimiter(s)"}'
    expect(isApiKeyAuthError(msg)).toBe(true)
    expect(KeyRing.isRotatableError(401, msg)).toBe(true)
    expect(
      KeyRing.isRotatableError(undefined, 'Invalid JWT serialization: Missing dot delimiter(s)'),
    ).toBe(true)
  })

  test('expandApiKey skips placeholder env vars and returns empty', () => {
    const prevGoogle = process.env.GOOGLE_API_KEY
    const prevGemini = process.env.GEMINI_API_KEY
    const prevMiraDir = process.env.MIRA_DIR
    const tempDir = mkdtempSync(join(tmpdir(), 'mira-auth-test-'))
    process.env.MIRA_DIR = tempDir
    delete process.env.GOOGLE_API_KEY
    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY'
    try {
      expect(expandApiKey(['{env:GOOGLE_API_KEY}'], 'google')).toEqual([])
    } finally {
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY
      else process.env.GOOGLE_API_KEY = prevGoogle
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = prevGemini
      if (prevMiraDir === undefined) delete process.env.MIRA_DIR
      else process.env.MIRA_DIR = prevMiraDir
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {}
    }
  })
})

describe('GET /providers placeholder env isolation', () => {
  let dir: string
  let server: { stop: (c?: boolean) => void; port: number | undefined }

  afterEach(() => {
    resetConfigCache()
    try {
      server.stop(true)
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('does not report google as configured when GEMINI_API_KEY is MY_GEMINI_API_KEY', async () => {
    const prevGoogle = process.env.GOOGLE_API_KEY
    const prevGemini = process.env.GEMINI_API_KEY
    const prevGenAi = process.env.GOOGLE_GENERATIVE_AI_API_KEY
    const prevMiraDir = process.env.MIRA_DIR
    delete process.env.GOOGLE_API_KEY
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY'

    try {
      dir = mkdtempSync(join(tmpdir(), 'mira-placeholder-prov-'))
      process.env.MIRA_DIR = dir
      writeFileSync(join(dir, 'mira.json'), JSON.stringify({}))
      resetConfigCache()
      const app = new Hono<{ Variables: { requestId: string } }>()
      mountConfigRoutes(app)
      server = Bun.serve({ port: 0, fetch: app.fetch })
      const base = `http://127.0.0.1:${server.port}`

      const res = await fetch(`${base}/providers?cwd=${encodeURIComponent(dir)}`)
      expect(res.status).toBe(200)
      const list = (await res.json()) as Array<{ id: string; hasKey: boolean; status: string }>
      const google = list.find((p) => p.id === 'google')
      expect(google).toBeDefined()
      expect(google!.hasKey).toBe(false)
      expect(google!.status).toBe('missing-key')

      const testCredRes = await fetch(`${base}/providers/test-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'google', apiKey: 'MY_GEMINI_API_KEY' }),
      })
      expect(testCredRes.status).toBe(200)
      const testCred = (await testCredRes.json()) as { ok: boolean; error?: string }
      expect(testCred.ok).toBe(false)
      expect(testCred.error).toContain('placeholder')
    } finally {
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY
      else process.env.GOOGLE_API_KEY = prevGoogle
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = prevGemini
      if (prevGenAi === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
      else process.env.GOOGLE_GENERATIVE_AI_API_KEY = prevGenAi
      if (prevMiraDir === undefined) delete process.env.MIRA_DIR
      else process.env.MIRA_DIR = prevMiraDir
    }
  })
})

describe('AQ. Google keys', () => {
  test('rejected by default, accepted with MIRA_ALLOW_AQ_KEYS=1', () => {
    const prev = process.env.MIRA_ALLOW_AQ_KEYS
    try {
      delete process.env.MIRA_ALLOW_AQ_KEYS
      expect(isValidApiKey('AQ.Ab8RN6ExampleContainerTokenValue')).toBe(false)
      process.env.MIRA_ALLOW_AQ_KEYS = '1'
      expect(isValidApiKey('AQ.Ab8RN6ExampleContainerTokenValue')).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.MIRA_ALLOW_AQ_KEYS
      else process.env.MIRA_ALLOW_AQ_KEYS = prev
    }
  })

  test('POST /providers/test-credentials handles masked keys, {env:VAR}, and explicit Google AQ. keys', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    const base = `http://127.0.0.1:${server.port}`
    const prevVar = process.env.MIRA_CRED_TEST_KEY
    const prevAq = process.env.MIRA_ALLOW_AQ_KEYS
    const originalFetch = globalThis.fetch
    try {
      delete process.env.MIRA_CRED_TEST_KEY
      delete process.env.MIRA_ALLOW_AQ_KEYS

      const maskedRes = await fetch(`${base}/providers/test-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'openai', apiKey: 'sk-***1234' }),
      })
      const maskedBody = (await maskedRes.json()) as { ok: boolean; error?: string }
      expect(maskedBody.ok).toBe(false)
      expect(maskedBody.error).toContain('Masked')

      const unsetEnvRes = await fetch(`${base}/providers/test-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'openai', apiKey: '{env:MIRA_CRED_TEST_KEY}' }),
      })
      const unsetEnvBody = (await unsetEnvRes.json()) as { ok: boolean; error?: string }
      expect(unsetEnvBody.ok).toBe(false)
      expect(unsetEnvBody.error).toContain('MIRA_CRED_TEST_KEY')

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes('generativelanguage.googleapis.com')) {
          if (url.includes('BadGoogleKey')) {
            return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response(
            JSON.stringify({
              models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return originalFetch(input, init)
      }) as typeof fetch

      const aqRes = await fetch(`${base}/providers/test-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'google', apiKey: 'AQ.Ab8RN6LiveGoogleKey123' }),
      })
      const aqBody = (await aqRes.json()) as { ok: boolean; modelCount?: number }
      expect(aqBody.ok).toBe(true)
      expect(aqBody.modelCount).toBeGreaterThan(0)

      const badAqRes = await fetch(`${base}/providers/test-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'google', apiKey: 'AQ.BadGoogleKey' }),
      })
      const badAqBody = (await badAqRes.json()) as { ok: boolean; error?: string }
      expect(badAqBody.ok).toBe(false)
      expect(badAqBody.error).toContain('Invalid API key for Google Gemini')
    } finally {
      globalThis.fetch = originalFetch
      if (prevVar === undefined) delete process.env.MIRA_CRED_TEST_KEY
      else process.env.MIRA_CRED_TEST_KEY = prevVar
      if (prevAq === undefined) delete process.env.MIRA_ALLOW_AQ_KEYS
      else process.env.MIRA_ALLOW_AQ_KEYS = prevAq
      try {
        server.stop(true)
      } catch {}
    }
  })

  test('PATCH /config persists explicit Google AQ. key to mira.env and enables MIRA_ALLOW_AQ_KEYS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-google-aq-save-'))
    const miraDir = mkdtempSync(join(tmpdir(), 'mira-google-aq-env-'))
    const prevMiraDir = process.env.MIRA_DIR
    const prevGoogle = process.env.GOOGLE_API_KEY
    const prevAq = process.env.MIRA_ALLOW_AQ_KEYS
    process.env.MIRA_DIR = miraDir
    delete process.env.GOOGLE_API_KEY
    delete process.env.MIRA_ALLOW_AQ_KEYS

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const saveRes = await fetch(`${base}/config?cwd=${encodeURIComponent(dir)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patch: {
            provider: {
              google: {
                npm: '@ai-sdk/google',
                name: 'Google',
                options: {
                  baseURL: 'https://generativelanguage.googleapis.com/v1beta',
                  apiKey: 'AQ.Ab8RN6UserSavedGoogleKey9876',
                },
                models: {},
              },
            },
          },
        }),
      })
      expect(saveRes.status).toBe(200)
      const saveBody = (await saveRes.json()) as {
        provider?: { google?: { options?: { apiKey?: string } } }
      }
      expect(saveBody.provider?.google?.options?.apiKey).toBe('***')

      const envContent = readFileSync(join(miraDir, 'mira.env'), 'utf8')
      expect(envContent).toContain('GOOGLE_API_KEY=AQ.Ab8RN6UserSavedGoogleKey9876')
      expect(envContent).toContain('MIRA_ALLOW_AQ_KEYS=1')
      expect(process.env.MIRA_ALLOW_AQ_KEYS).toBe('1')
      expect(isValidApiKey('AQ.Ab8RN6UserSavedGoogleKey9876')).toBe(true)

      const savedFile = JSON.parse(readFileSync(join(dir, 'mira.json'), 'utf8')) as {
        provider?: { google?: { options?: { apiKey?: string } } }
      }
      expect(savedFile.provider?.google?.options?.apiKey).toBe('{env:GOOGLE_API_KEY}')

      const provRes = await fetch(`${base}/providers?cwd=${encodeURIComponent(dir)}`)
      const provList = (await provRes.json()) as Array<{
        id: string
        hasKey: boolean
        status: string
      }>
      const google = provList.find((p) => p.id === 'google')
      expect(google?.hasKey).toBe(true)
      expect(google?.status).toBe('configured')
    } finally {
      try {
        server.stop(true)
      } catch {}
      rmSync(dir, { recursive: true, force: true })
      rmSync(miraDir, { recursive: true, force: true })
      if (prevMiraDir === undefined) delete process.env.MIRA_DIR
      else process.env.MIRA_DIR = prevMiraDir
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY
      else process.env.GOOGLE_API_KEY = prevGoogle
      if (prevAq === undefined) delete process.env.MIRA_ALLOW_AQ_KEYS
      else process.env.MIRA_ALLOW_AQ_KEYS = prevAq
    }
  })
})
