import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Applier } from './applier.js'
import { provenanceLine } from './autopilot.js'
import type { Patch } from './patcher.js'

const dirs: string[] = []
function repo(): string {
  const d = mkdtempSync(join(tmpdir(), 'patching-failclosed-'))
  dirs.push(d)
  mkdirSync(join(d, 'packages/server/src/tools'), { recursive: true })
  writeFileSync(join(d, 'packages/server/src/tools/x.ts'), 'export const x = 1\n')
  return d
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const patch = (): Patch =>
  ({
    id: 'p1',
    painPointId: 'pp1',
    targetFile: 'packages/server/src/tools/x.ts',
    reason: 'r',
    change: '// improvement note',
    kind: 'tool',
    createdAt: 0,
  }) as unknown as Patch

describe('Applier writes are an explicit capability', () => {
  test('default Applier refuses to write and leaves the file untouched', async () => {
    const d = repo()
    const f = join(d, 'packages/server/src/tools/x.ts')
    const before = readFileSync(f, 'utf8')
    const r = await new Applier({}, { rootDir: d }).apply(patch(), { verified: true, reason: 'ok' })
    expect(r.applied).toBe(false)
    expect(r.reason).toContain('allowWrite=false')
    expect(readFileSync(f, 'utf8')).toBe(before)
  })

  test('allowWrite:true applies; protected targets are still refused first', async () => {
    const d = repo()
    const a = new Applier({}, { rootDir: d, allowWrite: true })
    expect((await a.apply(patch(), { verified: true, reason: 'ok' })).applied).toBe(true)
    mkdirSync(join(d, 'packages/server/src/auth'), { recursive: true })
    writeFileSync(join(d, 'packages/server/src/auth/roles.ts'), 'export const a = 1\n')
    const r = await a.apply(
      { ...patch(), targetFile: 'packages/server/src/auth/roles.ts' },
      { verified: true, reason: 'ok' },
    )
    expect(r.applied).toBe(false)
    expect(r.reason).toContain('control-plane')
  })
})

describe('Applier fails closed when it cannot snapshot a rollback pre-image', () => {
  test('snapshot error with a db supplied: nothing is written', async () => {
    const d = repo()
    const db = {
      sqlite: {
        prepare: () => {
          throw new Error('snapshot store unavailable')
        },
      },
    } as never
    const applier = new Applier({ db }, { rootDir: d, allowWrite: true })
    const before = readFileSync(join(d, 'packages/server/src/tools/x.ts'), 'utf8')
    const r = await applier.apply(patch(), { verified: true, reason: 'ok' })
    expect(r.applied).toBe(false)
    expect(r.reason).toContain('pre-apply snapshot failed')
    expect(readFileSync(join(d, 'packages/server/src/tools/x.ts'), 'utf8')).toBe(before)
  })

  test('no db supplied (disposable variant copy): still applies', async () => {
    const d = repo()
    const r = await new Applier({}, { rootDir: d, allowWrite: true }).apply(patch(), {
      verified: true,
      reason: 'ok',
    })
    expect(r.applied).toBe(true)
    expect(readFileSync(join(d, 'packages/server/src/tools/x.ts'), 'utf8')).toContain(
      'improvement note',
    )
  })
})

describe('autopilot PR provenance text states only what is true', () => {
  test('governance', () => {
    expect(provenanceLine('governance')).toContain('Passed the Mira governance gate')
  })
  test('direct apply says no approval is recorded', () => {
    const t = provenanceLine('direct-apply')
    expect(t).toContain('NO governance approval is recorded')
    expect(t).not.toContain('Passed the Mira governance gate')
  })
  test('unknown never claims approval', () => {
    const t = provenanceLine()
    expect(t).toContain('not recorded')
    expect(t.toLowerCase()).not.toContain('approved through')
  })
})

describe('PatchingEngine default applier is fail-closed', () => {
  test('patching.applier refuses direct writes unless allowDirectApply is enabled', async () => {
    const { PatchingEngine } = await import('./index.js')
    const d = repo()
    const f = join(d, 'packages/server/src/tools/x.ts')
    const before = readFileSync(f, 'utf8')
    const prevEnv = process.env.MIRA_ALLOW_DIRECT_PATCH_APPLY
    delete process.env.MIRA_ALLOW_DIRECT_PATCH_APPLY
    try {
      const eng = new PatchingEngine({}, { rootDir: d })
      const r = await eng.applier.apply(patch(), { verified: true, reason: 'ok' })
      expect(r.applied).toBe(false)
      expect(r.reason).toContain('allowWrite=false')
      expect(readFileSync(f, 'utf8')).toBe(before)
    } finally {
      if (prevEnv !== undefined) process.env.MIRA_ALLOW_DIRECT_PATCH_APPLY = prevEnv
    }
  })
})

