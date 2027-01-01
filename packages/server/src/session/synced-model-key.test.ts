import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import { SessionPrompt } from './prompt.js'
import { SubgatewayRegistry } from '../gateway/registry.js'
import { GatewayRouter, createRoutingGateway } from '../gateway/router.js'
import { resetCapabilitiesCache } from '../gateway/capabilities.js'
import { loadConfig, resetConfigCache } from '../config/index.js'
import { ProviderError } from '../providers/types.js'
import { mountSessionExtrasRoutes } from '../routes/session-extras.js'
import { ensureMemoryStorage } from '../memory/memory_controller.js'
import { createLearningSystem } from '../learning/index.js'

describe('synced & explicit model API key enforcement', () => {
  const dirs: string[] = []
  const dbs: MiraDB[] = []
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const k of ['NVIDIA_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
      savedEnv[k] = process.env[k]
    }
    process.env.NVIDIA_API_KEY = 'nv-test-key'
    delete process.env.OPENROUTER_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.OPENAI_API_KEY
    resetConfigCache()
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    resetConfigCache()
    for (const d of dbs.splice(0)) {
      try {
        d.sqlite.close()
      } catch {}
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  test('streamResponse rejects synced session model without local API key instead of silently falling back to nvidia', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-synced-key-'))
    dirs.push(dir)
    const db = createDatabase(join(dir, 'test.db'))
    await migrate(db)
    dbs.push(db)

    const cfg = await loadConfig(dir)
    const subRegistry = new SubgatewayRegistry(cfg)
    const router = new GatewayRouter(subRegistry, cfg)
    const gateway = createRoutingGateway(subRegistry, router)
    const bus = new Bus()
    const permissions = new PermissionManager({ read: { '*': 'allow' } })
    const tools = new ToolRegistry({ db, bus, permissions, gateway })
    const sp = new SessionPrompt({ db, bus, gateway, registry: subRegistry, router, tools, permissions })

    // Simulate a session synced/imported from another device where anthropic WAS configured
    const syncedId = crypto.randomUUID()
    await db.insert(db.schema.sessions).values({
      id: syncedId,
      title: 'Synced from laptop',
      model: 'anthropic/claude-sonnet-4',
      provider: 'anthropic',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    let caught: unknown
    try {
      await sp.streamResponse(syncedId, 'hello from synced session')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ProviderError)
    expect((caught as ProviderError).code).toBe('NO_API_KEY')
    expect((caught as ProviderError).provider).toBe('anthropic')
  })

  test('POST /session/:id/prompt returns 400 NO_API_KEY when explicit model override lacks a local key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-route-key-'))
    dirs.push(dir)
    const db = createDatabase(join(dir, 'test.db'))
    await migrate(db)
    dbs.push(db)

    const cfg = await loadConfig(dir)
    const subRegistry = new SubgatewayRegistry(cfg)
    const router = new GatewayRouter(subRegistry, cfg)
    const gateway = createRoutingGateway(subRegistry, router)
    const bus = new Bus()
    const permissions = new PermissionManager({ read: { '*': 'allow' } })
    const tools = new ToolRegistry({ db, bus, permissions, gateway })
    const sp = new SessionPrompt({ db, bus, gateway, registry: subRegistry, router, tools, permissions })

    const s = await sp.createSession({
      title: 'Local NVIDIA session',
      model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    })

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountSessionExtrasRoutes(app, {
      db,
      bus,
      prompt: sp,
      authorizedSession: async (id) => (await sp.getSession(id)) ?? null,
      ownerOfSession: async () => null,
      orgOfOwner: () => undefined,
      orgOfSession: async () => null,
      resolveOwner: () => 'default',
      bearerOf: () => '',
      API_KEY_OWNERS: new Map(),
      sessionOwnerCache: new Map(),
    })

    const res = await app.request(`/session/${s.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'run with unkeyed openai model',
        model: 'openai/gpt-4o',
      }),
    })

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; code: string; provider: string }
    expect(body.code).toBe('NO_API_KEY')
    expect(body.provider).toBe('openai')
    expect(body.error).toContain('openai')
  })

  test('streamResponse with model=auto fails fast with NO_API_KEY when no provider keys are configured even with MemoryController active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-auto-nokey-'))
    const memDir = mkdtempSync(join(tmpdir(), 'mira-auto-mem-'))
    dirs.push(dir, memDir)
    const extraEnvKeys = [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'DEEPSEEK_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'XAI_API_KEY',
      'COHERE_API_KEY',
      'TOGETHER_API_KEY',
      'FIREWORKS_API_KEY',
      'COLI_API_KEY',
      'INSTINCT_API_KEY',
      'NVAPI_KEY',
      'NIM_API_KEY',
      'MIRA_DIR',
      'MIRA_OFFLINE_FALLBACK',
      'MIRA_FALLBACK_ORDER',
      'MIRA_DISABLE_LOCAL_PROBE',
    ]
    const savedExtra: Record<string, string | undefined> = {}
    for (const k of extraEnvKeys) {
      savedExtra[k] = process.env[k]
      delete process.env[k]
    }
    delete process.env.NVIDIA_API_KEY
    process.env.MIRA_DIR = dir
    process.env.MIRA_DISABLE_LOCAL_PROBE = '1'
    resetConfigCache()
    resetCapabilitiesCache()

    try {
      ensureMemoryStorage(memDir)
      const db = createDatabase(join(dir, 'test.db'))
      await migrate(db)
      dbs.push(db)

      const cfg = await loadConfig(dir)
      const bus = new Bus()
      createLearningSystem({ db, bus })
      const subRegistry = new SubgatewayRegistry(cfg)
      const router = new GatewayRouter(subRegistry, cfg)
      const gateway = createRoutingGateway(subRegistry, router)
      const permissions = new PermissionManager({ read: { '*': 'allow' } })
      const tools = new ToolRegistry({ db, bus, permissions, gateway })
      const sp = new SessionPrompt({
        db,
        bus,
        gateway,
        registry: subRegistry,
        router,
        tools,
        permissions,
      })

      const s = await sp.createSession({ title: 'No-key auto session', model: 'auto' })
      const start = Date.now()
      let caught: unknown
      try {
        await sp.streamResponse(s.id, 'hi', 'auto')
      } catch (e) {
        caught = e
      }
      expect(Date.now() - start).toBeLessThan(1000)
      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe('NO_API_KEY')
      expect((caught as ProviderError).provider).toBe('none')
    } finally {
      for (const [k, v] of Object.entries(savedExtra)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      resetConfigCache()
      resetCapabilitiesCache()
    }
  })

  test('legacy offline-provider session with bare mira-agent-instinct model routes to offline mode instead of :11434', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-legacy-offline-'))
    dirs.push(dir)
    const db = createDatabase(join(dir, 'test.db'))
    await migrate(db)
    dbs.push(db)

    const prevDisable = process.env.MIRA_DISABLE_LOCAL_PROBE
    process.env.MIRA_DISABLE_LOCAL_PROBE = '1'
    try {
      const cfg = await loadConfig(dir)
      const subRegistry = new SubgatewayRegistry(cfg)
      const router = new GatewayRouter(subRegistry, cfg)
      const gateway = createRoutingGateway(subRegistry, router)
      const bus = new Bus()
      const permissions = new PermissionManager({ read: { '*': 'allow' } })
      const tools = new ToolRegistry({ db, bus, permissions, gateway })
      const sp = new SessionPrompt({
        db,
        bus,
        gateway,
        registry: subRegistry,
        router,
        tools,
        permissions,
      })

      const sid = crypto.randomUUID()
      await db.insert(db.schema.sessions).values({
        id: sid,
        title: 'Legacy offline session',
        model: 'mira-agent-instinct',
        provider: 'offline',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })

      // Even when the open browser echoes back the saved model as modelOverride
      const res = await sp.streamResponse(sid, 'hi', 'mira-agent-instinct')
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toContain('offline/mira-local')
      expect(body).not.toContain('ECONNREFUSED')
    } finally {
      if (prevDisable === undefined) delete process.env.MIRA_DISABLE_LOCAL_PROBE
      else process.env.MIRA_DISABLE_LOCAL_PROBE = prevDisable
    }
  })
})
