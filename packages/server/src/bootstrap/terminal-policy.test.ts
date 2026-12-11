import { describe, test, expect } from 'bun:test'
import { terminalEnabled, terminalSandboxed, terminalTimeoutMs } from './terminal-policy.js'

const env = (o: Record<string, string> = {}) => o as NodeJS.ProcessEnv

describe('terminal policy', () => {
  test('sandbox is on by default outside dev/test, off in dev-like mode', () => {
    expect(terminalSandboxed(env(), undefined, false)).toBe(true)
    expect(terminalSandboxed(env(), undefined, true)).toBe(false)
  })

  test('env override beats config, config beats the default', () => {
    expect(terminalSandboxed(env({ MIRA_TERMINAL_SANDBOX: '0' }), { sandbox: true }, false)).toBe(
      false,
    )
    expect(terminalSandboxed(env({ MIRA_TERMINAL_SANDBOX: '1' }), { sandbox: false }, true)).toBe(
      true,
    )
    expect(terminalSandboxed(env(), { sandbox: false }, false)).toBe(false)
    expect(terminalSandboxed(env(), { sandbox: true }, true)).toBe(true)
  })

  test('terminal can be disabled by env or config', () => {
    expect(terminalEnabled(env(), undefined)).toBe(true)
    expect(terminalEnabled(env({ MIRA_TERMINAL_ENABLED: '0' }), undefined)).toBe(false)
    expect(terminalEnabled(env(), { enabled: false })).toBe(false)
  })

  test('timeout only for positive numbers', () => {
    expect(terminalTimeoutMs({ timeoutMs: 5000 })).toBe(5000)
    expect(terminalTimeoutMs({ timeoutMs: 0 })).toBeNull()
    expect(terminalTimeoutMs({})).toBeNull()
  })
})
