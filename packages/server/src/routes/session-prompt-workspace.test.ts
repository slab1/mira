import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { Hono } from 'hono'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from '../session/prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway } from '../gateway/index.js'
import { WorkspaceManager } from '../workspace/manager.js'
import { mountSessionRoutes } from './session.js'
import { mountSessionExtrasRoutes } from './session-extras.js'
import { mountMiddleware } from '../middleware/index.js'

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

let tempRoot!: string
let repoDir!: string
let storageDir!: string
let db!: ReturnType<typeof createDatabase>
let workspaceManager!: WorkspaceManager
let prompt!: SessionPrompt
let server!: { stop: (closeActiveConnections?: boolean) => void; port: number | undefined }
let BASE!: string

beforeAll(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-prompt-ws-route-'))
  repoDir = path.join(tempRoot, 'demo-project')
  storageDir = path.join(tempRoot, 'workspaces')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Project\n')

  db = createDatabase(':memory:')
  await migrate(db)
  const bus = new Bus()
  const permissions = new PermissionManager({})
  const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })
  workspaceManager = new WorkspaceManager({ db, storageDir })
  prompt = new SessionPrompt({ db, bus, gateway: stubGateway, tools, permissions, workspaceManager })

  const app = new Hono<{ Variables: { requestId: string } }>()
  mountMiddleware(app, {
    CORS_ORIGIN_LIST: [],
    REQUIRED_TOKEN: '',
    API_KEY_OWNERS: new Map(),
    resolveOwner: () => undefined,
    bearerOf: () => '',
    getBunServer: () => null,
  })
  mountSessionRoutes(app, {
    db,
    bus,
    prompt,
    workspaceManager,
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
  mountSessionExtrasRoutes(app, {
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
    API_KEY_OWNERS: new Map(),
    sessionOwnerCache: new Map(),
  })

  server = Bun.serve({ port: 0, fetch: app.fetch })
  BASE = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  try {
    server.stop(true)
  } catch {}
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  } catch {}
})

describe('POST /session/:id/prompt workspace error mapping', () => {
  test('returns 409 WORKSPACE_LIFECYCLE_ERROR instead of 500 when bound isolated directory is missing', async () => {
    const project = workspaceManager.registerProject({ name: 'Demo', repoPath: repoDir })
    const createdRes = await fetch(`${BASE}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Workspace session',
        projectId: project.id,
        allocateWorkspace: true,
      }),
    })
    expect(createdRes.status).toBe(201)
    const created = (await createdRes.json()) as {
      id: string
      workspaceId: string
      projectContext: { isolatedWorkingDirectory: string }
    }
    expect(created.workspaceId).toBeTruthy()
    expect(fs.existsSync(created.projectContext.isolatedWorkingDirectory)).toBe(true)

    // Simulate /tmp cleanup or restart wiping the isolated workspace directory
    fs.rmSync(created.projectContext.isolatedWorkingDirectory, { recursive: true, force: true })

    const promptRes = await fetch(`${BASE}/session/${created.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Hello after restart' }),
    })
    expect(promptRes.status).toBe(409)
    const body = (await promptRes.json()) as { error: string; code: string }
    expect(body.code).toBe('WORKSPACE_LIFECYCLE_ERROR')
    expect(body.error).toContain('missing')
    expect(body.error).toContain('refusing fallback to server cwd')
  })

  test('returns 403 WORKSPACE_FORBIDDEN when session project mismatches bound workspace', async () => {
    const projectA = workspaceManager.registerProject({ name: 'DemoA', repoPath: repoDir })
    const repoB = path.join(tempRoot, 'demo-project-b')
    fs.mkdirSync(repoB, { recursive: true })
    fs.writeFileSync(path.join(repoB, 'README.md'), '# Demo B\n')
    const projectB = workspaceManager.registerProject({ name: 'DemoB', repoPath: repoB })

    const created = await prompt.createSession({
      title: 'Mismatched',
      projectId: projectA.id,
      allocateWorkspace: true,
    })

    // Corrupt projectId on session row directly to trigger WorkspaceAuthorizationError
    await db
      .update(db.schema.sessions)
      .set({ projectId: projectB.id })
      .where((await import('drizzle-orm')).eq(db.schema.sessions.id, created.id))

    const promptRes = await fetch(`${BASE}/session/${created.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Trigger auth error' }),
    })
    expect(promptRes.status).toBe(403)
    const body = (await promptRes.json()) as { error: string; code: string }
    expect(body.code).toBe('WORKSPACE_FORBIDDEN')
  })

  test('returns 404 SESSION_NOT_FOUND for nonexistent session prompt and stream status', async () => {
    const promptRes = await fetch(`${BASE}/session/nonexistent-session-id/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Hello?' }),
    })
    expect(promptRes.status).toBe(404)
    const promptBody = (await promptRes.json()) as { error: string; code: string }
    expect(promptBody.error).toBe('session not found')
    expect(promptBody.code).toBe('SESSION_NOT_FOUND')

    const statusRes = await fetch(`${BASE}/session/nonexistent-session-id/stream/status`)
    expect(statusRes.status).toBe(404)
    const statusBody = (await statusRes.json()) as { error: string; code: string }
    expect(statusBody.error).toBe('session not found')
    expect(statusBody.code).toBe('SESSION_NOT_FOUND')
  })
})
