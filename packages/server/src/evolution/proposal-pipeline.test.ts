/**
 * End-to-end tests for the evolution proposal pipeline under production D8
 * (real ApprovalGate — no HumanApprovedGate auto-approval shortcut):
 *   1. Coordinator propagates synthesized servingTier into proposal cause & ledger.
 *   2. Real materialized candidates undergo isolated VariantWorkspace verification
 *      BEFORE stopping at APPROVAL_PENDING so operators see real verification evidence.
 *   3. Bad/failing candidates fail verification cleanly instead of cluttering ApprovalQueue.
 *   4. Two-person quorum approvals report `pending: true, approvers, requiredApprovals`,
 *      and only forward to GovernanceGate once quorum completes.
 *   5. Generation promotion preserves 1-of-2 quorum across two distinct operators (202 -> 200).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import type { GovernanceGateLike } from '../patching/governance/index.js'
import { ImprovementLedger } from './ledger.js'

const VALID_PATCH = [
  '--- a/src/widget.ts',
  '+++ b/src/widget.ts',
  '@@ -1,3 +1,4 @@',
  ' export function add(a: number, b: number): number {',
  '+  // verified fix',
  '   return a + b',
  ' }',
  '',
].join('\n')

const BROKEN_TS_PATCH = [
  '--- a/src/widget.ts',
  '+++ b/src/widget.ts',
  '@@ -1,3 +1,4 @@',
  ' export function add(a: number, b: number): number {',
  '+  const bad: number = "not a number"',
  '   return a + b',
  ' }',
  '',
].join('\n')

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mira-prop-pipe-'))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(
    join(dir, 'src', 'widget.ts'),
    'export function add(a: number, b: number): number {\n  return a + b\n}\n',
  )
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'prop-test', version: '1.0.0' }))
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
      include: ['src/**/*.ts'],
    }),
  )
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 't@m.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

