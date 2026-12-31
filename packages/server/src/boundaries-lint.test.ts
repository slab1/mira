/** R9: the boundary lint passes on the repo and catches each rule on a synthetic tree. */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const SCRIPT = resolve(import.meta.dir, '../../../scripts/ci/check-boundaries.js')

function run(root: string, baseline = '[]') {
  const bl = join(root, 'baseline.json')
  writeFileSync(bl, baseline)
  const p = Bun.spawnSync(['node', SCRIPT], {
    env: { ...process.env, MIRA_BOUNDARY_ROOT: root, MIRA_BOUNDARY_BASELINE: bl },
  })
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
}

function tree(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'bnd-'))
  for (const [rel, body] of Object.entries(files)) {
    const f = join(root, 'packages/server/src', rel)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, body)
  }
  return root
}

describe('R9 boundary lint', () => {
  it('passes on the real repository', () => {
    const p = Bun.spawnSync(['node', SCRIPT])
    expect(p.exitCode).toBe(0)
  })

  it('Rule A: HMAC outside the signer fails; inside the signer is fine', () => {
    const bad = tree({ 'evolution/other.ts': "import {createHmac} from 'node:crypto'; createHmac" })
    expect(run(bad).code).toBe(1)
    const ok = tree({ 'evolution/approval-signing.ts': 'createHmac' })
    expect(run(ok).code).toBe(0)
    rmSync(bad, { recursive: true })
    rmSync(ok, { recursive: true })
  })

  it('Rule B: governance importing provider-facing code fails', () => {
    const r = tree({
      'evolution/approval.ts': "import { x } from '../gateway/provider.js'",
      'gateway/provider.ts': 'export const x = 1',
    })
    const out = run(r)
    expect(out.code).toBe(1)
    expect(out.out).toContain('B evolution/approval.ts imports provider-facing')
    rmSync(r, { recursive: true })
  })

  it('Rule C: provider-facing code importing a mutator fails (also dynamic import)', () => {
    const r = tree({
      'gateway/a.ts': "import { ApprovalGate } from '../evolution/approval.js'",
      'gateway/b.ts': "const m = await import('../evolution/rollback.js')",
      'evolution/approval.ts': '',
      'evolution/rollback.ts': '',
    })
    const out = run(r)
    expect(out.code).toBe(1)
    expect(out.out).toContain('C gateway/a.ts')
    expect(out.out).toContain('C gateway/b.ts')
    rmSync(r, { recursive: true })
  })

  it('ratchet: baselined violation passes; stale baseline entry fails', () => {
    const r = tree({
      'gateway/a.ts': "import '../evolution/approval.js'",
      'evolution/approval.ts': '',
    })
    const entry = JSON.stringify(['C gateway/a.ts imports mutator evolution/approval'])
    expect(run(r, entry).code).toBe(0)
    rmSync(r, { recursive: true })
    const clean = tree({ 'gateway/a.ts': '' })
    expect(run(clean, entry).code).toBe(1)
    rmSync(clean, { recursive: true })
  })
})
