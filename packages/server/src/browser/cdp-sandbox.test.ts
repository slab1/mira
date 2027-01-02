import { describe, expect, test } from 'bun:test'
import { EphemeralBrowserSandbox } from './cdp-sandbox.js'

describe('Ephemeral Browser Sandbox (Gap 44)', () => {
  test('executes browser task in ephemeral context and reaps session on timeout', async () => {
    const sandbox = new EphemeralBrowserSandbox()

    const res = await sandbox.runInEphemeralContext(async (ctxId) => {
      return `Scraped successfully from ${ctxId}`
    })

    expect(res).toContain('Scraped successfully')
    expect(sandbox.stats().totalExecuted).toBe(1)
    expect(sandbox.stats().activeContexts).toBe(0)

    // Test timeout reaping
    await expect(
      sandbox.runInEphemeralContext(
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 500))
          return 'too late'
        },
        { timeoutMs: 50 },
      ),
    ).rejects.toThrow(/timed out/)

    expect(sandbox.stats().leaksPrevented).toBe(1)
    expect(sandbox.stats().activeContexts).toBe(0)
  })
})
