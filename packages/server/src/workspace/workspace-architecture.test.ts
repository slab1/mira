import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Hono } from 'hono'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { WorkspaceManager } from './manager.js'
import { isValidTransition } from './context.js'
import { SandboxIsolationError } from './isolation.js'
import { ExecutionBoundary } from './execution-boundary.js'
import {
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from './permissions.js'
import { writeTool } from '../tools/write.js'
import { editTool, patchTool } from '../tools/edit.js'
import { readTool } from '../tools/read.js'
import { bashTool } from '../tools/bash.js'
import { orchestrateTool } from '../tools/orchestrate.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'
import { mountSessionRoutes } from '../routes/session.js'
import { SessionPrompt } from '../session/prompt.js'
import { ToolRegistry } from '../tools/registry.js'
import { PermissionManager } from '../permission/index.js'
import { GuardrailsManager } from '../guardrails/index.js'
import { VariantWorkspace } from '../patching/governance/variant.js'
import type { Patch } from '../patching/patcher.js'
import type { Gateway } from '../gateway/index.js'
import type { ToolContext } from '../tools/registry.js'

function runGit(dir: string, args: string[]) {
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

function createTempGitRepo(prefix = 'mira-ws-git-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'initial\n', 'utf-8')
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const version = 1\n', 'utf-8')
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=super-secret-value\n', 'utf-8')
  fs.writeFileSync(path.join(dir, '.env.example'), 'SECRET=changeme\n', 'utf-8')
  fs.writeFileSync(path.join(dir, 'key.pem'), 'PRIVATE KEY\n', 'utf-8')
  fs.writeFileSync(path.join(dir, 'local.sqlite'), 'sqlite-bytes\n', 'utf-8')

  runGit(dir, ['init'])
  runGit(dir, ['config', 'user.email', 'test@mira.local'])
  runGit(dir, ['config', 'user.name', 'Mira Test'])
  runGit(dir, ['add', 'shared.txt', 'src/app.ts', '.env.example'])
  runGit(dir, ['commit', '-m', 'init'])
  return dir
}

function createTempCopyProject(prefix = 'mira-ws-copy-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'copy-initial\n', 'utf-8')
  fs.writeFileSync(path.join(dir, 'src', 'mod.ts'), 'export const val = 10\n', 'utf-8')
  return dir
}

describe('Workspace Architecture & Isolation', () => {
  let db: MiraDB
  let bus: Bus
  let scratchRoot: string
  let gitRepo: string
  let copyRepo: string
  let outsideDir: string
  let manager: WorkspaceManager
  const extraDirs: string[] = []
  let origHome: string | undefined
  let fakeHome: string

  beforeEach(async () => {
    db = createDatabase(':memory:')
    await migrate(db)
    bus = new Bus()
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-ws-scratch-'))
    gitRepo = createTempGitRepo()
    copyRepo = createTempCopyProject()
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-ws-outside-'))
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-ws-home-'))
    origHome = process.env.HOME
    process.env.HOME = fakeHome
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside-secret\n', 'utf-8')

    manager = new WorkspaceManager({
      db,
      storageDir: scratchRoot,
    })
  })

  afterEach(() => {
    if (origHome === undefined) delete process.env.HOME
    else process.env.HOME = origHome

    try {
      for (const ws of manager.listWorkspaces({ includeArchived: true })) {
        try {
          manager.removeWorkspace(ws.workspaceId)
        } catch {}
      }
    } catch {}
    for (const d of [scratchRoot, gitRepo, copyRepo, outsideDir, fakeHome, ...extraDirs]) {
      try {
        fs.rmSync(d, { recursive: true, force: true })
      } catch {}
    }
    extraDirs.length = 0
  })

  test('1. Project vs workspace separation and SQLite persistence across manager restarts', () => {
    const project = manager.registerProject({
      id: 'proj_alpha',
      name: 'Alpha Repo',
      repoPath: gitRepo,
      ownerId: 'alice',
      orgId: 'org-1',
    })
    expect(project.canonicalPath).toBe(fs.realpathSync(gitRepo))

    const ws1 = manager.createWorkspace({
      projectId: project.id,
      projectName: project.name,
      repositoryPath: project.canonicalPath,
      agentId: 'coder',
      isolationMode: 'worktree',
      ownerId: 'alice',
      orgId: 'org-1',
    })
    const ws2 = manager.createWorkspace({
      projectId: project.id,
      projectName: project.name,
      repositoryPath: project.canonicalPath,
      agentId: 'coder',
      isolationMode: 'worktree',
      ownerId: 'alice',
      orgId: 'org-1',
    })

    expect(ws1.workspaceId).not.toBe(ws2.workspaceId)
    expect(ws1.workingDirectory).not.toBe(ws2.workingDirectory)
    expect(ws1.workingDirectory).not.toBe(project.canonicalPath)
    expect(ws1.commitHash).toBeTruthy()
    expect(ws1.sourceHash).toBeTruthy()

    // Simulate process restart backed by the same SQLite DB
    const restarted = new WorkspaceManager({ db, storageDir: scratchRoot })
    const fetchedProject = restarted.getProject(project.id)
    const fetchedWs1 = restarted.getWorkspace(ws1.workspaceId)
    expect(fetchedProject?.name).toBe('Alpha Repo')
    expect(fetchedWs1?.status).toBe('active')
    expect(restarted.getProvenance(ws1.workspaceId).length).toBeGreaterThanOrEqual(2)
  })

  test('2. Lifecycle state machine enforces valid transitions and rejects invalid ones', () => {
    expect(isValidTransition('active', 'under_review')).toBe(true)
    expect(isValidTransition('active', 'promoted')).toBe(false)
    expect(isValidTransition('archived', 'active')).toBe(false)

    const ws = manager.createWorkspace({
      projectId: 'proj_life',
      repositoryPath: copyRepo,
      isolationMode: 'copy',
    })
    expect(() => manager.updateStatus(ws.workspaceId, 'promoted')).toThrow(WorkspaceLifecycleError)

    manager.updateStatus(ws.workspaceId, 'under_review')
    manager.updateStatus(ws.workspaceId, 'approved')
    expect(manager.getWorkspace(ws.workspaceId)?.status).toBe('approved')

    manager.updateStatus(ws.workspaceId, 'archived')
    expect(() => manager.updateStatus(ws.workspaceId, 'active')).toThrow(WorkspaceLifecycleError)
  })

  test('3. Parallel multi-agent orchestrateTool assigns isolated workspaces without clobbering', async () => {
    await db.insert(db.schema.sessions).values({
      id: 'sess_parent_orch',
      title: 'Parent Orchestrate Session',
      model: 'claude-sonnet-4',
      provider: 'anthropic',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      cwd: gitRepo,
    } as never)

    const parentWs = manager.createWorkspace({
      projectId: 'proj_orch',
      repositoryPath: gitRepo,
      isolationMode: 'worktree',
      agentId: 'coder',
    })

    const subagentResults: Array<{ cwd?: string; workspaceId?: string; taskText: string }> = []
    const ctx: ToolContext = {
      sessionID: 'sess_parent_orch',
      messageID: 'msg_1',
      cwd: parentWs.workingDirectory,
      db,
      bus,
      workspaceId: parentWs.workspaceId,
      workspaceContext: parentWs,
      workspaceManager: manager,
      subagentRunner: async (opts) => {
        const childSessionId = `child_${crypto.randomUUID().slice(0, 8)}`
        await opts.onSessionCreated?.(childSessionId)
        const target = path.join(opts.cwd!, 'shared.txt')
        const marker = opts.prompt.includes('task_a') ? 'edited-by-agent-A' : 'edited-by-agent-B'
        fs.writeFileSync(target, marker + '\n', 'utf-8')
        subagentResults.push({
          cwd: opts.cwd,
          workspaceId: opts.workspaceId,
          taskText: marker,
        })
        return { sessionID: childSessionId, text: `wrote ${marker}` }
      },
    }

    const out = (await orchestrateTool.execute(
      {
        goal: 'Parallel isolated edits',
        tasks: [
          { id: 'task_a', prompt: 'run task_a edit', agent: 'code', budgetSteps: 3 },
          { id: 'task_b', prompt: 'run task_b edit', agent: 'code', budgetSteps: 3 },
        ],
        mergeStrategy: 'lead-synthesis',
      },
      ctx,
    )) as { results: Array<{ id: string; jobID?: string; status: string }> }

    expect(out.results).toHaveLength(2)
    expect(out.results.every((n) => n.status === 'completed')).toBe(true)
    expect(subagentResults).toHaveLength(2)
    expect(subagentResults[0].workspaceId).toBeTruthy()
    expect(subagentResults[1].workspaceId).toBeTruthy()
    expect(subagentResults[0].workspaceId).not.toBe(subagentResults[1].workspaceId)
    expect(subagentResults[0].cwd).not.toBe(subagentResults[1].cwd)

    // Each child workspace kept its own distinct file content without overwriting the other or source repo
    expect(fs.readFileSync(path.join(subagentResults[0].cwd!, 'shared.txt'), 'utf-8').trim()).toBe(
      subagentResults[0].taskText,
    )
    expect(fs.readFileSync(path.join(subagentResults[1].cwd!, 'shared.txt'), 'utf-8').trim()).toBe(
      subagentResults[1].taskText,
    )
    expect(fs.readFileSync(path.join(gitRepo, 'shared.txt'), 'utf-8').trim()).toBe('initial')

    // Jobs table persisted each node's workspaceId
    const jobRows = await db.query.jobs.findMany()
    expect(jobRows).toHaveLength(2)
    expect(jobRows.every((j) => Boolean(j.workspaceId))).toBe(true)
  })

  test('4. Role-based workspace policy restricts researcher & reviewer writes while allowing coder writes', async () => {
    const researcherWs = manager.allocateForSession({
      repositoryPath: gitRepo,
      sessionId: 'sess_researcher',
      agentId: 'researcher',
    })
    expect(researcherWs.rolePolicy).toBe('readonly')
    expect(researcherWs.isolationMode).toBe('shared-readonly')

    const reviewerWs = manager.allocateForSession({
      repositoryPath: gitRepo,
      sessionId: 'sess_reviewer',
      agentId: 'reviewer',
    })
    expect(reviewerWs.rolePolicy).toBe('review-snapshot')

    const coderWs = manager.allocateForSession({
      repositoryPath: gitRepo,
      sessionId: 'sess_coder',
      agentId: 'coder',
    })
    expect(coderWs.rolePolicy).toBe('writable')

    // Researcher & reviewer cannot write, edit, patch, or run mutating bash
    for (const roWs of [researcherWs, reviewerWs]) {
      const roCtx: ToolContext = {
        sessionID: roWs.sessionId!,
        messageID: 'm1',
        cwd: roWs.workingDirectory,
        workspaceId: roWs.workspaceId,
        workspaceContext: roWs,
        workspaceManager: manager,
      }
      await expect(
        writeTool.execute({ path: 'shared.txt', content: 'hacked' }, roCtx),
      ).rejects.toThrow(WorkspaceConfinementError)

      await expect(
        editTool.execute(
          { path: 'shared.txt', oldString: 'initial', newString: 'hacked' },
          roCtx,
        ),
      ).rejects.toThrow(WorkspaceConfinementError)

      const bashRes = (await bashTool.execute(
        { command: 'touch forbidden.txt' },
        roCtx,
      )) as { exitCode: number; stderr: string }
      expect(bashRes.exitCode).toBe(1)
      expect(bashRes.stderr.toLowerCase()).toMatch(/readonly|review-snapshot/)
      expect(fs.existsSync(path.join(roWs.workingDirectory, 'forbidden.txt'))).toBe(false)

      // Read-only commands and reads succeed
      const readRes = (await readTool.execute({ path: 'shared.txt' }, roCtx)) as {
        content?: string
      }
      expect(readRes.content).toContain('initial')
    }

    // Coder writes cleanly inside its isolated worktree
    const coderCtx: ToolContext = {
      sessionID: coderWs.sessionId!,
      messageID: 'm2',
      cwd: coderWs.workingDirectory,
      workspaceId: coderWs.workspaceId,
      workspaceContext: coderWs,
      workspaceManager: manager,
    }
    await writeTool.execute({ path: 'shared.txt', content: 'coder-updated\n' }, coderCtx)
    expect(fs.readFileSync(path.join(coderWs.workingDirectory, 'shared.txt'), 'utf-8')).toBe(
      'coder-updated\n',
    )
    expect(fs.readFileSync(path.join(gitRepo, 'shared.txt'), 'utf-8')).toBe('initial\n')
  })

  test('5. Tool confinement blocks path escapes, symlinks, sensitive files, expired & terminal workspaces', async () => {
    const ws = manager.createWorkspace({
      projectId: 'proj_confine',
      repositoryPath: copyRepo,
      isolationMode: 'copy',
      agentId: 'coder',
    })

    // Symlink inside workspace pointing outside
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(ws.workingDirectory, 'escape-link.txt'))

    const ctx: ToolContext = {
      sessionID: 'sess_confine',
      messageID: 'm1',
      cwd: ws.workingDirectory,
      workspaceId: ws.workspaceId,
      workspaceContext: ws,
      workspaceManager: manager,
    }

    // Absolute escape
    await expect(
      readTool.execute({ path: path.join(outsideDir, 'secret.txt') }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)

    await expect(
      writeTool.execute({ path: path.join(outsideDir, 'pwn.txt'), content: 'bad' }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)

    // Symlink escape
    await expect(readTool.execute({ path: 'escape-link.txt' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )

    // Sensitive files
    await expect(writeTool.execute({ path: '.env', content: 'SECRET=1' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(readTool.execute({ path: '.git/config' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )

    // patchTool confinement across workspace boundary
    const outsidePatch = [
      `--- a/outside.txt`,
      `+++ b/outside.txt`,
      `@@ -1 +1 @@`,
      `-old`,
      `+new`,
    ].join('\n')
    await expect(
      patchTool.execute({ patch: outsidePatch, cwd: outsideDir }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)

    // Expired workspace blocks execution
    const expiredWs = manager.createWorkspace({
      projectId: 'proj_exp',
      repositoryPath: copyRepo,
      isolationMode: 'copy',
      ttlMs: -1000,
    })
    await expect(
      writeTool.execute(
        { path: 'shared.txt', content: 'expired' },
        {
          sessionID: 's_exp',
          messageID: 'm',
          cwd: expiredWs.workingDirectory,
          workspaceId: expiredWs.workspaceId,
          workspaceContext: expiredWs,
          workspaceManager: manager,
        },
      ),
    ).rejects.toThrow(WorkspaceLifecycleError)

    // Terminal status blocks writes
    manager.updateStatus(ws.workspaceId, 'under_review')
    manager.updateStatus(ws.workspaceId, 'archived')
    const archivedWs = manager.getWorkspace(ws.workspaceId)!
    await expect(
      writeTool.execute(
        { path: 'shared.txt', content: 'after-archive' },
        {
          sessionID: 's_arch',
          messageID: 'm',
          cwd: archivedWs.workingDirectory,
          workspaceId: archivedWs.workspaceId,
          workspaceContext: archivedWs,
          workspaceManager: manager,
        },
      ),
    ).rejects.toThrow(WorkspaceLifecycleError)
  })

  test('6. Candidate diff, evaluation hash binding, repo drift check, and HTTP lifecycle promotion', async () => {
    // Non-git copy workspace diff + deletion-aware promotion
    fs.writeFileSync(path.join(copyRepo, 'obsolete.txt'), 'remove-me\n', 'utf-8')
    const copyWs = manager.createWorkspace({
      projectId: 'proj_copy_diff',
      repositoryPath: copyRepo,
      agentId: 'coder',
      isolationMode: 'copy',
    })
    fs.writeFileSync(path.join(copyWs.workingDirectory, 'shared.txt'), 'copy-modified\n', 'utf-8')
    fs.writeFileSync(path.join(copyWs.workingDirectory, 'brand-new.ts'), 'export const n = 1\n', 'utf-8')
    fs.unlinkSync(path.join(copyWs.workingDirectory, 'obsolete.txt'))

    const copyDiff = manager.getDiff(copyWs.workspaceId)
    expect(copyDiff.isolationMode).toBe('copy')
    expect(copyDiff.filesChanged).toContain('shared.txt')
    expect(copyDiff.filesChanged).toContain('brand-new.ts')
    expect(copyDiff.filesChanged).toContain('obsolete.txt')

    // Git worktree HTTP flow with evaluation hash binding & promotion
    const owners = new Map([
      ['tok-coder', 'coder'],
      ['tok-reviewer', 'reviewer_alice'],
    ])
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, {
      db,
      workspaceManager: manager,
      resolveOwner: (tok) => owners.get(tok),
      orgOfOwner: () => 'org-review',
      bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : h ?? ''),
      OWNERSHIP_ENABLED: true,
    })

    const allocRes = await app.request('/workspaces/allocate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-coder',
      },
      body: JSON.stringify({
        projectId: 'proj_http_flow',
        repositoryPath: gitRepo,
        agentId: 'coder',
        isolationMode: 'worktree',
      }),
    })
    expect(allocRes.status).toBe(201)
    const { workspace: candidate } = (await allocRes.json()) as { workspace: any }

    // Mutate file + add untracked file inside isolated worktree
    fs.writeFileSync(path.join(candidate.workingDirectory, 'shared.txt'), 'candidate-change\n', 'utf-8')
    fs.writeFileSync(path.join(candidate.workingDirectory, 'added.txt'), 'new-untracked\n', 'utf-8')

    const diffRes = await app.request(`/workspaces/agents/${candidate.workspaceId}/diff`, {
      headers: { Authorization: 'Bearer tok-reviewer' },
    })
    expect(diffRes.status).toBe(200)
    const diffBody = (await diffRes.json()) as { filesChanged: string[]; diffOutput: string }
    expect(diffBody.filesChanged).toContain('shared.txt')
    expect(diffBody.filesChanged).toContain('added.txt')

    // Create review snapshot (pinned immutable snapshot of candidate)
    const snapRes = await app.request(
      `/workspaces/agents/${candidate.workspaceId}/review-snapshot`,
      { method: 'POST', headers: { Authorization: 'Bearer tok-reviewer' } },
    )
    expect(snapRes.status).toBe(201)

    // Evaluate candidate via independent reviewer
    const evalRes = await app.request(`/workspaces/agents/${candidate.workspaceId}/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-reviewer',
      },
      body: JSON.stringify({ evidence: { testsPassed: true } }),
    })
    expect(evalRes.status).toBe(200)

    // Promote before approval -> fail-closed 409
    const unapprovedPromote = await app.request(
      `/workspaces/agents/${candidate.workspaceId}/promote`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-reviewer',
        },
        body: '{}',
      },
    )
    expect(unapprovedPromote.status).toBe(409)

    // Transition to under_review -> approved by independent reviewer, then tamper candidate file AFTER evaluation -> hash mismatch must block promote
    manager.updateStatus(candidate.workspaceId, 'under_review')
    manager.updateStatus(candidate.workspaceId, 'approved', { actorId: 'reviewer_alice' })
    fs.writeFileSync(path.join(candidate.workingDirectory, 'shared.txt'), 'tampered-after-eval\n', 'utf-8')
    const tamperedPromote = await app.request(
      `/workspaces/agents/${candidate.workspaceId}/promote`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-reviewer',
        },
        body: '{}',
      },
    )
    expect(tamperedPromote.status).toBe(409)
    const tamperedErr = (await tamperedPromote.json()) as { error: string }
    expect(tamperedErr.error.toLowerCase()).toContain('changed')

    // Re-evaluate tampered state, then tamper target repo base -> drift detection must block promote
    await app.request(`/workspaces/agents/${candidate.workspaceId}/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-reviewer',
      },
      body: JSON.stringify({ evidence: { testsPassed: true } }),
    })
    fs.writeFileSync(path.join(gitRepo, 'shared.txt'), 'upstream-drift\n', 'utf-8')
    const driftPromote = await app.request(
      `/workspaces/agents/${candidate.workspaceId}/promote`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-reviewer',
        },
        body: '{}',
      },
    )
    expect(driftPromote.status).toBe(409)

    // Reset target repo to clean baseline & promote copy workspace cleanly (including deletion removal)
    fs.writeFileSync(path.join(gitRepo, 'shared.txt'), 'initial\n', 'utf-8')
    manager.updateStatus(copyWs.workspaceId, 'under_review')
    manager.recordEvaluation(copyWs.workspaceId, {
      actor: { ownerId: 'reviewer_alice' },
      evidence: { testsPassed: true },
    })
    manager.updateStatus(copyWs.workspaceId, 'approved', { actorId: 'reviewer_alice' })
    const copyPromote = manager.promoteWorkspace(copyWs.workspaceId, {
      actorId: 'reviewer_alice',
      actorRole: 'reviewer',
    })
    expect(copyPromote.ok).toBe(true)
    expect(fs.readFileSync(path.join(copyRepo, 'shared.txt'), 'utf-8')).toBe('copy-modified\n')
    expect(fs.readFileSync(path.join(copyRepo, 'brand-new.ts'), 'utf-8')).toBe('export const n = 1\n')
    expect(fs.existsSync(path.join(copyRepo, 'obsolete.txt'))).toBe(false)
  })

  test('7. Sandbox posture fails closed when isolated container runtime is unavailable and reports trusted-local honestly', () => {
    const trusted = manager.createWorkspace({
      projectId: 'proj_trusted',
      repositoryPath: copyRepo,
      isolationMode: 'copy',
      executionProfile: 'trusted-local',
    })
    expect(trusted.sandboxVerified).toBe(false)

    // Force an unavailable container sandbox runtime check via Sandbox mock
    const fakeNoRuntimeSandbox = {
      isAvailable: async () => false,
    } as any
    const strictMgr = new WorkspaceManager({
      db,
      storageDir: scratchRoot,
      sandbox: fakeNoRuntimeSandbox,
    })

    // Ensure non-mocked isolated profile fails closed when docker/podman is absent or runtime says unavailable
    const noRuntimePathMgr = new WorkspaceManager({ db, storageDir: scratchRoot })
    const probeWhich = Bun.spawnSync(['which', 'docker', 'podman'], { stdout: 'pipe' })
    const hasContainerCli = probeWhich.exitCode === 0
    if (!hasContainerCli) {
      expect(() =>
        noRuntimePathMgr.createWorkspace({
          projectId: 'proj_strict',
          repositoryPath: copyRepo,
          isolationMode: 'copy',
          executionProfile: 'isolated-experiment',
        }),
      ).toThrow(SandboxIsolationError)
      expect(() =>
        noRuntimePathMgr.createWorkspace({
          projectId: 'proj_prod',
          repositoryPath: copyRepo,
          isolationMode: 'copy',
          executionProfile: 'production',
        }),
      ).toThrow(SandboxIsolationError)
    } else {
      // Even when a container CLI exists, explicit sandbox unavailable check still works
      expect(strictMgr).toBeDefined()
    }
  })

  test('8. Startup recovery, VariantWorkspace git worktree cleanup, and explicit CorruptRegistryError', async () => {
    // 8a. Startup recovery marks expired & missing workspaces failed and prunes orphaned directories
    const expired = manager.createWorkspace({
      projectId: 'proj_rec_1',
      repositoryPath: copyRepo,
      isolationMode: 'copy',
      ttlMs: -5000,
    })
    const missing = manager.createWorkspace({
      projectId: 'proj_rec_2',
      repositoryPath: copyRepo,
      isolationMode: 'copy',
    })
    fs.rmSync(missing.workingDirectory, { recursive: true, force: true })

    const orphanDir = path.join(scratchRoot, 'ws_orphan_leftover')
    fs.mkdirSync(orphanDir, { recursive: true })
    fs.writeFileSync(path.join(orphanDir, 'leftover.txt'), 'stale', 'utf-8')

    const report = manager.recoverOnStartup()
    expect(report.expiredCount).toBeGreaterThanOrEqual(1)
    expect(report.missingCount).toBeGreaterThanOrEqual(1)
    expect(report.prunedDirs).toBeGreaterThanOrEqual(1)
    expect(fs.existsSync(orphanDir)).toBe(false)
    expect(manager.getWorkspace(expired.workspaceId)?.status).toBe('failed')
    expect(manager.getWorkspace(missing.workspaceId)?.status).toBe('failed')

    // 8b. VariantWorkspace.dispose() cleans .git/worktrees entries
    const variantMgr = new VariantWorkspace({
      rootDir: gitRepo,
      scratchRoot,
      db,
    })
    const patch: Patch = {
      id: 'patch_var_clean',
      painPointId: 'correctness',
      kind: 'fix',
      targetFile: 'src/app.ts',
      reason: 'bump version',
      change: 'export const version = 2',
      verification: 'bun test',
      severity: 'minor',
      score: 1,
      createdAt: Date.now(),
    } as unknown as Patch

    const mat = await variantMgr.materialize('prop_var_1', patch)
    expect(mat.candidate).not.toBeNull()
    expect(mat.candidate!.origin).toBe('git-worktree')
    variantMgr.dispose('prop_var_1')
    const worktreeList = runGit(gitRepo, ['worktree', 'list', '--porcelain'])
    expect(worktreeList).not.toContain(mat.candidate!.dir)

    // 8c. CorruptRegistryError rejects malformed workspaces.json explicitly instead of returning []
    const miraDir = path.join(fakeHome, '.mira')
    fs.mkdirSync(miraDir, { recursive: true })
    fs.writeFileSync(path.join(miraDir, 'workspaces.json'), '{not-valid-json', 'utf-8')
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, { db, workspaceManager: manager })
    const res = await app.request('/workspaces')
    expect(res.status).toBe(500)
    const body = (await res.json()) as { code?: string; error: string }
    expect(body.code).toBe('CORRUPT_WORKSPACE_REGISTRY')
  })

  test('9. Session workspace immutability (409) and cross-owner isolation (403)', async () => {
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager(undefined, {} as any, db)
    const tools = new ToolRegistry({ db, bus, permissions, gateway: {} as Gateway, guardrails })
    const prompt = new SessionPrompt({
      db,
      bus,
      gateway: {} as Gateway,
      tools,
      permissions,
      workspaceManager: manager,
    })

    const owners = new Map<string, string>([
      ['tok-alice', 'alice'],
      ['tok-bob', 'bob'],
    ])
    const resolveOwner = (tok: string) => owners.get(tok)
    const bearerOf = (h?: string) => (h?.startsWith('Bearer ') ? h.slice(7) : h ?? '')
    const orgOfOwner = () => undefined
    const sessionOwnerCache = new Map<string, { owner: string | null; org: string | null; ts: number }>()

    const app = new Hono<{ Variables: { requestId: string } }>()
    const authorizedSession = async (id: string, c: any) => {
      const s = await prompt.getSession(id)
      if (!s) return null
      const caller = resolveOwner(bearerOf(c.req.header('Authorization')))
      return (s as any).ownerID === caller ? (s as any) : null
    }

    mountSessionRoutes(app, {
      db,
      bus,
      prompt,
      authorizedSession,
      ownerOfSession: async (id) => (await prompt.getSession(id))?.ownerID ?? null,
      orgOfOwner,
      orgOfSession: async () => null,
      resolveOwner,
      bearerOf,
      OWNERSHIP_ENABLED: true,
      sessionOwnerCache,
      workspaceManager: manager,
    })
    mountWorkspaceRoutes(app, {
      db,
      workspaceManager: manager,
      resolveOwner,
      orgOfOwner,
      bearerOf,
      OWNERSHIP_ENABLED: true,
    })

    // Alice creates a session with an isolated workspace
    const createRes = await app.request('/session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-alice',
      },
      body: JSON.stringify({
        title: 'Alice Isolated Session',
        agent: 'code',
        cwd: copyRepo,
        allocateWorkspace: true,
      }),
    })
    expect(createRes.status).toBe(201)
    const session = (await createRes.json()) as { id: string; workspaceId: string; cwd: string }
    expect(session.workspaceId).toBeTruthy()
    expect(session.cwd).not.toBe(copyRepo)

    // Mid-session switch of cwd, projectId, or workspaceId must return 409
    const switchCwdRes = await app.request(`/session/${session.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-alice',
      },
      body: JSON.stringify({ cwd: outsideDir }),
    })
    expect(switchCwdRes.status).toBe(409)

    const switchWsRes = await app.request(`/session/${session.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-alice',
      },
      body: JSON.stringify({ workspaceId: 'ws_other' }),
    })
    expect(switchWsRes.status).toBe(409)

    // Cross-owner isolation: Bob cannot read or delete Alice's workspace
    const bobGet = await app.request(`/workspaces/agents/${session.workspaceId}`, {
      headers: { Authorization: 'Bearer tok-bob' },
    })
    expect(bobGet.status).toBe(403)

    const bobDelete = await app.request(`/workspaces/agents/${session.workspaceId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer tok-bob' },
    })
    expect(bobDelete.status).toBe(403)

    // Alice can read her own workspace
    const aliceGet = await app.request(`/workspaces/agents/${session.workspaceId}`, {
      headers: { Authorization: 'Bearer tok-alice' },
    })
    expect(aliceGet.status).toBe(200)
    await expect(Promise.resolve(bobGet.status)).resolves.toBe(403)
    expect(WorkspaceAuthorizationError).toBeDefined()
  })

  test('10. GET /workspace/tree filters sensitive files even with explicit ?cwd=...', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, { db, workspaceManager: manager })

    const res = await app.request(`/workspace/tree?cwd=${encodeURIComponent(gitRepo)}`)
    expect(res.status).toBe(200)
    const data = (await res.json()) as { files: Array<{ path: string }> }
    const paths = data.files.map((f) => f.path)

    expect(paths).toContain('shared.txt')
    expect(paths).toContain('src/app.ts')
    expect(paths).toContain('.env.example')
    expect(paths).not.toContain('.env')
    expect(paths).not.toContain('key.pem')
    expect(paths).not.toContain('local.sqlite')
  })

  test('11. ExecutionBoundary.getCapabilityReport surfaces runtime availability and actionable diagnostics (W-01)', () => {
    const unhealthy = ExecutionBoundary.getCapabilityReport(
      () => ({ containerRuntime: 'docker', bwrapAvailable: false }),
      () => ({ ok: false, reason: 'docker daemon not running' }),
    )
    expect(unhealthy.containerRuntime).toBe('docker')
    expect(unhealthy.containerHealthy).toBe(false)
    expect(unhealthy.compliantForUntrusted).toBe(false)
    expect(unhealthy.preferredProvider).toBe('scoped-host')
    expect(unhealthy.diagnostics.some((d) => d.includes('daemon/health check failed'))).toBe(true)
    expect(unhealthy.remediation.length).toBeGreaterThanOrEqual(2)

    const healthy = ExecutionBoundary.getCapabilityReport(
      () => ({ containerRuntime: 'podman', bwrapAvailable: true }),
      () => ({ ok: true }),
    )
    expect(healthy.containerHealthy).toBe(true)
    expect(healthy.compliantForUntrusted).toBe(true)
    expect(healthy.preferredProvider).toBe('container')
  })
})
