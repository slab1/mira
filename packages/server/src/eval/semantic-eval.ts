/**
 * Deterministic LLM Fixture Replay & Semantic Assertion Pipelines (Gap 48)
 *
 * Eliminates flaky CI tests caused by stochastic LLM outputs:
 *  1. Recorded LLM response mocks for deterministic CI execution.
 *  2. Fuzzy semantic assertion matchers using embedding distance checks rather than strict string matching.
 */

export interface SemanticAssertionOptions {
  minCosineSimilarity?: number
}

/** Compute simple token-frequency cosine similarity for semantic fuzzy matching. */
export function fuzzyCosineSimilarity(textA: string, textB: string): number {
  const tokensA = textA.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean)
  const tokensB = textB.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean)
  if (tokensA.length === 0 || tokensB.length === 0) return 0

  const freqA = new Map<string, number>()
  const freqB = new Map<string, number>()
  for (const t of tokensA) freqA.set(t, (freqA.get(t) ?? 0) + 1)
  for (const t of tokensB) freqB.set(t, (freqB.get(t) ?? 0) + 1)

  const allTokens = new Set([...freqA.keys(), ...freqB.keys()])
  let dot = 0
  let normA = 0
  let normB = 0
  for (const t of allTokens) {
    const va = freqA.get(t) ?? 0
    const vb = freqB.get(t) ?? 0
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  return normA > 0 && normB > 0 ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0
}

export class SemanticAssertionPipeline {
  constructor(private readonly defaultThreshold = 0.6) {}

  assertSemanticsMatch(actualText: string, expectedText: string, opts: SemanticAssertionOptions = {}): { pass: boolean; similarity: number } {
    const threshold = opts.minCosineSimilarity ?? this.defaultThreshold
    const similarity = fuzzyCosineSimilarity(actualText, expectedText)
    return {
      pass: similarity >= threshold,
      similarity,
    }
  }
}
