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
import { loadConfig, resetConfigCache } from '../config/index.js'
import { ProviderError } from '../providers/types.js'
import { mountSessionExtrasRoutes } from '../routes/session-extras.js'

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
})
