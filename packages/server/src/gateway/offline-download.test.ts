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
  type OfflineCatalogEntry,
  assessCatalogFit,
  buildCatalogStatusList,
  getMachineHardwareInfo,
} from './offline-catalog.js'
import { OfflineModelDownloader } from './offline-downloader.js'
import { mountOfflineModelRoutes } from '../routes/offline-models.js'

const TEST_UNPINNED_ENTRY: OfflineCatalogEntry = {
  id: 'test-bge-unpinned',
  name: 'Test BGE Unpinned',
  description: 'Unpinned fixture for mock-payload downloader unit tests',
  family: 'embed',
  quant: 'Q8_0',
  purposes: ['embed'],
  primaryPurpose: 'embed',
  ollamaTag: 'test-bge:latest',
  ggufUrl: 'https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/main/bge-small-en-v1.5-q8_0.gguf',
  ggufFilename: 'bge-small-en-v1.5-q8_0.gguf',
  sizeBytes: 36_806_944,
  minRamGb: 0.5,
  recommendedRamGb: 1,
  contextWindow: 512,
}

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

    const ggufList = buildCatalogStatusList({
      hardware: hw,
      localProviders: [
        {
          id: 'ollama',
          name: 'Ollama',
          baseURL: 'http://127.0.0.1:11434/v1',
          status: 'local',
          reachable: true,
          models: [],
        },
      ],
      onDiskModels: [
        {
          name: 'bge-small-en-v1.5-q8_0',
          format: 'gguf',
          source: 'home',
          family: 'embed',
          status: 'on-disk',
          sizeBytes: 70_000_000,
          quant: 'Q8_0',
          suggestedRuntime: 'llama-server',
        },
      ],
    })
    const bge = ggufList.find((m) => m.id === 'bge-small-en-v1.5')!
    expect(bge.installedOnDisk).toBe(true)
    expect(bge.installedInOllama).toBe(false)
    expect(bge.recommendedModelId).toBe('llama-server/bge-small-en-v1.5-q8_0.gguf')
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
      customCatalog: [TEST_UNPINNED_ENTRY],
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
    const job = await downloader.startDownload({ catalogId: TEST_UNPINNED_ENTRY.id, method: 'gguf' })
    const done = await waitForJob(downloader, job.id)
    expect(done?.status).toBe('ready')
    expect(done?.sha256).toBe(expectedSha)
    const target = join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf')
    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target)).toEqual(Buffer.from(payload))
    expect(existsSync(join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf.part'))).toBe(false)
  })

  test('rejects tampered GGUF bytes that fail pinned catalog SHA-256 verification', async () => {
    const tampered = new Uint8Array([0x47, 0x47, 0x55, 0x46, 0xde, 0xad, 0xbe, 0xef])
    const downloader = new OfflineModelDownloader({
      env: { MIRA_MODELS_DIR: modelsDir },
      fetchFn: (async () =>
        new Response(tampered, {
          status: 200,
          headers: { 'content-length': String(tampered.byteLength) },
        })) as unknown as typeof fetch,
    })
    const job = await downloader.startDownload({ catalogId: 'bge-small-en-v1.5', method: 'gguf' })
    const done = await waitForJob(downloader, job.id)
    expect(done?.status).toBe('failed')
    expect(done?.error).toMatch(/checksum|sha-?256|mismatch/i)
    expect(existsSync(join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf'))).toBe(false)
  })

  test('allows HuggingFace *.cdn.hf.co Xet redirect and ignores Xet CAS etag mismatch', async () => {
    const payload = new Uint8Array([0x47, 0x47, 0x55, 0x46, 9, 8, 7, 6])
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const xetCasHash = '0'.repeat(64)
    const downloader = new OfflineModelDownloader({
      env: { MIRA_MODELS_DIR: modelsDir },
      customCatalog: [TEST_UNPINNED_ENTRY],
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.startsWith('https://huggingface.co/')) {
          return new Response(null, {
            status: 302,
            headers: {
              location: `https://us.aws.cdn.hf.co/xet-bridge-us/repo/${xetCasHash}`,
              'x-linked-etag': `"${expectedSha}"`,
            },
          })
        }
        return new Response(payload, {
          status: 200,
          headers: {
            'content-length': String(payload.byteLength),
            etag: `"${xetCasHash}"`,
          },
        })
      }) as unknown as typeof fetch,
    })
    const job = await downloader.startDownload({ catalogId: TEST_UNPINNED_ENTRY.id, method: 'gguf' })
    const done = await waitForJob(downloader, job.id)
    expect(done?.status).toBe('ready')
    expect(done?.sha256).toBe(expectedSha)
    expect(existsSync(join(modelsDir, 'bge-small-en-v1.5-q8_0.gguf'))).toBe(true)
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

    // Also clears slots saved without ':latest' suffix when deleting an Ollama :latest catalog tag
    savedConfig.routing = { slots: { embed: 'ollama/nomic-embed-text' } }
    const delNomic = await downloader.deleteModel({ id: 'nomic-embed-text', source: 'ollama' })
    expect(delNomic.removed).toBe(true)
    expect(delNomic.clearedSlots).toEqual(['embed'])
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

      const catRes = await app.request('/models/offline/catalog', {
        headers: { authorization: 'Bearer op' },
      })
      expect(catRes.status).toBe(200)
      const catBody = (await catRes.json()) as {
        onDiskModels?: unknown[]
        installedRuntimes?: unknown[]
      }
      expect(Array.isArray(catBody.onDiskModels)).toBe(true)
      expect(Array.isArray(catBody.installedRuntimes)).toBe(true)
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

describe('OfflineModelDownloader Range resume, SQLite job store & custom catalog', () => {
  test('resumes partial .gguf.part download with HTTP 206 and computes full SHA-256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-models-resume-'))
    try {
      const part1 = new Uint8Array([0x47, 0x47, 0x55, 0x46])
      const part2 = new Uint8Array([5, 6, 7, 8])
      const full = new Uint8Array([...part1, ...part2])
      const expectedSha = createHash('sha256').update(full).digest('hex')
      writeFileSync(join(dir, 'bge-small-en-v1.5-q8_0.gguf.part'), part1)

      let seenRange = null as string | null
      const downloader = new OfflineModelDownloader({
        env: { MIRA_MODELS_DIR: dir },
        customCatalog: [TEST_UNPINNED_ENTRY],
        fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>
          seenRange = hdrs.Range ?? null
          return new Response(part2, {
            status: 206,
            headers: {
              'content-range': `bytes ${part1.byteLength}-${full.byteLength - 1}/${full.byteLength}`,
            },
          })
        }) as unknown as typeof fetch,
      })

      const job = await downloader.startDownload({ catalogId: TEST_UNPINNED_ENTRY.id, method: 'gguf' })
      const done = await waitForJob(downloader, job.id)
      expect(seenRange).toBe(`bytes=${part1.byteLength}-`)
      expect(done?.status).toBe('ready')
      expect(done?.sha256).toBe(expectedSha)
      expect(readFileSync(join(dir, 'bge-small-en-v1.5-q8_0.gguf'))).toEqual(Buffer.from(full))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('persists jobs in SQLite and marks previously in-flight jobs interrupted on restart', async () => {
    const { createDatabase } = await import('../storage/db.js')
    const { createSqliteOfflineDownloadJobStore } = await import('./offline-downloader.js')

    const db = createDatabase(':memory:')
    const store = createSqliteOfflineDownloadJobStore(db)
    store.save({
      id: 'dl_inflight_1',
      catalogId: 'bge-small-en-v1.5',
      modelName: 'BGE Small',
      method: 'gguf',
      status: 'downloading',
      detail: 'Downloading...',
      bytesDownloaded: 1024,
      totalBytes: 4096,
      progressPct: 25,
      sha256: null,
      assignedSlots: [],
      assignedModelId: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    })

    const restarted = new OfflineModelDownloader({ jobStore: store })
    const recovered = restarted.getJob('dl_inflight_1')
    expect(recovered?.status).toBe('failed')
    expect(recovered?.error).toMatch(/interrupted/i)
  })

  test('validates custom catalog entries and rejects invalid hosts, filenames, or hashes', async () => {
    const { validateCustomCatalogEntries, findCatalogEntry } = await import('./offline-catalog.js')
    const validSha = 'a'.repeat(64)
    const entries = validateCustomCatalogEntries([
      {
        id: 'my-custom-gguf',
        name: 'Custom Model',
        ggufUrl: 'https://huggingface.co/org/repo/resolve/main/custom-q4_k_m.gguf',
        ggufFilename: 'custom-q4_k_m.gguf',
        sizeBytes: 100 * 1024 * 1024,
        sha256: validSha,
      },
      {
        id: 'evil-host',
        name: 'Evil',
        ggufUrl: 'https://evil.example/model.gguf',
        ggufFilename: 'model.gguf',
        sizeBytes: 1024,
      },
      {
        id: 'bad-path',
        name: 'Traversal',
        ggufUrl: 'https://huggingface.co/org/repo/resolve/main/model.gguf',
        ggufFilename: '../escape.gguf',
        sizeBytes: 1024,
      },
      {
        id: 'bad-sha',
        name: 'BadHash',
        ggufUrl: 'https://huggingface.co/org/repo/resolve/main/model.gguf',
        ggufFilename: 'model.gguf',
        sizeBytes: 1024,
        sha256: 'not-a-sha',
      },
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0].id).toBe('my-custom-gguf')
    expect(entries[0].sha256).toBe(validSha)
    expect(findCatalogEntry('my-custom-gguf', entries)?.ggufFilename).toBe('custom-q4_k_m.gguf')
  })
})

