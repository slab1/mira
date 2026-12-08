import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { resetConfigCache } from '../config/store.js'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GuardrailsManager, isPathAllowed, getEffectiveAllowedRoots } from './index.js'
import { resolveWorkspaceCwd, isBlockedWorkspaceRoot } from '../workspace/permissions.js'
import { WorkspaceManager } from '../workspace/manager.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { globTool, grepTool } from '../tools/glob.js'
import { ToolRegistry } from '../tools/registry.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { ImprovementEngine } from '../learning/improvement.js'
import { Patcher } from '../patching/patcher.js'
import { applyPatch, dryRunPatch } from '../evolution/patcher.js'
import { VariantWorkspace } from '../patching/governance/variant.js'
import type { ToolContext } from '../tools/registry.js'
import type { Gateway } from '../gateway/index.js'

const ENV_KEYS = [
  'NODE_ENV',
  'MIRA_GUARDRAILS_ENFORCE',
  'MIRA_WORKSPACE_ROOTS',
  'MIRA_REPO_ROOT',
  'MIRA_PATCH_TOKEN',
  'MIRA_TOKEN',
] as const

describe('Workspace root resolution & unified confinement', () => {
  let savedEnv: Record<string, string | undefined>
  let tempDirs: string[] = []
  let db: MiraDB | null = null

  function makeTmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    // config/store.ts keeps a module-level cache that earlier test files can populate;
    // getEffectiveAllowedRoots() reads it, so start from a clean one.
    resetConfigCache()
    savedEnv = {}
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    tempDirs = []
  })

  afterEach(() => {
    resetConfigCache()
    try {
      db?.sqlite?.close?.()
    } catch {}
    db = null
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  test('production guardrails allow files in session cwd without requiring ./src', async () => {
    process.env.NODE_ENV = 'production'
    const workspaceDir = makeTmp('mira-ws-session-')
    const outsideDir = makeTmp('mira-ws-outside-')
    mkdirSync(join(workspaceDir, 'packages', 'web', 'src'), { recursive: true })
    writeFileSync(join(workspaceDir, 'README.md'), '# Hello\n', 'utf-8')
    writeFileSync(
      join(workspaceDir, 'packages', 'web', 'src', 'App.tsx'),
      'export const App = 1\n',
      'utf-8',
    )
    writeFileSync(join(outsideDir, 'secret.txt'), 'nope\n', 'utf-8')
    symlinkSync(join(outsideDir, 'secret.txt'), join(workspaceDir, 'leak.txt'))

    const auditPath = join(makeTmp('mira-audit-'), 'audit.log')
    const guardrails = new GuardrailsManager({ auditLogPath: auditPath })

    expect(getEffectiveAllowedRoots(workspaceDir)).toEqual([resolve(workspaceDir)])

    const relRead = await guardrails.check(
      'read',
      { path: 'README.md' },
      { sessionID: 's1', cwd: workspaceDir },
    )
    expect(relRead.decision).toBe('allow')

    const deepRead = await guardrails.check(
      'edit',
      { path: 'packages/web/src/App.tsx' },
      { sessionID: 's1', cwd: workspaceDir },
    )
    expect(deepRead.decision).toBe('allow')

    const absRead = await guardrails.check(
      'read',
      { path: join(workspaceDir, 'README.md') },
      { sessionID: 's1', cwd: workspaceDir },
    )
    expect(absRead.decision).toBe('allow')

    const traversal = await guardrails.check(
      'read',
      { path: '../secret.txt' },
      { sessionID: 's1', cwd: workspaceDir },
    )
    expect(traversal.decision).toBe('deny')

    const symlinkEscape = await guardrails.check(
      'read',
      { path: 'leak.txt' },
      { sessionID: 's1', cwd: workspaceDir },
    )
    expect(symlinkEscape.decision).toBe('deny')

    const systemPath = await guardrails.check(
      'read',
      { path: '/etc/passwd' },
      { sessionID: 's1', cwd: workspaceDir },
    )
    expect(systemPath.decision).toBe('deny')
  })

  test('isPathAllowed enforces trailing separator boundary and baseCwd resolution', () => {
    const parent = makeTmp('mira-boundary-')
    const root = join(parent, 'app')
    const sibling = join(parent, 'app-other')
    mkdirSync(root, { recursive: true })
    mkdirSync(sibling, { recursive: true })

    expect(isPathAllowed('sub/file.ts', [root], root)).toBe(true)
    expect(isPathAllowed(join(root, 'file.ts'), [root], root)).toBe(true)
    expect(isPathAllowed(join(sibling, 'file.ts'), [root], root)).toBe(false)
    expect(isPathAllowed('../app-other/file.ts', [root], root)).toBe(false)
  })

  test('resolveWorkspaceCwd accepts arbitrary safe project dirs and blocks OS roots', () => {
    process.env.NODE_ENV = 'production'
    const externalProject = makeTmp('mira-ext-proj-')

    expect(isBlockedWorkspaceRoot('/')).toBe(true)
    expect(isBlockedWorkspaceRoot('/etc')).toBe(true)
    expect(isBlockedWorkspaceRoot('/etc/ssh')).toBe(true)
    expect(isBlockedWorkspaceRoot(externalProject)).toBe(false)

    const okRes = resolveWorkspaceCwd(externalProject)
    expect(okRes.ok).toBe(true)

    const etcRes = resolveWorkspaceCwd('/etc')
    expect(etcRes.ok).toBe(false)
    if (!etcRes.ok) expect(etcRes.status).toBe(403)

    const rootRes = resolveWorkspaceCwd('/')
    expect(rootRes.ok).toBe(false)
    if (!rootRes.ok) expect(rootRes.status).toBe(403)

    const allowedRoot = makeTmp('mira-allowed-root-')
    const insideAllowed = join(allowedRoot, 'proj')
    mkdirSync(insideAllowed, { recursive: true })
    process.env.MIRA_WORKSPACE_ROOTS = allowedRoot
    expect(resolveWorkspaceCwd(insideAllowed).ok).toBe(true)
    const outsideAllowed = resolveWorkspaceCwd(externalProject)
    expect(outsideAllowed.ok).toBe(false)
    if (!outsideAllowed.ok) expect(outsideAllowed.status).toBe(403)
  })

  test('globTool & grepTool stay confined to WorkspaceContext even when cwd/path is omitted', async () => {
    db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const repo = makeTmp('mira-glob-repo-')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'hello.ts'), 'export const markerToken = 42\n', 'utf-8')
    const outside = makeTmp('mira-glob-outside-')
    writeFileSync(join(outside, 'secret.ts'), 'export const secretToken = 99\n', 'utf-8')

    const scratch = makeTmp('mira-glob-scratch-')
    const manager = new WorkspaceManager({ db, storageDir: scratch })
    const ws = await manager.createWorkspace({
      projectId: 'proj-glob',
      repositoryPath: repo,
      isolationMode: 'copy',
      rolePolicy: 'writable',
      sessionId: 'sess-glob',
    })

    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager({
      enforce: true,
      auditLogPath: join(scratch, 'audit.log'),
    })
    const gateway = {} as unknown as Gateway
    const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
    tools.register(globTool)
    tools.register(grepTool)

    const ctx: ToolContext = {
      sessionID: 'sess-glob',
      messageID: 'msg-glob-1',
      cwd: repo,
      workspaceContext: ws,
      workspaceManager: manager,
      db,
      bus,
    }

    // Omitted path/cwd should search workspaceContext.workingDirectory, not process.cwd()
    const globRes = (await tools.execute('glob', { pattern: '**/*.ts' }, ctx)) as {
      cwd: string
      count: number
      files: string[]
    }
    expect(globRes.count).toBeGreaterThan(0)
    expect(globRes.files.some((f) => f.includes('hello.ts'))).toBe(true)

    const grepRes = (await tools.execute('grep', { pattern: 'markerToken' }, ctx)) as {
      cwd: string
      count: number
      matches: string[]
    }
    expect(grepRes.count).toBeGreaterThan(0)
    expect(grepRes.matches.some((m) => m.includes('hello.ts'))).toBe(true)

    // Traversal in glob pattern must be rejected
    await expect(tools.execute('glob', { pattern: '../*.ts' }, ctx)).rejects.toThrow()

    // Searching outside workingDirectory must be rejected
    await expect(
      tools.execute('grep', { pattern: 'secretToken', path: outside }, ctx),
    ).rejects.toThrow()
  })

  test('resolveMiraRepoRoot, ImprovementEngine, and Patcher resolve monorepo server files', () => {
    const repoRoot = resolveMiraRepoRoot()
    expect(existsSync(join(repoRoot, 'packages', 'server', 'src', 'tools', 'bash.ts'))).toBe(true)

    const engine = new ImprovementEngine({}, {})
    const synthesized = engine.synthesize([], {
      window: { from: 0, to: Date.now(), sessions: 10 },
      failurePatterns: [
        {
          id: 'fp-1',
          kind: 'tool',
          key: 'tool:bash:timeout',
          count: 5,
          errorRate: 0.5,
          suggestion: 'increase timeout guard',
        },
      ],
      successPatterns: [],
      toolStats: {},
      modelStats: {},
      generatedAt: Date.now(),
    })
    expect(synthesized.length).toBeGreaterThan(0)
    expect(synthesized[0]!.targetFile).toBe('packages/server/src/tools/bash.ts')

    const patcher = new Patcher({ maxPatchesPerCycle: 5 })
    const patches = patcher.generate([
      {
        id: 'token-cost',
        label: 'High token usage',
        severity: 'high',
        score: 0.9,
        threshold: 0.5,
        evidence: ['context bloated'],
        source: 'usage',
        autoPatch: true,
        detectedAt: Date.now(),
      },
    ])
    expect(patches.length).toBe(1)
    expect(patches[0]!.targetFile).toBe('packages/server/src/session/prompt.ts')
    expect(patches[0]!.diff).toBeDefined()
  })

  test('evolution/patcher confines patches to workspaceContext/rootDir and blocks escapes', async () => {
    db = createDatabase(':memory:')
    await migrate(db)
    const repo = makeTmp('mira-evo-patch-repo-')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'target.ts'), 'export const value = 1\n', 'utf-8')
    const outside = makeTmp('mira-evo-patch-outside-')
    writeFileSync(join(outside, 'other.ts'), 'export const value = 999\n', 'utf-8')

    const scratch = makeTmp('mira-evo-patch-scratch-')
    const manager = new WorkspaceManager({ db, storageDir: scratch })
    const ws = await manager.createWorkspace({
      projectId: 'proj-patch',
      repositoryPath: repo,
      isolationMode: 'copy',
      rolePolicy: 'writable',
      sessionId: 'sess-evo-patch',
    })

    // Seed session row so pre-patch checkpoint is persisted
    const now = Date.now()
    db.sqlite
      .prepare(
        'INSERT INTO sessions (id, title, model, provider, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'sess-evo-patch',
        'patch-test',
        'claude-sonnet-4',
        'anthropic',
        ws.workingDirectory,
        now,
        now,
      )

    const dryOk = await dryRunPatch(db, {
      path: 'src/target.ts',
      oldString: 'value = 1',
      newString: 'value = 2',
      workspaceContext: ws,
    })
    expect(dryOk.ok).toBe(true)
    expect(dryOk.wouldApply).toBe(true)

    const escapedDry = await dryRunPatch(db, {
      path: join(outside, 'other.ts'),
      oldString: '999',
      newString: '0',
      workspaceContext: ws,
    })
    expect(escapedDry.ok).toBe(false)

    const applied = await applyPatch(db, {
      path: 'src/target.ts',
      oldString: 'value = 1',
      newString: 'value = 2',
      sessionID: 'sess-evo-patch',
      proposalId: 'prop-1',
      workspaceContext: ws,
    })
    expect(applied.ok).toBe(true)
    expect(applied.checkpointId).toBeDefined()
    // Source repo untouched; isolated workspace modified
    expect(await Bun.file(join(repo, 'src', 'target.ts')).text()).toContain('value = 1')
    expect(await Bun.file(join(ws.workingDirectory, 'src', 'target.ts')).text()).toContain(
      'value = 2',
    )

    const escapedApply = await applyPatch(db, {
      path: '../outside.ts',
      oldString: 'a',
      newString: 'b',
      rootDir: repo,
    })
    expect(escapedApply.ok).toBe(false)
  })

  test('VariantWorkspace delegates allocation & disposal to WorkspaceManager when provided', async () => {
    db = createDatabase(':memory:')
    await migrate(db)
    const repo = makeTmp('mira-var-repo-')
    writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n\nline two\n', 'utf-8')
    const scratch = makeTmp('mira-var-scratch-')
    const manager = new WorkspaceManager({ db, storageDir: scratch })

    const vw = new VariantWorkspace({
      rootDir: repo,
      scratchRoot: scratch,
      db,
      workspaceManager: manager,
    })
    const mat = await vw.materialize('prop-variant-1', {
      id: 'patch-1',
      painPointId: 'over-eager',
      kind: 'agent-prompt',
      targetFile: 'AGENTS.md',
      reason: 'test variant',
      change: 'add guard',
      verification: 'markdown non-empty',
      severity: 'high',
      score: 0.8,
      createdAt: Date.now(),
    })

    expect(mat.candidate).not.toBeNull()
    expect(mat.candidate!.workspaceId).toBeDefined()
    expect(existsSync(mat.candidate!.dir)).toBe(true)

    const wsRecord = manager.getWorkspace(mat.candidate!.workspaceId!)
    expect(wsRecord).not.toBeNull()
    expect(wsRecord!.rolePolicy).toBe('candidate')

    const patchedText = await Bun.file(join(mat.candidate!.dir, 'AGENTS.md')).text()
    expect(patchedText).toContain('add guard')

    vw.dispose('prop-variant-1')
    expect(vw.get('prop-variant-1')).toBeUndefined()
  })
})
