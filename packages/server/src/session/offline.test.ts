import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateOfflineReply, isOfflineLocalModel, OFFLINE_LOCAL_MODEL } from './offline.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import { SessionPrompt } from './prompt.js'
import { SubgatewayRegistry } from '../gateway/registry.js'
import { GatewayRouter, createRoutingGateway } from '../gateway/router.js'
import { loadConfig, resetConfigCache } from '../config/index.js'

describe('built-in Offline Mode (offline/mira-local)', () => {
  const dirs: string[] = []
  const dbs: MiraDB[] = []
  const prevOfflineEnv = process.env.MIRA_OFFLINE_FALLBACK

  afterEach(() => {
    if (prevOfflineEnv === undefined) delete process.env.MIRA_OFFLINE_FALLBACK
    else process.env.MIRA_OFFLINE_FALLBACK = prevOfflineEnv
    resetConfigCache()
    for (const d of dbs.splice(0)) {
      try {
        d.sqlite.close()
      } catch {}
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  test('isOfflineLocalModel identifies offline ids cleanly', () => {
    expect(isOfflineLocalModel(OFFLINE_LOCAL_MODEL)).toBe(true)
    expect(isOfflineLocalModel('offline/custom')).toBe(true)
    expect(isOfflineLocalModel('openrouter/anthropic/claude-sonnet-4')).toBe(false)
    expect(isOfflineLocalModel('auto')).toBe(false)
  })

  test('generateOfflineReply answers greetings, needle/inkling, and status offline', async () => {
    const greet = await generateOfflineReply('hello')
    expect(greet).toContain('Offline Mode')

    const models = await generateOfflineReply('can needle or inkling work?')
    expect(models).toContain('Needle')
    expect(models).toContain('Inkling 2 Mini')

    const status = await generateOfflineReply('status')
    expect(status).toContain('Server memory (RSS)')
    expect(status).toContain('8088')

    const localModels = await generateOfflineReply('local models')
    expect(localModels).toContain('Server memory (RSS)')
    expect(localModels).toContain('Reachable local runtimes:')
  })

  test('streamResponse with offline/mira-local persists messages and completes SSE stream without API keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-offline-test-'))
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

    const s = await sp.createSession({ title: 'Offline session', model: OFFLINE_LOCAL_MODEL })
    const res = await sp.streamResponse(s.id, 'hello', OFFLINE_LOCAL_MODEL)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const sse = await res.text()
    expect(sse).toContain('event: text_delta')
    expect(sse).toContain('Offline Mode')
    expect(sse).toContain('"status":"completed"')

    const rows = await db.query.messages.findMany({
      where: (m, { eq }) => eq(m.sessionID, s.id),
      with: { parts: true },
    })
    expect(rows.length).toBe(2)
    expect(rows.some((r) => r.role === 'user')).toBe(true)
    expect(rows.some((r) => r.role === 'assistant')).toBe(true)
  })

  test('switching an offline session to a cloud model via PATCH /session/:id updates provider too', async () => {
    const { Hono } = await import('hono')
    const { mountSessionRoutes } = await import('../routes/session.js')
    const dir = mkdtempSync(join(tmpdir(), 'mira-offline-switch-'))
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

    const s = await sp.createSession({ title: 'Offline session', model: OFFLINE_LOCAL_MODEL })
    expect(s.provider).toBe('offline')

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountSessionRoutes(app, {
      db,
      bus,
      prompt: sp,
      authorizedSession: async (id) => sp.getSession(id),
      resolveOwner: () => null,
      ownershipEnabled: false,
      sessionOwnerCache: new Map(),
      getDefaultCwd: () => dir,
    })

    const patchRes = await app.request(`/session/${s.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai/gpt-4o' }),
    })
    expect(patchRes.status).toBe(200)
    const updated = (await patchRes.json()) as { model: string; provider: string }
    expect(updated.model).toBe('openai/gpt-4o')
    expect(updated.provider).toBe('openai')

    const autoRes = await app.request(`/session/${s.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto' }),
    })
    expect(autoRes.status).toBe(200)
    const autoUpdated = (await autoRes.json()) as { model: string; provider: string }
    expect(autoUpdated.model).toBe('auto')
    expect(autoUpdated.provider).toBe('auto')
  })
})
