import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from '../session/prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway } from '../gateway/index.js'
import { mountSessionRoutes } from './session.js'
import { TrainingApprovals } from '../learning/training-export.js'

// Owner opt-in for training use of a session (default off).
// Uses REAL fetch against a live Bun.serve socket — never stubs
// globalThis.fetch (a leaked stub broke CI before; see
// reference/mira-mcp-http-flake-ci-2026-09-07.md).

const stubGateway: Gateway = {
  stream: () => Promise.resolve((async function* () {})()),
  complete: async () => ({ text: '' }),
  summarize: async () => '',
  listModels: async () => [],
  stats: () => ({
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUSD: 0,
    avgLatencyMs: 0,
    byModel: {},
  }),
}

let server!: { stop: (closeActiveConnections?: boolean) => void; port: number | undefined }
let BASE!: string
let prompt!: SessionPrompt
let db!: ReturnType<typeof createDatabase>
let bus!: Bus

beforeAll(async () => {
  db = createDatabase(':memory:')
  await migrate(db)
  bus = new Bus()
  const permissions = new PermissionManager({})
  const tools = new ToolRegistry({ db, bus: new Bus(), permissions, gateway: stubGateway })
  prompt = new SessionPrompt({ db, bus, gateway: stubGateway, tools, permissions })
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountSessionRoutes(app, {
    db,
    bus,
    prompt,
    authorizedSession: async (id) => (await prompt.getSession(id)) as never,
    ownerOfSession: async (id) => (await prompt.getSession(id))?.ownerID ?? null,
    orgOfOwner: () => undefined,
    orgOfSession: async (id) =>
      ((await prompt.getSession(id)) as { orgID?: string | null })?.orgID ?? null,
    resolveOwner: () => undefined,
    bearerOf: () => '',
    OWNERSHIP_ENABLED: false,
    sessionOwnerCache: new Map(),
  })
  server = Bun.serve({ port: 0, fetch: app.fetch })
  BASE = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  try {
    server.stop(true)
  } catch {}
})

describe('training approval route', () => {
  test('defaults to not approved, can be set and revoked', async () => {
    const s = await prompt.createSession({ title: 'approve-me' })
    const get = async () =>
      (await (await fetch(`${BASE}/session/${s.id}/training-approval`)).json()) as {
        approved: boolean
      }
    expect((await get()).approved).toBe(false)
    const on = await fetch(`${BASE}/session/${s.id}/training-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    })
    expect(on.status).toBe(200)
    expect((await get()).approved).toBe(true)
    expect(new TrainingApprovals(db).isApproved(s.id)).toBe(true)
    await fetch(`${BASE}/session/${s.id}/training-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: false }),
    })
    expect((await get()).approved).toBe(false)
  })

  test('rejects a malformed body and unknown sessions', async () => {
    const s = await prompt.createSession({ title: 'bad-body' })
    const bad = await fetch(`${BASE}/session/${s.id}/training-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: 'yes' }),
    })
    expect(bad.status).toBe(400)
    const missing = await fetch(`${BASE}/session/nope/training-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    })
    expect(missing.status).toBe(404)
    expect(new TrainingApprovals(db).isApproved('nope')).toBe(false)
  })
})
