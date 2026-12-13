import { describe, it, expect, spyOn } from 'bun:test'
import { validateConfig } from './validation.js'
import type { PartialMiraConfig } from './types.js'

function warningsFor(npm: string): string[] {
  const spy = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    validateConfig({ provider: { acme: { npm } } } as unknown as PartialMiraConfig, 'test')
    return spy.mock.calls.map((c) => c.join(' '))
  } finally {
    spy.mockRestore()
  }
}

describe('provider.*.npm check', () => {
  it('warns on an unrecognised SDK package', () => {
    expect(warningsFor('@ai-sdk/opneai').some((w) => w.includes('not a recognised SDK'))).toBe(true)
  })
  it('is quiet for known SDK packages', () => {
    expect(warningsFor('@ai-sdk/openai').some((w) => w.includes('not a recognised SDK'))).toBe(
      false,
    )
  })
})
