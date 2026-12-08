import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Hono } from 'hono'
import { Bus } from '../bus/index.js'
import type { Gateway } from '../gateway/index.js'
import { GuardrailsManager } from '../guardrails/index.js'
import { PermissionManager } from '../permission/index.js'
import { mountSessionRoutes } from '../routes/session.js'
import { mountSymbolRoutes } from '../routes/symbol.js'
import { mountToolsRoutes } from '../routes/tools-routes.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'
import { SessionPrompt } from '../session/prompt.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { orchestrateTool } from '../tools/orchestrate.js'
import { readTool } from '../tools/read.js'
import { ToolRegistry } from '../tools/registry.js'
import { taskTool } from '../tools/task.js'
import { writeTool } from '../tools/write.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { isolationAudit } from './isolation-audit.js'
import { WorkspaceManager } from './manager.js'
import {
  resolveWorkspaceCwd,
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from './permissions.js'
import { discoverProjects, resolveProjectSelection } from './project-context.js'

function runGit(dir: string, args: string[]): string {
  const res = Bun.spawnSync(['git', '-C', dir, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (res.exitCode !== 0) {
    const stderr = res.stderr ? new TextDecoder().decode(res.stderr) : ''
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`)
  }
  return res.stdout ? new TextDecoder().decode(res.stdout).trim() : ''
}

function createProjectRepo(opts: {
  name: string
  prefix: string
  git?: boolean
  files: Record<string, string>
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix))
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: opts.name, version: '0.1.0' }, null, 2),
    'utf-8',
  )
  for (const [rel, content] of Object.entries(opts.files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf-8')
  }
  if (opts.git !== false) {
    runGit(dir, ['init'])
    runGit(dir, ['config', 'user.email', 'test@mira.local'])
    runGit(dir, ['config', 'user.name', 'Mira Test'])
    runGit(dir, ['add', '.'])
    runGit(dir, ['commit', '-m', `init ${opts.name}`])
  }
  return fs.realpathSync(dir)
}

function makeGateway(capturedPrompts: Array<{ system?: string; messages: unknown[] }>): Gateway {
  return {
    stream: async (req: { system?: string; messages: unknown[] }) => {
      capturedPrompts.push({ system: req.system, messages: req.messages })
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text', content: 'Verified inside isolated project workspace.' }
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 12, outputTokens: 8 },
          }
        },
      }
    },
    complete: async () => ({
      text: 'ok',
      usage: { inputTokens: 5, outputTokens: 2 },
    }),
  } as unknown as Gateway
}

describe('Project Resolution, Fail-Closed Delegation, and Multi-Project Isolation', () => {
  let db: MiraDB
  let bus: Bus
  let scratchRoot: string
  let fakeHome: string
  let luxoraRepo: string
  let reservatooRepo: string
  let billingRepo: string
  let manager: WorkspaceManager
  const extraDirs: string[] = []
  const savedEnv: Record<string, string | undefined> = {}

  const trackEnv = (keys: string[]) => {
    for (const k of keys) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k]
    }
  }

  beforeEach(async () => {
    trackEnv(['HOME', 'MIRA_WORKSPACE', 'MIRA_WORKSPACE_ROOTS'])
    delete process.env.MIRA_WORKSPACE
    delete process.env.MIRA_WORKSPACE_ROOTS
    isolationAudit.clearForTests()

    db = createDatabase(':memory:')
    await migrate(db)
    bus = new Bus()
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-pw-ws-'))
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-pw-home-'))
    process.env.HOME = fakeHome

    luxoraRepo = createProjectRepo({
      name: 'Luxora',
      prefix: 'mira-proj-luxora-',
      files: {
        'README.md': '# Luxora\n',
        'src/luxora-secret.txt': 'LUXORA_ONLY_CONTENT\n',
      },
    })
    reservatooRepo = createProjectRepo({
      name: 'Reservatoo',
      prefix: 'mira-proj-reservatoo-',
      files: {
        'README.md': '# Reservatoo\n',
        'src/components/dashboard/ReservationBoard.tsx': 'export const Board = () => "v1"\n',
        'src/api/bookings.ts': 'export const listBookings = () => []\n',
      },
    })
    billingRepo = createProjectRepo({
      name: 'BillingApp',
      prefix: 'mira-proj-billing-',
      git: false,
      files: {
        'README.md': '# BillingApp\n',
        'src/ledger.ts': 'export const currency = "USD"\n',
      },
    })

    manager = new WorkspaceManager({ db, storageDir: scratchRoot })
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
      delete savedEnv[k]
    }
    try {
      for (const ws of manager.listWorkspaces({ includeArchived: true })) {
        try {
          manager.removeWorkspace(ws.workspaceId)
        } catch {}
      }
    } catch {}
    for (const d of [scratchRoot, fakeHome, luxoraRepo, reservatooRepo, billingRepo, ...extraDirs]) {
      try {
        fs.rmSync(d, { recursive: true, force: true })
      } catch {}
    }
    extraDirs.length = 0
  })

  test('1. Project resolution engine resolves projectId, projectName, subfolders, and rejects invalid/traversal/Mira Core inputs', () => {
    const luxora = manager.registerProject({ name: 'Luxora', repoPath: luxoraRepo })
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    manager.registerProject({ name: 'BillingApp', repoPath: billingRepo })

    // Resolve by projectId alone + targetFolder
    const byId = resolveProjectSelection(manager, {
      projectId: reservatoo.id,
      targetFolder: 'src/components/dashboard',
    })
    expect(byId.matchedBy).toBe('projectId')
    expect(byId.project.id).toBe(reservatoo.id)
    expect(byId.repositoryRoot).toBe(reservatooRepo)
    expect(byId.selectedSubpath).toBe('src/components/dashboard')
    expect(byId.selectedWorkingDirectory).toBe(
      path.join(reservatooRepo, 'src', 'components', 'dashboard'),
    )

    // Resolve by nested subfolder cwd
    const nestedCwd = path.join(luxoraRepo, 'src')
    const byCwd = resolveProjectSelection(manager, { cwd: nestedCwd })
    expect(byCwd.project.id).toBe(luxora.id)
    expect(byCwd.repositoryRoot).toBe(luxoraRepo)
    expect(byCwd.selectedSubpath).toBe('src')

    // Resolve by projectName (case-insensitive)
    const byName = resolveProjectSelection(manager, { projectName: 'billingapp' })
    expect(byName.matchedBy).toBe('projectName')
    expect(byName.repositoryRoot).toBe(billingRepo)

    // Reject unknown projectId instead of treating it as a filesystem path
    expect(() => resolveProjectSelection(manager, { projectId: 'proj_does_not_exist' })).toThrow(
      WorkspaceLifecycleError,
    )
    const cwdCheck = resolveWorkspaceCwd(undefined, 'proj_does_not_exist', {
      workspaceManager: manager,
    })
    expect(cwdCheck.ok).toBe(false)
    if (!cwdCheck.ok) expect(cwdCheck.status).toBe(404)

    // Reject targetFolder path traversal outside project root
    expect(() =>
      resolveProjectSelection(manager, {
        projectId: reservatoo.id,
        targetFolder: `../${path.basename(luxoraRepo)}`,
      }),
    ).toThrow(WorkspaceConfinementError)

    // Reject Mira Core selection by default
    const miraCore = resolveMiraRepoRoot()
    expect(() => resolveProjectSelection(manager, { cwd: miraCore })).toThrow(
      WorkspaceAuthorizationError,
    )

    // Discover projects from configured roots
    const discoveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-pw-root-'))
    extraDirs.push(discoveryRoot)
    const childProj = path.join(discoveryRoot, 'FreshService')
    fs.mkdirSync(path.join(childProj, 'src'), { recursive: true })
    fs.writeFileSync(path.join(childProj, 'Cargo.toml'), '[package]\nname = "fresh"\n', 'utf-8')
    const discovered = discoverProjects({ manager, roots: [discoveryRoot] })
    const fresh = discovered.find((d) => d.name === 'FreshService')
    expect(fresh).toBeDefined()
    expect(fresh?.manifestKind).toBe('rust')
  })

  test('2. Workspace routes sync SQLite projects and expose /workspaces/projects and /workspaces/projects/resolve', async () => {
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, { db, workspaceManager: manager })

    const listRes = await app.request('/workspaces')
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      workspaces: Array<{ projectId?: string; name: string; path: string; branch?: string }>
    }
    const found = listBody.workspaces.find((w) => w.projectId === reservatoo.id)
    expect(found).toBeDefined()
    expect(found?.name).toBe('Reservatoo')
    expect(found?.path).toBe(reservatooRepo)

    const resolveRes = await app.request('/workspaces/projects/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: reservatoo.id,
        targetFolder: 'src/components/dashboard',
      }),
    })
    expect(resolveRes.status).toBe(200)
    const resolveBody = (await resolveRes.json()) as {
      ok: boolean
      repositoryRoot: string
      selectedSubpath: string
      project: { id: string }
    }
    expect(resolveBody.ok).toBe(true)
    expect(resolveBody.project.id).toBe(reservatoo.id)
    expect(resolveBody.repositoryRoot).toBe(reservatooRepo)
    expect(resolveBody.selectedSubpath).toBe('src/components/dashboard')
  })

  test('3. createSession with projectId alone binds isolated workspace, injects AgentProjectContext into prompt, and scopes tools', async () => {
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const luxora = manager.registerProject({ name: 'Luxora', repoPath: luxoraRepo })

    const capturedPrompts: Array<{ system?: string; messages: unknown[] }> = []
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager(undefined, {} as any, db)
    const tools = new ToolRegistry({ db, bus, permissions, gateway: {} as Gateway, guardrails })
    tools.register(readTool)
    tools.register(writeTool)

    const prompt = new SessionPrompt({
      db,
      bus,
      gateway: makeGateway(capturedPrompts),
      tools,
      permissions,
      workspaceManager: manager,
    })

    // Supply projectId + targetFolder ONLY (no cwd) with isolated allocation
    const l0Created = await prompt.createSession({
      title: 'Readonly inspect',
      projectId: reservatoo.id,
      targetFolder: 'src/components/dashboard',
    })
    expect(l0Created.projectId).toBe(reservatoo.id)
    expect(l0Created.projectContext?.projectName).toBe('Reservatoo')
    expect(l0Created.projectContext?.repositoryRoot).toBe(reservatooRepo)
    expect(l0Created.cwd).toBe(path.join(reservatooRepo, 'src', 'components', 'dashboard'))

    const created = await prompt.createSession({
      title: 'Dashboard work',
      agent: 'code',
      projectId: reservatoo.id,
      targetFolder: 'src/components/dashboard',
      allocateWorkspace: true,
    })

    expect(created.projectId).toBe(reservatoo.id)
    expect(created.workspaceId).toBeTruthy()
    expect(created.cwd).toBeTruthy()
    expect(created.cwd).not.toBe(process.cwd())
    expect(created.cwd).not.toBe(reservatooRepo)
    expect(created.selectedWorkingDirectory).toBe(
      path.join(reservatooRepo, 'src', 'components', 'dashboard'),
    )
    expect(created.projectContext?.projectName).toBe('Reservatoo')
    expect(created.projectContext?.selectedSubpath).toBe('src/components/dashboard')
    expect(created.projectContext?.isolatedWorkingDirectory).not.toBe(reservatooRepo)
    expect(created.cwd).toBe(
      path.join(created.projectContext!.isolatedWorkingDirectory, 'src', 'components', 'dashboard'),
    )

    // Run a prompt turn -> system prompt includes authoritative AgentProjectContext
    const streamRes = await prompt.streamResponse(created.id, 'Inspect ReservationBoard.tsx')
    await streamRes.text()
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(1)
    const sys = capturedPrompts[0].system ?? ''
    expect(sys).toContain(reservatoo.id)
    expect(sys).toContain('Reservatoo')
    expect(sys).toContain('src/components/dashboard')
    expect(sys).toContain(created.workspaceId!)

    // Relative tool read resolves inside selectedSubpath of isolated workspace
    const readRes = await tools.execute(
      'read',
      { path: 'ReservationBoard.tsx' },
      {
        sessionID: created.id,
        messageID: 'msg-rel-1',
        // Deliberately pass unrelated cwd to prove ToolRegistry enforces AgentProjectContext
        cwd: luxora.canonicalPath,
        workspaceId: created.workspaceId!,
        workspaceManager: manager,
      },
    )
    expect((readRes as { content?: string }).content).toContain('Board')

    // Attempting to read Luxora or Mira Core must fail closed with WorkspaceConfinementError
    await expect(
      tools.execute(
        'read',
        { path: path.join(luxoraRepo, 'src', 'luxora-secret.txt') },
        {
          sessionID: created.id,
          messageID: 'msg-escape-luxora',
          cwd: created.cwd!,
          workspaceId: created.workspaceId!,
          workspaceManager: manager,
        },
      ),
    ).rejects.toThrow(WorkspaceConfinementError)

    await expect(
      tools.execute(
        'read',
        { path: path.join(resolveMiraRepoRoot(), 'package.json') },
        {
          sessionID: created.id,
          messageID: 'msg-escape-core',
          cwd: created.cwd!,
          workspaceId: created.workspaceId!,
          workspaceManager: manager,
        },
      ),
    ).rejects.toThrow(WorkspaceConfinementError)
  })

  test('4. task and orchestrate enforce explicit project targets and fail closed without falling back to ctx.cwd', async () => {
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const billing = manager.registerProject({ name: 'BillingApp', repoPath: billingRepo })
    const parentWs = manager.createWorkspace({
      projectId: reservatoo.id,
      projectName: reservatoo.name,
      repositoryPath: reservatoo.canonicalPath,
      agentId: 'code',
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      autonomyLevel: 'L2',
    })

    const runnerCalls: Array<{ projectId?: string; targetFolder?: string; cwd?: string }> = []
    const runner = async (opts: {
      prompt: string
      parentID: string
      agent?: string
      cwd?: string
      projectId?: string
      targetFolder?: string
      workspaceId?: string
    }) => {
      runnerCalls.push({
        projectId: opts.projectId,
        targetFolder: opts.targetFolder,
        cwd: opts.cwd,
      })
      return { sessionID: `child-${runnerCalls.length}`, text: 'done' }
    }

    // 4a. Cross-project delegation from Reservatoo -> BillingApp succeeds with BillingApp isolated workspace
    const okRes = (await taskTool.execute(
      {
        description: 'Inspect billing ledger',
        prompt: 'Check currency settings',
        subagent_type: 'ask',
        projectId: billing.id,
        targetFolder: 'src',
        background: false,
      },
      {
        sessionID: 'sess-parent-task',
        messageID: 'msg-task-1',
        cwd: parentWs.workingDirectory,
        projectId: reservatoo.id,
        workspaceId: parentWs.workspaceId,
        workspaceContext: parentWs,
        workspaceManager: manager,
        subagentRunner: runner,
      },
    )) as { status: string; projectId?: string; workspaceId?: string }

    expect(okRes.status).toBe('completed')
    expect(okRes.projectId).toBe(billing.id)
    expect(okRes.workspaceId).toBeTruthy()
    expect(okRes.workspaceId).not.toBe(parentWs.workspaceId)
    expect(runnerCalls[0]?.projectId).toBe(billing.id)
    expect(runnerCalls[0]?.targetFolder).toBe('src')

    // 4b. taskTool fails closed when target projectId does not exist (never runs in ctx.cwd)
    const callsBeforeFail = runnerCalls.length
    await expect(
      taskTool.execute(
        {
          description: 'Invalid target',
          prompt: 'Should reject',
          subagent_type: 'ask',
          projectId: 'proj_nonexistent',
          background: false,
        },
        {
          sessionID: 'sess-parent-task',
          messageID: 'msg-task-fail',
          cwd: parentWs.workingDirectory,
          projectId: reservatoo.id,
          workspaceId: parentWs.workspaceId,
          workspaceContext: parentWs,
          workspaceManager: manager,
          subagentRunner: runner,
        },
      ),
    ).rejects.toThrow(WorkspaceLifecycleError)
    expect(runnerCalls.length).toBe(callsBeforeFail)

    // 4c. taskTool fails closed if workspace allocation throws mid-delegation
    const brokenManager = {
      ...manager,
      getProject: (id: string) => manager.getProject(id),
      getWorkspace: (id: string) => manager.getWorkspace(id),
      listProjects: () => manager.listProjects(),
      createWorkspace: () => {
        throw new Error('simulated disk quota exceeded')
      },
    } as unknown as WorkspaceManager

    await expect(
      taskTool.execute(
        {
          description: 'Allocation failure',
          prompt: 'Must fail closed',
          subagent_type: 'code',
          projectId: reservatoo.id,
          background: false,
        },
        {
          sessionID: 'sess-parent-task',
          messageID: 'msg-task-alloc-fail',
          cwd: parentWs.workingDirectory,
          projectId: reservatoo.id,
          workspaceId: parentWs.workspaceId,
          workspaceContext: parentWs,
          workspaceManager: brokenManager,
          subagentRunner: runner,
        },
      ),
    ).rejects.toThrow('simulated disk quota exceeded')
    expect(runnerCalls.length).toBe(callsBeforeFail)
    expect(
      isolationAudit
        .list()
        .some((e) => !e.allowed && e.category === 'delegation' && e.action === 'child_workspace_allocation_failed'),
    ).toBe(true)

    // 4d. orchestrateTool fails closed when child workspace allocation fails
    await expect(
      orchestrateTool.execute(
        {
          goal: 'Fail closed test',
          tasks: [{ id: 't1', prompt: 'work', agent: 'code', budgetSteps: 5, projectId: reservatoo.id }],
          mergeStrategy: 'lead-synthesis',
        },
        {
          sessionID: 'sess-parent-orch',
          messageID: 'msg-orch-fail',
          cwd: parentWs.workingDirectory,
          projectId: reservatoo.id,
          workspaceId: parentWs.workspaceId,
          workspaceContext: parentWs,
          workspaceManager: brokenManager,
          subagentRunner: runner,
        },
      ),
    ).rejects.toThrow('simulated disk quota exceeded')
    expect(runnerCalls.length).toBe(callsBeforeFail)
    expect(
      isolationAudit
        .list()
        .filter((e) => !e.allowed && e.category === 'delegation').length,
    ).toBeGreaterThanOrEqual(2)
  })

  test('5. E2E acceptance: register 3 projects -> select Reservatoo -> start parent + delegate 2 child agents -> restart -> resume isolated', async () => {
    const dbPath = path.join(scratchRoot, 'restart-e2e.sqlite')
    const db1 = createDatabase(dbPath)
    await migrate(db1)

    const manager1 = new WorkspaceManager({ db: db1, storageDir: scratchRoot })
    const luxora = manager1.registerProject({ name: 'Luxora', repoPath: luxoraRepo })
    const reservatoo = manager1.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const billing = manager1.registerProject({ name: 'BillingApp', repoPath: billingRepo })

    const captured1: Array<{ system?: string; messages: unknown[] }> = []
    const permissions1 = new PermissionManager({})
    const guardrails1 = new GuardrailsManager(undefined, {} as any, db1)
    const tools1 = new ToolRegistry({
      db: db1,
      bus,
      permissions: permissions1,
      gateway: {} as Gateway,
      guardrails: guardrails1,
    })
    tools1.register(readTool)
    tools1.register(writeTool)
    tools1.register(taskTool)

    const prompt1 = new SessionPrompt({
      db: db1,
      bus,
      gateway: makeGateway(captured1),
      tools: tools1,
      permissions: permissions1,
      workspaceManager: manager1,
    })

    // HTTP session route using Reservatoo projectId + subfolder without passing cwd
    const app1 = new Hono<{ Variables: { requestId: string } }>()
    mountSessionRoutes(app1, {
      db: db1,
      bus,
      prompt: prompt1,
      authorizedSession: async (id) => ((await prompt1.getSession(id)) as any) ?? null,
      ownerOfSession: async (id) => (await prompt1.getSession(id))?.ownerID ?? null,
      orgOfOwner: () => undefined,
      orgOfSession: async () => null,
      resolveOwner: () => undefined,
      bearerOf: () => '',
      OWNERSHIP_ENABLED: false,
      sessionOwnerCache: new Map(),
      workspaceManager: manager1,
    })

    const createRes = await app1.request('/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Improve Reservatoo Dashboard',
        agent: 'code',
        projectId: reservatoo.id,
        targetFolder: 'src/components/dashboard',
      }),
    })
    expect(createRes.status).toBe(201)
    const parentSession = (await createRes.json()) as {
      id: string
      projectId: string
      workspaceId: string
      cwd: string
      selectedWorkingDirectory: string
      projectContext: {
        projectId: string
        projectName: string
        repositoryRoot: string
        isolatedWorkingDirectory: string
        selectedSubpath?: string
      }
    }
    expect(parentSession.projectId).toBe(reservatoo.id)
    expect(parentSession.projectContext.projectName).toBe('Reservatoo')
    expect(parentSession.projectContext.selectedSubpath).toBe('src/components/dashboard')
    expect(parentSession.cwd).not.toBe(process.cwd())

    // Escalate parent workspace to writable L2 so parent & child agents work in isolated worktrees
    const parentWs1 = manager1.getWorkspace(parentSession.workspaceId)!
    const escalatedParentWs1 = manager1.escalateWorkspaceForWrite(parentWs1.workspaceId, {
      requestedLevel: 'L2',
      reason: 'E2E parent dashboard refactor',
    })
    expect(escalatedParentWs1.workingDirectory).not.toBe(reservatooRepo)

    const subagentRunner1 = async (opts: {
      prompt: string
      parentID: string
      agent?: string
      title?: string
      cwd?: string
      workspaceId?: string
      projectId?: string
      targetFolder?: string
      signal?: AbortSignal
    }) => {
      return prompt1.runSubagent({
        prompt: opts.prompt,
        parentID: opts.parentID,
        agent: opts.agent,
        title: opts.title,
        cwd: opts.cwd,
        workspaceId: opts.workspaceId,
        projectId: opts.projectId,
        targetFolder: opts.targetFolder,
        signal: opts.signal,
      })
    }

    // Parent delegates to Child 1 (dashboard UI) and Child 2 (bookings API)
    const child1Res = (await tools1.execute(
      'task',
      {
        description: 'Dashboard card layout',
        prompt: 'Refactor ReservationBoard layout',
        subagent_type: 'code',
        targetFolder: 'src/components/dashboard',
        background: false,
      },
      {
        sessionID: parentSession.id,
        messageID: 'msg-parent-1',
        cwd: escalatedParentWs1.workingDirectory,
        projectId: reservatoo.id,
        workspaceId: escalatedParentWs1.workspaceId,
        workspaceContext: escalatedParentWs1,
        workspaceManager: manager1,
        subagentRunner: subagentRunner1,
      },
    )) as { childSessionID: string; workspaceId: string; projectId: string }

    const child2Res = (await tools1.execute(
      'task',
      {
        description: 'Bookings endpoint pagination',
        prompt: 'Update src/api/bookings.ts',
        subagent_type: 'code',
        targetFolder: 'src/api',
        background: false,
      },
      {
        sessionID: parentSession.id,
        messageID: 'msg-parent-2',
        cwd: escalatedParentWs1.workingDirectory,
        projectId: reservatoo.id,
        workspaceId: escalatedParentWs1.workspaceId,
        workspaceContext: escalatedParentWs1,
        workspaceManager: manager1,
        subagentRunner: subagentRunner1,
      },
    )) as { childSessionID: string; workspaceId: string; projectId: string }

    expect(child1Res.projectId).toBe(reservatoo.id)
    expect(child2Res.projectId).toBe(reservatoo.id)
    expect(child1Res.workspaceId).toBeTruthy()
    expect(child2Res.workspaceId).toBeTruthy()
    expect(new Set([parentSession.workspaceId, child1Res.workspaceId, child2Res.workspaceId]).size).toBe(3)

    // Verify Child 1 & Child 2 system prompts contained Reservatoo context
    expect(captured1.length).toBe(2)
    expect(captured1[0].system).toContain('Reservatoo')
    expect(captured1[1].system).toContain('Reservatoo')

    // Close DB1 and simulate Mira process restart with fresh DB2, WorkspaceManager2, ToolRegistry2, SessionPrompt2
    db1.sqlite.close()

    const db2 = createDatabase(dbPath)
    await migrate(db2)
    try {
      const manager2 = new WorkspaceManager({ db: db2, storageDir: scratchRoot })
      const captured2: Array<{ system?: string; messages: unknown[] }> = []
      const permissions2 = new PermissionManager({})
      const guardrails2 = new GuardrailsManager(undefined, {} as any, db2)
      const tools2 = new ToolRegistry({
        db: db2,
        bus,
        permissions: permissions2,
        gateway: {} as Gateway,
        guardrails: guardrails2,
      })
      tools2.register(readTool)
      tools2.register(writeTool)

      const prompt2 = new SessionPrompt({
        db: db2,
        bus,
        gateway: makeGateway(captured2),
        tools: tools2,
        permissions: permissions2,
        workspaceManager: manager2,
      })

      // Resume parent and both child sessions after restart
      const resumedParent = await prompt2.getSession(parentSession.id)
      const resumedChild1 = await prompt2.getSession(child1Res.childSessionID)
      const resumedChild2 = await prompt2.getSession(child2Res.childSessionID)

      expect(resumedParent?.projectId).toBe(reservatoo.id)
      expect(resumedParent?.workspaceId).toBe(parentSession.workspaceId)
      expect(resumedChild1?.projectId).toBe(reservatoo.id)
      expect(resumedChild1?.workspaceId).toBe(child1Res.workspaceId)
      expect(resumedChild2?.projectId).toBe(reservatoo.id)
      expect(resumedChild2?.workspaceId).toBe(child2Res.workspaceId)

      const parentCtxAfterRestart = prompt2.resolveSessionProjectContext(resumedParent!).projectContext
      const child1CtxAfterRestart = prompt2.resolveSessionProjectContext(resumedChild1!).projectContext
      const child2CtxAfterRestart = prompt2.resolveSessionProjectContext(resumedChild2!).projectContext

      expect(parentCtxAfterRestart?.repositoryRoot).toBe(reservatooRepo)
      expect(parentCtxAfterRestart?.selectedSubpath).toBe('src/components/dashboard')
      expect(child1CtxAfterRestart?.isolatedWorkingDirectory).toBe(
        manager2.getWorkspace(child1Res.workspaceId)!.workingDirectory,
      )
      expect(child2CtxAfterRestart?.isolatedWorkingDirectory).toBe(
        manager2.getWorkspace(child2Res.workspaceId)!.workingDirectory,
      )

      // Resume streaming on parent after restart -> injects Reservatoo AgentProjectContext
      const resumedStream = await prompt2.streamResponse(
        parentSession.id,
        'Continue improving reservation dashboard',
      )
      await resumedStream.text()
      expect(captured2[0]?.system).toContain('Reservatoo')
      expect(captured2[0]?.system).toContain(parentSession.workspaceId)

      // Resumed parent and child agents remain confined to their own Reservatoo isolated workspaces
      await tools2.execute(
        'write',
        { path: 'NewPanel.tsx', content: 'export const NewPanel = () => null\n' },
        {
          sessionID: parentSession.id,
          messageID: 'msg-post-restart-write',
          cwd: process.cwd(), // Must be ignored in favor of isolatedWorkingDirectory!
          workspaceManager: manager2,
        },
      )
      expect(
        fs.existsSync(
          path.join(
            parentCtxAfterRestart!.isolatedWorkingDirectory,
            'src',
            'components',
            'dashboard',
            'NewPanel.tsx',
          ),
        ),
      ).toBe(true)
      // Original Reservatoo source repo remains untouched until reviewed/promoted
      expect(
        fs.existsSync(path.join(reservatooRepo, 'src', 'components', 'dashboard', 'NewPanel.tsx')),
      ).toBe(false)

      // None of parent/child1/child2 can read or write Luxora, BillingApp, or Mira Core
      for (const sid of [parentSession.id, child1Res.childSessionID, child2Res.childSessionID]) {
        await expect(
          tools2.execute(
            'read',
            { path: path.join(luxora.canonicalPath, 'src', 'luxora-secret.txt') },
            { sessionID: sid, messageID: `msg-cross-lux-${sid}`, workspaceManager: manager2 },
          ),
        ).rejects.toThrow(WorkspaceConfinementError)

        await expect(
          tools2.execute(
            'read',
            { path: path.join(billing.canonicalPath, 'src', 'ledger.ts') },
            { sessionID: sid, messageID: `msg-cross-bill-${sid}`, workspaceManager: manager2 },
          ),
        ).rejects.toThrow(WorkspaceConfinementError)

        await expect(
          tools2.execute(
            'read',
            { path: path.join(resolveMiraRepoRoot(), 'package.json') },
            { sessionID: sid, messageID: `msg-cross-core-read-${sid}`, workspaceManager: manager2 },
          ),
        ).rejects.toThrow(WorkspaceConfinementError)
      }

      // Active parent session also rejects writes into Luxora, BillingApp, or Mira Core
      for (const forbiddenTarget of [
        path.join(luxora.canonicalPath, 'evil.txt'),
        path.join(billing.canonicalPath, 'evil.txt'),
        path.join(resolveMiraRepoRoot(), 'evil.txt'),
      ]) {
        await expect(
          tools2.execute(
            'write',
            { path: forbiddenTarget, content: 'pwn' },
            { sessionID: parentSession.id, messageID: `msg-cross-write-${parentSession.id}`, workspaceManager: manager2 },
          ),
        ).rejects.toThrow(WorkspaceConfinementError)
      }

      // Completed child workspaces remain write-locked across restart
      for (const childSid of [child1Res.childSessionID, child2Res.childSessionID]) {
        await expect(
          tools2.execute(
            'write',
            { path: path.join(resolveMiraRepoRoot(), 'evil.txt'), content: 'pwn' },
            { sessionID: childSid, messageID: `msg-child-write-${childSid}`, workspaceManager: manager2 },
          ),
        ).rejects.toThrow(WorkspaceLifecycleError)
      }

      // If a resumed session's isolated directory is deleted externally, fail closed (never fall back to process.cwd)
      fs.rmSync(child2CtxAfterRestart!.isolatedWorkingDirectory, { recursive: true, force: true })
      expect(() => prompt2.resolveSessionProjectContext(resumedChild2!)).toThrow(
        WorkspaceLifecycleError,
      )
      await expect(
        prompt2.streamResponse(child2Res.childSessionID, 'Try running anyway'),
      ).rejects.toThrow(WorkspaceLifecycleError)
    } finally {
      db2.sqlite.close()
    }
  })

  test('forkSession preserves isolated projectId and targetFolder without WorkspaceAuthorizationError', async () => {
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const captured: Array<{ system?: string; messages: unknown[] }> = []
    const gateway = makeGateway(captured)
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager(undefined, undefined, db)
    const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
    await tools.registerAll()

    const prompt = new SessionPrompt({
      db,
      bus,
      gateway,
      tools,
      permissions,
      workspaceManager: manager,
    })

    const source = await prompt.createSession({
      title: 'Reservatoo dashboard session',
      projectId: reservatoo.id,
      targetFolder: 'src/components/dashboard',
      allocateWorkspace: true,
    })
    const mId = crypto.randomUUID()
    await db.insert(db.schema.messages).values({
      id: mId,
      sessionID: source.id,
      role: 'user',
      createdAt: Date.now(),
    })
    await db.insert(db.schema.parts).values({
      id: crypto.randomUUID(),
      messageID: mId,
      sessionID: source.id,
      type: 'text',
      text: 'Refactor reservation card',
      createdAt: Date.now(),
    })

    const forked = await prompt.forkSession({ sourceSessionID: source.id, title: 'Forked dashboard' })
    expect(forked.copiedMessages).toBe(1)

    const forkedSession = await prompt.getSession(forked.sessionID)
    expect(forkedSession?.projectId).toBe(reservatoo.id)
    expect(forkedSession?.workspaceId).toBeDefined()
    expect(forkedSession?.workspaceId).not.toBe(source.workspaceId)

    const forkedCtx = prompt.resolveSessionProjectContext(forkedSession!)
    expect(forkedCtx.projectContext?.projectId).toBe(reservatoo.id)
    expect(forkedCtx.projectContext?.selectedSubpath).toBe('src/components/dashboard')
    expect(forkedCtx.projectContext?.rolePolicy).toBe('writable')
    expect(forkedCtx.cwd).toContain(path.join('src', 'components', 'dashboard'))
  })

  test('task & orchestrate support projectName delegation and streamResponse surfaces available project catalog', async () => {
    manager.registerProject({ name: 'Luxora', repoPath: luxoraRepo })
    const billing = manager.registerProject({ name: 'BillingApp', repoPath: billingRepo })

    const captured: Array<{ system?: string; messages: unknown[] }> = []
    const gateway = makeGateway(captured)
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager(undefined, undefined, db)
    const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
    await tools.registerAll()

    const prompt = new SessionPrompt({
      db,
      bus,
      gateway,
      tools,
      permissions,
      workspaceManager: manager,
    })
    tools.setSubagentRunner((opts) =>
      prompt.runSubagent({
        prompt: opts.prompt,
        parentID: opts.parentID,
        agent: opts.agent,
        model: opts.model,
        title: opts.title,
        cwd: opts.cwd,
        projectId: opts.projectId,
        projectName: opts.projectName,
        targetFolder: opts.targetFolder,
        workspaceId: opts.workspaceId,
        signal: opts.signal,
        onSessionCreated: opts.onSessionCreated,
      }),
    )

    const parent = await prompt.createSession({
      title: 'Luxora parent',
      projectName: 'Luxora',
      allocateWorkspace: true,
    })
    const stream = await prompt.streamResponse(parent.id, 'Check BillingApp ledger too')
    await stream.text()
    expect(captured[0]?.system).toContain('[Available Projects for Delegation]')
    expect(captured[0]?.system).toContain('BillingApp')

    const taskOut = (await taskTool.execute(
      {
        description: 'Inspect BillingApp ledger',
        prompt: 'Read ledger.ts in BillingApp',
        subagent_type: 'researcher',
        projectName: 'BillingApp',
        targetFolder: 'src',
      },
      {
        sessionID: parent.id,
        messageID: 'msg-name-delegation',
        workspaceManager: manager,
        workspaceContext: manager.getWorkspace(parent.workspaceId!),
        projectId: parent.projectId ?? undefined,
        db,
        bus,
        subagentRunner: (opts) => prompt.runSubagent(opts),
      },
    )) as { status: string; projectId?: string; childSessionID?: string; targetFolder?: string }

    expect(taskOut.status).toBe('completed')
    expect(taskOut.projectId).toBe(billing.id)
    expect(taskOut.targetFolder).toBe('src')

    const orchOut = (await orchestrateTool.execute(
      {
        goal: 'Cross-project audit by name',
        projectName: 'BillingApp',
        tasks: [{ id: 'audit', prompt: 'Inspect BillingApp', agent: 'researcher' }],
      } as never,
      {
        sessionID: parent.id,
        messageID: 'msg-orch-name',
        workspaceManager: manager,
        workspaceContext: manager.getWorkspace(parent.workspaceId!),
        projectId: parent.projectId ?? undefined,
        db,
        bus,
        subagentRunner: (opts) => prompt.runSubagent(opts),
      },
    )) as { results: Array<{ id: string; status: string; sessionID?: string }> }

    expect(orchOut.results[0]?.status).toBe('completed')
    const orchChild = await prompt.getSession(orchOut.results[0]!.sessionID!)
    expect(orchChild?.projectId).toBe(billing.id)
  })

  test('POST /session/import binds to registered projectId without forcing process.cwd() and handles projectless import', async () => {
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const gateway = makeGateway([])
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager(undefined, undefined, db)
    const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
    await tools.registerAll()

    const prompt = new SessionPrompt({
      db,
      bus,
      gateway,
      tools,
      permissions,
      workspaceManager: manager,
    })
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountSessionRoutes(app, {
      db,
      bus,
      prompt,
      authorizedSession: async (id) => (await prompt.getSession(id)) as never,
      ownerOfSession: async () => null,
      orgOfOwner: () => undefined,
      orgOfSession: async () => null,
      resolveOwner: () => undefined,
      bearerOf: () => '',
      OWNERSHIP_ENABLED: false,
      sessionOwnerCache: new Map(),
      workspaceManager: manager,
    })

    // Import with registered projectId + source cwd -> binds cleanly to Reservatoo workspace without using process.cwd()
    const res1 = await app.request('/session/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        session: {
          title: 'Remote Reservatoo session',
          projectId: reservatoo.id,
          cwd: reservatooRepo,
        },
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }],
        snapshots: [
          { path: path.join(reservatooRepo, 'src/api/bookings.ts'), content: 'export {}' },
        ],
      }),
    })
    expect(res1.status).toBe(201)
    const imp1 = (await res1.json()) as { id: string; copiedSnapshots: number }
    expect(imp1.copiedSnapshots).toBe(1)
    const importedSess = await prompt.getSession(imp1.id)
    expect(importedSess?.projectId).toBe(reservatoo.id)
    expect(importedSess?.workspaceId).toBeDefined()
    const importedSnaps = await db.query.fileSnapshots.findMany({
      where: (s, { eq }) => eq(s.sessionID, imp1.id),
    })
    expect(importedSnaps[0]?.path).toContain(importedSess!.cwd!)

    // Projectless import with workspaceManager wired -> does NOT fail trying to bind process.cwd() (Mira Core)
    const res2 = await app.request('/session/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        session: { title: 'Unbound session' },
        messages: [],
      }),
    })
    expect(res2.status).toBe(201)
  })

  test('GET /workspace/symbol and GET /skills/diagnostics resolve projectId and fail closed on invalid/blocked roots', async () => {
    const reservatoo = manager.registerProject({ name: 'Reservatoo', repoPath: reservatooRepo })
    const gateway = makeGateway([])
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager(undefined, undefined, db)
    const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
    await tools.registerAll()

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountSymbolRoutes(app, { workspaceManager: manager })
    mountToolsRoutes(app, { tools, permissions, guardrails, gateway, bus, workspaceManager: manager })

    // Valid projectId on /workspace/symbol
    const symRes = await app.request(
      `/workspace/symbol?projectId=${encodeURIComponent(reservatoo.id)}&file=${encodeURIComponent('src/api/bookings.ts')}`,
    )
    expect(symRes.status).toBe(200)
    const symBody = (await symRes.json()) as { cwd: string; file: string }
    expect(symBody.cwd).toBe(reservatoo.canonicalPath)
    expect(symBody.file).toBe('src/api/bookings.ts')

    // Unknown projectId fails closed with 404
    const symMissing = await app.request('/workspace/symbol?projectId=proj_does_not_exist')
    expect(symMissing.status).toBe(404)

    // Blocked system root fails closed with 403
    const symBlocked = await app.request('/workspace/symbol?cwd=/etc')
    expect(symBlocked.status).toBe(403)

    // Valid projectId on /skills/diagnostics
    const skillRes = await app.request(
      `/skills/diagnostics?projectId=${encodeURIComponent(reservatoo.id)}`,
    )
    expect(skillRes.status).toBe(200)

    // Unknown projectId on /skills/diagnostics fails closed with 404
    const skillMissing = await app.request('/skills/diagnostics?projectId=proj_does_not_exist')
    expect(skillMissing.status).toBe(404)
  })
})