describe('LocalModelRunner security invariants & HTTP route RBAC', () => {
  test('rejects non-loopback bind host, traversal filenames, symlinks, and spawns with shell: false', async () => {
    const { LocalModelRunner } = await import('./local-runner.js')
    const { EventEmitter } = await import('node:events')
    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-'))
    const outside = join(tmpdir(), `mira-runner-out-${Date.now()}.gguf`)
    try {
      const modelFile = 'tiny-q4_k_m.gguf'
      writeFileSync(join(dir, modelFile), 'GGUF')
      writeFileSync(outside, 'GGUF')
      symlinkSync(outside, join(dir, 'link.gguf'))

      let capturedOpts = null as { shell: false; stdio?: string[] } | null
      let capturedArgs: string[] = []
      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: dir },
        detectBinaryFn: () => true,
        fetchFn: (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
        spawnFn: (_bin, args, opts) => {
          capturedArgs = args
          capturedOpts = opts
          const ee = new EventEmitter() as InstanceType<typeof EventEmitter> & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: (sig?: NodeJS.Signals | number) => boolean
          }
          ee.pid = 4242
          ee.exitCode = null
          ee.killed = false
          ee.kill = () => {
            ee.killed = true
            ee.exitCode = 0
            ee.emit('exit', 0, 'SIGTERM')
            return true
          }
          return ee
        },
      })

      await expect(
        runner.start({ runtime: 'llama-server', model: modelFile, host: '0.0.0.0' }),
      ).rejects.toThrow(/non-loopback/i)
      await expect(
        runner.start({ runtime: 'llama-server', model: '../escape.gguf' }),
      ).rejects.toThrow(/invalid GGUF/i)
      await expect(
        runner.start({ runtime: 'llama-server', model: 'link.gguf' }),
      ).rejects.toThrow(/symlink/i)

      const started = await runner.start({ runtime: 'llama-server', model: modelFile, port: 8099 })
      expect(started.running).toBe(true)
      expect(started.baseURL).toBe('http://127.0.0.1:8099')
      expect(capturedOpts).toEqual({ shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
      expect(capturedArgs).toContain('--host')
      expect(capturedArgs).toContain('127.0.0.1')

      const stopped = await runner.stop()
      expect(stopped.running).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      unlinkIfPossible(outside)
    }
  })

  test('gates /models/offline/runner/start and /stop behind admin RBAC', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    const creds = {
      resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
      resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
      bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
    }
    mountOfflineModelRoutes(app, { ...creds, getLocalProviders: async () => [] })

    expect((await app.request('/models/offline/runner?probe=0')).status).toBe(200)
    expect(
      (
        await app.request('/models/offline/runner/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer op' },
          body: JSON.stringify({ runtime: 'llama-server', model: 'tiny.gguf' }),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request('/models/offline/runner/stop', {
          method: 'POST',
          headers: { authorization: 'Bearer op' },
        })
      ).status,
    ).toBe(403)
  })

  test('gates /models/offline/paths behind admin RBAC and scans added custom host directory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mira-paths-cwd-'))
    const modelsDir = mkdtempSync(join(tmpdir(), 'mira-paths-dir-'))
    try {
      writeFileSync(join(modelsDir, 'custom-host-Q4_K_M.gguf'), 'GGUF')
      const app = new Hono<{ Variables: { requestId: string } }>()
      const creds = {
        resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
        resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
        bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
      }
      mountOfflineModelRoutes(app, { ...creds, cwd, getLocalProviders: async () => [] })

      // Operator cannot read or mutate host scan paths
      expect(
        (
          await app.request('/models/offline/paths', {
            headers: { authorization: 'Bearer op' },
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await app.request('/models/offline/paths', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer op' },
            body: JSON.stringify({ path: modelsDir }),
          })
        ).status,
      ).toBe(403)

      // Admin adds custom dir and immediately sees model detected
      const addRes = await app.request('/models/offline/paths', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer adm' },
        body: JSON.stringify({ path: modelsDir }),
      })
      expect(addRes.status).toBe(200)
      const addBody = (await addRes.json()) as {
        ok: boolean
        modelDirs: string[]
        onDiskModels: Array<{ name: string; source: string }>
      }
      expect(addBody.ok).toBe(true)
      expect(addBody.modelDirs).toContain(modelsDir)
      expect(
        addBody.onDiskModels.some((m) => m.name === 'custom-host-Q4_K_M' && m.source === 'config'),
      ).toBe(true)

      // Public catalog includes scanSources + model, but does NOT leak raw absolute modelsDir
      const catRes = await app.request('/models/offline/catalog?refresh=1')
      expect(catRes.status).toBe(200)
      const catText = await catRes.text()
      expect(catText).toContain('custom-host-Q4_K_M')
      expect(catText).not.toContain(modelsDir)

      // Admin removes custom dir
      const rmRes = await app.request(
        `/models/offline/paths?path=${encodeURIComponent(modelsDir)}`,
        { method: 'DELETE', headers: { authorization: 'Bearer adm' } },
      )
      expect(rmRes.status).toBe(200)
      const rmBody = (await rmRes.json()) as { removed: boolean; modelDirs: string[] }
      expect(rmBody.removed).toBe(true)
      expect(rmBody.modelDirs).toEqual([])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
      rmSync(modelsDir, { recursive: true, force: true })
    }
  })

  test('deletes standalone stale .gguf.part file and cancels active download before delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-models-del-part-'))
    try {
      const partPath = join(dir, 'bge-small-en-v1.5-q8_0.gguf.part')
      writeFileSync(partPath, new Uint8Array([1, 2, 3, 4]))

      const downloader = new OfflineModelDownloader({ env: { MIRA_MODELS_DIR: dir } })
      const delPart = await downloader.deleteModel({ id: 'bge-small-en-v1.5', source: 'gguf' })
      expect(delPart.removed).toBe(true)
      expect(delPart.source).toBe('gguf')
      expect(existsSync(partPath)).toBe(false)

      // Start a stalled download and verify deleteModel cancels it before returning
      let aborted = false
      const activeDownloader = new OfflineModelDownloader({
        env: { MIRA_MODELS_DIR: dir },
        fetchFn: ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString()
          if (url.includes('/api/delete')) {
            return Promise.resolve(new Response('not found', { status: 404 }))
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            })
          })
        }) as unknown as typeof fetch,
      })
      const job = await activeDownloader.startDownload({
        catalogId: 'bge-small-en-v1.5',
        method: 'gguf',
      })
      await new Promise((r) => setTimeout(r, 15))
      await activeDownloader.deleteModel({ id: 'bge-small-en-v1.5', source: 'gguf' })
      expect(aborted).toBe(true)
      expect(activeDownloader.getJob(job.id)?.status).toBe('cancelled')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('keeps job status ready with warning when saveConfig fails during slot auto-assign', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-models-slot-err-'))
    try {
      const payload = new Uint8Array([0x47, 0x47, 0x55, 0x46, 7, 7, 7, 7])
      const downloader = new OfflineModelDownloader({
        env: { MIRA_MODELS_DIR: dir },
        customCatalog: [TEST_UNPINNED_ENTRY],
        saveConfig: async () => {
          throw new Error('disk read-only')
        },
        fetchFn: (async () =>
          new Response(payload, {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) },
          })) as unknown as typeof fetch,
      })
      const job = await downloader.startDownload({
        catalogId: TEST_UNPINNED_ENTRY.id,
        method: 'gguf',
        assignSlots: ['embed'],
      })
      const done = await waitForJob(downloader, job.id)
      expect(done?.status).toBe('ready')
      expect(done?.error).toMatch(/slot assignment failed/i)
      expect(existsSync(join(dir, 'bge-small-en-v1.5-q8_0.gguf'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('LocalModelRunner clears stale metadata on unexpected exit and removes exit listener on stop', async () => {
    const { LocalModelRunner } = await import('./local-runner.js')
    const { EventEmitter } = await import('node:events')
    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-exit-'))
    try {
      const modelFile = 'tiny-exit.gguf'
      writeFileSync(join(dir, modelFile), 'GGUF')

      let currentProc:
        | (InstanceType<typeof EventEmitter> & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: () => boolean
          })
        | null = null

      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: dir },
        detectBinaryFn: () => true,
        fetchFn: (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
        spawnFn: () => {
          const ee = new EventEmitter() as InstanceType<typeof EventEmitter> & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: () => boolean
          }
          ee.pid = 5151
          ee.exitCode = null
          ee.killed = false
          ee.kill = () => {
            ee.killed = true
            ee.exitCode = 0
            ee.emit('exit', 0, 'SIGTERM')
            return true
          }
          currentProc = ee
          return ee
        },
      })

      await runner.start({ runtime: 'llama-server', model: modelFile, port: 8098 })
      currentProc!.exitCode = 1
      currentProc!.emit('exit', 1, null)

      const crashed = await runner.status({ probe: false })
      expect(crashed.running).toBe(false)
      expect(crashed.runtime).toBeNull()
      expect(crashed.model).toBeNull()
      expect(crashed.startedAt).toBeNull()

      await runner.start({ runtime: 'llama-server', model: modelFile, port: 8098 })
      const secondProc = currentProc!
      const beforeStopCount = secondProc.listenerCount('exit')
      expect(beforeStopCount).toBe(1)
      let countDuringKill = 0
      const origKill = secondProc.kill
      secondProc.kill = () => {
        countDuringKill = secondProc.listenerCount('exit')
        return origKill()
      }
      await runner.stop()
      expect(countDuringKill).toBe(beforeStopCount + 1)
      expect(secondProc.listenerCount('exit')).toBe(beforeStopCount)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('mountOfflineModelRoutes wires SQLite jobStore and allows safe namespaced Ollama tag delete', async () => {
    const { createDatabase } = await import('../storage/db.js')
    const { createSqliteOfflineDownloadJobStore } = await import('./offline-downloader.js')

    const db = createDatabase(':memory:')
    const store = createSqliteOfflineDownloadJobStore(db)
    store.save({
      id: 'dl_route_persist',
      catalogId: 'bge-small-en-v1.5',
      modelName: 'BGE Small',
      method: 'gguf',
      status: 'ready',
      detail: 'Ready',
      bytesDownloaded: 2048,
      totalBytes: 2048,
      progressPct: 100,
      sha256: null,
      assignedSlots: [],
      assignedModelId: 'llama-server/bge-small-en-v1.5-q8_0.gguf',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    })

    const app = new Hono<{ Variables: { requestId: string } }>()
    const creds = {
      resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
      resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
      bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
    }
    mountOfflineModelRoutes(app, {
      ...creds,
      db,
      getLocalProviders: async () => [],
    })

    const dlRes = await app.request('/models/offline/downloads')
    expect(dlRes.status).toBe(200)
    const dlBody = (await dlRes.json()) as { downloads: Array<{ id: string; status: string }> }
    expect(dlBody.downloads.some((j) => j.id === 'dl_route_persist' && j.status === 'ready')).toBe(
      true,
    )

    // Traversal with .. is still rejected with 400
    expect(
      (
        await app.request('/models/offline/owner%2F..%3Alatest?source=ollama', {
          method: 'DELETE',
          headers: { authorization: 'Bearer adm' },
        })
      ).status,
    ).toBe(400)

    // Safe namespaced Ollama tag passes route validation (404 when not installed in Ollama, not 400)
    const safeRes = await app.request('/models/offline/owner%2Fmodel%3Atag?source=ollama', {
      method: 'DELETE',
      headers: { authorization: 'Bearer adm' },
    })
    expect(safeRes.status).not.toBe(400)
    expect([200, 404]).toContain(safeRes.status)
  })
})

