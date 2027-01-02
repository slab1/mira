import { describe, expect, test } from 'bun:test'
import { EvolutionaryPromptSandbox } from './prompt-validator.js'

describe('Evolutionary Prompt Sandbox (Gap 47)', () => {
  test('evaluates self-evolution candidates against regression test cases and guardrails', async () => {
    const sandbox = new EvolutionaryPromptSandbox()
    sandbox.addTestCase({
      id: 'tc-1',
      prompt: 'Write a secure login function',
      expectedKeywords: ['bcrypt', 'password'],
      forbiddenKeywords: ['plaintext'],
    })

    const candidate = {
      versionId: 'v2-optimized',
      systemPrompt: 'You are a secure coding assistant.',
      heuristics: ['always use bcrypt'],
    }

    const result = await sandbox.evaluateCandidate(candidate, async () => {
      return 'Here is your secure login function using bcrypt for hashing password securely.'
    })

    expect(result.passed).toBe(true)
    expect(result.score).toBe(1.0)
    expect(result.failures.length).toBe(0)
  })
})
