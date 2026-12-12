import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPullRequestForPatch } from './autopilot.js'

const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd })
  if (r.exitCode !== 0) throw new Error(new TextDecoder().decode(r.stderr))
  return new TextDecoder().decode(r.stdout).trim()
}

const KEYS = ['MIRA_AUTOPILOT', 'MIRA_PR_REPO', 'MIRA_PR_BASE', 'GITHUB_PAT']
let saved: Record<string, string | undefined>
let bare: string
let live: string

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  const seed = mkdtempSync(join(tmpdir(), 'ap-seed-'))
  git(seed, 'init', '-q', '-b', 'main')
  mkdirSync(join(seed, 'src'), { recursive: true })
  writeFileSync(join(seed, 'src/a.ts'), 'export const a = 1\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'init')
  bare = mkdtempSync(join(tmpdir(), 'ap-bare-')) + '/r.git'
  git(tmpdir(), 'clone', '-q', '--bare', seed, bare)
  live = mkdtempSync(join(tmpdir(), 'ap-live-'))
  writeFileSync(join(live, 'marker.txt'), 'untouched')
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const DIFF = `--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-export const a = 1
+export const a = 2
`
const base = () => ({
  repoRoot: live,
  files: ['src/a.ts'],
  painPointId: 'pp1',
  reason: 'r',
  change: DIFF,
  patchId: 'p1',
})

describe('autopilot', () => {
  test('disabled unless MIRA_AUTOPILOT=1', async () => {
    const r = await createPullRequestForPatch(base())
    expect(r.created).toBe(false)
    expect(r.reason).toContain('not enabled')
  })

  test('pushes a branch from a throwaway clone and never touches the live dir', async () => {
    process.env.MIRA_AUTOPILOT = '1'
    process.env.MIRA_PR_REPO = bare
    const r = await createPullRequestForPatch(base())
    // No PAT and no gh in tests: branch is pushed, PR cannot be opened.
    expect(r.created).toBe(false)
    expect(r.reason).toMatch(/branch pushed|PR|gh/)
    const branches = git(bare, 'branch', '--list', 'mira/autopilot/*')
    expect(branches).toContain('mira/autopilot/pp1-')
    const b = branches.split('\n')[0].trim()
    expect(git(bare, 'show', `${b}:src/a.ts`)).toBe('export const a = 2')
    expect(readFileSync(join(live, 'marker.txt'), 'utf8')).toBe('untouched')
    expect(Bun.spawnSync(['ls', '-a', live]).stdout.toString()).not.toContain('.git')
  })

  test('refuses a diff that does not apply, unsafe paths and protected paths', async () => {
    process.env.MIRA_AUTOPILOT = '1'
    process.env.MIRA_PR_REPO = bare
    const drift = await createPullRequestForPatch({ ...base(), change: DIFF.replace('= 1', '= 9') })
    expect(drift.reason).toContain('does not apply')
    const trav = await createPullRequestForPatch({ ...base(), files: ['../x'] })
    expect(trav.reason).toContain('unsafe')
    const multi = await createPullRequestForPatch({ ...base(), files: ['a', 'b'] })
    expect(multi.reason).toContain('exactly one')
    expect(git(bare, 'branch', '--list', 'mira/autopilot/*')).toBe('')
  })

  test('explains when there is no remote to use', async () => {
    process.env.MIRA_AUTOPILOT = '1'
    const r = await createPullRequestForPatch(base())
    expect(r.created).toBe(false)
    expect(r.reason).toContain('MIRA_PR_REPO')
  })
})
