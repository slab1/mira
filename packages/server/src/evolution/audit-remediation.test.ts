import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { MetricsCollector } from '../metrics.js'
import { EngineRegistry } from '../engines/registry.js'
import { EvolutionEngine } from '../engines/evolution.js'
import { ToolEngine } from '../engines/tool.js'
import { ShadowMira } from '../shadow/shadow.js'
import { CanaryManager } from '../canary/canary.js'
import { EvolutionObserver } from './observer.js'
import { investigate } from './diagnosis.js'
import { createExperiment } from './experiment.js'
import { verify } from './verifier.js'
import { evaluate } from './evaluator.js'
import { ImprovementLedger } from './ledger.js'
import { RollbackManager } from './rollback.js'
import { SystemRollbackManager, type SystemStateSnapshot } from './system-rollback.js'
import { EvolutionCoordinator } from './coordinator.js'
import { EvolutionMemory } from '../memory-evolution/evolution-memory.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import type { ImprovementProposal } from './proposal.js'
import { HumanApprovedGate } from './approval-test-support.js'

function initTempGitRepo(prefix = 'mira-audit-remed-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(
    join(dir, 'src', 'widget.ts'),
    `export function add(a: number, b: number): number {\n  return a + b\n}\n`,
    'utf-8',
  )
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'tmp-mira-test', version: '1.0.0' }, null, 2),
    'utf-8',
  )
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
      include: ['src/**/*.ts'],
    }),
    'utf-8',
  )
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@mira.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Mira Test'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function makeProposal(
  id: string,
  overrides: Partial<ImprovementProposal> = {},
): ImprovementProposal {
  return {
    id,
    title: `Proposal ${id}`,
    type: 'fix',
    risk: 'low',
    priority: 'P1',
    affectedEngine: 'tool',
    evidence: { note: 'audit test' },
    expectedImpact: 'improve latency',
    cause: 'hot loop allocation',
    confidence: 0.85,
    createdAt: Date.now(),
    createdBy: 'test-operator',
    rollbackPlan: {
      strategy: 'snapshot',
      steps: ['revert snapshot'],
      lossless: true,
    },
    ...overrides,
  }
}

const VALID_WIDGET_PATCH = [
  '--- a/src/widget.ts',
  '+++ b/src/widget.ts',
  '@@ -1,3 +1,4 @@',
  ' export function add(a: number, b: number): number {',
  '+  // optimized addition',
  '   return a + b',
  ' }',
].join('\n')

