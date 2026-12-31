import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { SystemRollbackManager } from './system-rollback.js'
import { ImprovementLedger } from './ledger.js'
import { EvolutionObserver } from './observer.js'
import { EvolutionCoordinator } from './coordinator.js'
import type { GovernanceGateLike } from '../patching/governance/index.js'
import { HumanApprovedGate } from './approval-test-support.js'

const PATCH = [
  '--- a/src/widget.ts',
  '+++ b/src/widget.ts',
  '@@ -1,3 +1,4 @@',
  ' export function add(a: number, b: number): number {',
  '+  // optimized addition',
  '   return a + b',
  ' }',
].join('\n')

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mira-gov-fail-'))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(
    join(dir, 'src', 'widget.ts'),
    'export function add(a: number, b: number): number {\n  return a + b\n}\n',
  )
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }))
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

describe('coordinator: governance submission failure', () => {
  const dirs: string[] = []
  let db: MiraDB | null = null
  beforeEach(() => {
    process.env.MIRA_NO_AUTOPROVISION = '1'
  })
  afterEach(() => {
    try {
      db?.sqlite.close()
    } catch {}
    db = null
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  async function setup(governance: GovernanceGateLike) {
    const r = repo()
    const dbDir = mkdtempSync(join(tmpdir(), 'mira-gov-db-'))
    dirs.push(r, dbDir)
    db = createDatabase(join(dbDir, 't.db'))
    await migrate(db)
    const bus = new Bus()
    const observer = new EvolutionObserver({ bus })
    const coordinator = new EvolutionCoordinator({
      db,
      bus,
      approvalGate: new HumanApprovedGate({ bus }),
      observer,
      ledger: new ImprovementLedger(db, bus),
      systemRollback: new SystemRollbackManager({}),
      repoRoot: r,
      governance,
    })
    return coordinator
  }

  test('a verified candidate whose submission throws is recorded, never promoted', async () => {
    let calls = 0
    const governance = {
      async createProposal() {
        calls++
        throw new Error('governance store offline')
      },
    } as unknown as GovernanceGateLike
    const coordinator = await setup(governance)

    const res = await coordinator.runCycle({
      failure: 'widget add is slow in src/widget.ts',
      evidence: { p95Ms: 4000 },
      patch: PATCH,
      changedFiles: ['src/widget.ts'],
    })

    expect(calls).toBe(1)
    expect(res.governanceProposalId ?? null).toBeNull()
    expect(res.state).not.toBe('PROMOTED')
    const saved = coordinator.getCycle(res.cycleId)
    expect(saved?.governanceProposalId ?? null).toBeNull()
    expect(saved?.failureReason ?? '').toContain('governance submission failed')
    expect(saved?.failureReason ?? '').toContain('governance store offline')
  })

  test('a healthy governance gate receives the proposal and its id is stored', async () => {
    const governance = {
      async createProposal() {
        return { id: 'gov_1', metadata: { artifactHash: 'h1' } }
      },
    } as unknown as GovernanceGateLike
    const coordinator = await setup(governance)
    const res = await coordinator.runCycle({
      failure: 'widget add is slow in src/widget.ts',
      evidence: { p95Ms: 4000 },
      patch: PATCH,
      changedFiles: ['src/widget.ts'],
    })
    expect(res.governanceProposalId).toBe('gov_1')
    expect(coordinator.getCycle(res.cycleId)?.governanceProposalId).toBe('gov_1')
  })
})
