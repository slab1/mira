import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { mountMcpRoutes } from '../routes/mcp.js'
import type { MCPManager } from './index.js'
import type { InboundMcpDeps } from './inbound.js'

function makeTestApp(overrides: Partial<InboundMcpDeps> = {}) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  const mcp = {
    listServers: () => [],
  } as unknown as MCPManager

  const sessionsList = [
    {
      id: 'sess-alice',
      title: 'Alice Session',
      model: 'auto',
      provider: 'nvidia',
      agent: 'build',
      ownerID: 'alice',
      orgID: null,
      projectId: 'proj-1',
      workspaceId: null,
      updatedAt: 2000,
    },
    {
      id: 'sess-bob',
      title: 'Bob Session',
      model: 'auto',
      provider: 'nvidia',
      agent: 'build',
      ownerID: 'bob',
      orgID: null,
      projectId: 'proj-2',
      workspaceId: null,
      updatedAt: 1000,
    },
  ]

  const deps: InboundMcpDeps = {
    db: {
      query: {
        sessions: {
          findMany: async () => sessionsList,
        },
      },
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
    } as unknown as InboundMcpDeps['db'],
    bus: { publish: () => {} } as unknown as InboundMcpDeps['bus'],
    prompt: {
      getMessages: async (id: string) => [
        {
          id: 'm1',
          role: 'user',
          createdAt: 1000,
          parts: [{ type: 'text', text: `hello ${id}` }],
        },
      ],
      abortSession: () => 1,
      runSubagent: async () => ({ sessionID: 'child-1', text: 'ok' }),
    } as unknown as InboundMcpDeps['prompt'],
    authorizedSession: async (id, c) => {
      const token = c.req.header('Authorization')?.replace('Bearer ', '') ?? ''
      const row = sessionsList.find((s) => s.id === id)
      if (!row) return null
      if (token.startsWith('alice') && row.ownerID !== 'alice') return null
      if (token.startsWith('bob') && row.ownerID !== 'bob') return null
      return row
    },
    bearerOf: (h?: string) => (h?.startsWith('Bearer ') ? h.slice(7) : ''),
    resolveOwner: (t?: string) => (t?.startsWith('bob') ? 'bob' : 'alice'),
    resolveRole: (t: string) => (t.includes('viewer') ? 'viewer' : 'operator'),
    OWNERSHIP_ENABLED: true,
    ...overrides,
  }

  mountMcpRoutes(app, mcp, deps)
  return app
}