describe('Mira Evolution Module Audit Remediation — 10 Regression Tests', () => {
  let tmpDirs: string[] = []
  let openDbs: MiraDB[] = []

  const trackDir = (d: string) => {
    tmpDirs.push(d)
    return d
  }

  const createTestDb = async () => {
    const dir = trackDir(mkdtempSync(join(tmpdir(), 'mira-audit-db-')))
    const db = createDatabase(join(dir, 'audit.db'))
    await migrate(db)
    openDbs.push(db)
    return { dir, db }
  }

  beforeEach(() => {
    process.env.MIRA_NO_AUTOPROVISION = '1'
  })

  afterEach(() => {
    for (const db of openDbs) {
      try {
        db.sqlite.close()
      } catch {}
    }
    openDbs = []
    for (const d of tmpDirs) {
      try {
        rmSync(d, { recursive: true, force: true })
      } catch {}
    }
    tmpDirs = []
  })

  test('1. Investigation without a patch cannot become verified or pass evaluation', async () => {
    const repo = trackDir(initTempGitRepo())
    const { db } = await createTestDb()
    const bus = new Bus()
    const observer = new EvolutionObserver({ bus })
    const ledger = new ImprovementLedger(db, bus)

    const prop = makeProposal('prop_inv_only')
    const exp = createExperiment(prop, 'plain prose note, not a unified diff')
    expect(exp.appliable).toBe(false)

    const verification = await verify(exp, { treeDir: repo, runStatic: false })
    expect(verification.verified).toBe(false)
    expect(verification.kind).toBe('investigation')
    expect(verification.benchmark?.provenance).toBe('unavailable')

    const evalRes = evaluate(verification, {
      successRate: 0.87,
      latencyMs: 12000,
      costPerTask: 0.18,
      regressionRate: 0.04,
      securityViolations: 0,
    })
    expect(evalRes.decision).toBe('blocked')

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEvolutionRoutes(app, {
      db,
      bus,
      approvalGate: new HumanApprovedGate({ bus }),
      observer,
      ledger,
      repoRoot: repo,
      resolveOwner: () => 'alice',
      resolveRole: () => 'operator',
    })

    const res = await app.request('/evolution/observe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({
        failure: 'tool execution timeout without patch',
        evidence: { context: 'no patch attached' },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ledger?: { verdict?: string }
      verification?: { verified?: boolean }
      evaluation?: { decision?: string }
      shadow?: { source?: string }
    }
    expect(body.ledger?.verdict).toBe('investigation')
    expect(body.verification?.verified).toBe(false)
    expect(body.evaluation?.decision).toBe('blocked')
    expect(body.shadow?.source).toBe('skipped')
  })

  test('2. Candidate materialization failure blocks evolution instead of proceeding', async () => {
    const repo = trackDir(initTempGitRepo())
    const { db } = await createTestDb()
    const bus = new Bus()
    const observer = new EvolutionObserver({ bus })
    const ledger = new ImprovementLedger(db, bus)

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEvolutionRoutes(app, {
      db,
      bus,
      approvalGate: new HumanApprovedGate({ bus }),
      observer,
      ledger,
      repoRoot: repo,
      resolveOwner: () => 'alice',
      resolveRole: () => 'operator',
    })

    // Conflicting hunk against an existing repo file passes buildCandidatePatch
    // structural validation but fails VariantWorkspace.materialize().
    const corruptHunkPatch = [
      '--- a/src/widget.ts',
      '+++ b/src/widget.ts',
      '@@ -1,3 +1,3 @@',
      '-export function doesNotMatchAtAll(): void {',
      '+export function replaced(): void {',
      '   return',
      ' }',
      '',
    ].join('\n')

    const res = await app.request('/evolution/observe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({
        failure: 'latency spike in widget',
        patch: corruptHunkPatch,
        changedFiles: ['src/widget.ts'],
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      candidate?: { real?: boolean; variantMaterialized?: boolean }
      verification?: { verified?: boolean; blocked?: boolean }
      ledger?: { verdict?: string }
      evaluation?: { decision?: string }
      note?: string
    }
    expect(body.candidate?.real).toBe(true)
    expect(body.candidate?.variantMaterialized).toBe(false)
    expect(body.verification?.blocked).toBe(true)
    expect(body.verification?.verified).toBe(false)
    expect(body.ledger?.verdict).toBe('materialization_blocked')
    expect(body.evaluation?.decision).toBe('blocked')
    expect(body.note).toContain('materialization')
  })

  test('3. Synthetic or heuristic verifier/shadow scores cannot satisfy measured-improvement gate', async () => {
    const repo = trackDir(initTempGitRepo())
    const prop = makeProposal('prop_heuristic')
    const exp = createExperiment(prop, VALID_WIDGET_PATCH, {
      appliable: true,
      targetFile: 'src/widget.ts',
    })
    const verification = await verify(exp, {
      treeDir: repo,
      runStatic: true,
      behavioralChecks: [{ name: 'ok', run: () => true }],
    })
    expect(verification.verified).toBe(true)

    const baseline = {
      successRate: 0.87,
      latencyMs: 12000,
      costPerTask: 0.18,
      regressionRate: 0.04,
      securityViolations: 0,
    }

    const blockedByHeuristic = evaluate(verification, baseline, {
      successRate: 0.99,
      latencyMs: 500,
      costPerTask: 0.01,
      regressionRate: 0,
      securityViolations: 0,
      verified: true,
      measured: true,
      provenance: 'heuristic',
    })
    expect(blockedByHeuristic.decision).toBe('blocked')
    expect(blockedByHeuristic.provenance).toBe('heuristic')

    const blockedByUnmeasured = evaluate(verification, baseline, {
      successRate: 0.99,
      latencyMs: 500,
      costPerTask: 0.01,
      regressionRate: 0,
      securityViolations: 0,
      verified: true,
      measured: false,
    })
    expect(blockedByUnmeasured.decision).toBe('blocked')

    // ShadowMira refuses 'heuristic' caller-supplied numbers from overriding real benchmarks
    const registry = new EngineRegistry()
    registry.register(new ToolEngine({ count: () => 22 }))
    const bus = new Bus()
    const shadow = new ShadowMira({ registry, bus })
    const shadowRes = await shadow.startShadow('tool', {
      versionSuffix: 'heur',
      successRate: 0.99,
      latencyMs: 100,
      costDelta: -0.1,
      provenance: 'heuristic',
    })
    expect(shadowRes.result.measurementProvenance).not.toBe('caller-supplied')
    // Heuristic input must fall back to an honestly-labelled parity benchmark and
    // none of the caller's fabricated numbers may reach the candidate result.
    // (Asserting verdict !== 'better' was flaky: a parity run compares two live
    // timings, so scheduler noise on a busy CI runner can exceed the +20% gate.)
    expect(shadowRes.result.measurementProvenance).toBe('parity')
    expect(shadowRes.result.candidate.latencyMs).not.toBe(100)
    expect(shadowRes.result.candidate.successRate).not.toBe(0.99)
    shadow.clear()
  })

  test('4. Skipped candidate test suite or missing required target tests cannot count as passing', async () => {
    const repo = trackDir(initTempGitRepo())
    const expLatency = createExperiment(makeProposal('prop_skip'), VALID_WIDGET_PATCH, {
      appliable: true,
      targetFile: 'src/widget.ts',
    })

    // skipTests: true must fail closed
    const skippedRes = await verify(expLatency, {
      treeDir: repo,
      runStatic: false,
      skipTests: true,
    })
    expect(skippedRes.verified).toBe(false)
    expect(skippedRes.behavioral.casesSkipped).toBeGreaterThanOrEqual(1)
    expect(skippedRes.benchmark?.provenance).toBe('unavailable')

    // Probe returning 'skipped' must fail closed
    const probeSkipped = await verify(expLatency, {
      treeDir: repo,
      runStatic: false,
      behavioralChecks: [{ name: 'skipped-probe', run: () => 'skipped' }],
    })
    expect(probeSkipped.verified).toBe(false)
    expect(probeSkipped.behavioral.casesSkipped).toBe(1)

    // Profile requiring target tests (security) with no matching test files in treeDir must fail closed
    const expSec = createExperiment(
      makeProposal('prop_sec_notests', { affectedEngine: 'security', risk: 'medium' }),
      VALID_WIDGET_PATCH,
      { appliable: true, targetFile: 'src/widget.ts' },
    )
    const noTestRes = await verify(expSec, { treeDir: repo, runStatic: true, category: 'security' })
    expect(noTestRes.verified).toBe(false)
    expect(noTestRes.benchmark?.provenance).toBe('unavailable')
  }, 15_000)

  test('5. Canary persists to SQLite across restart, enforces observation window, and reconciles transitional states', async () => {
    const { db } = await createTestDb()
    const bus = new Bus()
    const metrics = new MetricsCollector()
    const ledger = new ImprovementLedger(db, bus)
    const registry = new EngineRegistry()
    registry.register(new ToolEngine({ count: () => 22 }))

    const manager1 = new CanaryManager({
      registry,
      bus,
      ledger,
      metrics,
      db,
      autoRecover: false,
    })

    const started = manager1.startCanary('tool', 25, 60_000, {
      minSamples: 1,
      minWindowMs: 5_000,
    })
    manager1.resolveLane(started.canaryId, 'session-alpha')
    manager1.resolveLane(started.canaryId, 'session-beta')
    manager1.monitor.record(
      started.canaryId,
      {
        success: 0.92,
        errors: 0,
        regression: 0.02,
        latency: 8000,
        cost: 0.14,
        timestamp: Date.now(),
      },
      'canary',
    )

    // Observation window incomplete blocks premature promotion
    const prematureEval = manager1.evaluate(started.canaryId)
    expect(prematureEval.decision).toBe('rollback')
    expect(prematureEval.reason).toContain('observation window incomplete')
    manager1.clear()

    // Seed an interrupted 'promoting' canary and an interrupted 'rolling_back' canary directly in SQLite
    const now = Date.now()
    const baselineJson = JSON.stringify({
      success: 0.87,
      errors: 0,
      regression: 0.04,
      latency: 12000,
      cost: 0.18,
      timestamp: now - 10_000,
    })
    db.sqlite
      .prepare(
        `INSERT INTO evolution_canaries (
          canary_id, candidate_id, candidate_version, parent_version, traffic,
          duration_ms, started_at, expires_at, status, baseline_json, lane,
          min_samples, min_window_ms, executes_candidate, auto_mode, pending_action, updated_at
        ) VALUES (?, 'tool', '0.1.0', '0.1.0', 50, 60000, ?, ?, 'promoting', ?, 'canary', 1, 0, 1, 0, 'promote', ?)`,
      )
      .run('canary_interrupted_promote', now - 10_000, now + 50_000, baselineJson, now)
    db.sqlite
      .prepare(
        `INSERT INTO evolution_canary_samples (canary_id, lane, metrics_json, health, recorded_at)
         VALUES (?, 'canary', ?, 'healthy', ?)`,
      )
      .run(
        'canary_interrupted_promote',
        JSON.stringify({
          success: 0.93,
          errors: 0,
          regression: 0.02,
          latency: 8000,
          cost: 0.12,
          timestamp: now,
        }),
        now,
      )

    db.sqlite
      .prepare(
        `INSERT INTO evolution_canaries (
          canary_id, candidate_id, candidate_version, parent_version, traffic,
          duration_ms, started_at, expires_at, status, baseline_json, lane,
          min_samples, min_window_ms, executes_candidate, auto_mode, pending_action, updated_at
        ) VALUES (?, 'tool', '0.1.0', '0.1.0', 50, 60000, ?, ?, 'rolling_back', ?, 'canary', 1, 0, 1, 0, 'rollback', ?)`,
      )
      .run('canary_interrupted_rollback', now - 10_000, now + 50_000, baselineJson, now)

    // Simulated server restart with fresh CanaryManager on same DB
    const manager2 = new CanaryManager({
      registry,
      bus,
      ledger,
      metrics,
      db,
      autoRecover: false,
    })
    const report = await manager2.recoverOnStartup()
    expect(report.recoveredCount).toBe(3)
    expect(report.resumedTimers).toBe(1)
    expect(report.completedTransitions).toBe(2)

    const recoveredRunning = manager2.get(started.canaryId)
    expect(recoveredRunning?.status).toBe('running')
    expect(manager2.monitor.getSampleCount(started.canaryId)).toBe(1)
    const attr = manager2.getAttribution(started.canaryId)
    expect(attr.routed.canary + attr.routed.default).toBe(2)

    expect(manager2.get('canary_interrupted_promote')?.status).toBe('promoted')
    expect(manager2.get('canary_interrupted_rollback')?.status).toBe('rolledback')
    manager2.clear()
  })

  test('6. System change captures before/after snapshots, diff, and restoration readiness on metadata route', async () => {
    const repo = trackDir(initTempGitRepo())
    const { db } = await createTestDb()
    const bus = new Bus()
    const observer = new EvolutionObserver({ bus })
    const ledger = new ImprovementLedger(db, bus)

    const cfgPath = join(repo, 'mira.json')
    writeFileSync(cfgPath, '{"mode":"v1"}', 'utf-8')

    let configRestored = false
    const sysRb = new SystemRollbackManager(
      {
        componentVersions: () => ({ tool: '0.1.0' }),
        dependencyVersions: () => ({ hono: '4.0.0' }),
        configPaths: [cfgPath],
        migrationState: () => ({ schema: 'v1' }),
      },
      {
        adapters: {
          configRestore: async () => {
            configRestored = true
            return true
          },
        },
      },
    )

    // Wrap capture so the second capture (post-change) observes an updated config file
    const origCapture = sysRb.capture.bind(sysRb)
    let callIdx = 0
    sysRb.capture = (now?: number): SystemStateSnapshot => {
      callIdx++
      if (callIdx === 2) {
        writeFileSync(cfgPath, '{"mode":"v2"}', 'utf-8')
      }
      return origCapture(now)
    }

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEvolutionRoutes(app, {
      db,
      bus,
      approvalGate: new HumanApprovedGate({ bus }),
      observer,
      ledger,
      repoRoot: repo,
      systemRollback: sysRb,
      resolveOwner: () => 'alice',
      resolveRole: () => 'operator',
    })

    const obsRes = await app.request('/evolution/observe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({
        failure: 'config tuning',
        patch: VALID_WIDGET_PATCH,
        changedFiles: ['src/widget.ts'],
      }),
    })
    expect(obsRes.status).toBe(200)
    const obsBody = (await obsRes.json()) as { proposal?: { id: string } }
    const pid = obsBody.proposal!.id

    const metaRes = await app.request(`/evolution/rollback/${pid}/metadata`)
    expect(metaRes.status).toBe(200)
    const metaBody = (await metaRes.json()) as {
      hasAfterSnapshot: boolean
      restorationReadiness: {
        ready: boolean
        changedConfig: string[]
        missingAdapters: string[]
      }
      metadata: {
        afterCaptured: boolean
        changedConfig: string[]
      }
    }
    expect(metaBody.hasAfterSnapshot).toBe(true)
    expect(metaBody.metadata.afterCaptured).toBe(true)
    expect(metaBody.metadata.changedConfig).toContain(cfgPath)
    expect(metaBody.restorationReadiness.changedConfig).toContain(cfgPath)
    expect(metaBody.restorationReadiness.ready).toBe(true)
    expect(metaBody.restorationReadiness.missingAdapters).toEqual([])
    expect(configRestored).toBe(false)
  })

  test('7. Missing system restoration adapter fails closed before promotion; present adapters restore & verify rollback', async () => {
    const { db } = await createTestDb()
    const bus = new Bus()
    const ledger = new ImprovementLedger(db, bus)
    const sysRb = new SystemRollbackManager({})

    const before: SystemStateSnapshot = {
      timestamp: 1000,
      components: { tool: { version: '0.1.0' } },
      dependencies: { depA: '1.0.0' },
      configHashes: { '/tmp/cfg.json': 'hash_v1' },
      migrationState: { core: 'v1' },
    }
    const after: SystemStateSnapshot = {
      timestamp: 2000,
      components: { tool: { version: '0.1.0' } },
      dependencies: { depA: '2.0.0' },
      configHashes: { '/tmp/cfg.json': 'hash_v2' },
      migrationState: { core: 'v2' },
    }
    sysRb.recordCandidate('prop_sys_1', before, after)

    // Without adapters -> fails closed
    const unready = sysRb.verifyRestorationReadiness('prop_sys_1')
    expect(unready.ready).toBe(false)
    expect(unready.missingAdapters).toEqual([
      'dependencyRestore(depA)',
      'configRestore(/tmp/cfg.json)',
      'migrationRecover(schema)',
    ])

    // With all required adapters -> ready & rollback restores everything
    let depRestored = false
    let cfgRestored = false
    let migRecovered = false
    const adapters = {
      dependencyRestore: async () => {
        depRestored = true
        return true
      },
      configRestore: async () => {
        cfgRestored = true
        return true
      },
      migrationRecover: async () => {
        migRecovered = true
        return { ok: true, detail: 'reverted schema to v1' }
      },
    }
    expect(sysRb.verifyRestorationReadiness('prop_sys_1', adapters).ready).toBe(true)

    ledger.remember({
      id: 'prop_sys_1',
      proposal: makeProposal('prop_sys_1'),
      verdict: 'promoted',
      evidence: null,
    })
    const rbMgr = new RollbackManager({
      workspaceRoot: tmpdir(),
      db,
      bus,
      ledger,
      systemRollback: sysRb,
      systemAdapters: adapters,
      verifyFn: async () => ({
        buildPassed: true,
        healthPassed: true,
        regressionPassed: true,
        errors: [],
      }),
    })
    rbMgr.createRollbackPoint('prop_sys_1')
    const rbRes = await rbMgr.rollback('prop_sys_1', { verify: true })
    expect(rbRes.success).toBe(true)
    expect(rbRes.systemRollback?.success).toBe(true)
    expect(depRestored).toBe(true)
    expect(cfgRestored).toBe(true)
    expect(migRecovered).toBe(true)
    expect(ledger.get('prop_sys_1')?.verdict).toBe('rolledback')
  })

  test('8. Immutable append-only ledger preserves all transitions, blocks SQL mutation via triggers, and detects chain tampering', async () => {
    const { db } = await createTestDb()
    const bus = new Bus()
    const ledger = new ImprovementLedger(db, bus)
    const prop = makeProposal('prop_chain_1')

    ledger.remember({
      id: prop.id,
      proposal: prop,
      verdict: 'pending_approval',
      actor: 'system',
      evidence: { step: 1 },
    })
    ledger.remember({
      id: prop.id,
      proposal: prop,
      verdict: 'verified',
      actor: 'verifier',
      artifactHash: 'hash_abc123',
      evidence: { step: 2 },
    })
    ledger.remember({
      id: prop.id,
      proposal: prop,
      verdict: 'promoted',
      actor: 'alice',
      approvalReceipt: 'rcpt_999',
      evidence: { step: 3 },
    })

    const rbMgr = new RollbackManager({
      workspaceRoot: tmpdir(),
      db,
      bus,
      ledger,
      verifyFn: async () => ({
        buildPassed: true,
        healthPassed: true,
        regressionPassed: true,
        errors: [],
      }),
    })
    rbMgr.createRollbackPoint(prop.id)
    await rbMgr.rollback(prop.id, { verify: true })

    // Projection reflects latest state, while append-only event log keeps all 4 transitions
    expect(ledger.get(prop.id)?.verdict).toBe('rolledback')
    const history = ledger.history(prop.id)
    expect(history.map((h) => h.verdict)).toEqual([
      'pending_approval',
      'verified',
      'promoted',
      'rolledback',
    ])
    expect(history[0].previousEventHash).toBe('GENESIS')
    expect(history[1].previousEventHash).toBe(history[0].eventHash)
    expect(history[2].previousEventHash).toBe(history[1].eventHash)
    expect(history[3].previousEventHash).toBe(history[2].eventHash)
    expect(ledger.verifyIntegrity().valid).toBe(true)

    // SQLite triggers must abort UPDATE / DELETE on evolution_ledger_events
    expect(() => {
      db.sqlite
        .prepare(`UPDATE evolution_ledger_events SET verdict = 'promoted' WHERE proposal_id = ?`)
        .run(prop.id)
    }).toThrow('immutable append-only')
    expect(() => {
      db.sqlite.prepare(`DELETE FROM evolution_ledger_events WHERE proposal_id = ?`).run(prop.id)
    }).toThrow('immutable append-only')

    // Route exposes history & integrity
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEvolutionRoutes(app, { db, bus, ledger })
    const histRes = await app.request(`/evolution/ledger/${prop.id}/history`)
    expect(histRes.status).toBe(200)
    const histJson = (await histRes.json()) as {
      count: number
      integrity: { valid: boolean }
      events: Array<{ verdict: string }>
    }
    expect(histJson.count).toBe(4)
    expect(histJson.integrity.valid).toBe(true)
    expect(histJson.events.map((e) => e.verdict)).toEqual([
      'pending_approval',
      'verified',
      'promoted',
      'rolledback',
    ])
  })

  test('9. EvolutionEngine.upgrade() refuses bare semver bump, requires verified artifact, and benchmark() probes capability', async () => {
    let ledgerIntact = true
    const evo = new EvolutionEngine({
      proposalCount: () => 3,
      verifyLedgerIntegrity: () => ledgerIntact,
    })

    // Bare upgrade must be refused without mutating version
    const bare = await evo.upgrade()
    expect(bare.upgraded).toBe(false)
    expect(bare.toVersion).toBe('0.1.0')
    expect(evo.version).toBe('0.1.0')

    // Unverified or heuristic artifact must be refused
    expect(
      evo.stageCandidate({
        proposalId: 'p_unverified',
        patchHash: 'abcdef123456',
        verification: { verified: false },
        targetFiles: ['packages/server/src/evolution/candidate.ts'],
      }).staged,
    ).toBe(false)
    expect(
      evo.stageCandidate({
        proposalId: 'p_heuristic',
        patchHash: 'abcdef123456',
        verification: { verified: true, provenance: 'heuristic' },
        targetFiles: ['packages/server/src/evolution/candidate.ts'],
      }).staged,
    ).toBe(false)

    // Verified measured artifact upgrades cleanly and rollback restores baseline
    const staged = evo.stageCandidate({
      proposalId: 'p_real',
      patchHash: '9f8e7d6c5b4a3210',
      verification: { verified: true, provenance: 'measured' },
      targetFiles: ['packages/server/src/evolution/candidate.ts'],
    })
    expect(staged.staged).toBe(true)
    const up = await evo.upgrade()
    expect(up.upgraded).toBe(true)
    expect(up.toVersion).toBe('0.1.1')
    expect(evo.getActiveArtifact()?.proposalId).toBe('p_real')

    const healthyBench = await evo.benchmark()
    expect(healthyBench.successRate).toBe(1)
    expect((healthyBench.details as { mode?: string }).mode).toBe('capability-probe')

    // Failing probe lowers benchmark successRate instead of hardcoding 1.0
    ledgerIntact = false
    const brokenBench = await evo.benchmark()
    expect(brokenBench.successRate).toBeLessThan(1)

    await evo.rollback()
    expect(evo.version).toBe('0.1.0')
    expect(evo.getActiveArtifact()).toBeNull()
  })

  test('10. Failure memory informs causal diagnosis and EvolutionCoordinator closes autonomous loop on degraded heartbeat', async () => {
    const repo = trackDir(initTempGitRepo())
    const { db } = await createTestDb()
    const bus = new Bus()
    const observer = new EvolutionObserver({ bus })
    const ledger = new ImprovementLedger(db, bus)
    const memory = new EvolutionMemory(db, bus)
    const sysRb = new SystemRollbackManager({})

    // Record prior failure so causal diagnosis consults failure history
    memory.remember(
      'rollback',
      { id: 'old_p1', title: 'widget latency regression fix' },
      { reason: 'Naive timeout bump caused cascading retry storm in widget.ts' },
      { confidence: 0.9, evidence: { failure: 'widget latency regression' } },
    )

    const observed = observer.observe(
      'widget latency spike in src/widget.ts',
      { p95Ms: 4200 },
      'sess-mem',
    )
    const priorFailures = memory.findPriorFailures('widget latency', 5)
    expect(priorFailures.length).toBeGreaterThanOrEqual(1)

    const diag = investigate(observed, {
      priorFailures,
      candidateFiles: ['src/widget.ts'],
    })
    expect(diag.consultedFailureHistory).toBe(true)
    expect(diag.priorFailureWarnings.length).toBeGreaterThanOrEqual(1)
    expect(diag.suspectedFiles).toContain('src/widget.ts')

    // Autonomous coordinator wired to observer & synthesizer runs full cycle on degraded heartbeat
    const coordinator = new EvolutionCoordinator({
      db,
      bus,
      observer,
      ledger,
      evolutionMemory: memory,
      systemRollback: sysRb,
      repoRoot: repo,
      candidateSynthesizer: async () => ({
        patch: VALID_WIDGET_PATCH,
        changedFiles: ['src/widget.ts'],
        rationale: 'synthesized optimization avoiding prior retry storm',
      }),
    })

    observer.watchBus()
    coordinator.attachObserver()
    bus.publish({
      type: 'server.heartbeat' as never,
      payload: {
        ok: false,
        degraded: true,
        error: 'widget latency heartbeat degraded',
        changedFiles: ['src/widget.ts'],
      } as never,
      timestamp: Date.now(),
    })

    // Poll deterministically until async coordinator listener finishes its cycle
    for (let i = 0; i < 100 && coordinator.recentCycles(10).length === 0; i++) {
      await Bun.sleep(100)
    }
    coordinator.detachObserver()
    observer.stop()

    const cycles = coordinator.recentCycles(10)
    expect(cycles.length).toBeGreaterThanOrEqual(1)
    const cycle = cycles[0]!
    expect(cycle.diagnosis?.consultedFailureHistory).toBe(true)
    expect(cycle.synthesized).toBe(true)
    expect(cycle.priorFailuresConsulted).toBeGreaterThanOrEqual(1)
    expect(cycle.hasCandidate).toBe(true)
    expect(cycle.variantMaterialized).toBe(true)
    expect(ledger.get(cycle.proposalId)).not.toBeNull()
    expect(readFileSync(join(repo, 'src', 'widget.ts'), 'utf-8')).not.toContain(
      'optimized addition',
    )
  }, 15_000)
})
