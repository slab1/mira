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
