import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bus } from '../bus/index.js'
import { ImprovementEngine, type Improvement } from './improvement.js'

const dirs: string[] = []
const TARGET = 'packages/server/src/tools/x.ts'
function repo(): string {
  const d = mkdtempSync(join(tmpdir(), 'improvement-proposal-'))
  dirs.push(d)
  mkdirSync(join(d, 'packages/server/src/tools'), { recursive: true })
  writeFileSync(join(d, TARGET), 'export const x = 1\n')
  return d
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function imp(): Improvement {
  return {
    id: 'imp-1',
    targetFile: TARGET,
    reason: 'test',
    proposedChange: '// improvement note',
    kind: 'tool',
    source: 'usage',
    verification: '',
    createdAt: 0,
  }
}

describe('ImprovementEngine is proposal-only', () => {
  test('propose() and apply() never write the repo, even with dryRun:false', async () => {
    const d = repo()
    const eng = new ImprovementEngine({}, { rootDir: d, dryRun: false })
    const before = readFileSync(join(d, TARGET), 'utf8')
    expect(await eng.propose(imp(), { verified: true, reason: 'ok' })).toBe(true)
    expect(await eng.apply(imp(), { verified: true, reason: 'ok' })).toBe(true)
    expect(readFileSync(join(d, TARGET), 'utf8')).toBe(before)
  })

  test('publishes a "proposed" event with applied:false, never an "applied" event', async () => {
    const d = repo()
    const bus = new Bus()
    const seen: Array<Record<string, unknown>> = []
    bus.subscribeAll((e: { payload?: unknown }) => {
      if (e.payload && typeof e.payload === 'object')
        seen.push(e.payload as Record<string, unknown>)
    })
    const eng = new ImprovementEngine({ bus }, { rootDir: d, dryRun: false })
    await eng.propose(imp(), { verified: true, reason: 'ok' })
    const kinds = seen.map((p) => p.kind)
    expect(kinds).toContain('learning.improvement.proposed')
    expect(kinds).not.toContain('learning.improvement.applied')
    expect(seen.find((p) => p.kind === 'learning.improvement.proposed')?.applied).toBe(false)
  })

  test('unverified, protected or out-of-root targets produce no proposal', async () => {
    const d = repo()
    const eng = new ImprovementEngine({}, { rootDir: d })
    expect(await eng.propose(imp(), { verified: false, reason: 'no' })).toBe(false)
    expect(await eng.propose({ ...imp(), targetFile: null })).toBe(false)
    expect(await eng.propose({ ...imp(), targetFile: '../../etc/passwd' })).toBe(false)
  })

  test('propose() routes verified improvement through EvolutionCoordinator', async () => {
    const d = repo()
    const called: any[] = []
    const coordinator = {
      runCycle: async (input: any) => {
        called.push(input)
        return {
          cycleId: 'cyc-1',
          proposalId: 'prop-1',
          state: 'CANDIDATE_CREATED',
          verdict: 'pending',
          loopBlocked: false,
          synthesized: true,
          completedAt: Date.now(),
        }
      },
    } as unknown as import('../evolution/coordinator.js').EvolutionCoordinator

    const eng = new ImprovementEngine({ coordinator }, { rootDir: d })
    const res = await eng.propose(imp(), { verified: true, reason: 'ok' })
    expect(res).toBe(true)
    expect(called).toHaveLength(1)
    expect(called[0].failure).toBe(imp().reason)
    expect(called[0].patch).toBe(imp().proposedChange)
    expect(called[0].changedFiles).toEqual([TARGET])
  })
})
