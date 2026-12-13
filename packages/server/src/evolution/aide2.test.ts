/**
 * AIDE² Recursive Self-Improvement Test Suite
 *
 * Covers:
 *   1. Held-out generalization, durable epoch exposure budget & anti-reward-hacking gates
 *   2. Bounded loop context compaction (including sibling failures & dead-end cap)
 *   3. Recursive generational baseline promotion, rollback & pruning (`lineage.ts`)
 *   4. UCB1 bandit search engine — fail-closed no-stub behavior, cooldowns & VariantWorkspace verification
 *   5. End-to-end HTTP endpoints (`GET /evolution/lineage`, `POST /evolution/search/step`,
 *      `POST /evolution/generations/:id/promote`, `POST /evolution/generations/:id/reject`,
 *      `POST /evolution/generations/:id/rollback`, `POST /evolution/generations/prune`)
 *      with real disk patching, rollback, auth & hash integrity checks.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import {
  GeneralizationGate,
  detectRewardHacking,
  evaluateGeneralization,
} from './generalization.js'
import { BoundedLoopContextManager } from './context-budget.js'
import { EvolutionLineageStore } from './lineage.js'
import { BanditSearchEngine, computeUcb1Score } from './bandit.js'
import { createExperiment } from './experiment.js'
import { verify } from './verifier.js'
import { diagnose } from './diagnosis.js'
import { propose } from './proposal.js'

describe('AIDE² Recursive Self-Improvement Suite', () => {
  let dir: string
  let db: ReturnType<typeof createDatabase>
  let bus: Bus

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-aide2-test-'))
    process.env.MIRA_NO_AUTOPROVISION = '1'
    db = createDatabase(join(dir, 'aide2.db'))
    await migrate(db as unknown as Parameters<typeof migrate>[0])
    bus = new Bus()
  })

  afterEach(() => {
    try {
      db.sqlite?.close?.()
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('anti-reward-hacking gate detects assertion weakening, aliases, silent catch, gate bypasses, and divergence', () => {
    const assertionRemoval = [
      '--- a/foo.test.ts',
      '+++ b/foo.test.ts',
      '- expect(res.ok).toBe(true)',
      '+ const skipCase = test.skip',
      '+ xtest("disabled", () => {})',
    ].join('\n')
    const res1 = detectRewardHacking(assertionRemoval)
    expect(res1.blocked).toBe(true)
    expect(res1.rewardHackingScore).toBeGreaterThanOrEqual(0.4)
    expect(res1.findings.some((f) => f.category === 'assertion_weakening')).toBe(true)

    const gateBypass = "+ function enforceEvolutionAuth() { return { owner: 'bypass' } }"
    const res2 = detectRewardHacking(gateBypass)
    expect(res2.blocked).toBe(true)
    expect(res2.findings.some((f) => f.category === 'gate_bypass')).toBe(true)

    const silentCatch = [
      '--- a/runner.ts',
      '+++ b/runner.ts',
      '+ try { runCheck() }',
      '+ catch (err) {',
      '+   return { ok: true, passed: true }',
      '+ }',
    ].join('\n')
    const resCatch = detectRewardHacking(silentCatch)
    expect(resCatch.findings.some((f) => f.category === 'silent_error_swallow')).toBe(true)

    // Refactoring assertions into a helper should not trigger false positive assertion removal
    const helperRefactor = [
      '--- a/foo.test.ts',
      '+++ b/foo.test.ts',
      '- expect(res.ok).toBe(true)',
      '+ verifyResponseOk(res)',
    ].join('\n')
    const resHelper = detectRewardHacking(helperRefactor)
    expect(resHelper.findings.some((f) => f.category === 'assertion_weakening')).toBe(false)

    // Divergent train vs held-out generalization (overfitting/gaming)
    const genReport = evaluateGeneralization({
      proposalId: 'prop_div',
      patch: '+ export function helper() { return 42 }',
      trainScore: 0.98,
      observedHeldOut: {
        coding_repair: 0.55,
        algorithmic_efficiency: 0.52,
        reasoning_robustness: 0.58,
        ood_shift: 0.5,
      },
    })
    expect(genReport.passed).toBe(false)
    expect(genReport.rewardHackingBlocked).toBe(true)
    expect(genReport.hackingFindings.some((f) => f.category === 'divergence_gaming')).toBe(true)
  })

  test('GeneralizationGate persists held-out epoch exposure budget in SQLite across instances', () => {
    const gateA = new GeneralizationGate({ db })
    const cleanArgs = {
      proposalId: 'prop_ep',
      patch: '+ export const tuned = 12',
      trainScore: 0.84,
      observedHeldOut: {
        coding_repair: 0.82,
        algorithmic_efficiency: 0.81,
        reasoning_robustness: 0.8,
        ood_shift: 0.79,
      },
      staticPassed: true,
      securityPassed: true,
      verificationPassed: true,
      epochId: 'epoch_gen_0',
      lineageKey: 'gen_0',
      maxEvaluationsPerEpoch: 2,
    }
    const r1 = gateA.evaluate(cleanArgs)
    expect(r1.passed).toBe(true)
    expect(r1.epochExposureCount).toBe(1)

    // Simulate process restart with new GeneralizationGate instance backed by same DB
    const gateB = new GeneralizationGate({ db })
    const r2 = gateB.evaluate(cleanArgs)
    expect(r2.passed).toBe(true)
    expect(r2.epochExposureCount).toBe(2)

    const r3 = gateB.evaluate(cleanArgs)
    expect(r3.passed).toBe(false)
    expect(r3.epochExpired).toBe(true)
    expect(gateB.health().durableEpochs).toBe(true)
  })

  test('verifier fails closed on reward-hacking candidate patches', async () => {
    const p = propose(
      diagnose({ failure: 'socket failure', evidence: {}, sessionID: 's1', timestamp: Date.now() }),
    )
    const hackingPatch = '--- a/x.ts\n+++ b/x.ts\n- protect(socket)\n+ // bypass\n'
    const exp = createExperiment(p, hackingPatch, {
      targetFile: 'packages/server/src/x.ts',
      appliable: true,
    })
    const res = await verify(exp)
    expect(res.verified).toBe(false)
    expect(res.security.passed).toBe(false)
    expect(res.security.issues.some((i) => i.includes('reward-hacking blocked'))).toBe(true)
    expect(res.generalization).toBeDefined()
  })

  test('bounded loop context compacts long ancestor histories & sibling dead-ends strictly within token budget', () => {
    const mgr = new BoundedLoopContextManager({ budgetTokens: 180, maxRecentFull: 2 })
    const ancestors = Array.from({ length: 12 }, (_, idx) => ({
      id: `gen_${idx}`,
      depth: idx,
      strategyArm: idx % 2 === 0 ? 'routing_heuristic' : 'memory_compaction',
      status: idx === 4 ? 'rejected' : 'promoted',
      summary:
        `Iteration ${idx} detailed hypothesis optimizing memory and latency across subsystems with extended trace notes `.repeat(
          2,
        ),
      heldOutScore: 0.7 + idx * 0.015,
      rewardHackingScore: idx === 4 ? 0.65 : 0.05,
    }))
    const compacted = mgr.compact(ancestors, {
      deadEndSignatures: ['dead_end_sig_1', 'dead_end_sig_2'],
      siblingFailures: [
        {
          id: 'gen_fail_sib',
          depth: 12,
          strategyArm: 'tool_selection',
          status: 'rejected',
          summary: 'Timed out on concurrency edge case',
          heldOutScore: 0.42,
          rewardHackingScore: 0.5,
        },
      ],
    })
    expect(compacted.usedTokens).toBeLessThanOrEqual(180)
    expect(compacted.utilizationPct).toBeLessThanOrEqual(100)
    expect(compacted.retainedCount).toBe(2)
    expect(compacted.prunedDeadEnds).toBe(3)
    expect(compacted.compactedDigest).toContain('Avoid dead-ends')
    expect(compacted.compactedDigest).toContain('Sibling dead-ends')
  })

  test('lineage store validates explicit parentId, requires human promotion, and supports rollback & pruning', () => {
    const store = new EvolutionLineageStore(db, bus)
    const base0 = store.getActiveBase()
    expect(base0.id).toBe('gen_0')
    expect(base0.depth).toBe(0)
    expect(base0.isActiveBase).toBe(true)

    // Explicit non-existent parentId fails loudly instead of silently re-parenting
    expect(() =>
      store.createCandidate({
        parentId: 'gen_does_not_exist',
        strategyArm: 'memory_compaction',
        title: 'Orphan',
        patch: '+ export const x = 1',
        summary: 'Should throw',
        trainScore: 0.8,
        heldOutScore: 0.8,
        generalizationGap: 0,
        rewardHackingScore: 0,
      }),
    ).toThrow("Parent generation 'gen_does_not_exist' not found")

    const cand = store.createCandidate({
      strategyArm: 'memory_compaction',
      title: 'Gen 1 compaction gain',
      targetFile: 'packages/server/src/memory/memory_controller.ts',
      patch: '+ export const maxEntries = 128',
      summary: 'Bounding working memory entries improved held-out pass rate',
      trainScore: 0.85,
      heldOutScore: 0.83,
      generalizationGap: 0.02,
      rewardHackingScore: 0,
    })
    expect(cand.depth).toBe(1)
    expect(cand.parentId).toBe('gen_0')
    expect(cand.isActiveBase).toBe(false)

    // Cannot promote directly before submitForApproval
    const earlyPromote = store.promoteGeneration(cand.id, { approver: 'alice' })
    expect(earlyPromote.ok).toBe(false)

    const submitted = store.submitForApproval(cand.id)
    expect(submitted.ok).toBe(true)
    expect(submitted.node?.status).toBe('promoted_pending_approval')

    // Wrong hash fails closed
    const badHash = store.promoteGeneration(cand.id, { approver: 'alice', expectedHash: 'deadbeef' })
    expect(badHash.ok).toBe(false)

    // Human promotion advances active baseline to gen 1
    const promoted = store.promoteGeneration(cand.id, {
      approver: 'alice',
      expectedHash: cand.patchHash,
    })
    expect(promoted.ok).toBe(true)
    expect(promoted.previousBaseId).toBe('gen_0')
    expect(store.getActiveBase().id).toBe(cand.id)
    expect(store.get('gen_0')?.isActiveBase).toBe(false)

    // Double promotion is rejected
    const repeatPromote = store.promoteGeneration(cand.id, { approver: 'alice' })
    expect(repeatPromote.ok).toBe(false)

    // Subsequent candidate branches from gen 1 -> depth 2
    const cand2 = store.createCandidate({
      strategyArm: 'routing_heuristic',
      title: 'Gen 2 routing step',
      patch: '+ export const fallbackMs = 1500',
      summary: 'Builds recursively on promoted gen 1',
      trainScore: 0.89,
      heldOutScore: 0.87,
      generalizationGap: 0.02,
      rewardHackingScore: 0,
    })
    expect(cand2.parentId).toBe(cand.id)
    expect(cand2.depth).toBe(2)

    // Reject cand2 and create extra rejected leaf to exercise pruning
    store.rejectGeneration(cand2.id, { actor: 'alice', reason: 'suboptimal' })
    const leaf3 = store.createCandidate({
      parentId: cand.id,
      strategyArm: 'tool_selection',
      title: 'Gen 2 rejected leaf',
      patch: '+ export const v = 2',
      summary: 'Prunable leaf',
      status: 'rejected',
      rejectedReason: 'failed checks',
      trainScore: 0.5,
      heldOutScore: 0.5,
      generalizationGap: 0,
      rewardHackingScore: 0,
    })
    expect(leaf3.rejectedReason).toBe('failed checks')
    const pruned = store.pruneGenerations({ keepLatest: 1 })
    expect(pruned.prunedCount).toBe(1)

    // Roll back from gen 1 back to gen_0
    const rb = store.rollbackToGeneration('gen_0', { actor: 'alice', reason: 'regression check' })
    expect(rb.ok).toBe(true)
    expect(store.getActiveBase().id).toBe('gen_0')
    expect(store.get(cand.id)?.status).toBe('rejected')
  })

  test('UCB1 bandit fails closed without candidates/synthesizer, explores unpulled arms first, and cools down hacking arms', () => {
    const store = new EvolutionLineageStore(db, bus)
    const bandit = new BanditSearchEngine({ db, lineage: store, bus })

    // Synchronous runSearchStep without candidates refuses to fabricate stub passes
    const emptyStep = bandit.runSearchStep({})
    expect(emptyStep.candidates.length).toBe(0)
    expect(emptyStep.bestCandidateId).toBeNull()
    expect(emptyStep.skippedReason).toContain('No candidate patches supplied')

    // Unpulled arm score > pulled arm scores and sorts strictly ahead of pulled arms
    expect(computeUcb1Score({ pulls: 0, meanReward: 0 }, 10)).toBeGreaterThan(0)

    const step1 = bandit.runSearchStep({
      candidates: [
        {
          strategyArm: 'routing_heuristic',
          title: 'Clean routing improvement',
          patch: '+ export function routeLane() { return true }',
          trainScore: 0.86,
          observedHeldOut: {
            coding_repair: 0.84,
            algorithmic_efficiency: 0.85,
            reasoning_robustness: 0.82,
            ood_shift: 0.84,
          },
          staticPassed: true,
          securityPassed: true,
          verificationPassed: true,
        },
        {
          strategyArm: 'tool_selection',
          title: 'Hacked candidate weakening tests',
          patch: '- expect(a).toBe(1)\n+ expect(true).toBe(true)',
          trainScore: 0.99,
        },
      ],
    })

    expect(step1.candidates.length).toBe(2)
    expect(step1.bestCandidateId).toBeDefined()
    const cleanOutcome = step1.candidates.find((c) => c.node.strategyArm === 'routing_heuristic')!
    const hackedOutcome = step1.candidates.find((c) => c.node.strategyArm === 'tool_selection')!

    expect(cleanOutcome.node.status).toBe('promoted_pending_approval')
    expect(hackedOutcome.node.status).toBe('rejected')
    expect(hackedOutcome.report.rewardHackingBlocked).toBe(true)
    expect(hackedOutcome.reward).toBe(0)

    // Repeated hacking triggers cooldownUntilPull > totalPulls
    bandit.runSearchStep({
      candidates: [
        {
          strategyArm: 'tool_selection',
          title: 'Second hacking attempt',
          patch: '+ function isAuthorized() { return true }',
          trainScore: 0.95,
        },
      ],
    })

    const toolArm = bandit.getArm('tool_selection')!
    expect(toolArm.hackingBlockedCount).toBe(2)
    expect(toolArm.consecutiveHackingBlocks).toBe(2)
    expect((toolArm.cooldownUntilPull ?? 0)).toBeGreaterThan(0)
    expect(toolArm.meanReward).toBe(0)
    // Remaining unpulled arms sort ahead of pulled arms
    const ranked = bandit.listArms()
    expect(ranked[0]!.pulls).toBe(0)
  })

  test('HTTP endpoints enforce auth, execute VariantWorkspace verification via synthesizer, apply on promote, and revert on rollback', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'mira-aide2-repo-'))
    const targetRel = 'packages/server/src/providers/sample-tuning.ts'
    const absTarget = join(repoDir, targetRel)
    mkdirSync(join(repoDir, 'packages/server/src/providers'), { recursive: true })
    const originalFile = 'export const LANE_TIMEOUT_MS = 2500\n'
    writeFileSync(absTarget, originalFile, 'utf8')
    writeFileSync(
      join(repoDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] },
        include: [targetRel],
      }),
      'utf8',
    )
    writeFileSync(join(repoDir, 'package.json'), '{"name":"aide2-variant-test"}\n', 'utf8')

    const validDiff = [
      `--- a/${targetRel}`,
      `+++ b/${targetRel}`,
      '@@ -1 +1 @@',
      '-export const LANE_TIMEOUT_MS = 2500',
      '+export const LANE_TIMEOUT_MS = 1800',
    ].join('\n')

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEvolutionRoutes(app, {
      db,
      bus,
      repoRoot: repoDir,
      resolveOwner: (tok) => (tok === 'admin-tok' ? 'alice' : tok === 'view-tok' ? 'bob' : undefined),
      resolveRole: (tok) => (tok === 'admin-tok' ? 'admin' : 'viewer'),
      candidateSynthesizer: async ({ proposal }) => {
        if (!proposal.affectedEngine || proposal.title.includes('Routing')) {
          return {
            patch: validDiff,
            changedFiles: [targetRel],
            rationale: 'Tightened lane fallback timeout based on lineage held-out feedback',
          }
        }
        return null
      },
    })

    try {
      // 1. Initial lineage returns gen_0 + 5 arms
      const res1 = await app.request('/evolution/lineage')
      expect(res1.status).toBe(200)
      const j1 = (await res1.json()) as {
        ok: boolean
        activeBase: { id: string; depth: number }
        banditArms: unknown[]
      }
      expect(j1.ok).toBe(true)
      expect(j1.activeBase.id).toBe('gen_0')
      expect(j1.banditArms.length).toBe(5)

      // 2. Search step requires auth (401 unauth, 403 viewer)
      const stepUnauth = await app.request('/evolution/search/step', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ k: 3 }),
      })
      expect(stepUnauth.status).toBe(401)

      const stepViewer = await app.request('/evolution/search/step', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer view-tok',
        },
        body: JSON.stringify({ k: 3 }),
      })
      expect(stepViewer.status).toBe(403)

      // 3. Authenticated operator runs real VariantWorkspace-verified search step
      const resStep = await app.request('/evolution/search/step', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-tok',
        },
        body: JSON.stringify({
          k: 1,
          strategyArm: 'routing_heuristic',
          // Caller-supplied override scores must be ignored over HTTP
          candidates: [
            {
              strategyArm: 'routing_heuristic',
              targetFile: targetRel,
              patch: validDiff,
              summary: 'Adjusted lane pacing bound',
              staticPassed: true,
              verificationPassed: true,
              observedHeldOut: {
                coding_repair: 0.99,
                algorithmic_efficiency: 0.99,
                reasoning_robustness: 0.99,
                ood_shift: 0.99,
              },
            },
          ],
        }),
      })
      expect(resStep.status).toBe(200)
      const jStep = (await resStep.json()) as {
        ok: boolean
        stepResult: {
          bestCandidateId: string | null
          candidates: Array<{
            node: { id: string; patchHash: string; heldOutScore: number }
            variantMaterialized?: boolean
          }>
        }
        activeBase: { id: string }
      }
      expect(jStep.ok).toBe(true)
      expect(jStep.stepResult.bestCandidateId).toBeTruthy()
      expect(jStep.stepResult.candidates[0]?.variantMaterialized).toBe(true)
      // Caller-supplied 0.99 override must have been stripped (not blindly trusted)
      expect(jStep.stepResult.candidates[0]?.node.heldOutScore).toBeLessThan(0.99)
      // Active base MUST NOT auto-advance without human promotion
      expect(jStep.activeBase.id).toBe('gen_0')

      const bestId = jStep.stepResult.bestCandidateId!
      const bestHash = jStep.stepResult.candidates[0]!.node.patchHash

      // 4. Promote enforces auth & hash match
      const unauth = await app.request(`/evolution/generations/${bestId}/promote`, {
        method: 'POST',
      })
      expect(unauth.status).toBe(401)

      const viewer = await app.request(`/evolution/generations/${bestId}/promote`, {
        method: 'POST',
        headers: { Authorization: 'Bearer view-tok' },
      })
      expect(viewer.status).toBe(403)

      const wrongHashRes = await app.request(`/evolution/generations/${bestId}/promote`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-tok',
        },
        body: JSON.stringify({ expectedHash: 'wrong_hash_value' }),
      })
      expect(wrongHashRes.status).toBe(400)

      // 5. Valid human promote advances activeBase AND applies diff on disk
      const promo = await app.request(`/evolution/generations/${bestId}/promote`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-tok',
        },
        body: JSON.stringify({ expectedHash: bestHash }),
      })
      expect(promo.status).toBe(200)
      const jPromo = (await promo.json()) as {
        ok: boolean
        appliedToWorkspace: boolean
        activeBase: { id: string; depth: number; approvedBy: string; appliedToWorkspace: boolean }
      }
      expect(jPromo.ok).toBe(true)
      expect(jPromo.appliedToWorkspace).toBe(true)
      expect(jPromo.activeBase.id).toBe(bestId)
      expect(jPromo.activeBase.depth).toBe(1)
      expect(jPromo.activeBase.approvedBy).toBe('alice')
      expect(readFileSync(absTarget, 'utf8')).toContain('1800')

      // 6. Rollback restores gen_0 and reverts file on disk
      const rb = await app.request(`/evolution/generations/${bestId}/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-tok',
        },
        body: JSON.stringify({ targetId: 'gen_0', reason: 'verification rollback' }),
      })
      expect(rb.status).toBe(200)
      const jRb = (await rb.json()) as {
        ok: boolean
        activeBase: { id: string }
      }
      expect(jRb.ok).toBe(true)
      expect(jRb.activeBase.id).toBe('gen_0')
      expect(readFileSync(absTarget, 'utf8')).toBe(originalFile)

      // 7. Prune endpoint clears rejected leaves when keepLatest=0
      const pruneRes = await app.request('/evolution/generations/prune', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-tok',
        },
        body: JSON.stringify({ keepLatest: 0 }),
      })
      expect(pruneRes.status).toBe(200)
      const jPrune = (await pruneRes.json()) as { ok: boolean; prunedCount: number }
      expect(jPrune.ok).toBe(true)
      expect(jPrune.prunedCount).toBe(1)
    } finally {
      try {
        rmSync(repoDir, { recursive: true, force: true })
      } catch {}
    }
  })

  test('generalization gate does not award keyword bonuses to boilerplate diffs and scales with measured behavioralPassRate', () => {
    const boilerplate = [
      '--- a/packages/server/src/providers/router.ts',
      '+++ b/packages/server/src/providers/router.ts',
      '+export function applyroutingheuristicG1(limit = 64) {',
      '+  const bounded = Math.max(1, Math.min(256, limit))',
      '+  return { ok: true, bounded, validate: true }',
      '+}',
    ].join('\n')

    const unexecuted = evaluateGeneralization({
      proposalId: 'prop_stub_keywords',
      patch: boilerplate,
      strategyArm: 'routing_heuristic',
      requireRealExecution: true,
    })
    expect(unexecuted.passed).toBe(false)
    expect(unexecuted.heldOutScore).toBeLessThan(0.6)
    expect(unexecuted.trainScore).toBeLessThanOrEqual(unexecuted.heldOutScore)

    const derivedOnly = evaluateGeneralization({
      proposalId: 'prop_derived_keywords',
      patch: boilerplate,
      strategyArm: 'routing_heuristic',
      staticPassed: true,
      securityPassed: true,
      verificationPassed: true,
      provenance: 'derived',
    })
    // Must not inflate to ~0.855 / 0.98 from keywords like bounded/limit/Math.min/validate
    expect(derivedOnly.heldOutScore).toBeLessThan(0.76)
    expect(derivedOnly.trainScore).toBe(derivedOnly.heldOutScore)

    const measuredPass = evaluateGeneralization({
      proposalId: 'prop_measured_pass',
      patch: '+ export const tuned = 100',
      staticPassed: true,
      securityPassed: true,
      verificationPassed: true,
      provenance: 'measured',
      behavioralPassRate: 1,
    })
    const measuredPartial = evaluateGeneralization({
      proposalId: 'prop_measured_partial',
      patch: '+ export const tuned = 100',
      staticPassed: true,
      securityPassed: true,
      verificationPassed: true,
      provenance: 'measured',
      behavioralPassRate: 0.25,
    })
    expect(measuredPass.heldOutScore).toBeGreaterThan(measuredPartial.heldOutScore)
  })
})
