import { describe, test, expect } from 'bun:test'
import { excerptHeadTail } from './benchmarks.js'

describe('excerptHeadTail', () => {
  test('short answers are kept whole', () => {
    expect(excerptHeadTail('abc')).toBe('abc')
  })
  test('long answers keep the start and the end (where appended notes live)', () => {
    const note = '[Mira: ... Treat the change as NOT applied.]'
    const out = excerptHeadTail('A'.repeat(2000) + note)
    expect(out.startsWith('AAA')).toBe(true)
    expect(out.endsWith(note)).toBe(true)
    expect(out.length).toBeLessThan(700)
  })
})
