import { describe, expect, test, beforeEach } from 'bun:test'
import {
  clearMetrics,
  recordMetric,
  getMetricWindow,
  checkDrift,
  parseWindowMs,
} from './tracing.js'

describe('Eval tracing time-window metrics', () => {
  beforeEach(() => {
    clearMetrics()
  })

  test('parseWindowMs parses duration units cleanly', () => {
    expect(parseWindowMs('15m')).toBe(15 * 60_000)
    expect(parseWindowMs('1h')).toBe(3_600_000)
    expect(parseWindowMs('24h')).toBe(86_400_000)
    expect(parseWindowMs('7d')).toBe(7 * 86_400_000)
    expect(parseWindowMs('all')).toBeNull()
  })

  test('getMetricWindow filters samples by real timestamp horizon instead of fixed point count', () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0)
    // Stale points: 5 hours ago and 3 days ago
    recordMetric('latency_p50', 500, now - 3 * 24 * 3_600_000)
    recordMetric('latency_p50', 220, now - 5 * 3_600_000)
    // Recent points within 1h
    recordMetric('latency_p50', 110, now - 40 * 60_000)
    recordMetric('latency_p50', 120, now - 10 * 60_000)

    expect(getMetricWindow('latency_p50', '1h', now)).toEqual([110, 120])
    expect(getMetricWindow('latency_p50', '24h', now)).toEqual([220, 110, 120])
    expect(getMetricWindow('latency_p50', 'all', now)).toEqual([500, 220, 110, 120])
  })

  test('checkDrift detects regressions strictly within requested time window', async () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0)
    // Stable baseline samples inside 1h
    recordMetric('judge_score', 0.9, now - 50 * 60_000)
    recordMetric('judge_score', 0.9, now - 45 * 60_000)
    recordMetric('judge_score', 0.9, now - 40 * 60_000)
    // Drifted recent samples inside 1h
    recordMetric('judge_score', 0.6, now - 20 * 60_000)
    recordMetric('judge_score', 0.6, now - 10 * 60_000)
    recordMetric('judge_score', 0.6, now - 5 * 60_000)

    const drifted = await checkDrift('judge_score', { window: '1h', threshold: 0.1, now })
    expect(drifted.alert).toBe(true)
    expect(drifted.driftPct).toBeLessThan(-0.2)

    // With only 2 samples in last 15m, drift reports insufficient data honestly
    const tooFew = await checkDrift('judge_score', { window: '15m', threshold: 0.1, now })
    expect(tooFew.alert).toBe(false)
    expect(tooFew.message).toContain('insufficient data')
  })
})
