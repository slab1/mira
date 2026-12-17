import { describe, expect, test } from 'bun:test'
import { CORPUS, TASKS, measureRetrieval } from './tool-search-retrieval.js'
import { rankTools } from '../tools/tool-search.js'

describe('tool_search retrieval bench', () => {
  test('every task targets a tool in the corpus', () => {
    const names = new Set(CORPUS.map((t) => t.name))
    for (const t of TASKS) expect(names.has(t.expect)).toBe(true)
  })

  test('ranker stays above the measured floor (regression guard)', () => {
    const r = measureRetrieval()
    expect(r.recallAt5).toBeGreaterThanOrEqual(0.9)
    expect(r.recallAt1).toBeGreaterThanOrEqual(0.7)
    expect(r.mrr).toBeGreaterThanOrEqual(0.8)
  })

  test('known vocabulary gaps are the only misses (no synonym support)', () => {
    expect(
      measureRetrieval()
        .misses.map((m) => m.query)
        .sort(),
    ).toEqual(['why is the app crashing in production', 'will it rain in Lagos tomorrow'])
  })

  test('function words alone match nothing (they used to hit tool names by substring)', () => {
    expect(rankTools(CORPUS, 'what is in the', 5)).toEqual([])
    expect(rankTools(CORPUS, 'on to it', 5)).toEqual([])
  })
})
