import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { WorkspaceManager } from '../workspace/manager.js'
import { confineToolPath, WorkspaceConfinementError } from '../workspace/permissions.js'
import { CoordinationHub, createSqliteCoordinationStore } from '../agents/coordination.js'
import { KnowledgeBase } from '../learning/knowledge.js'
import { provenanceDimensions } from '../memory/provenance.js'
import { LoopGuard, createSqliteLoopGuardStore } from './loop-guard.js'
import { ImprovementLedger } from './ledger.js'
import { createExperiment, cleanupExperiment } from './experiment.js'
import { verify } from './verifier.js'
import { evaluate } from './evaluator.js'
import { ApprovalGate } from './approval.js'
import { RiskEngine } from './risk.js'
import { AutonomyLevels } from './autonomy.js'
import {
  SystemRollbackManager,
  createSqliteSystemRollbackStore,
} from './system-rollback.js'
import { RollbackManager } from './rollback.js'
import { EVOLUTION_SNAPSHOT_SESSION } from '../patching/applier.js'
import type { ImprovementProposal } from './proposal.js'

describe('RTVE-1 Milestone End-to-End Acceptance Scenario (§11)', () => {
  let tmpRoot: string
  let dbPath: string
  let repoDir: string
  let otherDir: string
  let db: MiraDB
  let origNodeEnv: string | undefined

  beforeEach(async () => {
    origNodeEnv = process.env.NODE_ENV
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-rtve1-e2e-'))
    dbPath = path.join(tmpRoot, 'mira.db')
    repoDir = path.join(tmpRoot, 'target-repo')
    otherDir = path.join(tmpRoot, 'outside-repo')
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
    fs.mkdirSync(otherDir, { recursive: true })
    fs.writeFileSync(
      path.join(repoDir, 'src', 'engine.ts'),
      'export function compute(x: number): number { return x * 2 }\n',
      'utf-8',
    )
    fs.writeFileSync(path.join(otherDir, 'secret.txt'), 'forbidden', 'utf-8')

    db = createDatabase(dbPath)
    await migrate(db)
  })

  afterEach(() => {
    if (origNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = origNodeEnv
    try {
      db.sqlite?.close()
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  test('rejects defective candidate, blocks self-approval, restores coherent system state, retains evidence, and prevents retry loop across restart', async () => {
    const bus = new Bus()

    // 1. Workspace & Coordination boundaries
    const wsManager = new WorkspaceManager({
      db,
      storageDir: path.join(tmpRoot, 'workspaces'),
    })
    const ws = wsManager.allocateForSession({
      repositoryPath: repoDir,
      sessionId: 'rtve1-sess',
      agentId: 'coder',
      projectId: 'rtve1-proj',
      ownerId: 'operator-1',
    })
    const hub = new CoordinationHub({ store: createSqliteCoordinationStore(db) })
    const claim = hub.claimTask({
      taskId: 'rtve1-fix-1',
      owner: 'agent-coder',
      files: [path.join(ws.workingDirectory, 'src', 'engine.ts')],
    })
    expect(claim.ok).toBe(true)
    expect(() =>
      confineToolPath(ws, path.join(otherDir, 'secret.txt'), 'read'),
    ).toThrow(WorkspaceConfinementError)

    // 2. Memory trust discipline: user-stated stays 0.75 uncorroborated, never 1.0 verified
    const kb = new KnowledgeBase({ db, bus })
    const userMem = await kb.store({
      tier: 'semantic',
      source: 'user',
      title: 'Engine invariant',
      content: 'compute(x) must preserve double scaling',
      sourceKind: 'user-stated',
      userQuote: 'preserve double scaling',
      userUtterances: ['Make sure you preserve double scaling in compute(x)'],
      requireQuoteOrigin: true,
    })
    expect(userMem.provenance).toBe('user-stated')
    expect(userMem.confidence).toBe(0.75)
    expect(provenanceDimensions(userMem).claimVerification).toBe('uncorroborated')

    // 3. Defective software improvement enters Evolution pipeline
    const defectiveFailure = 'TypeError: compute returned NaN for input 4 on engine pipeline'
    const loopStore = createSqliteLoopGuardStore(db)
    const loopGuard = new LoopGuard({ store: loopStore, cooldownMs: 60_000, maxAttempts: 2 })
    const t0 = Date.now()
    const firstAttempt = loopGuard.check(defectiveFailure, { file: 'src/engine.ts' }, t0)
    expect(firstAttempt.allowed).toBe(true)

    const defectiveProposal: ImprovementProposal = {
      id: 'prop_rtve1_defective',
      title: 'Defective optimization to compute()',
      type: 'fix',
      risk: 'medium',
      priority: 'P0',
      affectedEngine: 'evolution',
      evidence: { failure: defectiveFailure },
      expectedImpact: 'Fixes computation speed',
      cause: 'Unchecked math change',
      confidence: 0.6,
      createdBy: 'agent:coder',
      rollbackPlan: {
        strategy: 'snapshot',
        steps: ['restore src/engine.ts snapshot', 'rollback evolution engine'],
        lossless: true,
      },
      createdAt: Date.now(),
    }

    // Create candidate tree & corrupt the candidate behavior
    const candidateTree = path.join(tmpRoot, 'candidate-tree')
    fs.mkdirSync(path.join(candidateTree, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(candidateTree, 'src', 'engine.ts'),
      'export function compute(x: number): number { return Number.NaN }\n',
      'utf-8',
    )

    const experiment = createExperiment(
      defectiveProposal,
      'export function compute(x: number): number { return Number.NaN }',
    )

    try {
      // Independent verification + behavioral regression gate rejects defective candidate
      const verification = await verify(experiment, {
        treeDir: candidateTree,
        category: defectiveProposal.affectedEngine,
        behavioralChecks: [
          {
            name: 'compute-double-invariant',
            run: () => false, // defective behavior detected
          },
        ],
      })
      expect(verification.verified).toBe(false)
      expect(verification.behavioral.passed).toBe(false)

      const evaluation = evaluate(
        verification,
        {
          successRate: 1.0,
          latencyMs: 50,
          costPerTask: 0.01,
          regressionRate: 0,
          securityViolations: 0,
        },
        {
          successRate: 0.25,
          latencyMs: 55,
          costPerTask: 0.01,
          regressionRate: 0.75,
          securityViolations: 0,
          verified: verification.verified,
          measured: true,
        },
      )
      expect(evaluation.decision).toBe('reject')

      const ledger = new ImprovementLedger(db, bus)
      ledger.remember({
        id: defectiveProposal.id,
        proposal: defectiveProposal,
        verdict: 'rejected',
        evidence: { verification, evaluation } as never,
      })

      // 4. Approval Gate enforces production & non-self-approval rules
      process.env.NODE_ENV = 'production'
      const approvalGate = new ApprovalGate({ bus, allowMockApproval: true })
      const risk = new RiskEngine().assess({
        ...defectiveProposal,
        affectedEngine: 'gateway',
        changedFiles: ['packages/server/src/gateway/engine.ts', 'packages/server/src/gateway/config.ts'],
      })
      expect(risk.level).toBe('medium')
      const reqRes = approvalGate.requestApproval(defectiveProposal, AutonomyLevels.Canary, risk)
      expect(reqRes.approved).toBe(false)
      expect(reqRes.pending).toBe(true)

      // Author cannot approve its own change
      const selfApprove = approvalGate.approve(defectiveProposal.id, {
        owner: 'agent:coder',
        authenticated: true,
        role: 'admin',
      })
      expect(selfApprove.approved).toBe(false)
      expect(selfApprove.reason).toMatch(/authored this proposal/i)

      // 5. Simulate applied change that needs coherent Level 3 system rollback
      const liveFile = path.join(ws.workingDirectory, 'src', 'engine.ts')
      const originalSource = fs.readFileSync(liveFile, 'utf-8')
      db.sqlite
        .prepare(
          'INSERT OR IGNORE INTO sessions (id, title, model, provider, created_at, updated_at, cwd) VALUES (?,?,?,?,?,?,?)',
        )
        .run(EVOLUTION_SNAPSHOT_SESSION, 'evolution', 'm', 'p', Date.now(), Date.now(), ws.workingDirectory)
      db.sqlite
        .prepare(
          'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
        )
        .run('sn_rtve1_1', EVOLUTION_SNAPSHOT_SESSION, 'patch_rtve1', liveFile, originalSource, Date.now())

      let engineVersion = 'v1-good'
      let configFlag = 'safe'
      const sysRollback = new SystemRollbackManager(
        {
          componentVersions: () => ({ evolution: engineVersion }),
        },
        {
          store: createSqliteSystemRollbackStore(db),
        },
      )
      const beforeSnap = sysRollback.capture()
      // Mutate file + engine state to simulate defective deployment
      fs.writeFileSync(liveFile, 'export function compute() { return NaN }\n', 'utf-8')
      engineVersion = 'v2-defective'
      configFlag = 'unsafe'
      const afterSnap = { ...sysRollback.capture(), configHashes: { flag: 'changed' } }
      sysRollback.recordCandidate(defectiveProposal.id, beforeSnap, afterSnap)

      const rbMgr = new RollbackManager({
        db,
        bus,
        ledger,
        loopGuard,
        workspaceRoot: ws.workingDirectory,
        systemRollback: sysRollback,
        verifyFn: async () => ({
          buildPassed: fs.readFileSync(liveFile, 'utf-8') === originalSource && engineVersion === 'v1-good',
          healthPassed: configFlag === 'safe',
          regressionPassed: true,
          errors: [],
        }),
      })
      rbMgr.createRollbackPoint(defectiveProposal.id, ['patch_rtve1'])

      const rbResult = await rbMgr.rollback(defectiveProposal.id, {
        owner: 'operator-2',
        idempotencyKey: 'rtve1-rb-1',
        systemAdapters: {
          engineRollback: async (_name, targetVersion) => {
            engineVersion = targetVersion ?? 'v1-good'
          },
          configRestore: async () => {
            configFlag = 'safe'
            return true
          },
        },
      })

      expect(rbResult.failedFiles).toEqual([])
      expect(rbResult.verification.errors).toEqual([])
      expect(fs.readFileSync(liveFile, 'utf-8')).toBe(originalSource)
      expect(engineVersion).toBe('v1-good')
      expect(configFlag).toBe('safe')
      expect(rbResult.verification.buildPassed).toBe(true)
      expect(rbResult.verification.healthPassed).toBe(true)
      expect(rbResult.success).toBe(true)

      // Exhaust remaining attempt budget before restart
      const secondAttempt = loopGuard.check(defectiveFailure, { file: 'src/engine.ts' }, t0 + 1000)
      expect(secondAttempt.allowed).toBe(false)
      expect(secondAttempt.escalated).toBe(false)
      const escalatedBeforeRestart = loopGuard.check(
        defectiveFailure,
        { file: 'src/engine.ts' },
        t0 + 2000,
      )
      expect(escalatedBeforeRestart.allowed).toBe(false)
      expect(escalatedBeforeRestart.escalated).toBe(true)
    } finally {
      cleanupExperiment(experiment)
    }

    // 6. Simulate process restart (reopen fresh SQLite handle + fresh instances)
    db.sqlite.close()
    const restartedDb = createDatabase(dbPath)
    await migrate(restartedDb)

    try {
      const restartedLedger = new ImprovementLedger(restartedDb)
      const persistedLedger = restartedLedger.get(defectiveProposal.id)
      expect(persistedLedger).toBeDefined()
      expect(persistedLedger!.verdict).toBe('rolledback')

      const restartedSysRb = new SystemRollbackManager(
        {},
        {
          store: createSqliteSystemRollbackStore(restartedDb),
        },
      )
      expect(restartedSysRb.metadata(defectiveProposal.id)).toBeDefined()

      const restartedGuard = new LoopGuard({
        store: createSqliteLoopGuardStore(restartedDb),
        cooldownMs: 60_000,
        maxAttempts: 2,
      })
      const afterRestartAttempt = restartedGuard.check(
        defectiveFailure,
        { file: 'src/engine.ts' },
        t0 + 3000,
      )
      expect(afterRestartAttempt.allowed).toBe(false)
      expect(afterRestartAttempt.escalated).toBe(true)

      const restartedKb = new KnowledgeBase({ db: restartedDb })
      const hits = await restartedKb.retrieve({ query: 'double scaling invariant', minScore: 0.05 })
      expect(hits.length).toBeGreaterThanOrEqual(1)
      expect(hits[0]!.provenance).toBe('user-stated')
      expect(hits[0]!.confidence).toBe(0.75)
    } finally {
      restartedDb.sqlite.close()
    }
  })
})
