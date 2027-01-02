import { describe, expect, test } from 'bun:test'
import { SemanticAssertionPipeline, fuzzyCosineSimilarity } from './semantic-eval.js'

describe('Semantic Evaluation Assertion Pipeline (Gap 48)', () => {
  test('evaluates fuzzy semantic similarity distance instead of strict string matching', () => {
    const pipeline = new SemanticAssertionPipeline(0.5)

    const expected = 'Please implement error handling and input validation.'
    const actual = 'Ensure input validation and robust error handling are implemented properly.'

    const res = pipeline.assertSemanticsMatch(actual, expected)
    expect(res.pass).toBe(true)
    expect(res.similarity).toBeGreaterThan(0.55)

    const unrelated = 'The weather outside is sunny and warm today.'
    const resBad = pipeline.assertSemanticsMatch(unrelated, expected)
    expect(resBad.pass).toBe(false)
  })
})
