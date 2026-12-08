import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { protectedWriteReason } from './apply-guard'
import { Applier } from '../patching/applier'

const dirs: string[] = []
function repo(): string {
  const d = mkdtempSync(join(tmpdir(), 'guard-'))
  dirs.push(d)
  mkdirSync(join(d, 'packages/server/src/auth'), { recursive: true })
  mkdirSync(join(d, 'packages/server/src/tools'), { recursive: true })
  writeFileSync(join(d, 'packages/server/src/auth/roles.ts'), 'export const a = 1\n')
  writeFileSync(join(d, 'packages/server/src/tools/x.ts'), 'export const x = 1\n')
  return d
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('protectedWriteReason', () => {
  test('blocks protected paths and allows ordinary ones', () => {
    const d = repo()
    expect(protectedWriteReason(join(d, 'packages/server/src/auth/roles.ts'), d)).toBeTruthy()
    expect(protectedWriteReason(join(d, 'packages/server/src/tools/x.ts'), d)).toBeNull()
  })

  test('blocks a symlink that resolves into a protected directory', () => {
    const d = repo()
    symlinkSync(join(d, 'packages/server/src/auth'), join(d, 'packages/server/src/tools/link'))
    expect(protectedWriteReason(join(d, 'packages/server/src/tools/link/roles.ts'), d)).toBeTruthy()
  })
})

describe('Applier refuses control-plane targets', () => {
  const patch = (targetFile: string) =>
    ({
      id: 'p1',
      painPointId: 'pp',
      targetFile,
      change: '// note',
    }) as any

  test('direct and via symlink', async () => {
    const d = repo()
    symlinkSync(join(d, 'packages/server/src/auth'), join(d, 'packages/server/src/tools/link'))
    const a = new Applier({}, { rootDir: d })
    for (const t of [
      'packages/server/src/auth/roles.ts',
      'packages/server/src/tools/link/roles.ts',
    ]) {
      const r = await a.apply(patch(t), { verified: true, reason: 'ok' } as any)
      expect(r.applied).toBe(false)
      expect(r.reason).toContain('control-plane')
    }
  })
})

describe('ImprovementEngine refuses control-plane targets', () => {
  test('verify and apply', async () => {
    const { ImprovementEngine } = await import('../learning/improvement')
    const d = repo()
    const eng = new ImprovementEngine({}, { rootDir: d })
    const imp = {
      id: 'i1',
      targetFile: 'packages/server/src/auth/roles.ts',
      reason: 'r',
      proposedChange: '// note',
      kind: 'engine',
      source: 'usage',
      verification: '',
      createdAt: 0,
    } as any
    const v = await eng.verify(imp)
    expect(v.verified).toBe(false)
    expect(v.reason).toContain('control-plane')
    expect(await eng.apply(imp)).toBe(false)
  })
})
