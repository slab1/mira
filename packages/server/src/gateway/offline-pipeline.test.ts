import { describe, test, expect } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { Role } from '../auth/roles.js'
import {
  ALLOWED_GGUF_FILENAME_RE,
  isAllowedRemoteDownloadUrl,
  OFFLINE_MICRO_BUNDLES,
  OFFLINE_MODEL_CATALOG,
} from './offline-catalog.js'
import {
  DEFAULT_EMBED_PORT,
  DEFAULT_SLM_PORT,
  DualSlotLocalModelRunner,
  getMicroRunnerDefaults,
  LocalModelRunner,
} from './local-runner.js'
import {
  assertLoopbackEndpoint,
  buildFlatTaskSchema,
  DEFAULT_OFFLINE_EVAL_CASES,
  retrieveAndRerankContext,
  routeOfflineIntent,
  runCoordinatedOfflineTask,
  runOfflineEvalSuite,
  tryLoadInProcessOnnxEmbedder,
} from './offline-pipeline.js'
import { OfflineModelDownloader } from './offline-downloader.js'
import { mountOfflineModelRoutes } from '../routes/offline-models.js'

describe('20-208 MB offline catalog & coordinated micro-bundles', () => {
  test('all micro bundles reference valid catalog entries within 208 MB and allowlisted HTTPS URLs', () => {
    const byId = new Map(OFFLINE_MODEL_CATALOG.map((e) => [e.id, e]))
    expect(OFFLINE_MICRO_BUNDLES.length).toBeGreaterThanOrEqual(4)

    for (const bundle of OFFLINE_MICRO_BUNDLES) {
      expect(bundle.totalSizeBytes).toBeLessThanOrEqual(208 * 1024 * 1024)
      let summed = 0
      for (const m of bundle.models) {
        const entry = byId.get(m.catalogId)
        expect(entry).toBeDefined()
        expect(ALLOWED_GGUF_FILENAME_RE.test(entry!.ggufFilename)).toBe(true)
        expect(isAllowedRemoteDownloadUrl(entry!.ggufUrl).ok).toBe(true)
        summed += entry!.sizeBytes
      }
      expect(summed).toBeLessThanOrEqual(208 * 1024 * 1024)
    }
  })

  test('micro catalog contains sub-208 MB options across embed, classify, extract, and compact with pinned SHA-256', () => {
    const micro = OFFLINE_MODEL_CATALOG.filter((e) => e.sizeBytes <= 208 * 1024 * 1024)
    expect(micro.length).toBeGreaterThanOrEqual(8)
    for (const entry of micro) {
      expect(entry.sha256).toMatch(/^[a-f0-9]{64}$/i)
    }
    expect(micro.some((e) => e.id === 'bge-micro-v2' && e.sizeBytes <= 21 * 1024 * 1024)).toBe(true)
    const arctic = micro.find((e) => e.id === 'snowflake-arctic-embed-xs')
    expect(arctic).toBeDefined()
    expect(arctic!.ggufUrl).toContain('mradermacher/snowflake-arctic-embed-xs-GGUF')
    expect(micro.some((e) => e.id === 'smollm2-135m')).toBe(true)
    expect(micro.some((e) => e.id === 'lfm2-350m')).toBe(true)
    expect(micro.some((e) => e.id === 'granite-4.0-h-350m')).toBe(true)
  })
})

