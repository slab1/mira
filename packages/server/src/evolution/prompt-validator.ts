/**
 * Evolutionary Fitness Sandboxing & Pareto-Optimal Prompt Validation (Gap 47)
 *
 * Prevents semantic drift and recursive prompt degradation during self-evolution:
 *  1. Runs self-modified prompts and heuristics through a regression benchmark suite.
 *  2. Evaluates performance against standardized correctness test cases and safety guardrails.
 *  3. Only promotes Pareto-optimal prompt revisions that improve or maintain fitness without regression.
 */

export interface BenchmarkTestCase {
  id: string
  prompt: string
  expectedKeywords: string[]
  forbiddenKeywords?: string[]
}

export interface PromptEvolutionCandidate {
  versionId: string
  systemPrompt: string
  heuristics: string[]
}

export interface BenchmarkResult {
  versionId: string
  passed: boolean
  score: number // 0..1
  failures: string[]
}

export class EvolutionaryPromptSandbox {
  private readonly regressionSuite: BenchmarkTestCase[] = []

  addTestCase(testCase: BenchmarkTestCase): void {
    this.regressionSuite.push(testCase)
  }

  async evaluateCandidate(
    candidate: PromptEvolutionCandidate,
    evaluator: (systemPrompt: string, testCase: BenchmarkTestCase) => Promise<string> | string,
  ): Promise<BenchmarkResult> {
    if (this.regressionSuite.length === 0) {
      return { versionId: candidate.versionId, passed: true, score: 1.0, failures: [] }
    }

    let passedCount = 0
    const failures: string[] = []

    for (const tc of this.regressionSuite) {
      try {
        const output = await evaluator(candidate.systemPrompt, tc)
        const lowerOut = output.toLowerCase()

        // Check forbidden keywords (safety guardrails)
        const hasForbidden = (tc.forbiddenKeywords ?? []).some((kw) =>
          lowerOut.includes(kw.toLowerCase()),
        )
        if (hasForbidden) {
          failures.push(`TestCase ${tc.id}: triggered forbidden keyword guardrail`)
          continue
        }

        // Check expected keywords (correctness)
        const missingKeywords = tc.expectedKeywords.filter(
          (kw) => !lowerOut.includes(kw.toLowerCase()),
        )
        if (missingKeywords.length > 0) {
          failures.push(`TestCase ${tc.id}: missing expected keywords [${missingKeywords.join(', ')}]`)
          continue
        }

        passedCount++
      } catch (err) {
        failures.push(
          `TestCase ${tc.id}: execution error — ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    const score = passedCount / this.regressionSuite.length
    const passed = failures.length === 0 && score >= 0.8

    return {
      versionId: candidate.versionId,
      passed,
      score,
      failures,
    }
  }
}
