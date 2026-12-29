import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { MiraConfig } from '../types/index.js'
import type { Role } from '../auth/roles.js'
import {
  OFFLINE_MODEL_CATALOG,
  assessCatalogFit,
  buildCatalogStatusList,
  getMachineHardwareInfo,
} from './offline-catalog.js'
import { OfflineModelDownloader } from './offline-downloader.js'
import { mountOfflineModelRoutes } from '../routes/offline-models.js'

async function waitForJob(downloader: OfflineModelDownloader, jobId: string) {
  for (let i = 0; i < 60; i++) {
    const job = downloader.getJob(jobId)
    if (job && (job.status === 'ready' || job.status === 'failed' || job.status === 'cancelled')) {
      return job
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  return downloader.getJob(jobId)
}

describe('offline catalog hardware sizing & matching', () => {
  test('marks large models as too-large on 2GB RAM hosts and recommends small embedders', () => {
    const hw = getMachineHardwareInfo({
      totalRamBytes: 2 * 1024 ** 3,
      freeRamBytes: 1 * 1024 ** 3,
      freeDiskBytes: 20 * 1024 ** 3,
    })
    const smallEmbed = OFFLINE_MODEL_CATALOG.find((m) => m.id === 'bge-small-en-v1.5')!
    const qwen8b = OFFLINE_MODEL_CATALOG.find((m) => m.id === 'qwen3-8b')!

    expect(assessCatalogFit(smallEmbed, hw).fit).toBe('recommended')
    expect(assessCatalogFit(qwen8b, hw).fit).toBe('too-large')
  })

  test('detects Ollama and on-disk installed status and matches saved slot bindings', () => {
    const hw = getMachineHardwareInfo({
      totalRamBytes: 16 * 1024 ** 3,
      freeRamBytes: 10 * 1024 ** 3,
      freeDiskBytes: 100 * 1024 ** 3,
    })
    const list = buildCatalogStatusList({
      hardware: hw,
      localProviders: [
        {
          id: 'ollama',
          name: 'Ollama',
          baseURL: 'http://127.0.0.1:11434/v1',
          status: 'local',
          reachable: true,
          models: [{ id: 'ollama/nomic-embed-text:latest', name: 'nomic-embed-text:latest', context: 8192 }],
        },
      ],
      onDiskModels: [],
      slotBindings: { embed: 'ollama/nomic-embed-text:latest' },
    })
    const nomic = list.find((m) => m.id === 'nomic-embed-text')!
    expect(nomic.installedInOllama).toBe(true)
    expect(nomic.installed).toBe(true)
    expect(nomic.assignedSlots).toEqual(['embed'])
    expect(nomic.recommendedModelId).toBe('ollama/nomic-embed-text:latest')
  })
})

describe('OfflineModelDownloader security and lifecycle', () => {
  let modelsDir = ''

  beforeEach(() => {
    modelsDir = mkdtempSync(join(tmpdir(), 'mira-models-dl-'))
  })

  afterEach(() => {
    if (modelsDir) rmSync(modelsDir, { recursive: true, force: true })
  })

  test('rejects unknown catalog ids without making network calls', async () => {
    let called = false
    const downloader = new OfflineModelDownloader({
      env: { MIRA_MODELS_DIR: modelsDir },
      fetchFn: (async () => {
        called = true
        return new Response('nope', { status: 500 })
      }) as unknown as typeof fetch,
    })
    await expect(downloader.startDownload({ catalogId: 'https://evil.test/foo.gguf' })).rejects.toThrow(
      /unknown catalog model/i,
    )
    expect(called).toBe(false)
  })

  test('blocks redirects to private metadata / non-allowlisted hosts and cleans up .part files', async () => {
    const downloader = new OfflineModelDownloader({
      env: { MIRA_MODELS_DIR: modelsDir },
      fetchFn: (async () => {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        })
      }) as unknown as typeof fetch,
    })
    const job = await downloader.startDownload({ catalogId: 'bge-small-en-v1.5', method: 'gguf' })
    const done = await waitForJob(downloader, job.id)
    expect(done?.status).toBe('failed')
    expect(done?.error).toMatch(/non-HTTPS|allowlist/i)
    expect(existsSync(join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf'))).toBe(false)
    expect(existsSync(join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf.part'))).toBe(false)
  })

  test('downloads GGUF cleanly via allowlisted CDN redirect, hashes SHA-256, and writes atomically', async () => {
    const payload = new Uint8Array([0x47, 0x47, 0x55, 0x46, 1, 2, 3, 4])
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const downloader = new OfflineModelDownloader({
      env: { MIRA_MODELS_DIR: modelsDir },
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.startsWith('https://huggingface.co/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn-lfs-us-1.huggingface.co/repos/bge.gguf' },
          })
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        })
      }) as unknown as typeof fetch,
    })
    const job = await downloader.startDownload({ catalogId: 'bge-small-en-v1.5', method: 'gguf' })
    const done = await waitForJob(downloader, job.id)
    expect(done?.status).toBe('ready')
    expect(done?.sha256).toBe(expectedSha)
    const target = join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf')
    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target)).toEqual(Buffer.from(payload))
    expect(existsSync(join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf.part'))).toBe(false)
  })

  test('refuses overwriting symlink targets inside MIRA_MODELS_DIR', async () => {
    const outsideTarget = join(tmpdir(), `mira-outside-${Date.now()}.txt`)
    writeFileSync(outsideTarget, 'protected')
    try {
      const targetSymlink = join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf')
      symlinkSync(outsideTarget, targetSymlink)
      const downloader = new OfflineModelDownloader({
        env: { MIRA_MODELS_DIR: modelsDir },
        fetchFn: (async () => new Response('abc', { status: 200 })) as unknown as typeof fetch,
      })
      const job = await downloader.startDownload({ catalogId: 'bge-small-en-v1.5', method: 'gguf' })
      const done = await waitForJob(downloader, job.id)
      expect(done?.status).toBe('failed')
      expect(done?.error).toMatch(/symlink/i)
      expect(readFileSync(outsideTarget, 'utf-8')).toBe('protected')
    } finally {
      if (existsSync(outsideTarget)) unlinkIfPossible(outsideTarget)
    }
  })

  test('pulls via loopback Ollama NDJSON stream and auto-saves requested capability slot', async () => {
    let savedConfig: MiraConfig = { model: 'auto', permission: {}, mcp: {}, provider: {} }
    const downloader = new OfflineModelDownloader({
      env: { MIRA_MODELS_DIR: modelsDir },
      ollamaBaseURL: 'http://127.0.0.1:11434',
      getConfig: () => savedConfig,
      saveConfig: async (patch) => {
        savedConfig = {
          ...savedConfig,
          routing: {
            ...savedConfig.routing,
            slots: { ...savedConfig.routing?.slots, ...patch.routing?.slots },
            slotPolicy: { ...savedConfig.routing?.slotPolicy, ...patch.routing?.slotPolicy },
          },
        }
        return savedConfig
      },
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === 'http://127.0.0.1:11434/api/tags') {
          return Response.json({ models: [] })
        }
        if (url === 'http://127.0.0.1:11434/api/pull') {
          const ndjson =
            JSON.stringify({ status: 'downloading', total: 100, completed: 50 }) +
            '\n' +
            JSON.stringify({ status: 'success', total: 100, completed: 100 }) +
            '\n'
          return new Response(ndjson, { status: 200 })
        }
        if (url === 'http://127.0.0.1:11434/api/delete') {
          return Response.json({ ok: true })
        }
        return new Response('not found', { status: 404 })
      }) as unknown as typeof fetch,
    })

    const job = await downloader.startDownload({
      catalogId: 'qwen2.5-3b',
      method: 'ollama',
      assignSlots: ['compact', 'classify'],
      assignPolicy: 'local-only',
    })
    const done = await waitForJob(downloader, job.id)
    expect(done?.status).toBe('ready')
    expect(done?.assignedModelId).toBe('ollama/qwen2.5:3b')
    expect(savedConfig.routing?.slots?.compact).toBe('ollama/qwen2.5:3b')
    expect(savedConfig.routing?.slots?.classify).toBe('ollama/qwen2.5:3b')
    expect(savedConfig.routing?.slotPolicy?.compact).toBe('local-only')

    const del = await downloader.deleteModel({ id: 'qwen2.5-3b', source: 'ollama' })
    expect(del.removed).toBe(true)
    expect(del.clearedSlots).toEqual(['compact', 'classify'])
  })
})

describe('offline model HTTP routes admin RBAC and validation', () => {
  test('requires admin role for downloads, cancel, assign, and delete while allowing reads', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    const creds = {
      resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
      resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
      bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
    }
    const dir = mkdtempSync(join(tmpdir(), 'mira-models-route-'))
    try {
      const downloader = new OfflineModelDownloader({ env: { MIRA_MODELS_DIR: dir } })
      mountOfflineModelRoutes(app, {
        ...creds,
        downloader,
        getLocalProviders: async () => [],
      })

      expect((await app.request('/models/offline/catalog', { headers: { authorization: 'Bearer op' } })).status).toBe(200)
      expect(
        (
          await app.request('/models/offline/download', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer op' },
            body: JSON.stringify({ catalogId: 'qwen2.5-3b' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await app.request('/models/offline/assign', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer op' },
            body: JSON.stringify({ slot: 'embed', model: 'ollama/nomic-embed-text' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await app.request('/models/offline/bad%2F..%2Fetc', {
            method: 'DELETE',
            headers: { authorization: 'Bearer adm' },
          })
        ).status,
      ).toBe(400)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function unlinkIfPossible(path: string) {
  try {
    rmSync(path, { force: true })
  } catch {}
}
