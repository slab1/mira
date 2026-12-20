import { describe, expect, test } from 'bun:test'
import { playbookPatchTargets } from './patch-targets.js'

describe('playbookPatchTargets', () => {
  test('collects ---/+++ paths, strips a/ b/, ignores /dev/null', () => {
    const d =
      '--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n--- a/src/old.ts\n+++ /dev/null\n'
    expect(playbookPatchTargets(d).sort()).toEqual(['src/new.ts', 'src/old.ts'])
  })
  test('collects git headers, rename/copy and Index lines', () => {
    const d =
      'Index: lib/x.ts\ndiff --git a/a.ts b/b.ts\nrename from a.ts\nrename to c.ts\ncopy to d.ts\n'
    expect(playbookPatchTargets(d).sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'lib/x.ts'])
  })
  test('tab-separated timestamps are trimmed; text with no headers yields nothing', () => {
    expect(playbookPatchTargets('--- a/x.ts\t2024-01-01\n')).toEqual(['x.ts'])
    expect(playbookPatchTargets('hello')).toEqual([])
  })
})

describe('playbookPatchTargets resists pathological input', () => {
  test('long tab runs finish quickly', () => {
    const evil = `--- ${'\t'.repeat(50_000)}x\nIndex:\t${'\t'.repeat(50_000)}\ncopy\tto\t${'\t'.repeat(50_000)}\n`
    const t0 = Date.now()
    playbookPatchTargets(evil)
    expect(Date.now() - t0).toBeLessThan(200)
  })
  test('a huge number of lines is capped, not scanned without bound', () => {
    const many = '--- a/x.ts\n'.repeat(200_000)
    const t0 = Date.now()
    expect(playbookPatchTargets(many)).toEqual(['x.ts'])
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})

describe('header variants', () => {
  test('tab after marker is still a header', () => {
    expect(playbookPatchTargets('---\tb/config/x.ts\n+++\tb/config/x.ts\n')).toEqual([
      'config/x.ts',
    ])
  })
  test('four-dash and five-plus lines are content, not headers', () => {
    expect(playbookPatchTargets('----x\n+++++y\n')).toEqual([])
  })
})
