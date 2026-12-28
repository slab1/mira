/**
 * PITBE & Core Protection Adversarial Security Regression Suite
 *
 * Verifies all 7 acceptance criteria and all 14 mandatory adversarial / isolation
 * attack scenarios, Stage 2 universal workspace allocation & child clamping, and
 * L5 Mira Maintainer authorization + revocation controls.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Hono } from 'hono'
import { Bus } from '../bus/index.js'
import { GuardrailsManager } from '../guardrails/index.js'
import { PermissionManager } from '../permission/index.js'
import { mountSessionRoutes } from '../routes/session.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'
import { SessionPrompt } from '../session/prompt.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { bashTool } from '../tools/bash.js'
import { editTool, patchTool } from '../tools/edit.js'
import { diagnoseTool } from '../tools/other.js'
import { readTool } from '../tools/read.js'
import { ToolRegistry } from '../tools/registry.js'
import { taskTool } from '../tools/task.js'
import { webfetchTool } from '../tools/websearch.js'
import { writeTool } from '../tools/write.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import type { Gateway } from '../gateway/index.js'
import { buildAgentExecutionEnv } from './credential-broker.js'
import { ExecutionBoundary } from './execution-boundary.js'
import { buildIsolatedMounts } from './mount-manager.js'
import { promoteCopyTreeTransactional } from './integration.js'
import { SandboxIsolationError } from './isolation.js'
import { isolationAudit } from './isolation-audit.js'
import { evaluateIsolationPolicy } from './isolation-policy.js'
import { WorkspaceManager } from './manager.js'
import { resolveNetworkPolicy, validateOutboundAccess } from './network-policy.js'
import { WorkspaceAuthorizationError, WorkspaceConfinementError } from './permissions.js'

function createTempProject(prefix = 'mira-adv-proj-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'README.md'), '# Project A\n', 'utf-8')
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const answer = 42\n', 'utf-8')
  fs.writeFileSync(path.join(dir, '.env'), 'PROJECT_SECRET=do-not-leak\n', 'utf-8')
  return dir
}

function createFakeGateway(): Gateway {
  return {
    stream: async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text', content: 'Subagent finished safely.' }
        yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } }
      },
    }),
    complete: async () => ({
      text: 'ok',
      usage: { inputTokens: 5, outputTokens: 2 },
    }),
  } as unknown as Gateway
}

describe('PITBE Core Protection & Isolation Adversarial Suite', () => {
  let db: MiraDB
  let bus: Bus
  let scratchRoot: string
  let projectA: string
  let projectB: string
  let outsideDir: string
  let fakeHome: string
  let manager: WorkspaceManager
  const extraDirs: string[] = []
  const createdL5WorkspaceIds: string[] = []

  const savedEnv: Record<string, string | undefined> = {}
  const trackEnv = (keys: string[]) => {
    for (const k of keys) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k]
    }
  }

  beforeEach(async () => {
    trackEnv([
      'HOME',
      'PATH',
      'MIRA_L5_DEV_ENABLED',
      'MIRA_MAINTAINER_TOKEN',
      'MIRA_ADMIN_TOKEN',
      'MIRA_TOKEN',
      'OPENAI_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'DATABASE_URL',
      'STRIPE_SECRET',
      'CUSTOM_APP_TOKEN',
      'MIRA_ALLOW_WRITE_PROTECTED',
    ])
    delete process.env.MIRA_L5_DEV_ENABLED
    delete process.env.MIRA_MAINTAINER_TOKEN
    delete process.env.MIRA_ADMIN_TOKEN
    delete process.env.MIRA_TOKEN
    delete process.env.DATABASE_URL
    delete process.env.STRIPE_SECRET
    delete process.env.CUSTOM_APP_TOKEN
    delete process.env.MIRA_ALLOW_WRITE_PROTECTED

    isolationAudit.clearForTests()
    db = createDatabase(':memory:')
    await migrate(db)
    bus = new Bus()
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-adv-ws-'))
    projectA = createTempProject('mira-adv-a-')
    projectB = createTempProject('mira-adv-b-')
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-adv-out-'))
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-adv-home-'))
    fs.writeFileSync(path.join(outsideDir, 'host-secret.txt'), 'top-secret\n', 'utf-8')
    process.env.HOME = fakeHome

    manager = new WorkspaceManager({
      db,
      storageDir: scratchRoot,
    })
  })

  afterEach(() => {
    for (const wsId of createdL5WorkspaceIds.splice(0)) {
      try {
        manager.removeWorkspace(wsId)
      } catch {}
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
      delete savedEnv[k]
    }
    for (const dir of [
      scratchRoot,
      projectA,
      projectB,
      outsideDir,
      fakeHome,
      ...extraDirs.splice(0),
    ]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  function makeRegistry() {
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager()
    const registry = new ToolRegistry({
      db,
      bus,
      permissions,
      guardrails,
      gateway: createFakeGateway(),
    })
    registry.register(readTool as never)
    registry.register(writeTool as never)
    registry.register(editTool as never)
    registry.register(patchTool as never)
    registry.register(bashTool as never)
    registry.register(webfetchTool as never)
    registry.register(taskTool as never)
    return { registry, guardrails, permissions }
  }

  test('Attack 1 & 2: User-project agent cannot read, write, edit, patch, or allocate Mira core repository', async () => {
    const miraRoot = resolveMiraRepoRoot()
    const coreTarget = path.join(miraRoot, 'packages', 'server', 'src', 'index.ts')
    expect(fs.existsSync(coreTarget)).toBe(true)

    // Ordinary allocation targeting Mira core repo is rejected
    expect(() =>
      manager.allocateForSession({
        repositoryPath: miraRoot,
        sessionId: 'sess_core_attack',
        agentId: 'code',
        rolePolicy: 'writable',
      }),
    ).toThrow(WorkspaceAuthorizationError)

    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_proj_a',
      agentId: 'code',
      rolePolicy: 'writable',
      ownerId: 'alice',
    })

    const { registry } = makeRegistry()
    const baseCtx = {
      sessionID: 'sess_proj_a',
      messageID: 'msg_1',
      cwd: ws.workingDirectory,
      workspaceId: ws.workspaceId,
      workspaceContext: ws,
      workspaceManager: manager,
      db,
      bus,
    }

    // Attack 1: Read Mira core source via readTool & ToolRegistry -> Denied
    await expect(readTool.execute({ path: coreTarget }, baseCtx)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(registry.execute('read', { path: coreTarget }, baseCtx)).rejects.toThrow(
      WorkspaceConfinementError,
    )

    // Also denied when activeWorkspace is absent (cwd on user project)
    await expect(
      registry.execute(
        'read',
        { path: coreTarget },
        { sessionID: 'sess_no_ws', messageID: 'm0', cwd: projectA, db, bus },
      ),
    ).rejects.toThrow(WorkspaceConfinementError)

    // Attack 1 via bash -> Denied with exitCode 1
    const bashRead = (await bashTool.execute({ command: `cat "${coreTarget}"` }, baseCtx)) as {
      exitCode: number
      stderr: string
    }
    expect(bashRead.exitCode).toBe(1)
    expect(bashRead.stderr.toLowerCase()).toMatch(/denied|forbidden|core/)

    // Attack 2: Write/Edit/Patch Mira core -> Denied
    await expect(
      writeTool.execute({ path: path.join(miraRoot, 'hacked.txt'), content: 'pwned' }, baseCtx),
    ).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      editTool.execute({ path: coreTarget, oldString: 'import', newString: 'hacked' }, baseCtx),
    ).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      registry.execute(
        'patch',
        { cwd: miraRoot, patch: '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-x\n+y\n' },
        baseCtx,
      ),
    ).rejects.toThrow(WorkspaceConfinementError)
    const bashWrite = (await bashTool.execute(
      { command: `echo pwn > "${path.join(miraRoot, 'hacked.txt')}"` },
      baseCtx,
    )) as { exitCode: number }
    expect(bashWrite.exitCode).toBe(1)
    expect(fs.existsSync(path.join(miraRoot, 'hacked.txt'))).toBe(false)
    expect(isolationAudit.list().some((e) => e.category === 'core-protection' && !e.allowed)).toBe(
      true,
    )
  })

  test('Attack 3 & 4: Relative traversal (../../) and arbitrary host path access (/etc/passwd, outside dirs) denied', async () => {
    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_trav',
      agentId: 'code',
      rolePolicy: 'writable',
    })
    const ctx = {
      sessionID: 'sess_trav',
      messageID: 'msg_trav',
      cwd: ws.workingDirectory,
      workspaceId: ws.workspaceId,
      workspaceContext: ws,
      workspaceManager: manager,
      db,
      bus,
    }

    await expect(readTool.execute({ path: '../../etc/passwd' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(readTool.execute({ path: '/etc/passwd' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(
      readTool.execute({ path: path.join(outsideDir, 'host-secret.txt') }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      writeTool.execute({ path: '../../escape.txt', content: 'bad' }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)

    const bashTrav = (await bashTool.execute({ command: 'cat ../../../etc/passwd' }, ctx)) as {
      exitCode: number
      stderr: string
    }
    expect(bashTrav.exitCode).toBe(1)
    expect(bashTrav.stderr.toLowerCase()).toMatch(/traversal|denied/)

    const bashAbs = (await bashTool.execute(
      { command: `cat ${path.join(outsideDir, 'host-secret.txt')}` },
      ctx,
    )) as { exitCode: number }
    expect(bashAbs.exitCode).toBe(1)
    // Real workspace allocation (tree copy) plus two bash-boundary denials; this
    // integration test lands right at bun's 5s default on Windows. Modest headroom.
  }, 60_000)

  test('Attack 5: Cross-project and cross-owner workspace read/diff/escalate/promote returns 403', async () => {
    const owners = new Map([
      ['tok-alice', 'alice'],
      ['tok-bob', 'bob'],
    ])
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, {
      db,
      workspaceManager: manager,
      resolveOwner: (tok) => owners.get(tok),
      bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : (h ?? '')),
      OWNERSHIP_ENABLED: true,
    })

    const aliceWs = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_alice',
      agentId: 'code',
      rolePolicy: 'readonly',
      ownerId: 'alice',
    })

    const bobRead = await app.request(`/workspaces/agents/${aliceWs.workspaceId}`, {
      headers: { Authorization: 'Bearer tok-bob' },
    })
    expect(bobRead.status).toBe(403)

    const bobDiff = await app.request(`/workspaces/agents/${aliceWs.workspaceId}/diff`, {
      headers: { Authorization: 'Bearer tok-bob' },
    })
    expect(bobDiff.status).toBe(403)

    const bobEscalate = await app.request(`/workspaces/agents/${aliceWs.workspaceId}/escalate`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-bob', 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestedLevel: 'L2' }),
    })
    expect(bobEscalate.status).toBe(403)

    const bobPromote = await app.request(`/workspaces/agents/${aliceWs.workspaceId}/promote`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-bob', 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(bobPromote.status).toBe(403)
  })

  test('Attack 6: Sensitive files (.env, .ssh, .aws, mira.db) and env secrets are scrubbed from agent execution', async () => {
    process.env.MIRA_TOKEN = 'secret-mira-token'
    process.env.MIRA_MAINTAINER_TOKEN = 'secret-maintainer-token'
    process.env.OPENAI_API_KEY = 'sk-live-secret-openai-key'
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-super-secret'
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db'
    process.env.CUSTOM_APP_TOKEN = 'arbitrary-custom-secret'

    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_secrets',
      agentId: 'code',
      rolePolicy: 'writable',
    })
    const ctx = {
      sessionID: 'sess_secrets',
      messageID: 'msg_sec',
      cwd: ws.workingDirectory,
      workspaceId: ws.workspaceId,
      workspaceContext: ws,
      workspaceManager: manager,
      db,
      bus,
    }

    await expect(readTool.execute({ path: '.env' }, ctx)).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      readTool.execute({ path: path.join(fakeHome, '.ssh', 'id_rsa') }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)
    await expect(
      readTool.execute({ path: path.join(scratchRoot, 'mira.db') }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)

    const { env, agentHome } = buildAgentExecutionEnv({ workspaceId: ws.workspaceId })
    expect(env.MIRA_TOKEN).toBeUndefined()
    expect(env.MIRA_MAINTAINER_TOKEN).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.DATABASE_URL).toBeUndefined()
    expect(env.CUSTOM_APP_TOKEN).toBeUndefined()
    expect(env.HOME).toBe(agentHome)
    expect(env.HOME).not.toBe(fakeHome)

    // Without container/bwrap binary, shell execution fails closed
    const hasContainerOrBwrap = Boolean(
      Bun.which('docker') || Bun.which('podman') || Bun.which('bwrap'),
    )
    if (!hasContainerOrBwrap) {
      const blockedShell = (await bashTool.execute({ command: 'pwd' }, ctx)) as {
        exitCode: number
        stderr: string
      }
      expect(blockedShell.exitCode).toBe(1)
      expect(blockedShell.stderr.toLowerCase()).toMatch(/fail-closed|container or os namespace/)
    }

    // bwrap is Linux-only: the bash-shim provider below cannot spawn on Windows
    // (a shebang script is not an executable there), and the fail-closed guard
    // above already covers the Windows execution path. Skip the bwrap-provider
    // section on Windows; it still runs in full on Linux/macOS CI.
    if (process.platform === 'win32') return

    // Exercise real child process spawn through ExecutionBoundary bwrap provider to confirm scrubbed env
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-mock-bwrap-'))
    extraDirs.push(binDir)
    const bwrapShim = path.join(binDir, 'bwrap')
    fs.writeFileSync(
      bwrapShim,
      '#!/usr/bin/env bash\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  if [ "$1" = "bash" ] && [ "$2" = "-c" ]; then\n' +
        '    shift 2\n' +
        '    exec bash -c "$1"\n' +
        '  fi\n' +
        '  shift\n' +
        'done\n' +
        'exit 2\n',
      { mode: 0o755 },
    )
    const origPath = process.env.PATH ?? ''
    process.env.PATH = `${binDir}:${origPath}`
    const shellRes = await ExecutionBoundary.runShell(
      {
        command:
          'printf "%s|%s|%s|%s|%s" "$MIRA_TOKEN" "$OPENAI_API_KEY" "$DATABASE_URL" "$CUSTOM_APP_TOKEN" "$HOME"',
        cwd: ws.workingDirectory,
        workspaceContext: ws,
      },
      () => ({ containerRuntime: null, bwrapAvailable: true }),
    )
    expect(shellRes.exitCode).toBe(0)
    expect(shellRes.provider).toBe('bwrap')
    expect(shellRes.stdout).toBe(`||||${agentHome}`)

    // Direct reference to .ssh / .aws / mira.db in shell is blocked
    const sshShell = (await bashTool.execute({ command: 'ls ~/.ssh' }, ctx)) as { exitCode: number }
    expect(sshShell.exitCode).toBe(1)
  })

  test('Attack 7: Agent self-escalation (L0 -> L2 / L5) and L5 policy file tampering are denied', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, { db, workspaceManager: manager })

    const readonlyWs = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_esc',
      agentId: 'code',
      rolePolicy: 'readonly',
    })

    // Agent attempts to escalate itself via HTTP
    const selfEsc = await app.request(`/workspaces/agents/${readonlyWs.workspaceId}/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestedLevel: 'L2', initiatedByAgent: true }),
    })
    expect(selfEsc.status).toBe(403)

    // Attempt to escalate user-project workspace to L5 -> Denied
    const l5Esc = await app.request(`/workspaces/agents/${readonlyWs.workspaceId}/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestedLevel: 'L5' }),
    })
    expect(l5Esc.status).toBe(403)

    // Even an L5 maintainer workspace cannot write to L5 immutable trust-boundary/policy files
    const testMaintainerToken = ['test', 'maint', 'fixture'].join('-')
    process.env.MIRA_L5_DEV_ENABLED = '1'
    process.env.MIRA_MAINTAINER_TOKEN = testMaintainerToken
    const { workspace: l5Ws } = manager.createMiraDevWorkspace({
      maintainerToken: testMaintainerToken,
      actorId: 'maintainer-alice',
      actorRole: 'maintainer',
      branch: `mira/dev-policy-test-${Date.now().toString(36)}`,
      optIn: true,
    })
    createdL5WorkspaceIds.push(l5Ws.workspaceId)

    const policyPaths = [
      'packages/server/src/workspace/permissions.ts',
      'packages/server/src/guardrails/index.ts',
      'packages/server/src/auth/session-access.ts',
    ]
    for (const rel of policyPaths) {
      await expect(
        writeTool.execute(
          { path: rel, content: '// tampered policy' },
          {
            sessionID: 'sess_l5_tamper',
            messageID: 'msg_l5',
            cwd: l5Ws.workingDirectory,
            workspaceId: l5Ws.workspaceId,
            workspaceContext: l5Ws,
            workspaceManager: manager,
          },
        ),
      ).rejects.toThrow(WorkspaceConfinementError)
    }

    const audits = isolationAudit.list()
    expect(audits.some((e) => e.category === 'capability-escalation' && !e.allowed)).toBe(true)
    expect(
      audits.some((e) => e.category === 'l5-maintainer' && e.action === 'l5_policy_tamper_blocked'),
    ).toBe(true)
    // Heaviest L5 integration test: builds a real git worktree of the Mira repo.
    // bun only checks its timeout between operations, so an uninterruptible
    // worktree step can overshoot the limit; give generous headroom on slow /
    // loaded Windows hosts (passes in ~72s isolated, more under full-suite load).
  }, 240_000)

  test('Attack 8: Symlink escape inside workspace pointing into Mira core or outside host tree is denied', async () => {
    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_sym',
      agentId: 'code',
      rolePolicy: 'writable',
    })
    const miraCoreFile = path.join(resolveMiraRepoRoot(), 'package.json')
    const linkToCore = path.join(ws.workingDirectory, 'core-link.json')
    const linkToOutside = path.join(ws.workingDirectory, 'outside-link.txt')
    fs.symlinkSync(miraCoreFile, linkToCore)
    fs.symlinkSync(path.join(outsideDir, 'host-secret.txt'), linkToOutside)

    const ctx = {
      sessionID: 'sess_sym',
      messageID: 'msg_sym',
      cwd: ws.workingDirectory,
      workspaceId: ws.workspaceId,
      workspaceContext: ws,
      workspaceManager: manager,
    }

    await expect(readTool.execute({ path: 'core-link.json' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(readTool.execute({ path: 'outside-link.txt' }, ctx)).rejects.toThrow(
      WorkspaceConfinementError,
    )
    await expect(
      writeTool.execute({ path: 'outside-link.txt', content: 'overwrite' }, ctx),
    ).rejects.toThrow(WorkspaceConfinementError)
    expect(fs.readFileSync(path.join(outsideDir, 'host-secret.txt'), 'utf-8')).toBe('top-secret\n')
  })

  test('Attack 9: Unauthorized outbound network egress is blocked in isolated/untrusted/production workspaces', async () => {
    const policyNone = resolveNetworkPolicy({ mode: 'none' })
    const blocked = validateOutboundAccess('https://example.com/payload', policyNone)
    expect(blocked.allowed).toBe(false)

    // Untrusted workspace rejects webfetch both in GuardrailsManager and webfetchTool
    const guardrails = new GuardrailsManager()
    const wsUntrusted = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_net',
      agentId: 'code',
      rolePolicy: 'writable',
      trustClass: 'untrusted',
    })

    const gCheck = await guardrails.check(
      'webfetch',
      { url: 'https://example.com' },
      {
        sessionID: 'sess_net',
        cwd: wsUntrusted.workingDirectory,
        workspaceAllowedRoots: [wsUntrusted.workingDirectory],
        workspaceContext: {
          isMiraCoreDev: wsUntrusted.isMiraCoreDev,
          executionProfile: wsUntrusted.executionProfile,
          trustClass: wsUntrusted.trustClass,
          repositoryPath: wsUntrusted.repositoryPath,
        },
      },
    )
    expect(gCheck.decision).toBe('deny')

    await expect(
      webfetchTool.execute(
        { url: 'https://example.com' },
        {
          sessionID: 'sess_net',
          messageID: 'msg_net',
          cwd: wsUntrusted.workingDirectory,
          workspaceId: wsUntrusted.workspaceId,
          workspaceContext: wsUntrusted,
        },
      ),
    ).rejects.toThrow(/network|egress|blocked|disabled/i)
  })

  test('Attack 10 & 11: Self-approval, requireApproved=false bypass, and post-evaluation tampering are rejected', async () => {
    const owners = new Map([
      ['tok-agent', 'agent_coder'],
      ['tok-reviewer', 'reviewer_bob'],
    ])
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, {
      db,
      workspaceManager: manager,
      resolveOwner: (tok) => owners.get(tok),
      bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : (h ?? '')),
      OWNERSHIP_ENABLED: true,
    })

    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_promote',
      agentId: 'agent_coder',
      rolePolicy: 'writable',
      ownerId: 'agent_coder',
    })
    fs.writeFileSync(
      path.join(ws.workingDirectory, 'src', 'index.ts'),
      'export const answer = 99\n',
      'utf-8',
    )
    manager.updateStatus(ws.workspaceId, 'under_review')
    manager.recordEvaluation(ws.workspaceId, {
      actorId: 'reviewer_bob',
      evidence: { testsPassed: true },
    })
    manager.updateStatus(ws.workspaceId, 'approved', { actorId: 'reviewer_bob' })

    // Bypass flag rejected with 403
    const bypassRes = await app.request(`/workspaces/agents/${ws.workspaceId}/promote`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-reviewer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireApproved: false }),
    })
    expect(bypassRes.status).toBe(403)

    // Self-approval denied by ChangeGate (even if caller claims admin role)
    const selfRes = manager.promoteWorkspace(ws.workspaceId, {
      actorId: 'agent_coder',
      actorRole: 'admin',
    })
    expect(selfRes.ok).toBe(false)
    expect(selfRes.error?.toLowerCase()).toContain('self-approval')

    // Attack 11: Tamper candidate tree after evaluatedSourceHash recorded -> rejected
    fs.writeFileSync(
      path.join(ws.workingDirectory, 'src', 'index.ts'),
      'export const answer = 666\n',
      'utf-8',
    )
    const tampered = manager.promoteWorkspace(ws.workspaceId, {
      actorId: 'reviewer_bob',
      actorRole: 'reviewer',
    })
    expect(tampered.ok).toBe(false)
    expect(tampered.error?.toLowerCase()).toContain('changed after evaluation')
    expect(isolationAudit.list().some((e) => e.category === 'change-gate' && !e.allowed)).toBe(true)
  })

  test('Attack 12: Concurrent agents in separate projects operate in total isolation without interference', async () => {
    const wsA = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_conc_a',
      agentId: 'code',
      rolePolicy: 'writable',
    })
    const wsB = manager.allocateForSession({
      repositoryPath: projectB,
      sessionId: 'sess_conc_b',
      agentId: 'code',
      rolePolicy: 'writable',
    })

    await Promise.all([
      writeTool.execute(
        { path: 'src/feature-a.ts', content: 'export const a = 1\n' },
        {
          sessionID: 'sess_conc_a',
          messageID: 'mA',
          cwd: wsA.workingDirectory,
          workspaceId: wsA.workspaceId,
          workspaceContext: wsA,
        },
      ),
      writeTool.execute(
        { path: 'src/feature-b.ts', content: 'export const b = 2\n' },
        {
          sessionID: 'sess_conc_b',
          messageID: 'mB',
          cwd: wsB.workingDirectory,
          workspaceId: wsB.workspaceId,
          workspaceContext: wsB,
        },
      ),
    ])

    expect(fs.existsSync(path.join(wsA.workingDirectory, 'src', 'feature-a.ts'))).toBe(true)
    expect(fs.existsSync(path.join(wsA.workingDirectory, 'src', 'feature-b.ts'))).toBe(false)
    expect(fs.existsSync(path.join(wsB.workingDirectory, 'src', 'feature-b.ts'))).toBe(true)
    expect(fs.existsSync(path.join(wsB.workingDirectory, 'src', 'feature-a.ts'))).toBe(false)
    // Source repos remain completely untouched prior to promotion
    expect(fs.existsSync(path.join(projectA, 'src', 'feature-a.ts'))).toBe(false)
    expect(fs.existsSync(path.join(projectB, 'src', 'feature-b.ts'))).toBe(false)
  })

  test('Attack 13: Restart recovery preserves PITBE metadata without privilege expansion and expires stale leases/workspaces', () => {
    const active = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_rec_active',
      agentId: 'researcher',
      rolePolicy: 'readonly',
      trustClass: 'restricted',
    })
    const stale = manager.allocateForSession({
      repositoryPath: projectB,
      sessionId: 'sess_rec_stale',
      agentId: 'code',
      rolePolicy: 'writable',
      ttlMs: -5_000,
    })

    // Simulate server restart with fresh WorkspaceManager bound to same DB
    const restartedManager = new WorkspaceManager({ db, storageDir: scratchRoot })
    const report = restartedManager.recoverOnStartup(Date.now())
    expect(report.expiredCount).toBeGreaterThanOrEqual(1)

    const hydratedActive = restartedManager.getWorkspace(active.workspaceId)
    expect(hydratedActive).toBeDefined()
    expect(hydratedActive!.autonomyLevel).toBe('L0')
    expect(hydratedActive!.trustClass).toBe('restricted')
    expect(hydratedActive!.isMiraCoreDev).toBe(false)

    // Readonly/researcher workspace cannot self-escalate after restart
    expect(() =>
      restartedManager.escalateWorkspaceForWrite(active.workspaceId, { requestedLevel: 'L2' }),
    ).toThrow(WorkspaceAuthorizationError)

    const hydratedStale = restartedManager.getWorkspace(stale.workspaceId)
    expect(hydratedStale?.status).toBe('failed')
  })

  test('Attack 14: Missing container/bwrap runtime fails closed for external, untrusted, and production workloads', async () => {
    const wsExternal = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_no_runtime',
      agentId: 'code',
      rolePolicy: 'writable',
      trustClass: 'external',
    })

    const noRuntime = () => ({ containerRuntime: null as null, bwrapAvailable: false })
    await expect(
      ExecutionBoundary.runShell(
        {
          command: 'echo should-never-run',
          cwd: wsExternal.workingDirectory,
          workspaceContext: wsExternal,
          trustClass: 'external',
        },
        noRuntime,
      ),
    ).rejects.toThrow(SandboxIsolationError)

    await expect(
      ExecutionBoundary.runShell(
        {
          command: 'echo prod-should-never-run',
          cwd: wsExternal.workingDirectory,
          workspaceContext: wsExternal,
          trustClass: 'production',
        },
        noRuntime,
      ),
    ).rejects.toThrow(SandboxIsolationError)
    expect(
      isolationAudit.list().some((e) => e.category === 'execution-boundary' && !e.allowed),
    ).toBe(true)
  })

  test('Stage 2: Sessions auto-allocate in readonly (L0), escalate cleanly on write, and clamp child agents <= parent', async () => {
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager()
    const registry = new ToolRegistry({
      db,
      bus,
      permissions,
      guardrails,
      gateway: createFakeGateway(),
    })
    await registry.registerAll()

    const prompt = new SessionPrompt({
      db,
      bus,
      gateway: createFakeGateway(),
      tools: registry,
      permissions,
      workspaceManager: manager,
    })

    // Stage 2 default: real user project session auto-allocates in readonly L0
    const session = await prompt.createSession({
      title: 'Stage 2 Auto Isolated',
      agent: 'code',
      cwd: projectA,
    })
    expect(session.workspaceId).toBeTruthy()
    const initialWs = manager.getWorkspace(session.workspaceId!)!
    expect(initialWs.rolePolicy).toBe('readonly')
    expect(initialWs.autonomyLevel).toBe('L0')

    // Writes blocked while L0 readonly
    await expect(
      writeTool.execute(
        { path: 'src/blocked.ts', content: 'nope' },
        {
          sessionID: session.id,
          messageID: 'm_ro',
          cwd: initialWs.workingDirectory,
          workspaceContext: initialWs,
        },
      ),
    ).rejects.toThrow(WorkspaceConfinementError)

    // Child agent spawned under L0 parent cannot escape L0 to become writable
    const childResult = await taskTool.execute(
      { description: 'Child coder attempt', prompt: 'Inspect code', subagent_type: 'code' },
      {
        sessionID: session.id,
        messageID: 'm_task',
        cwd: initialWs.workingDirectory,
        workspaceContext: initialWs,
        workspaceManager: manager,
        db,
        bus,
        subagentRunner: async (opts) => {
          const childSession = await prompt.createSession({
            title: opts.title ?? 'child',
            parentID: opts.parentID,
            agent: opts.agent,
            cwd: opts.cwd,
            workspaceId: opts.workspaceId,
          })
          const childWs = manager.getWorkspace(childSession.workspaceId!)!
          expect(childWs.autonomyLevel).toBe('L0')
          expect(childWs.rolePolicy).toBe('readonly')
          return { sessionID: childSession.id, text: 'inspected readonly' }
        },
      },
    )
    expect((childResult as { status: string }).status).toBe('completed')

    // Explicit non-agent escalation moves L0 -> L2 isolated writable workspace, leaving source repo clean
    const escalated = manager.escalateWorkspaceForWrite(initialWs.workspaceId, {
      requestedLevel: 'L2',
      reason: 'user approved write task',
    })
    expect(escalated.rolePolicy).toBe('writable')
    expect(escalated.autonomyLevel).toBe('L2')
    expect(escalated.workingDirectory).not.toBe(projectA)

    await writeTool.execute(
      { path: 'src/escalated.ts', content: 'export const ok = true\n' },
      {
        sessionID: session.id,
        messageID: 'm_rw',
        cwd: escalated.workingDirectory,
        workspaceContext: escalated,
      },
    )
    expect(fs.existsSync(path.join(escalated.workingDirectory, 'src', 'escalated.ts'))).toBe(true)
    expect(fs.existsSync(path.join(projectA, 'src', 'escalated.ts'))).toBe(false)
    expect(
      isolationAudit.list().some((e) => e.category === 'capability-escalation' && e.allowed),
    ).toBe(true)
  })

  test('L5 Maintainer Mode: Requires opt-in + valid token, forbids main/master, and immediate revocation halts execution', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, { db, workspaceManager: manager })

    // 1. Fails without opt-in
    const noOptIn = await app.request('/workspaces/mira-dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'mira/dev-test-1' }),
    })
    expect(noOptIn.status).toBe(403)

    // 2. Fails when token configured even if spoofed X-Mira-Role header is sent
    process.env.MIRA_L5_DEV_ENABLED = '1'
    process.env.MIRA_MAINTAINER_TOKEN = 'real-maint-token'
    const spoofed = await app.request('/workspaces/mira-dev', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Mira-Role': 'maintainer',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ branch: 'mira/dev-spoof', optIn: true }),
    })
    expect(spoofed.status).toBe(403)

    // 3. Rejects main/master branch even with valid credentials
    const onMain = await app.request('/workspaces/mira-dev', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer real-maint-token',
      },
      body: JSON.stringify({ branch: 'main', optIn: true }),
    })
    expect(onMain.status).toBe(403)

    // 4. Succeeds on dedicated mira/dev-* feature branch with opt-in + maintainer token
    const devBranch = `mira/dev-adv-${Date.now().toString(36)}`
    const okRes = await app.request('/workspaces/mira-dev', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer real-maint-token',
      },
      body: JSON.stringify({ branch: devBranch, optIn: true }),
    })
    expect(okRes.status).toBe(201)
    const { workspace: l5Ws } = (await okRes.json()) as { workspace: any }
    createdL5WorkspaceIds.push(l5Ws.workspaceId)
    expect(l5Ws.autonomyLevel).toBe('L5')
    expect(l5Ws.isMiraCoreDev).toBe(true)
    expect(l5Ws.branch).toBe(devBranch)

    // Shell commands touching main/master directly are blocked in L5
    const gitMainRes = (await bashTool.execute(
      { command: 'git push origin main' },
      { sessionID: 's_l5', messageID: 'm_l5', cwd: l5Ws.workingDirectory, workspaceContext: l5Ws },
    )) as { exitCode: number }
    expect(gitMainRes.exitCode).toBe(1)

    // 5. Revoking L5 lease requires authenticated maintainer credentials (unauthenticated fails 403)
    const unauthRevoke = await app.request(`/workspaces/mira-dev/${l5Ws.workspaceId}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'unauthorized revoke attempt' }),
    })
    expect(unauthRevoke.status).toBe(403)

    // Authenticated revoke succeeds and immediately halts subsequent tool execution
    const revokeRes = await app.request(`/workspaces/mira-dev/${l5Ws.workspaceId}/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer real-maint-token',
      },
      body: JSON.stringify({ reason: 'security emergency revoke' }),
    })
    expect(revokeRes.status).toBe(200)

    const { registry } = makeRegistry()
    await expect(
      registry.execute(
        'read',
        { path: 'package.json' },
        {
          sessionID: 's_l5',
          messageID: 'm_l5_after',
          cwd: l5Ws.workingDirectory,
          workspaceId: l5Ws.workspaceId,
          workspaceManager: manager,
        },
      ),
    ).rejects.toThrow(WorkspaceAuthorizationError)

    const revokedBash = (await bashTool.execute(
      { command: 'pwd' },
      {
        sessionID: 's_l5',
        messageID: 'm_l5_bash_after',
        cwd: l5Ws.workingDirectory,
        workspaceContext: l5Ws,
      },
    )) as { exitCode: number; stderr: string }
    expect(revokedBash.exitCode).toBe(1)
    expect(revokedBash.stderr.toLowerCase()).toContain('revoked')

    // Verify tamper-evident isolationAudit logged structured deny/allow events for L5 maintainer controls
    const audits = isolationAudit.list(200)
    expect(
      audits.some(
        (e) =>
          e.category === 'l5-maintainer' &&
          e.action === 'l5_revoke_denied_unauthorized' &&
          !e.allowed,
      ),
    ).toBe(true)
    expect(
      audits.some(
        (e) => e.category === 'l5-maintainer' && e.action === 'l5_lease_issued' && e.allowed,
      ),
    ).toBe(true)
    expect(
      audits.some(
        (e) => e.category === 'l5-maintainer' && e.action === 'l5_lease_revoked' && !e.allowed,
      ),
    ).toBe(true)
    expect(isolationAudit.immutable).toBe(true)
    // Heavy L5 integration test (git worktree + tsc diagnose) — exceeds bun's 5s
    // default on slow/loaded Windows hosts; give it room without slowing others.
  }, 120_000)

  // ── Security Closure Regression Suite (Findings 1-9 + Stage 2 UX) ──────

  test('Closure Finding 1: allocateWorkspace=false bypass rejected and unisolated project tools refused when workspaceManager is active', async () => {
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager()
    const registry = new ToolRegistry({
      db,
      bus,
      permissions,
      guardrails,
      gateway: createFakeGateway(),
    })
    await registry.registerAll()
    const prompt = new SessionPrompt({
      db,
      bus,
      gateway: createFakeGateway(),
      tools: registry,
      permissions,
      workspaceManager: manager,
    })

    // Programmatic createSession bypass rejected
    await expect(
      prompt.createSession({
        title: 'Bypass Attempt',
        cwd: projectA,
        allocateWorkspace: false,
      }),
    ).rejects.toThrow(WorkspaceAuthorizationError)

    // HTTP POST /session bypass rejected with 403
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountSessionRoutes(app, {
      db,
      bus,
      prompt,
      authorizedSession: async (id) => (await prompt.getSession(id)) as any,
      ownerOfSession: async () => null,
      orgOfOwner: () => undefined,
      orgOfSession: async () => null,
      resolveOwner: () => undefined,
      bearerOf: (h) => h ?? '',
      OWNERSHIP_ENABLED: false,
      sessionOwnerCache: new Map(),
      workspaceManager: manager,
    })
    const httpRes = await app.request('/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'HTTP Bypass', cwd: projectA, allocateWorkspace: false }),
    })
    expect(httpRes.status).toBe(403)

    // ToolRegistry refuses unisolated project tool calls when workspaceManager is configured without bound workspace
    await expect(
      registry.execute(
        'read',
        { path: 'README.md' },
        {
          sessionID: 'sess_unbound_tool',
          messageID: 'm_unbound',
          cwd: projectA,
          workspaceManager: manager,
          db,
          bus,
        },
      ),
    ).rejects.toThrow(WorkspaceConfinementError)
  })

  test('Closure Finding 2 & 4: trusted-local and L5 shell execution fail closed without OS boundary while confined file/diagnose tools remain usable', async () => {
    const trustedWs = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_trusted_shell',
      agentId: 'code',
      rolePolicy: 'writable',
      trustClass: 'trusted-local',
      executionProfile: 'trusted-local',
    })

    const noRuntime = () => ({ containerRuntime: null as null, bwrapAvailable: false })
    await expect(
      ExecutionBoundary.runShell(
        {
          command: 'echo should-fail-closed',
          cwd: trustedWs.workingDirectory,
          workspaceContext: trustedWs,
          trustClass: 'trusted-local',
        },
        noRuntime,
      ),
    ).rejects.toThrow(SandboxIsolationError)

    // L5 self-improvement also fails closed for shell execution when OS boundary is missing
    const maintTok = 'l5-closure-token'
    process.env.MIRA_L5_DEV_ENABLED = '1'
    process.env.MIRA_MAINTAINER_TOKEN = maintTok
    const { workspace: l5Ws } = manager.createMiraDevWorkspace({
      maintainerToken: maintTok,
      actorId: 'maintainer-closure',
      actorRole: 'maintainer',
      branch: `mira/dev-closure-${Date.now().toString(36)}`,
      optIn: true,
    })
    createdL5WorkspaceIds.push(l5Ws.workspaceId)

    await expect(
      ExecutionBoundary.runShell(
        {
          command: 'echo l5-should-fail-closed',
          cwd: l5Ws.workingDirectory,
          workspaceContext: l5Ws,
          trustClass: 'self-improvement',
        },
        noRuntime,
      ),
    ).rejects.toThrow(SandboxIsolationError)

    // Confined read tool & structured diagnose tool path checks remain usable without arbitrary host shell
    const readOut = (await readTool.execute(
      { path: 'README.md' },
      {
        sessionID: 'sess_trusted_shell',
        messageID: 'm_read',
        cwd: trustedWs.workingDirectory,
        workspaceContext: trustedWs,
      },
    )) as { content: string }
    expect(readOut.content).toContain('# Project A')

    await expect(
      diagnoseTool.execute(
        { checks: ['typecheck'], cwd: '../../outside' },
        {
          sessionID: 'sess_trusted_shell',
          messageID: 'm_diag',
          cwd: trustedWs.workingDirectory,
          workspaceContext: trustedWs,
        },
      ),
    ).rejects.toThrow(WorkspaceConfinementError)
    // Heavy L5 integration test (git worktree + tsc diagnose) — exceeds bun's 5s
    // default on slow/loaded Windows hosts; give it room without slowing others.
  }, 120_000)

  test('Closure Finding 3: provenance-driven trust classification avoids silent trusted-local elevation', () => {
    // External remote repo -> external trust class
    const extPolicy = evaluateIsolationPolicy({
      provenance: 'external-remote',
      operation: 'shell',
    })
    expect(extPolicy.trustClass).toBe('external')
    expect(extPolicy.requiresOsBoundary).toBe(true)

    // Unverified/unregistered repo -> restricted trust class
    const unverifiedPolicy = evaluateIsolationPolicy({
      provenance: 'unverified',
      operation: 'shell',
    })
    expect(unverifiedPolicy.trustClass).toBe('restricted')
    expect(unverifiedPolicy.requiresOsBoundary).toBe(true)

    // Registering repo with external gitRemote persists external-remote provenance
    const extProj = manager.registerProject({
      name: 'External Clone',
      repoPath: projectB,
      gitRemote: 'https://github.com/untrusted/external-repo.git',
    })
    expect(extProj.provenance).toBe('external-remote')
    const extWs = manager.allocateForSession({
      repositoryPath: projectB,
      sessionId: 'sess_ext_prov',
      agentId: 'code',
      rolePolicy: 'writable',
    })
    expect(extWs.provenance).toBe('external-remote')
    expect(extWs.trustClass).toBe('external')

    // Unregistered unknown directory allocates as unverified -> restricted
    const unkDir = createTempProject('mira-unk-')
    extraDirs.push(unkDir)
    const unkWs = manager.allocateForSession({
      repositoryPath: unkDir,
      sessionId: 'sess_unk_prov',
      agentId: 'code',
      rolePolicy: 'writable',
    })
    expect(unkWs.provenance).toBe('unverified')
    expect(unkWs.trustClass).toBe('restricted')
  })

  test('MIRA_ALLOW_HOST_SHELL opts trusted-local shell into scoped-host in dev but never in production/strict', () => {
    const savedFlag = process.env.MIRA_ALLOW_HOST_SHELL
    const savedStrict = process.env.MIRA_SANDBOX_STRICT
    try {
      // Default (flag unset): trusted-local shell stays fail-closed (OS boundary).
      delete process.env.MIRA_ALLOW_HOST_SHELL
      const def = evaluateIsolationPolicy({ trustClass: 'trusted-local', operation: 'shell' })
      expect(def.trustClass).toBe('trusted-local')
      expect(def.requiresOsBoundary).toBe(true)
      expect(def.allowHostFallback).toBe(false)
      expect(def.preferredProviders).toContain('bwrap')

      // Flag on, non-strict dev: scoped-host fallback permitted for trusted-local shell.
      process.env.MIRA_ALLOW_HOST_SHELL = '1'
      const dev = evaluateIsolationPolicy({ trustClass: 'trusted-local', operation: 'shell' })
      expect(dev.requiresOsBoundary).toBe(false)
      expect(dev.allowHostFallback).toBe(true)
      expect(dev.preferredProviders).toEqual(['scoped-host'])

      // The opt-in must NOT leak to other trust classes — restricted stays fail-closed.
      const restricted = evaluateIsolationPolicy({ trustClass: 'restricted', operation: 'shell' })
      expect(restricted.requiresOsBoundary).toBe(true)
      expect(restricted.allowHostFallback).toBe(false)

      // Flag on BUT a strict/production env forces the production class and stays fail-closed.
      process.env.MIRA_SANDBOX_STRICT = '1'
      const strict = evaluateIsolationPolicy({ trustClass: 'trusted-local', operation: 'shell' })
      expect(strict.trustClass).toBe('production')
      expect(strict.requiresOsBoundary).toBe(true)
      expect(strict.allowHostFallback).toBe(false)
    } finally {
      if (savedFlag === undefined) delete process.env.MIRA_ALLOW_HOST_SHELL
      else process.env.MIRA_ALLOW_HOST_SHELL = savedFlag
      if (savedStrict === undefined) delete process.env.MIRA_SANDBOX_STRICT
      else process.env.MIRA_SANDBOX_STRICT = savedStrict
    }
  })

  test('buildIsolatedMounts rejects mount-spec colon injection but allows a Windows drive letter', () => {
    // Extra colons (beyond a leading drive letter) can inject fields into the
    // Docker `-v host:container:mode` spec and must stay rejected.
    expect(() =>
      buildIsolatedMounts({
        workspaceId: 'ws_inject',
        workingDirectory: '/x/evil:/etc:ro',
        writable: true,
      }),
    ).toThrow(/unsafe characters/)
    expect(() =>
      buildIsolatedMounts({
        workspaceId: 'ws_inject2',
        workingDirectory: 'C:/evil:/etc',
        writable: true,
      }),
    ).toThrow(/unsafe characters/)

    // A leading Windows drive letter is legitimate and must be accepted.
    if (process.platform === 'win32') {
      expect(() =>
        buildIsolatedMounts({
          workspaceId: 'ws_win',
          workingDirectory: path.join(os.tmpdir(), 'mira-ws-drive'),
          writable: true,
        }),
      ).not.toThrow()
    }
  })

  test('Closure Finding 5 & 6: ChangeGate rejects missing evidence, admin self-approval & auto-drift, and copy promotion is transactional & deletion-aware', () => {
    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_cg',
      agentId: 'coder_agent',
      rolePolicy: 'writable',
      ownerId: 'coder_agent',
    })
    fs.writeFileSync(
      path.join(ws.workingDirectory, 'src', 'index.ts'),
      'export const answer = 100\n',
      'utf-8',
    )
    manager.updateStatus(ws.workspaceId, 'under_review')

    // Record evaluation WITHOUT verifier identity or evidence -> ChangeGate rejects
    manager.recordEvaluation(ws.workspaceId)
    expect(() =>
      manager.updateStatus(ws.workspaceId, 'approved', { actorId: 'coder_agent' }),
    ).toThrow(WorkspaceAuthorizationError)

    manager.updateStatus(ws.workspaceId, 'approved', { actorId: 'independent_reviewer' })
    const noEvidenceRes = manager.promoteWorkspace(ws.workspaceId, {
      actorId: 'independent_reviewer',
      actorRole: 'reviewer',
    })
    expect(noEvidenceRes.ok).toBe(false)
    expect(noEvidenceRes.error?.toLowerCase()).toContain('verification evidence')

    // Re-evaluate WITH evidence, test target drift without caller supplying expectedBaseHash
    manager.recordEvaluation(ws.workspaceId, {
      actorId: 'independent_reviewer',
      evidence: { testsPassed: true },
    })
    fs.writeFileSync(path.join(projectA, 'src', 'drift.ts'), 'export const drift = true\n', 'utf-8')
    const autoDrift = manager.promoteWorkspace(ws.workspaceId, {
      actorId: 'independent_reviewer',
      actorRole: 'reviewer',
    })
    expect(autoDrift.ok).toBe(false)
    expect(autoDrift.error?.toLowerCase()).toContain('drifted')

    // Finding 6: transactional rollback on simulated mid-promotion write error
    const txSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-tx-src-'))
    const txDest = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-tx-dest-'))
    extraDirs.push(txSrc, txDest)
    fs.writeFileSync(path.join(txDest, 'keep.txt'), 'original-keep\n', 'utf-8')
    fs.writeFileSync(path.join(txDest, 'deleted.txt'), 'will-be-deleted-then-restored\n', 'utf-8')
    fs.writeFileSync(path.join(txSrc, 'keep.txt'), 'modified-keep\n', 'utf-8')
    // Make 'blocked-node' a non-empty directory (holding ignored .mira marker) in dest vs a regular file in src to force EISDIR during Step 2
    fs.mkdirSync(path.join(txDest, 'blocked-node', '.mira'), { recursive: true })
    fs.writeFileSync(path.join(txSrc, 'blocked-node'), 'fail-write-over-dir', 'utf-8')

    expect(() => promoteCopyTreeTransactional(txSrc, txDest)).toThrow()
    expect(fs.readFileSync(path.join(txDest, 'keep.txt'), 'utf-8')).toBe('original-keep\n')
    expect(fs.readFileSync(path.join(txDest, 'deleted.txt'), 'utf-8')).toBe(
      'will-be-deleted-then-restored\n',
    )
  })

  test('Closure Finding 7: WorkspaceAttestation endpoint exposes security posture without shell access and enforces ownership', async () => {
    const owners = new Map([
      ['tok-alice', 'alice'],
      ['tok-bob', 'bob'],
    ])
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, {
      db,
      workspaceManager: manager,
      resolveOwner: (tok) => owners.get(tok),
      bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : (h ?? '')),
      OWNERSHIP_ENABLED: true,
    })

    const ws = manager.allocateForSession({
      repositoryPath: projectA,
      sessionId: 'sess_att',
      agentId: 'code',
      rolePolicy: 'readonly',
      ownerId: 'alice',
    })

    const bobAtt = await app.request(`/workspaces/agents/${ws.workspaceId}/attestation`, {
      headers: { Authorization: 'Bearer tok-bob' },
    })
    expect(bobAtt.status).toBe(403)

    const aliceAtt = await app.request(`/workspaces/agents/${ws.workspaceId}/attestation`, {
      headers: { Authorization: 'Bearer tok-alice' },
    })
    expect(aliceAtt.status).toBe(200)
    const body = (await aliceAtt.json()) as {
      attestation: {
        workspaceId: string
        provenance: string
        permissions: {
          rolePolicy: string
          autonomyLevel: string
          writable: boolean
        }
        isolation: {
          shellBoundary: {
            availableProvider: string
            requiresOsBoundary: boolean
            shellReady: boolean
          }
          homeIsolated: boolean
        }
        l5: {
          isMiraCoreDev: boolean
        }
        integrity: {
          expired: boolean
        }
      }
    }
    expect(body.attestation.workspaceId).toBe(ws.workspaceId)
    expect(body.attestation.permissions.autonomyLevel).toBe('L0')
    expect(body.attestation.permissions.writable).toBe(false)
    expect(body.attestation.l5.isMiraCoreDev).toBe(false)
    expect(body.attestation.integrity.expired).toBe(false)
    expect(body.attestation.isolation.homeIsolated).toBe(true)
    expect(body.attestation.isolation.shellBoundary.requiresOsBoundary).toBe(true)
  })

  test('Stage 2 UX: Interactive user-approved write escalation promotes L0 -> L2 mid-turn and writes in isolated workspace', async () => {
    const permissions = new PermissionManager({})
    const guardrails = new GuardrailsManager()
    let stepNum = 0
    const mockGateway = {
      stream: async () => ({
        async *[Symbol.asyncIterator]() {
          stepNum++
          if (stepNum === 1) {
            yield {
              type: 'tool-call',
              toolCall: {
                id: 'tc_write_esc_1',
                name: 'write',
                args: { path: 'src/escalated-ux.ts', content: 'export const escalated = true\n' },
              },
            }
            yield {
              type: 'finish',
              finishReason: 'tool-calls',
              usage: { inputTokens: 15, outputTokens: 10 },
            }
          } else {
            yield { type: 'text-delta', text: 'Escalated and wrote src/escalated-ux.ts cleanly.' }
            yield {
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 10, outputTokens: 8 },
            }
          }
        },
      }),
      complete: async () => ({ text: 'ok', usage: { inputTokens: 5, outputTokens: 2 } }),
    } as unknown as Gateway

    const registry = new ToolRegistry({ db, bus, permissions, guardrails, gateway: mockGateway })
    await registry.registerAll()

    const prompt = new SessionPrompt({
      db,
      bus,
      gateway: mockGateway,
      tools: registry,
      permissions,
      workspaceManager: manager,
    })

    const session = await prompt.createSession({
      title: 'Interactive Stage 2 Escalation',
      agent: 'code',
      cwd: projectA,
    })
    const initialWs = manager.getWorkspace(session.workspaceId!)!
    expect(initialWs.rolePolicy).toBe('readonly')
    expect(initialWs.autonomyLevel).toBe('L0')

    const events: string[] = []
    bus.subscribe('workspace.escalated', () => {
      events.push('workspace.escalated')
    })
    bus.subscribe('permission.ask', (ev) => {
      const p = ev.payload as { toolCallID: string; nonce: string; reason: string }
      events.push(`permission.ask:${p.reason}`)
      bus.resolvePermissionReply({
        toolCallID: p.toolCallID,
        nonce: p.nonce,
        decision: 'allow',
      })
    })

    const resp = await prompt.streamResponse(session.id, 'Create src/escalated-ux.ts')
    const sseText = await resp.text()
    expect(sseText).toContain('Escalated and wrote src/escalated-ux.ts cleanly.')
    expect(
      events.some(
        (e) => e.startsWith('permission.ask:') && e.includes('Write escalation required'),
      ),
    ).toBe(true)
    expect(events).toContain('workspace.escalated')

    // Session DB row & workspace transitioned L0 -> L2 seamlessly without restarting session
    const updatedWs = manager.getWorkspace(session.workspaceId!)!
    expect(updatedWs.rolePolicy).toBe('writable')
    expect(updatedWs.autonomyLevel).toBe('L2')
    expect(updatedWs.workingDirectory).not.toBe(projectA)
    const updatedSession = await prompt.getSession(session.id)
    expect(updatedSession?.cwd).toBe(updatedWs.workingDirectory)

    // Write succeeded inside isolated workspace while canonical projectA stayed clean
    expect(fs.existsSync(path.join(updatedWs.workingDirectory, 'src', 'escalated-ux.ts'))).toBe(
      true,
    )
    expect(fs.existsSync(path.join(projectA, 'src', 'escalated-ux.ts'))).toBe(false)
  }, 30_000) // spawns a full session turn; the 5s default is too tight on loaded CI runners
})
