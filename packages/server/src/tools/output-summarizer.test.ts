import { describe, expect, test } from 'bun:test'
import { estimateOutputTokens, summarizeLargeToolOutput } from './output-summarizer.js'

describe('smart tool output summarizer', () => {
  test('leaves outputs below token threshold verbatim', () => {
    const small = 'all tests passed in 12ms'
    const res = summarizeLargeToolOutput(small, { maxTokens: 2000 })
    expect(res.compressed).toBe(false)
    expect(res.text).toBe(small)
    expect(estimateOutputTokens(small)).toBeLessThan(20)
  })

  test('compresses large output while retaining diff files, match counts, test summary, and error lines', () => {
    const parts = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,3 @@',
      'src/app.ts:42: match one',
      'src/util.ts:12: match two',
      'Error: expected true to be false',
      '15 pass 1 fail',
      ...Array.from({ length: 400 }, (_, i) => `verbose log line ${i}: ${'x'.repeat(30)}`),
    ]
    const raw = parts.join('\n')
    const res = summarizeLargeToolOutput(raw, { maxTokens: 500, source: 'subagent:explore' })
    expect(res.compressed).toBe(true)
    expect(res.originalTokens).toBeGreaterThan(500)
    expect(res.summaryTokens).toBeLessThan(res.originalTokens)
    expect(res.diffFiles).toContain('src/app.ts')
    expect(res.matchCount).toBe(2)
    expect(res.errorCount).toBeGreaterThanOrEqual(1)
    expect(res.text).toContain('subagent:explore')
    expect(res.text).toContain('Diff Summary')
    expect(res.text).toContain('Search Matches (2 line(s))')
    expect(res.text).toContain('15 pass 1 fail')
    expect(res.text).toContain('Error: expected true to be false')
  })
})