describe('Inbound MCP Server (/mcp/rpc)', () => {
  test('supports initialize and tools/list', async () => {
    const app = makeTestApp()
    const initRes = await app.request('/mcp/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    })
    expect(initRes.status).toBe(200)
    const initJson = (await initRes.json()) as { result?: { serverInfo?: { name?: string } } }
    expect(initJson.result?.serverInfo?.name).toBe('mira-inbound-mcp')

    const listRes = await app.request('/mcp/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    const listJson = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } }
    const names = (listJson.result?.tools ?? []).map((t) => t.name)
    expect(names).toContain('mira_list_sessions')
    expect(names).toContain('mira_get_transcript')
    expect(names).toContain('mira_dispatch_task')
    expect(names).toContain('mira_abort_session')
  })

  test('enforces ownership on mira_list_sessions and mira_get_transcript', async () => {
    const app = makeTestApp()
    const listRes = await app.request('/mcp/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mira_list_sessions', arguments: { limit: 10 } },
      }),
    })
    const listJson = (await listRes.json()) as {
      result?: { structuredContent?: { sessions?: Array<{ id: string }> } }
    }
    expect(listJson.result?.structuredContent?.sessions?.map((s) => s.id)).toEqual(['sess-alice'])

    const forbiddenRes = await app.request('/mcp/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'mira_get_transcript', arguments: { sessionID: 'sess-bob' } },
      }),
    })
    expect(forbiddenRes.status).toBe(404)
  })

  test('blocks viewer role from mutating tools like mira_abort_session', async () => {
    const app = makeTestApp()
    const res = await app.request('/mcp/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-viewer' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'mira_abort_session', arguments: { sessionID: 'sess-alice' } },
      }),
    })
    expect(res.status).toBe(403)
  })

  test('rejects malformed JSON-RPC requests cleanly', async () => {
    const app = makeTestApp()
    const res = await app.request('/mcp/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'tools/list' }),
    })
    expect(res.status).toBe(400)
  })

  test('denies cross-owner projectId/workspaceId on codegraph and dispatch_task with 403', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { WorkspaceAuthorizationError } = await import('../workspace/permissions.js')
    const bobDir = mkdtempSync(join(tmpdir(), 'mira-mcp-bob-'))
    const projects = [{ id: 'proj-bob', canonicalPath: bobDir, ownerId: 'bob', orgId: 'org-bob' }]
    const app = makeTestApp({
      orgOfOwner: (o) => (o === 'bob' ? 'org-bob' : o === 'alice' ? 'org-alice' : undefined),
      workspaceManager: {
        getProject: (idOrPath: string) =>
          projects.find((p) => p.id === idOrPath || p.canonicalPath === idOrPath),
        listProjects: () => projects,
        getWorkspace: (id: string, actor?: { ownerId?: string | null }) => {
          if (id === 'ws-bob' && actor?.ownerId !== 'bob') {
            throw new WorkspaceAuthorizationError('Access denied to workspace')
          }
          return undefined
        },
      } as any,
    })

    try {
      const repoMapRes = await app.request('/mcp/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'mira_codegraph_repo_map', arguments: { projectId: 'proj-bob' } },
        }),
      })
      expect(repoMapRes.status).toBe(403)

      const impactRes = await app.request('/mcp/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'mira_codegraph_impact',
            arguments: { file: 'src/index.ts', projectId: 'proj-bob' },
          },
        }),
      })
      expect(impactRes.status).toBe(403)

      const dispatchProjRes = await app.request('/mcp/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'mira_dispatch_task',
            arguments: {
              sessionID: 'sess-alice',
              description: 'steal',
              prompt: 'read bob repo',
              projectId: 'proj-bob',
            },
          },
        }),
      })
      expect(dispatchProjRes.status).toBe(403)

      const dispatchWsRes = await app.request('/mcp/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'mira_dispatch_task',
            arguments: {
              sessionID: 'sess-alice',
              description: 'steal',
              prompt: 'read bob ws',
              workspaceId: 'ws-bob',
            },
          },
        }),
      })
      expect(dispatchWsRes.status).toBe(403)
    } finally {
      rmSync(bobDir, { recursive: true, force: true })
    }
  })

  test('denies mira_dispatch_task when a legacy session without workspaceId points at another owner project', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const bobDir = mkdtempSync(join(tmpdir(), 'mira-mcp-legacy-bob-'))
    const projects = [{ id: 'proj-bob', canonicalPath: bobDir, ownerId: 'bob', orgId: 'org-bob' }]
    const app = makeTestApp({
      orgOfOwner: (o) => (o === 'bob' ? 'org-bob' : o === 'alice' ? 'org-alice' : undefined),
      authorizedSession: async (id) => {
        if (id === 'sess-legacy-alice') {
          return {
            id: 'sess-legacy-alice',
            title: 'Legacy Alice',
            ownerID: 'alice',
            orgID: 'org-alice',
            projectId: 'proj-bob',
            workspaceId: null,
          }
        }
        return null
      },
      workspaceManager: {
        getProject: (idOrPath: string) =>
          projects.find((p) => p.id === idOrPath || p.canonicalPath === idOrPath),
        listProjects: () => projects,
      } as any,
    })

    try {
      const res = await app.request('/mcp/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer alice-op' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'mira_dispatch_task',
            arguments: {
              sessionID: 'sess-legacy-alice',
              description: 'implicit parent project',
              prompt: 'inspect bob repo without explicit projectId',
            },
          },
        }),
      })
      expect(res.status).toBe(403)
    } finally {
      rmSync(bobDir, { recursive: true, force: true })
    }
  })
})