describe('custom routing.modelDirs reuse across downloader and LocalModelRunner', () => {
  test('resolveModelsDownloadDir prefers MIRA_MODELS_DIR, then routing.modelDirs[0], then ~/models', async () => {
    const { resolveModelsDownloadDir, resolveModelsSearchDirs } = await import('./offline-catalog.js')
    const customDir = mkdtempSync(join(tmpdir(), 'mira-custom-models-'))
    const fakeHome = mkdtempSync(join(tmpdir(), 'mira-fake-home-'))
    try {
      const fromCustom = resolveModelsDownloadDir({}, fakeHome, [customDir])
      expect(fromCustom.dir).toBe(customDir)
      expect(fromCustom.label).toBe('custom[1]')

      const envDir = join(fakeHome, 'env-models')
      const fromEnv = resolveModelsDownloadDir({ MIRA_MODELS_DIR: envDir }, fakeHome, [customDir])
      expect(fromEnv.dir).toBe(envDir)
      expect(fromEnv.label).toBe('MIRA_MODELS_DIR')

      const fromHome = resolveModelsDownloadDir({}, fakeHome, [])
      expect(fromHome.dir).toBe(join(fakeHome, 'models'))
      expect(fromHome.label).toBe('~/models')

      const search = resolveModelsSearchDirs({}, fakeHome, [customDir, customDir])
      expect(search.filter((s) => s.dir === customDir)).toHaveLength(1)
      expect(search.every((s) => !s.label.includes(customDir))).toBe(true)
    } finally {
      rmSync(customDir, { recursive: true, force: true })
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  test('OfflineModelDownloader reuses an existing GGUF in routing.modelDirs without downloading again', async () => {
    const customDir = mkdtempSync(join(tmpdir(), 'mira-reuse-dl-'))
    const fakeHome = mkdtempSync(join(tmpdir(), 'mira-reuse-home-'))
    const ggufPath = join(customDir, 'bge-small-en-v1.5-q8_0.gguf')
    writeFileSync(ggufPath, Buffer.alloc(128, 7))
    let fetchCalled = false
    let savedPatch: Record<string, unknown> | null = null

    try {
      const downloader = new OfflineModelDownloader({
        env: {},
        homeDir: fakeHome,
        getConfig: () => ({ routing: { modelDirs: [customDir] } }) as never,
        saveConfig: async (patch) => {
          savedPatch = patch as Record<string, unknown>
          return patch as never
        },
        fetchFn: (async () => {
          fetchCalled = true
          throw new Error('fetch should not be called when reusing existing local model')
        }) as unknown as typeof fetch,
      })

      const job = await downloader.startDownload({
        catalogId: 'bge-small-en-v1.5',
        method: 'gguf',
        assignSlots: ['embed'],
      })

      expect(fetchCalled).toBe(false)
      expect(job.status).toBe('ready')
      expect(job.progressPct).toBe(100)
      expect(job.assignedModelId).toBe('llama-server/bge-small-en-v1.5-q8_0.gguf')
      expect(job.detail).toContain('Reused existing file in custom[1]')
      expect((savedPatch as { routing?: { slots?: { embed?: string } } } | null)?.routing?.slots?.embed).toBe(
        'llama-server/bge-small-en-v1.5-q8_0.gguf',
      )
    } finally {
      rmSync(customDir, { recursive: true, force: true })
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  test('LocalModelRunner launches a GGUF found in routing.modelDirs (extraDirs)', async () => {
    const customDir = mkdtempSync(join(tmpdir(), 'mira-reuse-runner-'))
    const fakeHome = mkdtempSync(join(tmpdir(), 'mira-reuse-runner-home-'))
    const modelFile = 'tiny-reuse-Q4_K_M.gguf'
    const fullPath = join(customDir, modelFile)
    writeFileSync(fullPath, Buffer.alloc(64, 3))
    let spawnedArgs: string[] = []

    try {
      const { LocalModelRunner } = await import('./local-runner.js')
      const runner = new LocalModelRunner({
        env: {},
        homeDir: fakeHome,
        detectBinaryFn: () => true,
        freeMemFn: () => 8 * 1024 ** 3,
        spawnFn: (_cmd, args) => {
          spawnedArgs = args
          return {
            pid: 4242,
            exitCode: null,
            killed: false,
            kill: () => true,
            on: function () {
              return this
            },
            removeListener: function () {
              return this
            },
          } as never
        },
      })

      const status = await runner.start({
        runtime: 'llama-server',
        model: modelFile,
        extraDirs: [customDir],
      })
      expect(status.running).toBe(true)
      expect(spawnedArgs).toContain('-m')
      expect(spawnedArgs[spawnedArgs.indexOf('-m') + 1]).toBe(fullPath)
      await runner.stop()
    } finally {
      rmSync(customDir, { recursive: true, force: true })
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})


