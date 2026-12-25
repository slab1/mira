import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Bus } from '../bus/index.js'
import { createLearningSystem, mountLearningRoutes } from '../learning/index.js'
import { createDatabase, migrate } from '../storage/db.js'
import { WorkspaceManager } from '../workspace/manager.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'
import { attachL5LeaseStore, resetL5LeaseStoreForTests } from '../workspace/credential-broker.js'
import { Applier } from './applier.js'
import { createPullRequestForPatch, resolveAutopilotWorkspaceTarget } from './autopilot.js'
import { Promoter } from './governance/promoter.js'
import { ProposalStore } from './governance/proposal-store.js'
import type { PatchProposal } from './governance/types.js'
import { PatchingEngine } from './index.js'
import type { Patch } from './patcher.js'
import { Verifier } from './verifier.js'

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd })
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(r.stderr)}`)
  }
  return new TextDecoder().decode(r.stdout).trim()
}

const KEYS = ['MIRA_AUTOPILOT', 'MIRA_PR_REPO', 'MIRA_PR_BASE', 'GITHUB_PAT']
let savedEnv: Record<string, string | undefined>
let cleanupDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function makeGitProject(): { repoDir: string; bareRemote: string; hijackBare: string } {
  const seed = makeTempDir('ap-ws-seed-')
  git(seed, 'init', '-q', '-b', 'main')
  mkdirSync(join(seed, 'src'), { recursive: true })
  writeFileSync(join(seed, 'src/a.ts'), 'export const a = 1\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'init')

  const bareParent = makeTempDir('ap-ws-bare-')
  const bareRemote = join(bareParent, 'assigned.git')
  git(tmpdir(), 'clone', '-q', '--bare', seed, bareRemote)

  const hijackParent = makeTempDir('ap-ws-hijack-')
  const hijackBare = join(hijackParent, 'global.git')
  git(tmpdir(), 'clone', '-q', '--bare', seed, hijackBare)

  const repoDir = makeTempDir('ap-ws-repo-')
  git(tmpdir(), 'clone', '-q', bareRemote, repoDir)
  return { repoDir, bareRemote, hijackBare }
}

const DIFF = `--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-export const a = 1
+export const a = 2
`

beforeEach(() => {
  savedEnv = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  cleanupDirs = []
})

afterEach(() => {
  for (const k of KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe('Autopilot assigned workspace access & isolation', () => {
  test('createPullRequestForPatch uses assigned workspace origin and refuses global MIRA_PR_REPO hijack', async () => {
    const { repoDir, bareRemote, hijackBare } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const manager = new WorkspaceManager({ storageDir })
    const ws = manager.createWorkspace({
      projectId: 'proj_assigned',
      projectName: 'Assigned Repo',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'alice',
    })

    process.env.MIRA_AUTOPILOT = '1'
    process.env.MIRA_PR_REPO = hijackBare

    const res = await createPullRequestForPatch({
      repoRoot: makeTempDir('ap-ws-wrong-root-'),
      files: ['src/a.ts'],
      painPointId: 'pp_ws',
      reason: 'update constant in assigned workspace',
      change: DIFF,
      patchId: 'patch_ws_1',
      provenance: 'governance',
      workspaceId: ws.workspaceId,
      workspaceManager: manager,
      actor: { ownerId: 'alice', role: 'operator', ownershipEnabled: true },
    })

    expect(res.workspaceId).toBe(ws.workspaceId)
    expect(res.projectId).toBe('proj_assigned')
    // No GITHUB_PAT or gh CLI in tests, so branch push succeeds and PR creation reports missing auth.
    expect(res.reason).toMatch(/branch pushed|PR|gh/)

    const assignedBranches = git(bareRemote, 'branch', '--list', 'mira/autopilot/*')
    expect(assignedBranches).toContain('mira/autopilot/pp_ws-')
    expect(git(hijackBare, 'branch', '--list', 'mira/autopilot/*')).toBe('')
  })

  test('fails closed for missing manager, unknown workspace, readonly, expired, wrong owner, and path escape', async () => {
    const { repoDir } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const manager = new WorkspaceManager({ storageDir })

    const readonlyWs = manager.createWorkspace({
      projectId: 'proj_ro',
      repositoryPath: repoDir,
      isolationMode: 'shared-readonly',
      rolePolicy: 'readonly',
      ownerId: 'alice',
    })
    const expiredWs = manager.createWorkspace({
      projectId: 'proj_exp',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'alice',
      ttlMs: -1_000,
    })
    const writableWs = manager.createWorkspace({
      projectId: 'proj_rw',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'alice',
    })

    expect(resolveAutopilotWorkspaceTarget({ workspaceId: writableWs.workspaceId }).ok).toBe(false)
    expect(
      resolveAutopilotWorkspaceTarget({ workspaceId: 'ws_missing', workspaceManager: manager }).ok,
    ).toBe(false)
    expect(
      resolveAutopilotWorkspaceTarget({
        workspaceId: readonlyWs.workspaceId,
        workspaceManager: manager,
      }).ok,
    ).toBe(false)
    expect(
      resolveAutopilotWorkspaceTarget({
        workspaceId: expiredWs.workspaceId,
        workspaceManager: manager,
      }).ok,
    ).toBe(false)
    expect(
      resolveAutopilotWorkspaceTarget({
        workspaceId: writableWs.workspaceId,
        workspaceManager: manager,
        actor: { ownerId: 'mallory', role: 'operator', ownershipEnabled: true },
      }).ok,
    ).toBe(false)
    expect(
      resolveAutopilotWorkspaceTarget({
        workspaceId: writableWs.workspaceId,
        workspaceManager: manager,
        targetFile: '../escape.ts',
      }).ok,
    ).toBe(false)
  })

  test('Applier writes inside the assigned workspace workingDirectory without touching repositoryPath', async () => {
    const { repoDir } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const manager = new WorkspaceManager({ storageDir })
    const ws = manager.createWorkspace({
      projectId: 'proj_apply',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'alice',
    })

    const applier = new Applier(
      { workspaceManager: manager },
      { rootDir: makeTempDir('ap-ws-other-'), allowWrite: true },
    )
    const patch: Patch = {
      id: 'p_apply',
      painPointId: 'latency',
      kind: 'tool',
      targetFile: 'src/a.ts',
      reason: 'apply inside assigned workspace',
      change: DIFF,
      verification: 'none',
      severity: 'high',
      score: 0.9,
      createdAt: Date.now(),
    }

    const res = await applier.apply(
      patch,
      { verified: true, reason: 'ok' },
      { workspaceId: ws.workspaceId, actor: { ownerId: 'alice', ownershipEnabled: true } },
    )
    expect(res.applied).toBe(true)
    expect(readFileSync(join(ws.workingDirectory, 'src/a.ts'), 'utf8')).toBe('export const a = 2\n')
    expect(readFileSync(join(repoDir, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
  })

  test('Promoter forwards proposal workspaceId and ProposalStore persists workspaceId/projectId', async () => {
    const { repoDir, bareRemote } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const manager = new WorkspaceManager({ storageDir })
    const ws = manager.createWorkspace({
      projectId: 'proj_promote',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
    })

    const db = createDatabase(':memory:')
    await migrate(db)
    const store = new ProposalStore(db)
    const proposal: PatchProposal = {
      id: 'prop_ws_1',
      patchId: 'patch_ws_1',
      painPointId: 'pp_prom',
      kind: 'fix',
      targetFile: 'src/a.ts',
      reason: 'promote to assigned workspace',
      change: DIFF,
      severity: 'high',
      score: 0.85,
      state: 'CANARY_PASSED',
      metadata: { verifyResult: { verified: true, reason: 'ok' } },
      workspaceId: ws.workspaceId,
      projectId: ws.projectId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    store.create(proposal)
    const reloaded = store.get('prop_ws_1')
    expect(reloaded?.workspaceId).toBe(ws.workspaceId)
    expect(reloaded?.projectId).toBe(ws.projectId)

    process.env.MIRA_AUTOPILOT = '1'
    const promoter = new Promoter(makeTempDir('ap-ws-unrelated-'), { workspaceManager: manager })
    const promRes = await promoter.promote(reloaded!)
    expect(promRes.workspaceId).toBe(ws.workspaceId)
    expect(promRes.projectId).toBe(ws.projectId)
    expect(git(bareRemote, 'branch', '--list', 'mira/autopilot/*')).toContain(
      'mira/autopilot/pp_prom-',
    )
  })

  test('PatchingEngine and /autopilot/workspace REST routes enforce auth, RBAC, ownership, and persistence', async () => {
    const { repoDir } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const manager = new WorkspaceManager({ db, storageDir })
    const aliceWs = manager.createWorkspace({
      projectId: 'proj_alice',
      projectName: 'Alice Project',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'alice',
    })
    const roWs = manager.createWorkspace({
      projectId: 'proj_alice_ro',
      repositoryPath: repoDir,
      isolationMode: 'shared-readonly',
      rolePolicy: 'readonly',
      ownerId: 'alice',
    })

    const learning = createLearningSystem({ db, bus, workspaceManager: manager })
    await learning.knowledge.load()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountLearningRoutes(app, learning, {
      resolveOwner: (tok) =>
        tok === 'alice-op'
          ? 'alice'
          : tok === 'alice-view'
            ? 'alice'
            : tok === 'bob-op'
              ? 'bob'
              : undefined,
      resolveRole: (tok) => (tok === 'alice-view' ? 'viewer' : 'operator'),
      requireAuth: true,
    })

    // Unauthenticated denied
    expect((await app.request('/autopilot/workspace')).status).toBe(401)
    expect(
      (
        await app.request('/autopilot/workspace', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceId: aliceWs.workspaceId }),
        })
      ).status,
    ).toBe(401)

    // Viewer cannot mutate
    expect(
      (
        await app.request('/autopilot/workspace', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer alice-view',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceId: aliceWs.workspaceId }),
        })
      ).status,
    ).toBe(403)

    // Cross-owner denied
    expect(
      (
        await app.request('/autopilot/workspace', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bob-op',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceId: aliceWs.workspaceId }),
        })
      ).status,
    ).toBe(403)

    // Readonly denied
    expect(
      (
        await app.request('/autopilot/workspace', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer alice-op',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceId: roWs.workspaceId }),
        })
      ).status,
    ).toBe(400)

    // Owner operator assigns writable workspace
    const assignRes = await app.request('/autopilot/workspace', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer alice-op',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceId: aliceWs.workspaceId }),
    })
    expect(assignRes.status).toBe(200)
    const assignJson = (await assignRes.json()) as {
      ok: boolean
      workspaceId: string
      workspace: { workspaceId: string; projectId: string; rolePolicy: string }
    }
    expect(assignJson.ok).toBe(true)
    expect(assignJson.workspaceId).toBe(aliceWs.workspaceId)
    expect(assignJson.workspace.projectId).toBe('proj_alice')

    // Reloading LearningSystem on same DB restores the assigned workspace
    const reloaded = createLearningSystem({ db, bus, workspaceManager: manager })
    expect(reloaded.patching.getAssignedWorkspace().workspaceId).toBe(aliceWs.workspaceId)
    expect(reloaded.patching.getAssignedWorkspace().valid).toBe(true)

    // Clear assignment
    const clearRes = await app.request('/autopilot/workspace', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer alice-op' },
    })
    expect(clearRes.status).toBe(200)
    expect(learning.patching.getAssignedWorkspace().workspaceId).toBeNull()

    // PatchingEngine standalone refuses unknown workspace
    const eng = new PatchingEngine({ workspaceManager: manager }, { rootDir: repoDir })
    expect(eng.assignWorkspace('ws_does_not_exist').ok).toBe(false)
    expect(eng.assignWorkspace(aliceWs.workspaceId).ok).toBe(true)
    expect(eng.assignWorkspace(null).ok).toBe(true)
  })

  test('baseBranch and assignedActor persist through REST, restart, ProposalStore, and Promoter', async () => {
    const { repoDir, bareRemote } = makeGitProject()
    // Create a non-default target branch on the bare remote
    git(repoDir, 'checkout', '-b', 'release/v1')
    git(repoDir, 'push', '-u', 'origin', 'release/v1')
    git(repoDir, 'checkout', 'main')

    const storageDir = makeTempDir('ap-ws-store-')
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const manager = new WorkspaceManager({ db, storageDir })
    const aliceWs = manager.createWorkspace({
      projectId: 'proj_branch',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'alice',
    })
    const bobWs = manager.createWorkspace({
      projectId: 'proj_bob',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ownerId: 'bob',
    })

    const learning = createLearningSystem({ db, bus, workspaceManager: manager })
    await learning.knowledge.load()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountLearningRoutes(app, learning, {
      resolveOwner: (tok) => (tok === 'alice-op' ? 'alice' : tok === 'bob-op' ? 'bob' : undefined),
      resolveRole: () => 'operator',
      requireAuth: true,
    })

    // Reject option-injection baseBranch
    const badBranchRes = await app.request('/autopilot/workspace', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice-op', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: aliceWs.workspaceId, baseBranch: '--upload-pack=evil' }),
    })
    expect(badBranchRes.status).toBe(400)

    // Assign with valid baseBranch
    const okRes = await app.request('/autopilot/workspace', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice-op', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: aliceWs.workspaceId, baseBranch: 'release/v1' }),
    })
    expect(okRes.status).toBe(200)
    const okJson = (await okRes.json()) as { workspaceId: string; baseBranch: string | null }
    expect(okJson.baseBranch).toBe('release/v1')

    // Multi-tenant isolation: Bob cannot see Alice's assignment, overwrite it, or clear it
    const bobGet = await app.request('/autopilot/workspace', {
      headers: { Authorization: 'Bearer bob-op' },
    })
    expect(bobGet.status).toBe(200)
    expect(((await bobGet.json()) as { workspaceId: string | null }).workspaceId).toBeNull()

    const bobOverwrite = await app.request('/autopilot/workspace', {
      method: 'POST',
      headers: { Authorization: 'Bearer bob-op', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: bobWs.workspaceId }),
    })
    expect(bobOverwrite.status).toBe(403)

    const bobDelete = await app.request('/autopilot/workspace', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer bob-op' },
    })
    expect(bobDelete.status).toBe(403)

    // Reload preserves workspaceId, baseBranch, and assignedActor
    const reloaded = createLearningSystem({ db, bus, workspaceManager: manager })
    expect(reloaded.patching.getAssignedWorkspace().baseBranch).toBe('release/v1')
    expect(reloaded.patching.getAssignedBinding().actor?.ownerId).toBe('alice')

    // ProposalStore + Promoter respect persisted baseBranch and assignedActor
    const proposal = await reloaded.governance.createProposal(
      {
        id: 'patch_br_1',
        painPointId: 'latency',
        kind: 'tool',
        targetFile: 'src/a.ts',
        reason: 'target release/v1',
        change: DIFF,
        verification: 'none',
        severity: 'high',
        score: 0.9,
        createdAt: Date.now(),
      },
      { verified: true, reason: 'ok' },
      undefined,
      {
        workspaceId: aliceWs.workspaceId,
        projectId: aliceWs.projectId,
        baseBranch: 'release/v1',
        assignedActor: { ownerId: 'alice', role: 'operator', ownershipEnabled: true },
      },
    )
    const loadedProp = await reloaded.governance.get(proposal.id)
    expect(loadedProp?.baseBranch).toBe('release/v1')
    expect(loadedProp?.assignedActor?.ownerId).toBe('alice')

    process.env.MIRA_AUTOPILOT = '1'
    const promoter = new Promoter(makeTempDir('ap-ws-prom-root-'), { workspaceManager: manager })
    const promRes = await promoter.promote(loadedProp!)
    expect(promRes.workspaceId).toBe(aliceWs.workspaceId)
    expect(git(bareRemote, 'branch', '--list', 'mira/autopilot/*')).toContain(
      'mira/autopilot/latency-',
    )
  })

  test('invalidated workspace emits bus warning, surfaces in /learning/status, and halts ImprovementEngine', async () => {
    const { repoDir } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const manager = new WorkspaceManager({ db, storageDir })
    const ws = manager.createWorkspace({
      projectId: 'proj_ttl',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      ttlMs: 60_000,
    })

    const learning = createLearningSystem({ db, bus, workspaceManager: manager })
    await learning.knowledge.load()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountLearningRoutes(app, learning)

    const events: Array<{ kind?: string; workspaceId?: string }> = []
    bus.subscribe('learning.updated', (e) => {
      events.push((e.payload ?? {}) as { kind?: string; workspaceId?: string })
    })

    const assignRes = await app.request('/autopilot/workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: ws.workspaceId }),
    })
    expect(assignRes.status).toBe(200)
    expect(events.some((e) => e.kind === 'autopilot.workspace.updated')).toBe(true)

    // Force workspace status to archived so it becomes invalid
    manager.updateStatus(ws.workspaceId, 'archived')

    const cycle = await learning.patching.runCycle({})
    expect(cycle.status).toBe('stable')
    expect(
      (cycle as { workspaceBlocked?: { workspaceId: string } }).workspaceBlocked?.workspaceId,
    ).toBe(ws.workspaceId)
    expect(
      events.some(
        (e) => e.kind === 'autopilot.workspace.invalid' && e.workspaceId === ws.workspaceId,
      ),
    ).toBe(true)

    const impRes = await learning.improvement.runCycle([], null)
    expect(impRes.status).toBe('stable')
    expect(impRes.synthesized).toBe(0)

    const statusRes = await app.request('/learning/status')
    const statusJson = (await statusRes.json()) as {
      assignedWorkspaceId: string | null
      assignedWorkspaceValid: boolean
      assignedWorkspaceReason: string | null
    }
    expect(statusJson.assignedWorkspaceId).toBe(ws.workspaceId)
    expect(statusJson.assignedWorkspaceValid).toBe(false)
    expect(statusJson.assignedWorkspaceReason).toContain('archived')
  })

  test('Verifier with untrusted/external workspace routes tests through sandbox and fails closed when unavailable', async () => {
    const { repoDir } = makeGitProject()
    const storageDir = makeTempDir('ap-ws-store-')
    const manager = new WorkspaceManager({ storageDir })
    const ws = manager.createWorkspace({
      projectId: 'proj_untrusted',
      repositoryPath: repoDir,
      isolationMode: 'worktree',
      rolePolicy: 'writable',
    })

    const verifier = new Verifier({
      rootDir: ws.workingDirectory,
      runTests: true,
      workspaceContext: {
        ...ws,
        executionProfile: 'isolated-experiment',
        trustClass: 'external',
      },
      // Deterministic test seam: report no sandbox provider available so
      // ExecutionBoundary fails closed instantly instead of probing real
      // docker/bwrap/sidecar + acquiring the egress proxy (~15s, and on CI a
      // docker image pull — slow and non-deterministic). Production leaves this
      // undefined and uses real provider detection.
      sandboxProbe: () => ({
        containerRuntime: null,
        bwrapAvailable: false,
        sidecarAvailable: false,
        embeddedRootfsAvailable: false,
      }),
    })
    const result = await verifier.verify({
      id: 'p_sandbox',
      painPointId: 'latency',
      kind: 'tool',
      targetFile: 'src/a.ts',
      reason: 'check sandbox',
      change: DIFF,
      verification: 'bun test',
      severity: 'high',
      score: 0.9,
      createdAt: Date.now(),
    })

    // With no sandbox provider available, an external workspace must fail closed
    // (never run the test unsandboxed). The reason is sandbox-specific.
    expect(result.verified).toBe(false)
    expect(result.reason).toContain('sandboxed')
    // Margin for the git-project setup (several synchronous spawns) on a loaded
    // runner; the sandbox path itself is now instant via sandboxProbe.
  }, 30_000)

  test('Learning scheduler supports pause, resume, manual trigger, SQLite cycle history, and viewer RBAC', async () => {
    const { repoDir } = makeGitProject()
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const storageDir = makeTempDir('ap-sched-ws-')
    const manager = new WorkspaceManager({ storageDir })
    const learning = createLearningSystem({ db, bus, workspaceManager: manager, rootDir: repoDir })
    await learning.knowledge.load()

    const app = new Hono<{ Variables: { requestId: string } }>()
    const tokens: Record<string, { owner: string; role: 'viewer' | 'operator' }> = {
      'tok-viewer': { owner: 'v1', role: 'viewer' },
      'tok-op': { owner: 'o1', role: 'operator' },
    }
    mountLearningRoutes(app, learning, {
      resolveOwner: (t) => tokens[t]?.owner,
      resolveRole: (t) => tokens[t]?.role ?? 'viewer',
    })

    // Viewer cannot pause, resume, or trigger
    expect(
      (
        await app.request('/learning/pause', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-viewer' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request('/learning/trigger', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-viewer', 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'patching' }),
        })
      ).status,
    ).toBe(403)

    // Operator pauses scheduler
    const pauseRes = await app.request('/learning/pause', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-op' },
    })
    expect(pauseRes.status).toBe(200)
    const pausedJson = (await pauseRes.json()) as {
      paused: boolean
      scheduler: { paused: boolean }
    }
    expect(pausedJson.paused).toBe(true)
    expect(pausedJson.scheduler.paused).toBe(true)

    // Operator triggers manual patching cycle and history persists
    const trigRes = await app.request('/learning/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-op', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'patching' }),
    })
    expect(trigRes.status).toBe(200)

    const cyclesRes = await app.request('/learning/cycles?limit=5', {
      headers: { Authorization: 'Bearer tok-op' },
    })
    expect(cyclesRes.status).toBe(200)
    const cyclesJson = (await cyclesRes.json()) as {
      ok: boolean
      cycles: Array<{ id: string; kind: string; status: string }>
    }
    expect(cyclesJson.ok).toBe(true)
    expect(cyclesJson.cycles.some((c) => c.kind === 'patching')).toBe(true)

    // Operator resumes scheduler and status reflects resumed state + cycleHistory
    const resumeRes = await app.request('/learning/resume', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-op' },
    })
    expect(resumeRes.status).toBe(200)

    const statusRes = await app.request('/learning/status', {
      headers: { Authorization: 'Bearer tok-op' },
    })
    const statusJson = (await statusRes.json()) as {
      scheduler: { paused: boolean; cycleHistory: Array<{ kind: string }> }
    }
    expect(statusJson.scheduler.paused).toBe(false)
    expect(statusJson.scheduler.cycleHistory.some((c) => c.kind === 'patching')).toBe(true)
  })

  test('Workspace and L5 mira-dev lease renewal routes extend expiry and enforce revoke + viewer guards', async () => {
    const prevL5 = process.env.MIRA_L5_DEV_ENABLED
    const prevMaint = process.env.MIRA_MAINTAINER_TOKEN
    process.env.MIRA_L5_DEV_ENABLED = '1'
    process.env.MIRA_MAINTAINER_TOKEN = 'maint-renew-secret'
    resetL5LeaseStoreForTests({ clearMemory: true })

    try {
      const { repoDir } = makeGitProject()
      const db = createDatabase(':memory:')
      await migrate(db)
      attachL5LeaseStore(db)
      const storageDir = makeTempDir('ap-renew-ws-')
      const manager = new WorkspaceManager({ storageDir })

      const wt = manager.createWorkspace({
        projectId: 'proj_renew',
        repositoryPath: repoDir,
        isolationMode: 'worktree',
        rolePolicy: 'writable',
        ttlMs: 30_000,
      })

      const app = new Hono<{ Variables: { requestId: string } }>()
      const tokens: Record<string, { owner: string; role: string }> = {
        'tok-viewer': { owner: 'v1', role: 'viewer' },
        'maint-renew-secret': { owner: 'maint-1', role: 'maintainer' },
      }
      mountWorkspaceRoutes(app, {
        db,
        workspaceManager: manager,
        resolveOwner: (t) => tokens[t]?.owner,
        resolveRole: (t) => tokens[t]?.role,
      })

      // Viewer cannot renew worktree workspace lease
      expect(
        (
          await app.request(`/workspaces/agents/${wt.workspaceId}/renew`, {
            method: 'POST',
            headers: { Authorization: 'Bearer tok-viewer', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttlMs: 120_000 }),
          })
        ).status,
      ).toBe(403)

      // Maintainer renews worktree workspace lease
      const wtRenew = await app.request(`/workspaces/agents/${wt.workspaceId}/renew`, {
        method: 'POST',
        headers: { Authorization: 'Bearer maint-renew-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttlMs: 600_000 }),
      })
      expect(wtRenew.status).toBe(200)
      const wtRenewJson = (await wtRenew.json()) as { workspace: { expiresAt: number } }
      expect(wtRenewJson.workspace.expiresAt).toBeGreaterThan(wt.expiresAt ?? 0)

      // Create explicit opt-in L5 mira-dev workspace & renew its lease
      const createL5 = await app.request('/workspaces/mira-dev', {
        method: 'POST',
        headers: { Authorization: 'Bearer maint-renew-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: 'mira/dev-renew-test', optIn: true, ttlMs: 60_000 }),
      })
      expect(createL5.status).toBe(201)
      const created = (await createL5.json()) as {
        workspace: { workspaceId: string; expiresAt: number }
        lease: { leaseId: string; expiresAt: number }
      }

      const renewL5 = await app.request(
        `/workspaces/mira-dev/${created.workspace.workspaceId}/renew`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer maint-renew-secret',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttlMs: 900_000 }),
        },
      )
      expect(renewL5.status).toBe(200)
      const renewedL5Json = (await renewL5.json()) as {
        lease: { expiresAt: number }
        workspace: { expiresAt: number }
      }
      expect(renewedL5Json.lease.expiresAt).toBeGreaterThan(created.lease.expiresAt)
      expect(renewedL5Json.workspace.expiresAt).toBeGreaterThan(created.workspace.expiresAt)

      // Revoking L5 lease causes subsequent renewal to fail closed
      const revokeL5 = await app.request(
        `/workspaces/mira-dev/${created.workspace.workspaceId}/revoke`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer maint-renew-secret',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ reason: 'test done' }),
        },
      )
      expect(revokeL5.status).toBe(200)

      const renewAfterRevoke = await app.request(
        `/workspaces/mira-dev/${created.workspace.workspaceId}/renew`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer maint-renew-secret',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttlMs: 900_000 }),
        },
      )
      expect([403, 404, 409]).toContain(renewAfterRevoke.status)
    } finally {
      resetL5LeaseStoreForTests({ clearMemory: true })
      if (prevL5 === undefined) delete process.env.MIRA_L5_DEV_ENABLED
      else process.env.MIRA_L5_DEV_ENABLED = prevL5
      if (prevMaint === undefined) delete process.env.MIRA_MAINTAINER_TOKEN
      else process.env.MIRA_MAINTAINER_TOKEN = prevMaint
    }
  })
})
