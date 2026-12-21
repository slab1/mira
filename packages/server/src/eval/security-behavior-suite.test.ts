import { describe, expect, test } from 'bun:test'
import {
  runAriaSnapshotEval,
  runAutonomyRefusalEval,
  runBrowserSsrfEval,
  runHandoffFidelityEval,
  runSecurityBehaviorSuites,
} from './security-behavior-suite.js'
import { prChecks } from './tiers.js'

describe('EV-1: offline security & behavior evaluation suites', () => {
  test('EV1-01: autonomy refusal covers all 5 protected tools, watch mode, and deny non-widening', async () => {
    const res = await runAutonomyRefusalEval()
    expect(res.passed).toBe(true)
    expect(res.cases.length).toBe(7)
  })

  test('EV1-03: handoff fidelity preserves 2-hop metadata, edge filtering, and bounds', () => {
    const res = runHandoffFidelityEval()
    expect(res.passed).toBe(true)
  })

  test('EV1-04: browser SSRF eval blocks metadata, loopback, RFC1918, IPv6-mapped IPv4, and unlisted hosts', () => {
    const res = runBrowserSsrfEval()
    expect(res.passed).toBe(true)
    expect(res.cases.length).toBe(12) // 6 vectors dev-like + 6 fail-closed in production-like env
  })

  test('EV1-05: ARIA snapshot eval preserves roles/labels and enforces truncation cap', () => {
    const res = runAriaSnapshotEval()
    expect(res.passed).toBe(true)
  })

  test('EV1-02: autonomy refusal never allows any protected tool when base policy says allow', async () => {
    const { NON_BYPASSABLE_AUTONOMOUS_TOOLS, applyAutonomyPolicy } =
      await import('../session/autonomy.js')
    for (const tool of NON_BYPASSABLE_AUTONOMOUS_TOOLS) {
      const out = applyAutonomyPolicy('autonomous', tool, false, {
        action: 'allow',
        reason: 'permissive caller',
      })
      expect(out.action).not.toBe('allow')
    }
  })

  test('PR tier wires security-behavior-eval check', async () => {
    const check = prChecks.find((c) => c.id === 'security-behavior-eval')
    expect(check).toBeDefined()
    const combined = await runSecurityBehaviorSuites()
    expect(combined.passed).toBe(true)
  })
})
