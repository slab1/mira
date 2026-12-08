import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prChecks } from './tiers'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function git(dir: string, ...args: string[]) {
  Bun.spawnSync(['git', '-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
}

describe('eval checks honour ctx.cwd (candidate tree, not the live repo)', () => {
  test('no-secrets scans the given directory', async () => {
    const check = prChecks.find((c) => c.id === 'no-secrets')!
    const mk = (content: string) => {
      const d = mkdtempSync(join(tmpdir(), 'evalcwd-'))
      dirs.push(d)
      git(d, 'init', '-q')
      writeFileSync(join(d, 'base.txt'), 'x\n')
      git(d, 'add', '-A')
      git(d, 'commit', '-qm', 'base')
      writeFileSync(join(d, 'new.ts'), content)
      return d
    }
    const ctx = (cwd: string) => ({ tier: 'pr' as const, env: {}, cwd })
    expect((await check.run(ctx(mk('export const a = 1\n')))).passed).toBe(true)
    const bad = await check.run(ctx(mk('const t = "github_pat_' + 'A'.repeat(30) + '"\n')))
    expect(bad.passed).toBe(false)
  })
})