describe('LocalModelRunner KV-cache quantization & micro defaults', () => {
  test('getMicroRunnerDefaults enables q8_0 KV cache and 4096 ctx for micro models only', () => {
    expect(getMicroRunnerDefaults('SmolLM2-135M-Instruct-Q8_0.gguf')).toEqual({
      ctxSize: 4096,
      kvCacheType: 'q8_0',
    })
    expect(getMicroRunnerDefaults('LFM2-350M-Q3_K_M.gguf')).toEqual({
      ctxSize: 4096,
      kvCacheType: 'q8_0',
    })
    expect(getMicroRunnerDefaults('Qwen3-8B-Q4_K_M.gguf')).toEqual({})
  })

  test('passes -ctk q8_0 -ctv q8_0 and -fa on flags and rejects invalid kvCacheType', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-kv-'))
    try {
      const modelFile = 'SmolLM2-135M-Instruct-Q8_0.gguf'
      writeFileSync(join(dir, modelFile), 'GGUF')
      let capturedArgs: string[] = []

      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: dir },
        detectBinaryFn: () => true,
        spawnFn: (_bin, args) => {
          capturedArgs = args
          const ee = new EventEmitter() as InstanceType<typeof EventEmitter> & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: () => boolean
          }
          ee.pid = 7001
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
        runner.start({
          runtime: 'llama-server',
          model: modelFile,
          kvCacheType: 'bad' as 'q8_0',
        }),
      ).rejects.toThrow(/kvCacheType/i)

      await runner.start({
        runtime: 'llama-server',
        model: modelFile,
        ctxSize: 4096,
        kvCacheType: 'q8_0',
        flashAttn: true,
        port: 11460,
      })
      expect(capturedArgs).toContain('-c')
      expect(capturedArgs).toContain('4096')
      expect(capturedArgs).toContain('-ctk')
      expect(capturedArgs).toContain('-ctv')
      expect(capturedArgs).toContain('q8_0')
      expect(capturedArgs).toContain('-fa')
      expect(capturedArgs).toContain('on')
      await runner.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('adapts flash-attn flag style (value, flag, none) from binary probe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-fa-'))
    try {
      const modelFile = 'SmolLM2-135M-Instruct-Q8_0.gguf'
      writeFileSync(join(dir, modelFile), 'GGUF')

      for (const style of ['value', 'flag', 'none'] as const) {
        let capturedArgs: string[] = []
        const runner = new LocalModelRunner({
          env: { MIRA_MODELS_DIR: dir },
          detectBinaryFn: () => true,
          detectFlashAttnStyleFn: () => style,
          spawnFn: (_bin, args) => {
            capturedArgs = args
            const ee = new EventEmitter() as InstanceType<typeof EventEmitter> & {
              pid?: number
              exitCode: number | null
              killed: boolean
              kill: () => boolean
            }
            ee.pid = 7002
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
        await runner.start({
          runtime: 'llama-server',
          model: modelFile,
          flashAttn: true,
          port: 11461,
        })
        const faIdx = capturedArgs.indexOf('-fa')
        if (style === 'value') {
          expect(faIdx).toBeGreaterThanOrEqual(0)
          expect(capturedArgs[faIdx + 1]).toBe('on')
        } else if (style === 'flag') {
          expect(faIdx).toBeGreaterThanOrEqual(0)
          expect(capturedArgs[faIdx + 1]).not.toBe('on')
        } else {
          expect(faIdx).toBe(-1)
        }
        await runner.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('DualSlotLocalModelRunner runs slm (11450) and embed (11451) simultaneously and rejects equal ports', async () => {
    expect(DEFAULT_SLM_PORT).toBe(11450)
    expect(DEFAULT_EMBED_PORT).toBe(11451)
    expect(DEFAULT_SLM_PORT).not.toBe(8080)
    expect(DEFAULT_EMBED_PORT).not.toBe(8081)
    expect(() => new DualSlotLocalModelRunner({ slmPort: 11450, embedPort: 11450 })).toThrow(/must differ/i)

    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-dual-'))
    try {
      const slmFile = 'SmolLM2-135M-Instruct-Q8_0.gguf'
      const embedFile = 'bge-micro-v2-q8_0.gguf'
      writeFileSync(join(dir, slmFile), 'GGUF')
      writeFileSync(join(dir, embedFile), 'GGUF')

      const spawned: Array<{ args: string[] }> = []
      const dual = new DualSlotLocalModelRunner({
        env: { MIRA_MODELS_DIR: dir },
        detectBinaryFn: () => true,
        detectFlashAttnStyleFn: () => 'value',
        spawnFn: (_bin, args) => {
          spawned.push({ args })
          const ee = new EventEmitter() as InstanceType<typeof EventEmitter> & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: () => boolean
          }
          ee.pid = 7100 + spawned.length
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

      const slmStatus = await dual.start({ slot: 'slm', runtime: 'llama-server', model: slmFile })
      const embedStatus = await dual.start({ slot: 'embed', runtime: 'llama-server', model: embedFile })
      expect(slmStatus.port).toBe(11450)
      expect(embedStatus.port).toBe(11451)
      expect(spawned[0].args).not.toContain('--embedding')
      expect(spawned[1].args).toContain('--embedding')

      const afterStopEmbed = await dual.stop('embed')
      expect(afterStopEmbed.slots.embed.running).toBe(false)
      expect(afterStopEmbed.slots.slm.running).toBe(true)

      await dual.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('coordinated offline micro-model pipeline', () => {
  test('assertLoopbackEndpoint rejects remote non-loopback hosts', () => {
    expect(() => assertLoopbackEndpoint('http://127.0.0.1:11450')).not.toThrow()
    expect(() => assertLoopbackEndpoint('http://127.0.0.1:11451')).not.toThrow()
    expect(() => assertLoopbackEndpoint('http://localhost:11434')).not.toThrow()
    expect(() => assertLoopbackEndpoint('https://evil.example/v1')).toThrow(/non-loopback/i)
  })

  test('routeOfflineIntent uses embeddings when available and scopes tools tightly', async () => {
    const embedTextsFn = async (texts: string[]) =>
      texts.map((t) => {
        const lower = t.toLowerCase()
        if (lower.includes('diagnose') || lower.includes('typecheck') || lower.includes('tests')) {
          return [0, 1, 0]
        }
        if (lower.includes('search') || lower.includes('memory')) {
          return [1, 0, 0]
        }
        return [0, 0, 1]
      })

    const res = await routeOfflineIntent('please check the tests and typecheck', {
      embedder: { baseURL: 'http://127.0.0.1:11451', model: 'snowflake-arctic-embed-xs' },
      embedTextsFn,
    })
    expect(res.method).toBe('embedding')
    expect(res.modelUsed).toBe('snowflake-arctic-embed-xs')
    expect(res.route).toBe('diagnose')
    expect(res.scopedTools).toContain('diagnose')
    expect(res.scopedTools.length).toBeLessThanOrEqual(5)
  })

  test('routeOfflineIntent falls back honestly to lexical scoring with no embedder', async () => {
    const res = await routeOfflineIntent('search my saved notes about auth')
    expect(res.method).toBe('lexical-fallback')
    expect(res.modelUsed).toBeNull()
    expect(res.route).toBe('search')
    expect(res.scopedTools).toContain('memory_search')
  })

  test('retrieveAndRerankContext fuses BM25 + vectors via RRF and respects cross-encoder rerank', async () => {
    const candidates = [
      { id: 'c1', title: 'Auth config', content: 'JWT secret rotation schedule and cookie flags.' },
      { id: 'c2', title: 'Offline models', content: 'Tiny 25MB arctic embed model for local RAG.' },
      { id: 'c3', title: 'Database backup', content: 'SQLite WAL checkpoint and backup retention.' },
    ]
    const result = await retrieveAndRerankContext(
      'local semantic retrieval model',
      candidates,
      {
        embedder: { baseURL: 'http://127.0.0.1:11451', model: 'bge-micro-v2' },
        embedTextsFn: async (texts) =>
          texts.map((t) => (t.toLowerCase().includes('local') ? [1, 0] : [0, 1])),
        reranker: { baseURL: 'http://127.0.0.1:11452', model: 'ms-marco-TinyBERT-L-2-v2' },
        rerankFn: async (_q, docs) => docs.map((d) => (d.includes('Offline models') ? 0.96 : 0.12)),
      },
      2,
    )
    expect(result.retrieveMethod).toBe('hybrid-rrf')
    expect(result.rerankMethod).toBe('cross-encoder')
    expect(result.ranked).toHaveLength(2)
    expect(result.ranked[0].id).toBe('c2')
    expect(result.ranked[0].rerankScore).toBe(0.96)
  })

  test('runCoordinatedOfflineTask coordinates embedder, reranker, and schema-constrained micro-SLM together', async () => {
    let seenSlmUser = ''
    let seenSchemaName = ''
    const result = await runCoordinatedOfflineTask(
      {
        query: 'fix this failing test error in auth handler',
        mode: 'route_action',
        topK: 2,
        candidates: [
          { id: 'f1', title: 'auth.ts', content: 'Handles bearer token parsing and 403 checks.' },
          { id: 'f2', title: 'styles.css', content: 'Button hover colors and spacing rules.' },
          { id: 'f3', title: 'auth.test.ts', content: 'Failing test expects 401 when token missing.' },
        ],
      },
      {
        embedder: { baseURL: 'http://127.0.0.1:11451', model: 'bge-micro-v2' },
        embedTextsFn: async (texts) =>
          texts.map((t) => (t.toLowerCase().includes('auth') || t.toLowerCase().includes('fix') ? [1, 0] : [0, 1])),
        reranker: { baseURL: 'http://127.0.0.1:11452', model: 'tinybert-rerank' },
        rerankFn: async (_q, docs) => docs.map((d) => (d.includes('Failing test') ? 0.95 : d.includes('auth.ts') ? 0.7 : 0.05)),
        slm: { baseURL: 'http://127.0.0.1:11450', model: 'lfm2-350m' },
        slmCompleteJsonFn: async ({ user, schemaName }) => {
          seenSlmUser = user
          seenSchemaName = schemaName
          return {
            selectedTool: 'read',
            summary: 'Read auth.test.ts to inspect the 401 expectation.',
          }
        },
      },
    )

    expect(result.ok).toBe(true)
    expect(result.fallbackUsed).toBe(false)
    expect(result.modelsUsed).toContain('bge-micro-v2')
    expect(result.modelsUsed).toContain('tinybert-rerank')
    expect(result.modelsUsed).toContain('lfm2-350m')
    expect(seenSchemaName).toBe('mira_micro_route_action')
    expect(seenSlmUser).toContain('auth.test.ts')
    expect(result.structuredOutput.selectedTool).toBe('read')
    expect(result.stages.map((s) => s.stage)).toEqual(['route', 'retrieve', 'rerank', 'slm'])
  })

  test('falls back cleanly when SLM returns an invalid enum outside allowed tools', async () => {
    const result = await runCoordinatedOfflineTask(
      {
        query: 'classify this urgent crash bug',
        mode: 'classify',
        labels: ['low', 'medium', 'high'],
      },
      {
        slm: { baseURL: 'http://127.0.0.1:8082', model: 'smollm2-135m' },
        slmCompleteJsonFn: async () => ({
          label: 'invented-label',
          summary: 'Bad enum value should be rejected.',
        }),
      },
    )
    expect(result.fallbackUsed).toBe(true)
    expect(result.structuredOutput.label).toBe('high')
    expect(result.stages.find((s) => s.stage === 'slm')?.method).toBe('deterministic-fallback')
  })

  test('buildFlatTaskSchema produces shallow schemas capped for micro SLMs', () => {
    const schema = buildFlatTaskSchema('extract', { fields: ['file', 'symbol', 'line'] })
    expect(schema.name).toBe('mira_micro_extract')
    expect((schema.schema.required as string[])).toEqual(['summary', 'file', 'symbol', 'line'])
  })

  test('persists route anchor embeddings in SQLite and splits retrieve/rerank timings', async () => {
    const { createDatabase } = await import('../storage/db.js')
    const db = createDatabase(':memory:')
    let anchorBatchCalls = 0
    const modelTag = `sqlite-cache-test-${Date.now()}`
    const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
      const inputs = body.input ?? []
      if (inputs.length > 1) anchorBatchCalls++
      return Response.json({
        data: inputs.map((t, i) => ({
          index: i,
          embedding: t.toLowerCase().includes('diagnose') || t.toLowerCase().includes('test') ? [0, 1] : [1, 0],
        })),
      })
    }) as unknown as typeof fetch

    const r1 = await routeOfflineIntent('run unit tests', {
      embedder: { baseURL: 'http://127.0.0.1:11451', model: modelTag },
      fetchFn,
      db,
    })
    expect(r1.method).toBe('embedding')
    expect(anchorBatchCalls).toBe(1)

    const countRow = db.sqlite
      .prepare('SELECT COUNT(*) as n FROM offline_route_embeddings')
      .get() as { n: number }
    expect(countRow.n).toBe(1)

    const r2 = await routeOfflineIntent('run tests again', {
      embedder: { baseURL: 'http://127.0.0.1:11451', model: modelTag },
      fetchFn,
      db,
    })
    expect(r2.method).toBe('embedding')
    expect(anchorBatchCalls).toBe(1)

    const retrieved = await retrieveAndRerankContext(
      'test',
      [
        { id: 'd1', content: 'unit tests pass' },
        { id: 'd2', content: 'theme colors' },
      ],
      {},
      2,
    )
    expect(typeof retrieved.retrieveDurationMs).toBe('number')
    expect(typeof retrieved.rerankDurationMs).toBe('number')
  })

  test('sets escalationRecommended on low confidence or code_edit fallback and runs 20-case eval suite', async () => {
    const low = await runCoordinatedOfflineTask({
      query: 'fix this subtle race condition bug in auth',
      mode: 'route_action',
    })
    expect(low.escalationRecommended).toBe(true)
    expect(typeof low.escalationReason).toBe('string')

    const report = await runOfflineEvalSuite(DEFAULT_OFFLINE_EVAL_CASES)
    expect(report.totalCases).toBe(20)
    expect(report.routeAccuracy).toBeGreaterThanOrEqual(0.8)
    expect(report.top3Recall).toBe(1)
    expect(report.schemaValidRate).toBe(1)
    expect(typeof report.avgLatencyMs).toBe('number')

    const onnx = await tryLoadInProcessOnnxEmbedder()
    expect(onnx === null || typeof onnx === 'function').toBe(true)
  })
})

describe('HTTP routes expose bundles & coordinated offline task endpoint', () => {
  test('GET /models/offline/catalog returns bundles and POST /models/offline/coordinate runs pipeline', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    const creds = {
      resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
      resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
      bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
    }
    mountOfflineModelRoutes(app, { ...creds, getLocalProviders: async () => [] })

    const catRes = await app.request('/models/offline/catalog')
    expect(catRes.status).toBe(200)
    const catBody = (await catRes.json()) as { bundles?: Array<{ id: string }> }
    expect(Array.isArray(catBody.bundles)).toBe(true)
    expect(catBody.bundles!.some((b) => b.id === 'balanced-micro')).toBe(true)

    expect(
      (
        await app.request('/models/offline/coordinate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '' }),
        })
      ).status,
    ).toBe(400)

    const coordRes = await app.request('/models/offline/coordinate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'summarize sqlite backup logs',
        mode: 'compact',
        candidates: [
          { id: 'log1', title: 'Backup', content: 'SQLite WAL checkpoint succeeded in 12ms.' },
          { id: 'log2', title: 'UI', content: 'Theme changed to dark mode.' },
        ],
      }),
    })
    expect(coordRes.status).toBe(200)
    const coordBody = (await coordRes.json()) as {
      ok: boolean
      selectedRoute: { route: string }
      topContext: Array<{ id: string }>
      structuredOutput: { summary: string }
    }
    expect(coordBody.ok).toBe(true)
    expect(coordBody.selectedRoute.route).toBe('compact')
    expect(coordBody.topContext[0].id).toBe('log1')
    expect(coordBody.structuredOutput.summary).toContain('Backup')

    // Invalid bearer token is rejected with 401 on /coordinate
    expect(
      (
        await app.request('/models/offline/coordinate', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer invalid-tok' },
          body: JSON.stringify({ query: 'hello' }),
        })
      ).status,
    ).toBe(401)
  })

  test('gates /models/offline/bundles/install and /eval behind admin RBAC and exposes dual runner slots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-bundle-route-'))
    try {
      const downloader = new OfflineModelDownloader({
        env: { MIRA_MODELS_DIR: dir },
        fetchFn: (async () => new Response('ok', { status: 500 })) as unknown as typeof fetch,
      })
      const dualRunner = new DualSlotLocalModelRunner({
        env: { MIRA_MODELS_DIR: dir },
        detectBinaryFn: () => false,
      })
      const app = new Hono<{ Variables: { requestId: string } }>()
      const creds = {
        resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
        resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
        bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
      }
      mountOfflineModelRoutes(app, {
        ...creds,
        downloader,
        dualRunner,
        getLocalProviders: async () => [],
      })

      const runnerRes = await app.request('/models/offline/runner?probe=0')
      expect(runnerRes.status).toBe(200)
      const runnerBody = (await runnerRes.json()) as {
        runnerSlots: { slm: { port: number }; embed: { port: number } }
      }
      expect(runnerBody.runnerSlots.slm.port).toBe(11450)
      expect(runnerBody.runnerSlots.embed.port).toBe(11451)

      expect(
        (
          await app.request('/models/offline/bundles/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer op' },
            body: JSON.stringify({ bundleId: 'ultra-lean' }),
          })
        ).status,
      ).toBe(403)

      expect(
        (
          await app.request('/models/offline/bundles/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer adm' },
            body: JSON.stringify({ bundleId: 'does-not-exist' }),
          })
        ).status,
      ).toBe(404)

      const installRes = await app.request('/models/offline/bundles/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer adm' },
        body: JSON.stringify({ bundleId: 'ultra-lean' }),
      })
      expect(installRes.status).toBe(202)
      const installBody = (await installRes.json()) as { ok: boolean; jobs: unknown[] }
      expect(installBody.ok).toBe(true)
      expect(installBody.jobs.length).toBeGreaterThanOrEqual(1)

      expect(
        (
          await app.request('/models/offline/eval', {
            method: 'POST',
            headers: { authorization: 'Bearer op' },
          })
        ).status,
      ).toBe(403)

      const evalRes = await app.request('/models/offline/eval', {
        method: 'POST',
        headers: { authorization: 'Bearer adm' },
      })
      expect(evalRes.status).toBe(200)
      const evalBody = (await evalRes.json()) as { ok: boolean; report: { totalCases: number } }
      expect(evalBody.ok).toBe(true)
      expect(evalBody.report.totalCases).toBe(20)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('createRoutingGateway fails fast with clear ProviderError when llama-server is not installed', async () => {
    const { createRoutingGateway, GatewayRouter } = await import('./router.js')
    const { SubgatewayRegistry } = await import('./registry.js')
    const { ProviderRegistry } = await import('../providers/registry.js')

    const prevRuntimeDir = process.env.MIRA_RUNTIME_DIR
    const prevPath = process.env.PATH
    const prevDisableProbe = process.env.MIRA_DISABLE_LOCAL_PROBE
    process.env.MIRA_RUNTIME_DIR = join(tmpdir(), `mira-no-rt-${Date.now()}`)
    process.env.PATH = ''
    process.env.MIRA_DISABLE_LOCAL_PROBE = '1'
    try {
      const cfg = { model: 'auto', permission: {}, mcp: {}, provider: {} }
      const providerReg = new ProviderRegistry({})
      const subReg = new SubgatewayRegistry(cfg, providerReg)
      const router = new GatewayRouter(subReg, cfg)
      const gw = createRoutingGateway(subReg, router)

      await expect(
        gw.stream({
          model: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow(/not installed/i)
    } finally {
      if (prevRuntimeDir === undefined) delete process.env.MIRA_RUNTIME_DIR
      else process.env.MIRA_RUNTIME_DIR = prevRuntimeDir
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
      if (prevDisableProbe === undefined) delete process.env.MIRA_DISABLE_LOCAL_PROBE
      else process.env.MIRA_DISABLE_LOCAL_PROBE = prevDisableProbe
    }
  })
})
