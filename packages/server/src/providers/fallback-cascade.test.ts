import { describe, expect, test } from 'bun:test'
import { FallbackCascadeRouter, type ProviderEndpoint } from './fallback-cascade.js'

describe('Multi-Provider LLM Fallback & Cascade Resilience (Gap 33)', () => {
  test('cascades from failing primary to backup provider successfully', async () => {
    const primary: ProviderEndpoint = {
      id: 'anthropic-primary',
      name: 'Anthropic Claude',
      model: 'claude-sonnet-4',
      priority: 1,
      async execute() {
        throw new Error('503 Service Unavailable / Rate Limit')
      },
    }

    const backup: ProviderEndpoint = {
      id: 'openai-backup',
      name: 'OpenAI GPT',
      model: 'gpt-4o',
      priority: 2,
      async execute(req) {
        return {
          content: `Hello from backup using model ${req.model}`,
          modelUsed: req.model,
          providerId: 'openai-backup',
          tokensIn: 15,
          tokensOut: 20,
          durationMs: 42,
        }
      },
    }

    const router = new FallbackCascadeRouter({
      providers: [primary, backup],
      failureThreshold: 2,
    })

    const { response, cascadePath } = await router.executeWithCascade({
      model: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(cascadePath).toEqual(['anthropic-primary', 'openai-backup'])
    expect(response.providerId).toBe('openai-backup')
    expect(response.content).toContain('gpt-4o')

    const health = router.getHealthReport()
    const primaryHealth = health.find((h) => h.id === 'anthropic-primary')!
    expect(primaryHealth.consecutiveFailures).toBe(1)
    expect(primaryHealth.status).toBe('degraded')
  })
})