describe('evolution proposal pipeline (D8 end-to-end)', () => {
  const dirs: string[] = []
  const dbs: MiraDB[] = []

  beforeEach(() => {
    process.env.MIRA_NO_AUTOPROVISION = '1'
  })

  afterEach(() => {
    for (const d of dbs.splice(0)) {
      try {
        d.sqlite.close()
      } catch {}
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  test('verifies local-tier candidate before pending, preserves 2-person quorum, and forwards to governance on approval', async () => {
    const repo = makeRepo()
    const dbDir = mkdtempSync(join(tmpdir(), 'mira-prop-db-'))
    dirs.push(repo, dbDir)
    const db = createDatabase(join(dbDir, 't.db'))
    dbs.push(db)
    await migrate(db)
    const bus = new Bus()

    const govCalls: Array<{ id: string; targetFile: string | null }> = []
    const governance = {
      async createProposal(patch: { id: string; targetFile: string | null }) {
        govCalls.push({ id: patch.id, targetFile: patch.targetFile })
        return { id: `gov_${govCalls.length}`, metadata: { artifactHash: 'h_gov' } }
      },
    } as unknown as GovernanceGateLike

    const app = new Hono<{ Variables: { requestId: string } }>()
    const ledger = new ImprovementLedger(db, bus)
    const { coordinator } = mountEvolutionRoutes(app, {
      db,
      bus,
      ledger,
      repoRoot: repo,
      governance,
      requireAuth: true,
      resolveOwner: (tok) => (tok === 'tok-a' ? 'alice' : tok === 'tok-b' ? 'bob' : undefined),
      resolveRole: () => 'operator',
    })

    coordinator.setCandidateSynthesizer(async () => ({
      patch: VALID_PATCH,
      changedFiles: ['src/widget.ts'],
      rationale: 'add explanatory comment',
      servingTier: 'local',
    }))

    const coordRes = await app.request('/evolution/coordinate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-a' },
      body: JSON.stringify({
        failure: 'slow addition in src/widget.ts',
        changedFiles: ['src/widget.ts'],
      }),
    })
    expect(coordRes.status).toBe(200)
    const coordBody = (await coordRes.json()) as {
      ok: boolean
      cycle: {
        cycleId: string
        proposalId: string
        state: string
        verdict: string
        synthesized: boolean
        governanceProposalId: string | null
      }
    }

    expect(coordBody.cycle.synthesized).toBe(true)
    expect(coordBody.cycle.state).toBe('APPROVAL_PENDING')
    expect(coordBody.cycle.verdict).toBe('pending_approval')
    expect(coordBody.cycle.governanceProposalId ?? null).toBeNull()
    expect(govCalls.length).toBe(0)

    // Evidence recorded real sandbox verification BEFORE blocking on human approval
    const entry = ledger.get(coordBody.cycle.proposalId)
    const ev = entry?.evidence as {
      synthesizedTier?: string
      verification?: { verified?: boolean; static?: { passed?: boolean } }
    } | null
    expect(ev?.synthesizedTier).toBe('local')
    expect(ev?.verification?.verified).toBe(true)
    expect(ev?.verification?.static?.passed).toBe(true)

    // Queue shows local tier tag + two-person requirement
    const qRes = await app.request('/evolution/approvals', {
      headers: { authorization: 'Bearer tok-a' },
    })
    const qBody = (await qRes.json()) as {
      count: number
      pending: Array<{ id: string; cause: string; requiredApprovals: number; artifactHash: string }>
    }
    expect(qBody.count).toBe(1)
    expect(qBody.pending[0]!.cause).toContain('[model tier: local]')
    expect(qBody.pending[0]!.requiredApprovals).toBe(2)

    // Operator 1 cannot approve their own proposal -> try with a third/non-author?
    // Wait: callerIdentity was 'alice' (createdBy = 'alice'), so bob approves first!
    // Wait: with bob approving first, requiredApprovals is 2 so we need a second distinct non-author operator or test with system caller!
    // Let's also verify self-approval by alice is refused without consuming pending!
    const selfRes = await app.request(`/evolution/approve/${coordBody.cycle.proposalId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-a' },
      body: JSON.stringify({ expectedHash: qBody.pending[0]!.artifactHash }),
    })
    const selfBody = (await selfRes.json()) as { approved: boolean; pending: boolean; reason?: string }
    expect(selfBody.approved).toBe(false)
    expect(selfBody.pending).toBe(true)
    expect(selfBody.reason).toContain('authored this proposal')
    expect(govCalls.length).toBe(0)

    // Now test full 2-person approval via /evolution/coordinate initiated by 'bob' or autonomous observer -> let's run second cycle with system observer (callerIdentity undefined -> 'coordinator')
    coordinator.setCandidateSynthesizer(async () => ({
      patch: VALID_PATCH,
      changedFiles: ['src/widget.ts'],
      rationale: 'comment from system cycle',
      servingTier: 'local',
    }))
    const sysCycle = await coordinator.runCycle({
      failure: 'second slow path in src/widget.ts',
      changedFiles: ['src/widget.ts'],
    })
    expect(sysCycle.state).toBe('APPROVAL_PENDING')

    const q2 = (await (
      await app.request('/evolution/approvals', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as {
      pending: Array<{ id: string; artifactHash: string; requiredApprovals: number }>
    }
    const sysPending = q2.pending.find((p) => p.id === sysCycle.proposalId)!
    expect(sysPending.requiredApprovals).toBe(2)

    // 1st operator (alice) approves -> partial 1-of-2 pending response, NOT approved yet
    const a1Res = await app.request(`/evolution/approve/${sysCycle.proposalId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-a' },
      body: JSON.stringify({ expectedHash: sysPending.artifactHash }),
    })
    expect(a1Res.status).toBe(200)
    const a1 = (await a1Res.json()) as {
      ok: boolean
      approved: boolean
      pending: boolean
      approvers?: string[]
      requiredApprovals?: number
      governanceProposalId?: string | null
    }
    expect(a1.approved).toBe(false)
    expect(a1.pending).toBe(true)
    expect(a1.approvers).toEqual(['alice'])
    expect(a1.requiredApprovals).toBe(2)
    expect(a1.governanceProposalId ?? null).toBeNull()
    expect(govCalls.length).toBe(0)
    expect(coordinator.getCycle(sysCycle.cycleId)?.state).toBe('APPROVAL_PENDING')

    // 2nd distinct operator (bob) completes quorum -> approved AND forwarded to governance!
    const a2Res = await app.request(`/evolution/approve/${sysCycle.proposalId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-b' },
      body: JSON.stringify({ expectedHash: sysPending.artifactHash }),
    })
    expect(a2Res.status).toBe(200)
    const a2 = (await a2Res.json()) as {
      ok: boolean
      approved: boolean
      pending: boolean
      approvers?: string[]
      requiredApprovals?: number
      governanceProposalId?: string | null
    }
    expect(a2.approved).toBe(true)
    expect(a2.pending).toBe(false)
    expect(a2.approvers).toEqual(['alice', 'bob'])
    expect(a2.requiredApprovals).toBe(2)
    expect(a2.governanceProposalId).toBe('gov_1')
    expect(govCalls.length).toBe(1)
    expect(coordinator.getCycle(sysCycle.cycleId)?.governanceProposalId).toBe('gov_1')
    expect(coordinator.getCycle(sysCycle.cycleId)?.state).toBe('APPROVED')
  }, 15_000)

  test('failing static verification rejects candidate before cluttering the human approval queue', async () => {
    const repo = makeRepo()
    const dbDir = mkdtempSync(join(tmpdir(), 'mira-prop-bad-'))
    dirs.push(repo, dbDir)
    const db = createDatabase(join(dbDir, 't.db'))
    dbs.push(db)
    await migrate(db)
    const bus = new Bus()

    const app = new Hono<{ Variables: { requestId: string } }>()
    const { coordinator } = mountEvolutionRoutes(app, {
      db,
      bus,
      repoRoot: repo,
      resolveOwner: (tok) => (tok === 'tok-a' ? 'alice' : undefined),
      resolveRole: () => 'operator',
    })

    const res = await coordinator.runCycle({
      failure: 'broken typescript patch',
      patch: BROKEN_TS_PATCH,
      changedFiles: ['src/widget.ts'],
    })
    expect(res.state).toBe('REJECTED')
    expect(res.verdict).toBe('rejected')

    const qRes = await app.request('/evolution/approvals')
    const qBody = (await qRes.json()) as { count: number }
    expect(qBody.count).toBe(0)
  }, 15_000)

  test('generation promote preserves 1-of-2 approval across two distinct operators for local-tier candidates', async () => {
    const repo = makeRepo()
    const dbDir = mkdtempSync(join(tmpdir(), 'mira-prop-gen-'))
    dirs.push(repo, dbDir)
    const db = createDatabase(join(dbDir, 't.db'))
    dbs.push(db)
    await migrate(db)
    const bus = new Bus()

    const app = new Hono<{ Variables: { requestId: string } }>()
    const { lineageStore } = mountEvolutionRoutes(app, {
      db,
      bus,
      repoRoot: repo,
      requireAuth: true,
      resolveOwner: (tok) => (tok === 'tok-a' ? 'alice' : tok === 'tok-b' ? 'bob' : undefined),
      resolveRole: () => 'operator',
    })

    const gen = lineageStore.createCandidate({
      strategyArm: 'arm_local_test',
      title: 'Local improvement',
      summary: 'small comment optimization [model tier: local]',
      targetFile: 'src/widget.ts',
      patch: VALID_PATCH,
      status: 'promoted_pending_approval',
      trainScore: 0.9,
      heldOutScore: 0.85,
      generalizationGap: 0.05,
      rewardHackingScore: 0,
    })

    // First operator -> HTTP 202 pending 1 of 2
    const p1 = await app.request(`/evolution/generations/${gen.id}/promote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-a' },
      body: JSON.stringify({ expectedHash: gen.patchHash }),
    })
    expect(p1.status).toBe(202)
    const p1Json = (await p1.json()) as {
      ok: boolean
      pending: boolean
      approved: boolean
      approvers: string[]
      requiredApprovals: number
    }
    expect(p1Json.ok).toBe(true)
    expect(p1Json.pending).toBe(true)
    expect(p1Json.approved).toBe(false)
    expect(p1Json.approvers).toEqual(['alice'])
    expect(p1Json.requiredApprovals).toBe(2)

    // Second distinct operator -> HTTP 200 completed and applied
    const p2 = await app.request(`/evolution/generations/${gen.id}/promote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-b' },
      body: JSON.stringify({ expectedHash: gen.patchHash }),
    })
    expect(p2.status).toBe(200)
    const p2Json = (await p2.json()) as { ok: boolean; appliedToWorkspace: boolean }
    expect(p2Json.ok).toBe(true)
    expect(p2Json.appliedToWorkspace).toBe(true)
  })
})
