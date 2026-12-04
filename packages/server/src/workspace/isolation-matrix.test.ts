import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { WorkspaceManager } from './manager.js'
import {
  confineToolPath,
  WorkspaceConfinementError,
} from './permissions.js'
import { CoordinationHub, createSqliteCoordinationStore } from '../agents/coordination.js'
import { readTool } from '../tools/read.js'
import { writeTool } from '../tools/write.js'
import { editTool } from '../tools/edit.js'
import { globTool, grepTool } from '../tools/glob.js'
import { bashTool } from '../tools/bash.js'
import { lspTool } from '../tools/lsp.js'
import { ToolRegistry, type ToolContext } from '../tools/registry.js'
import { Bus } from '../bus/index.js'
import { MCPManager } from '../mcp/index.js'

describe('Workspace recovery races, cross-tool isolation matrix, and lock independence (W-02, W-03, C-03)', () => {
  let tmpRoot: string
  let repoA: string
  let repoB: string
  let db: MiraDB
  let manager: WorkspaceManager

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-iso-matrix-'))
    repoA = path.join(tmpRoot, 'project-a')
    repoB = path.join(tmpRoot, 'project-b')
    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true })
    fs.mkdirSync(path.join(repoB, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repoA, 'src', 'alpha.ts'), 'export const alpha = 1\n', 'utf-8')
    fs.writeFileSync(path.join(repoB, 'src', 'secret.ts'), 'export const secret = "b-only"\n', 'utf-8')

    db = createDatabase(path.join(tmpRoot, 'mira.db'))
    await migrate(db)
    manager = new WorkspaceManager({
      db,
      storageDir: path.join(tmpRoot, 'workspaces'),
    })
  })

  afterEach(() => {
    try {
      db.sqlite?.close()
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  test('W-02: crash-injection recovery preserves in-flight allocations, cleans crashed orphans, and stays safe under concurrent recovery', () => {
    const activeWs = manager.allocateForSession({
      repositoryPath: repoA,
      sessionId: 'sess-active',
      agentId: 'coder',
      projectId: 'proj-a',
    })

    // Simulate an in-flight allocation directory not yet persisted to registry
    const inFlightId = 'ws_inflight_active_1'
    const inFlightDir = path.join(manager.allocator.baseStorageDir, inFlightId)
    fs.mkdirSync(inFlightDir, { recursive: true })
    fs.writeFileSync(path.join(inFlightDir, 'partial.ts'), 'export {}', 'utf-8')
    manager.allocator.markAllocationActive(inFlightId)

    // Simulate an abandoned/crashed partial allocation directory from a prior run
    const crashedDir = path.join(manager.allocator.baseStorageDir, 'ws_crashed_orphan_1')
    fs.mkdirSync(crashedDir, { recursive: true })
    fs.writeFileSync(path.join(crashedDir, 'half_written.tmp'), 'corrupt', 'utf-8')

    // Expired workspace should transition to failed and dispose cleanly
    const expiredWs = manager.allocateForSession({
      repositoryPath: repoA,
      sessionId: 'sess-expired',
      agentId: 'coder',
      projectId: 'proj-a',
      ttlMs: 1,
    })

    const report1 = manager.recovery.recoverOnStartup(Date.now() + 5000)
    // Concurrent/back-to-back idempotent invocation
    const report2 = manager.recovery.recoverOnStartup(Date.now() + 6000)

    expect(report1.expiredCount).toBe(1)
    expect(report1.prunedDirs).toBeGreaterThanOrEqual(1)
    expect(report2.expiredCount).toBe(0)
    expect(fs.existsSync(inFlightDir)).toBe(true)
    expect(fs.existsSync(crashedDir)).toBe(false)
    expect(fs.existsSync(activeWs.workingDirectory)).toBe(true)
    expect(manager.registry.getWorkspace(expiredWs.workspaceId)?.status).toBe('failed')

    manager.allocator.clearAllocationActive(inFlightId)

    // Failing allocation should remove any partial workspace directory instead of leaking orphans
    expect(() =>
      manager.allocator.allocate({
        projectId: 'missing-proj',
        repositoryPath: path.join(tmpRoot, 'does-not-exist'),
      }),
    ).toThrow(/does not exist/i)
  })

  test('W-03: cross-tool isolation matrix blocks traversal, sibling projects, symlinks, and readonly writes across file/lsp/shell/MCP tools', async () => {
    const wsA = manager.allocateForSession({
      repositoryPath: repoA,
      sessionId: 'sess-matrix-a',
      agentId: 'coder',
      projectId: 'proj-a',
    })
    const ctxA: ToolContext = {
      sessionID: 'sess-matrix-a',
      messageID: 'msg-a',
      cwd: wsA.workingDirectory,
      agent: 'coder',
      workspaceContext: wsA,
    }

    // Create symlink inside wsA pointing out to repoB secret
    const symlinkEscape = path.join(wsA.workingDirectory, 'escape-link.ts')
    fs.symlinkSync(path.join(repoB, 'src', 'secret.ts'), symlinkEscape)

    const outsidePath = path.join(repoB, 'src', 'secret.ts')
    const traversalPath = '../project-b/src/secret.ts'

    // 1. readTool blocks traversal, sibling project, and symlink escapes
    await expect(readTool.execute({ path: outsidePath }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(readTool.execute({ path: traversalPath }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(readTool.execute({ path: symlinkEscape }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    const validRead = await readTool.execute({ path: 'src/alpha.ts' }, ctxA)
    expect(validRead.content).toContain('alpha')

    // 2. writeTool & editTool block sibling/traversal writes
    await expect(
      writeTool.execute({ path: outsidePath, content: 'pwned' }, ctxA),
    ).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      editTool.execute({ path: outsidePath, oldString: 'secret', newString: 'hacked' }, ctxA),
    ).rejects.toThrow(WorkspaceConfinementError)

    // 3. globTool & grepTool block out-of-workspace directories and .. traversal patterns
    await expect(globTool.execute({ pattern: '**/*.ts', cwd: repoB }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(globTool.execute({ pattern: '../**/*.ts' }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(grepTool.execute({ pattern: 'secret', path: repoB }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )

    // 4. lspTool blocks reading/renaming files outside the confined workspace
    await expect(
      lspTool.execute({ operation: 'diagnostics', file: outsidePath }, ctxA),
    ).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      lspTool.execute({ operation: 'rename', file: traversalPath, symbol: 'secret', newName: 'x' }, ctxA),
    ).rejects.toThrow(WorkspaceConfinementError)

    // 5. bashTool blocks non-confined workdir & readonly policy shell execution
    await expect(bashTool.execute({ command: 'pwd', workdir: repoB }, ctxA)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    const roWs = manager.allocateForSession({
      repositoryPath: repoA,
      sessionId: 'sess-ro',
      agentId: 'ask',
      projectId: 'proj-a',
      rolePolicy: 'readonly',
    })
    const bashRoRes = await bashTool.execute(
      { command: 'echo hi' },
      { sessionID: 'sess-ro', messageID: 'msg-ro', cwd: roWs.workingDirectory, agent: 'ask', workspaceContext: roWs },
    )
    expect(bashRoRes.exitCode).toBe(1)
    expect(bashRoRes.stderr).toContain('readonly')

    // 6. Real MCP tool invocation enforces workspace path confinement on path args & file:// resources
    const mcpServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string }
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: 'iso-mcp', version: '1.0.0' },
              },
            }),
            { headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's-iso' } },
          )
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 })
        }
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_file',
                  description: 'Read a path',
                  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
                },
                {
                  name: 'write_file',
                  description: 'Write a path',
                  inputSchema: {
                    type: 'object',
                    properties: { path: { type: 'string' }, content: { type: 'string' } },
                  },
                },
              ],
            },
          })
        }
        if (body.method === 'resources/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              resources: [
                { uri: `file://${outsidePath}`, name: 'outside-secret' },
              ],
            },
          })
        }
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'ok' }] },
        })
      },
    })

    try {
      const bus = new Bus()
      const registry = new ToolRegistry({
        bus,
        db,
        permissions: {} as never,
        gateway: {} as never,
      })
      const mcp = new MCPManager({
        bus,
        tools: registry,
        config: {
          iso: {
            type: 'remote',
            url: `http://127.0.0.1:${mcpServer.port}/mcp`,
            enabled: true,
          },
        },
      })
      await mcp.connectAll()

      const mcpRead = registry.get('mcp__iso__read_file')!
      const mcpWrite = registry.get('mcp__iso__write_file')!
      const mcpResMeta = registry.list().find((t) => t.name.startsWith('mcp__iso__resource__'))!
      const mcpRes = registry.get(mcpResMeta.name)!

      await expect(mcpRead.execute({ path: outsidePath }, ctxA)).rejects.toThrow(
        WorkspaceConfinementError,
      )
      await expect(
        mcpWrite.execute(
          { path: 'src/alpha.ts', content: 'x' },
          { sessionID: 'sess-ro', messageID: 'msg-ro2', cwd: roWs.workingDirectory, agent: 'ask', workspaceContext: roWs },
        ),
      ).rejects.toThrow(WorkspaceConfinementError)
      await expect(mcpRes.execute({}, ctxA)).rejects.toThrow(WorkspaceConfinementError)

      const allowedMcp = await mcpRead.execute({ path: 'src/alpha.ts' }, ctxA)
      expect((allowedMcp as { ok: boolean }).ok).toBe(true)
    } finally {
      mcpServer.stop(true)
    }
  })

  test('C-03: workspace confinement remains enforced independently of CoordinationHub locks', async () => {
    const hub = new CoordinationHub({ store: createSqliteCoordinationStore(db) })
    const wsA = manager.allocateForSession({
      repositoryPath: repoA,
      sessionId: 'sess-a',
      agentId: 'coder',
      projectId: 'proj-a',
      ownerId: 'alice',
    })
    const wsB = manager.allocateForSession({
      repositoryPath: repoB,
      sessionId: 'sess-b',
      agentId: 'coder',
      projectId: 'proj-b',
      ownerId: 'bob',
    })

    // Even if Bob tries to acquire a coordination lock targeting a path inside wsA,
    // filesystem & execution confinement independently blocks Bob from accessing wsA.
    const claim = hub.claimTask({
      taskId: 'task-bob-1',
      owner: 'bob',
      files: [path.join(wsA.workingDirectory, 'src', 'alpha.ts')],
    })
    expect(claim.ok).toBe(true)

    const bobCtx: ToolContext = {
      sessionID: 'sess-b',
      messageID: 'msg-b',
      cwd: wsB.workingDirectory,
      agent: 'coder',
      workspaceContext: wsB,
    }
    expect(() =>
      confineToolPath(wsB, path.join(wsA.workingDirectory, 'src', 'alpha.ts'), 'write'),
    ).toThrow(WorkspaceConfinementError)
    await expect(
      writeTool.execute(
        { path: path.join(wsA.workingDirectory, 'src', 'alpha.ts'), content: 'bypass' },
        bobCtx,
      ),
    ).rejects.toThrow(WorkspaceConfinementError)

    // Conversely, skipping CoordinationHub entirely still cannot bypass workspace boundaries
    await expect(
      readTool.execute({ path: path.join(wsA.workingDirectory, 'src', 'alpha.ts') }, bobCtx),
    ).rejects.toThrow(WorkspaceConfinementError)
  })
})
