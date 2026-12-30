import { describe, expect, test, afterEach } from 'bun:test'
import { Hono } from 'hono'
import type { MiraConfig } from '../types/index.js'
import { redactConfig, mountConfigRoutes } from './config.js'
import { getConfig, resetConfigCache } from '../config/index.js'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('redactConfig', () => {
  test('redacts every rotated key and secret-bearing provider header', () => {
    const config = {
      provider: {
        test: {
          name: 'Test provider',
          options: {
            baseURL: 'https://api.example.test',
            apiKey: ['first-secret', 'second-secret'],
            headers: {
              Authorization: 'Bearer header-secret',
              'X-API-Key': 'header-api-key',
              'HTTP-Referer': 'https://mira.example.test',
            },
          },
          models: {},
        },
      },
    } as unknown as MiraConfig

    const redacted = redactConfig(config)
    const options = redacted.provider.test?.options

    expect(options?.apiKey).toEqual(['***', '***'])
    expect(options?.headers).toEqual({
      Authorization: '***',
      'X-API-Key': '***',
      'HTTP-Referer': 'https://mira.example.test',
    })
    expect(JSON.stringify(redacted)).not.toContain('secret')
    expect(JSON.stringify(config)).toContain('first-secret')
  })
})

// P2-7 regression: `google` lists two env fallbacks for apiKey, and the model
// discovery route expanded it as a string — `value.replace is not a function`,
// so GET /config/providers/google/models always 500'd.
describe('provider model discovery with an array apiKey', () => {
  let dir: string
  let server: { stop: (c?: boolean) => void; port: number | undefined }
  let BASE: string
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetConfigCache()
    try {
      server.stop(true)
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('uses the first configured key instead of throwing', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-provmodels-'))
    process.env.MIRA_TEST_GKEY = 'gkey-value'
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        provider: {
          gprov: {
            name: 'G',
            options: {
              baseURL: 'https://g.test/v1',
              apiKey: ['{env:MIRA_TEST_GKEY}', '{env:MIRA_TEST_OTHER_KEY}'],
            },
            models: {},
          },
        },
      }),
    )
    resetConfigCache()
    // sanity: the config really does carry an array
    const raw = getConfig(dir).provider.gprov?.options?.apiKey
    expect(Array.isArray(raw)).toBe(true)

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    BASE = `http://127.0.0.1:${server.port}`

    // Only intercept the UPSTREAM call (g.test); let localhost reach the server.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('g.test')) {
        const auth = new Headers(init?.headers).get('authorization')
        expect(auth).toBe('Bearer gkey-value')
        return new Response(JSON.stringify({ data: [{ id: 'gemini-2.5-flash' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return originalFetch(input as RequestInfo, init)
    }) as typeof fetch

    const res = await fetch(`${BASE}/providers/gprov/models?cwd=${encodeURIComponent(dir)}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; models?: Array<{ id: string }> }
    expect(body.ok).toBe(true)
    expect(body.models?.[0]?.id).toContain('gemini-2.5-flash')
    delete process.env.MIRA_TEST_GKEY
  })
})

// `provider.*.models[].limit` is required by the schema and was being dropped
// by the /providers listing, so the configured context/output window could
// never reach the UI — declared-but-unused dead config.
describe('provider listing surfaces model limits', () => {
  let dir: string
  let server: { stop: (c?: boolean) => void; port: number | undefined }
  let BASE: string

  afterEach(() => {
    resetConfigCache()
    try {
      server.stop(true)
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('context/output limits are returned per model', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-provlimit-'))
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        provider: {
          lprov: {
            name: 'L',
            options: { baseURL: 'https://l.test/v1', apiKey: 'k' },
            models: {
              'big-model': { name: 'Big', limit: { context: 200000, output: 8192 } },
              'small-model': { name: 'Small', limit: { context: 8000, output: 2048 } },
            },
          },
        },
      }),
    )
    resetConfigCache()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    BASE = `http://127.0.0.1:${server.port}`

    const res = await fetch(`${BASE}/providers?cwd=${encodeURIComponent(dir)}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{
      id: string
      models: Array<{ id: string; limit: { context: number | null; output: number | null } | null }>
    }>
    const prov = (Array.isArray(body) ? body : []).find((p) => p.id === 'lprov')
    expect(prov).toBeDefined()
    const big = prov!.models.find((m) => m.id === 'big-model')
    expect(big?.limit?.context).toBe(200000)
    expect(big?.limit?.output).toBe(8192)
  })
})

describe('provider model discovery fallback and mira.env support', () => {
  let dir: string
  let server: { stop: (c?: boolean) => void; port: number | undefined }
  let BASE: string

  afterEach(() => {
    resetConfigCache()
    try {
      server.stop(true)
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('falls back to configured static models when no apiKey is set', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-staticfall-'))
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        provider: {
          testprov: {
            name: 'Test',
            options: { baseURL: 'https://test.example/v1', apiKey: '' },
            models: {
              'static-model-1': { name: 'Static Model 1', limit: { context: 128000, output: 4096 } },
            },
          },
        },
      }),
    )
    resetConfigCache()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    BASE = `http://127.0.0.1:${server.port}`

    const res = await fetch(`${BASE}/providers/testprov/models?cwd=${encodeURIComponent(dir)}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; models?: Array<{ id: string; name: string }>; warning?: string }
    expect(body.ok).toBe(true)
    expect(body.models?.[0]?.id).toBe('static-model-1')
    expect(body.warning).toContain('configured')
  })

  test('PATCH /config offloads literal apiKey to mira.env and keeps config secret-free', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-patchsec-'))
    const prevMiraDir = process.env.MIRA_DIR
    const prevMyProv = process.env.MYPROVIDER_API_KEY
    process.env.MIRA_DIR = dir
    try {
      writeFileSync(join(dir, 'mira.json'), JSON.stringify({ model: 'test/m1', provider: {} }))
      resetConfigCache()
      const app = new Hono<{ Variables: { requestId: string } }>()
      mountConfigRoutes(app)
      server = Bun.serve({ port: 0, fetch: app.fetch })
      BASE = `http://127.0.0.1:${server.port}`

      const res = await fetch(`${BASE}/config?cwd=${encodeURIComponent(dir)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patch: {
            provider: {
              myprovider: {
                name: 'My Provider',
                options: {
                  baseURL: 'https://myprov.example/v1',
                  apiKey: 'sk-ant-api03-verylongsecretkey1234567890abcdefghijklmnopqrstuvwxyz',
                },
              },
            },
          },
        }),
      })
      expect(res.status).toBe(200)
      const savedContent = JSON.parse(await Bun.file(join(dir, 'mira.json')).text())
      expect(savedContent.provider?.myprovider?.options?.apiKey).toBe('{env:MYPROVIDER_API_KEY}')
      const envContent = await Bun.file(join(dir, 'mira.env')).text()
      expect(envContent).toContain('MYPROVIDER_API_KEY=sk-ant-api03-')
    } finally {
      if (prevMiraDir === undefined) delete process.env.MIRA_DIR
      else process.env.MIRA_DIR = prevMiraDir
      if (prevMyProv === undefined) delete process.env.MYPROVIDER_API_KEY
      else process.env.MYPROVIDER_API_KEY = prevMyProv
    }
  })

  test('PATCH /config strips redaction sentinels even when adding a new provider entry', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-patchsent-'))
    writeFileSync(join(dir, 'mira.json'), JSON.stringify({ model: 'nvidia/m1', provider: {} }))
    resetConfigCache()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    BASE = `http://127.0.0.1:${server.port}`

    const res = await fetch(`${BASE}/config?cwd=${encodeURIComponent(dir)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patch: {
          provider: {
            google: {
              name: 'Google',
              options: {
                baseURL: 'https://generativelanguage.googleapis.com/v1beta',
                apiKey: ['***', '***'],
                headers: { Authorization: '***', 'X-Title': 'Mira' },
              },
              models: {},
            },
            openrouter: {
              name: 'OpenRouter',
              options: {
                baseURL: 'https://openrouter.ai/api/v1',
                apiKey: '***',
              },
              models: {},
            },
          },
        },
      }),
    })
    expect(res.status).toBe(200)
    const saved = JSON.parse(await Bun.file(join(dir, 'mira.json')).text())
    expect(saved.provider?.google?.options?.apiKey).toBeUndefined()
    expect(saved.provider?.google?.options?.headers?.Authorization).toBeUndefined()
    expect(saved.provider?.google?.options?.headers?.['X-Title']).toBe('Mira')
    expect(saved.provider?.openrouter?.options?.apiKey).toBeUndefined()
  })

  test('GET /providers does not treat redacted "***" keys on disk as configured', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-sentprov-'))
    const prevGoogle = process.env.GOOGLE_API_KEY
    const prevGemini = process.env.GEMINI_API_KEY
    delete process.env.GOOGLE_API_KEY
    delete process.env.GEMINI_API_KEY
    try {
      writeFileSync(
        join(dir, 'mira.json'),
        JSON.stringify({
          provider: {
            google: {
              name: 'Google',
              options: {
                baseURL: 'https://generativelanguage.googleapis.com/v1beta',
                apiKey: ['***', '***'],
              },
              models: {},
            },
          },
        }),
      )
      resetConfigCache()
      const app = new Hono<{ Variables: { requestId: string } }>()
      mountConfigRoutes(app)
      server = Bun.serve({ port: 0, fetch: app.fetch })
      BASE = `http://127.0.0.1:${server.port}`

      const res = await fetch(`${BASE}/providers?cwd=${encodeURIComponent(dir)}`)
      expect(res.status).toBe(200)
      const list = (await res.json()) as Array<{ id: string; hasKey: boolean; status: string }>
      const google = list.find((p) => p.id === 'google')
      expect(google).toBeDefined()
      expect(google!.hasKey).toBe(false)
      expect(google!.status).toBe('missing-key')
    } finally {
      if (prevGoogle !== undefined) process.env.GOOGLE_API_KEY = prevGoogle
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini
    }
  })

  test('GET /providers does not treat unkeyed colibri or instinct defaults as configured', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-localprov-'))
    const prevColi = process.env.COLI_API_KEY
    const prevInstinct = process.env.INSTINCT_API_KEY
    delete process.env.COLI_API_KEY
    delete process.env.INSTINCT_API_KEY
    try {
      writeFileSync(join(dir, 'mira.json'), JSON.stringify({}))
      resetConfigCache()
      const app = new Hono<{ Variables: { requestId: string } }>()
      mountConfigRoutes(app)
      server = Bun.serve({ port: 0, fetch: app.fetch })
      BASE = `http://127.0.0.1:${server.port}`

      const res = await fetch(`${BASE}/providers?cwd=${encodeURIComponent(dir)}`)
      expect(res.status).toBe(200)
      const list = (await res.json()) as Array<{
        id: string
        hasKey: boolean
        isLocal?: boolean
        status: string
      }>
      const colibri = list.find((p) => p.id === 'colibri')
      const instinct = list.find((p) => p.id === 'instinct')
      expect(colibri).toBeDefined()
      expect(colibri!.isLocal).toBe(true)
      expect(colibri!.hasKey).toBe(false)
      expect(colibri!.status).toBe('local')
      expect(instinct).toBeDefined()
      expect(instinct!.isLocal).toBe(true)
      expect(instinct!.hasKey).toBe(false)
      expect(instinct!.status).toBe('local')
    } finally {
      if (prevColi !== undefined) process.env.COLI_API_KEY = prevColi
      if (prevInstinct !== undefined) process.env.INSTINCT_API_KEY = prevInstinct
    }
  })

  test('GET /providers/local returns offline runtime and model inventory alongside providers', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    BASE = `http://127.0.0.1:${server.port}`

    const res = await fetch(`${BASE}/providers/local`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      providers: unknown[]
      offline?: {
        installedRuntimes: unknown[]
        onDiskModels: unknown[]
        builtIn: { id: string; status: string }
      }
    }
    expect(body.ok).toBe(true)
    expect(Array.isArray(body.providers)).toBe(true)
    expect(body.offline?.builtIn.id).toBe('offline/mira-local')
    expect(body.offline?.builtIn.status).toBe('ready')
    expect(Array.isArray(body.offline?.installedRuntimes)).toBe(true)
    expect(Array.isArray(body.offline?.onDiskModels)).toBe(true)
  })

  test('GET /providers exposes downloaded GGUF chat models (with .gguf) and offline/mira-local, skipping embed-only files', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { resetOfflineModelCache } = await import('../gateway/offline-models.js')
    const { buildRegistry } = await import('../gateway/provider.js')

    const dir = mkdtempSync(join(tmpdir(), 'mira-providers-gguf-'))
    const prevModelsDir = process.env.MIRA_MODELS_DIR
    try {
      process.env.MIRA_MODELS_DIR = dir
      writeFileSync(join(dir, 'SmolLM2-135M-Instruct-Q8_0.gguf'), 'GGUF')
      writeFileSync(join(dir, 'bge-micro-v2-q8_0.gguf'), 'GGUF')
      resetOfflineModelCache()

      const app = new Hono<{ Variables: { requestId: string } }>()
      mountConfigRoutes(app)
      server = Bun.serve({ port: 0, fetch: app.fetch })
      BASE = `http://127.0.0.1:${server.port}`

      const res = await fetch(`${BASE}/providers`)
      expect(res.status).toBe(200)
      const list = (await res.json()) as Array<{
        id: string
        hasKey: boolean
        isLocal?: boolean
        status: string
        models: Array<{ id: string }>
      }>

      const llama = list.find((p) => p.id === 'llama-server')
      expect(llama).toBeDefined()
      expect(llama!.hasKey).toBe(true)
      expect(llama!.isLocal).toBe(true)
      expect(llama!.status).toBe('local')
      expect(llama!.models.some((m) => m.id === 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf')).toBe(true)
      expect(llama!.models.some((m) => m.id.includes('bge-micro-v2'))).toBe(false)

      const offline = list.find((p) => p.id === 'offline')
      expect(offline).toBeDefined()
      expect(offline!.hasKey).toBe(true)
      expect(offline!.isLocal).toBe(true)
      expect(offline!.models.some((m) => m.id === 'offline/mira-local')).toBe(true)

      const reg = buildRegistry({ model: 'auto', permission: {}, mcp: {}, provider: {} })
      const slm = reg.resolve('llama-server/SmolLM2-135M-Instruct-Q8_0.gguf')
      expect(slm.providerKey).toBe('llama-server')
      expect(slm.modelID).toBe('SmolLM2-135M-Instruct-Q8_0.gguf')
      expect(slm.baseURL).toBe('http://127.0.0.1:11450/v1')

      const embed = reg.resolve('llama-embed/bge-micro-v2-q8_0.gguf')
      expect(embed.providerKey).toBe('llama-embed')
      expect(embed.baseURL).toBe('http://127.0.0.1:11451/v1')

      const mlx = reg.resolve('mlx-lm/TinyLlama')
      expect(mlx.providerKey).toBe('mlx-lm')
      expect(mlx.baseURL).toBe('http://127.0.0.1:11450/v1')
    } finally {
      if (prevModelsDir === undefined) delete process.env.MIRA_MODELS_DIR
      else process.env.MIRA_MODELS_DIR = prevModelsDir
      resetOfflineModelCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
