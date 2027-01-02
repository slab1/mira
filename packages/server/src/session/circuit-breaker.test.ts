import { describe, test, expect } from 'bun:test'
import { SessionCircuitBreaker, SessionCircuitBreakerRegistry } from './circuit-breaker.js'

describe('SessionCircuitBreaker (Gap 12)', () => {
  test('emits early warning at 80% and trips open when hard token budget is exceeded', () => {
    const cb = new SessionCircuitBreaker('sess-1', {
      maxSessionTokens: 1000,
      maxSessionCostUSD: 10,
      warningRatio: 0.8,
    })

    const w = cb.recordUsage({ tokensIn: 820, tokensOut: 0, costUSD: 0.01 })
    expect(w.allowed).toBe(true)
    expect(w.state).toBe('warning')
    expect(w.warningKind).toBe('token_budget')

    const trip = cb.recordUsage({ tokensIn: 250, tokensOut: 0, costUSD: 0.01 })
    expect(trip.allowed).toBe(false)
    expect(trip.state).toBe('open')
    expect(trip.alert?.kind).toBe('token_budget')
    expect(trip.alert?.status).toBe('pending_review')

    // Subsequent pre-step checks remain blocked until human approval
    expect(cb.checkCanProceed().allowed).toBe(false)
  })

  test('trips open when hard USD cost budget is exceeded and resumes after approval', () => {
    const cb = new SessionCircuitBreaker('sess-2', {
      maxSessionTokens: 1_000_000,
      maxSessionCostUSD: 1.0,
    })

    const trip = cb.recordUsage({ tokensIn: 100, tokensOut: 100, costUSD: 1.25 })
    expect(trip.allowed).toBe(false)
    expect(trip.alert?.kind).toBe('cost_budget')

    cb.approveResume({ grantCostUSD: 2.0 })
    expect(cb.checkCanProceed().allowed).toBe(true)
    expect(cb.getPendingAlert()).toBeNull()
    expect(cb.getMetrics().maxSessionCostUSD).toBe(3.0)
  })

  test('detects exact 3x repeating single and multi-step tool call sequences', () => {
    const cb = new SessionCircuitBreaker('sess-3', { maxLoopRepeats: 3 })

    // 2x sequence (A, B, A, B) should NOT trip yet
    expect(cb.recordToolCall({ name: 'bash', args: { cmd: 'bun test' } }).allowed).toBe(true)
    expect(cb.recordToolCall({ name: 'edit', args: { path: 'a.ts' } }).allowed).toBe(true)
    expect(cb.recordToolCall({ name: 'bash', args: { cmd: 'bun test' } }).allowed).toBe(true)
    expect(cb.recordToolCall({ name: 'edit', args: { path: 'a.ts' } }).allowed).toBe(true)
    expect(cb.recordToolCall({ name: 'bash', args: { cmd: 'bun test' } }).allowed).toBe(true)

    // 3rd completion of (A, B) trips the breaker!
    const trip = cb.recordToolCall({ name: 'edit', args: { path: 'a.ts' } })
    expect(trip.allowed).toBe(false)
    expect(trip.state).toBe('open')
    expect(trip.alert?.kind).toBe('loop_detected')
    expect(trip.alert?.pattern?.length).toBe(2)
  })

  test('enforces iteration cap and registry lists pending HITL alerts', () => {
    const reg = new SessionCircuitBreakerRegistry({ maxIterations: 2 })
    const cb = reg.get('sess-iter')
    expect(cb.recordIteration().allowed).toBe(true)
    expect(cb.recordIteration().allowed).toBe(true)
    const trip = cb.recordIteration()
    expect(trip.allowed).toBe(false)
    expect(trip.alert?.kind).toBe('iteration_limit')

    const pending = reg.listPendingAlerts()
    expect(pending.length).toBe(1)
    expect(pending[0]?.sessionID).toBe('sess-iter')
  })
})
