import { describe, expect, test } from 'bun:test'
import { isProvablyReadOnlyBash } from './readonly-bash.js'

describe('isProvablyReadOnlyBash is fail-closed', () => {
  test.each([
    'ls',
    'ls -la src',
    'cat package.json',
    'head -n 5 README.md',
    'tail -n 20 log.txt',
    'grep -rn "foo bar" src',
    'rg -n TODO src',
    'wc -l src/a.ts',
    'pwd',
    'which bun',
    'git status',
    'git diff',
    'git diff --stat',
    'git log --oneline',
    'git show HEAD',
    'git rev-parse HEAD',
  ])('read-only: %s', (c) => expect(isProvablyReadOnlyBash(c)).toBe(true))

  test.each([
    '',
    '   ',
    'rm -rf x',
    'find . -name x -delete',
    'find . -type f',
    'sort -o out.txt in.txt',
    'tsc',
    'eslint --fix src',
    'bun test',
    'npm install',
    'git commit -m x',
    'git checkout main',
    'git branch newbranch',
    'git push',
    'git -c core.pager=x status',
    'git diff --output=patch.diff',
    'git log --output=x',
    'git diff --ext-diff',
    'rg --pre ./evil.sh foo',
    'cat a > b',
    'cat a >> b',
    'ls; rm x',
    'ls && rm x',
    'ls | tee x',
    'cat $(whoami)',
    'cat `whoami`',
    'ls\nrm x',
    'cat a\\ b',
    'echo hi',
  ])('mutating or unknown: %j', (c) => expect(isProvablyReadOnlyBash(c)).toBe(false))

  test('non-string input is never read-only', () => {
    expect(isProvablyReadOnlyBash(undefined)).toBe(false)
    expect(isProvablyReadOnlyBash(42)).toBe(false)
    expect(isProvablyReadOnlyBash({ command: 'ls' })).toBe(false)
  })
})
