/**
 * Shadow Engine — Isolated candidate vs production benchmarking & shadow execution.
 *
 * Implements MiraEngine for EngineRegistry. Coordinates shadow execution,
 * divergence checking, and regression detection before production promotion.
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'
import { ShadowComparison, type ComparisonInput } from '../shadow/comparison.js'

export interface ShadowBenchmarkMeasurement {
  baseline: ComparisonInput
  candidate: ComparisonInput
  latencyMs?: number
  costDelta?: number
}

export class ShadowEngine implements MiraEngine {
  id = 'shadow'
  version = '0.1.0'
  capabilities = [
    'isolated-benchmark',
    'candidate-eval',
    'traffic-replay',
    'shadow-runs',
    'divergence-tracking',
  ]
  private prior: string | null = null

  constructor(
    private deps?: {
      activeRuns?: () => number
      divergenceThreshold?: number
      checkIsolation?: () => boolean
      getMeasurements?: () => Promise<ShadowBenchmarkMeasurement[]> | ShadowBenchmarkMeasurement[]
      runShadowWorkload?: () =>
        Promise<ShadowBenchmarkMeasurement | null> | ShadowBenchmarkMeasurement | null
    },
  ) {}

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let activeRuns = 0
    let isolated = true
    let isDegraded = false
    let message = ''

    try {
      if (this.deps?.activeRuns) {
        activeRuns = this.deps.activeRuns()
      }
      if (this.deps?.checkIsolation) {
        isolated = this.deps.checkIsolation()
      } else {
        isolated = false
      }
      message = `shadow isolation ${isolated ? 'verified' : 'unverified'}, runs=${activeRuns}`
    } catch (e) {
      isDegraded = true
      isolated = false
      message = `degraded: ${String(e)}`
    }

    const latencyMs = Date.now() - t0
    return {
      id: this.id,
      version: this.version,
      status: isDegraded || !isolated ? 'degraded' : 'healthy',
      latencyMs,
      message,
      details: {
        activeRuns,
        divergenceThreshold: this.deps?.divergenceThreshold ?? 0.05,
        sandboxIsolated: isolated,
      } as unknown as JsonValue,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const threshold = this.deps?.divergenceThreshold ?? 0.05
    const probe = new ShadowComparison()
    const measurements: ShadowBenchmarkMeasurement[] = []

    try {
      if (this.deps?.runShadowWorkload) {
        const t0 = Date.now()
        const run = await this.deps.runShadowWorkload()
        const elapsedMs = Date.now() - t0
        if (run) {
          measurements.push({
            ...run,
            latencyMs: run.latencyMs ?? Math.max(1, elapsedMs),
          })
        }
      }
      if (this.deps?.getMeasurements) {
        const extra = await this.deps.getMeasurements()
        if (Array.isArray(extra)) {
          measurements.push(...extra)
        }
      }
    } catch (e) {
      return {
        id: this.id,
        version: this.version,
        latencyMs: 0,
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: {
          measured: false,
          unavailable: true,
          reason: String(e).slice(0, 200),
          measurementsCount: 0,
          divergenceThreshold: threshold,
          initiatives: ['shadow-mira', 'candidate-eval'],
        } as unknown as JsonValue,
      }
    }

    if (measurements.length === 0) {
      return {
        id: this.id,
        version: this.version,
        latencyMs: 0,
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: {
          measured: false,
          unavailable: true,
          reason: 'no measured shadow workload or telemetry available',
          measurementsCount: 0,
          divergenceThreshold: threshold,
          initiatives: ['shadow-mira', 'candidate-eval'],
        } as unknown as JsonValue,
      }
    }

    let passes = 0
    let totalLatencyMs = 0
    let totalCostDelta = 0
    const verdicts: string[] = []

    for (const m of measurements) {
      const cmp = probe.compare(m.baseline, m.candidate)
      verdicts.push(cmp.verdict)
      if (cmp.allPass && cmp.verdict !== 'worse') {
        passes++
      }
      totalLatencyMs += m.latencyMs ?? m.candidate.latencyMs
      totalCostDelta += m.costDelta ?? m.candidate.costPerTask - m.baseline.costPerTask
    }

    const latencyMs = Math.max(1, Math.round(totalLatencyMs / measurements.length))
    const successRate = Math.round((passes / measurements.length) * 1000) / 1000
    const costDelta = Math.round((totalCostDelta / measurements.length) * 1000) / 1000

    return {
      id: this.id,
      version: this.version,
      latencyMs,
      successRate,
      costDelta,
      timestamp: Date.now(),
      details: {
        measured: true,
        unavailable: false,
        measurementsCount: measurements.length,
        passes,
        verdicts,
        divergenceThreshold: threshold,
        initiatives: ['shadow-mira', 'candidate-eval'],
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'shadow',
    scope: ['packages/server/src/shadow/', 'packages/server/src/engines/shadow.ts'],
  })

  /** Stage a verified candidate artifact (shape and scope checked) for the next upgrade(). */
  stageCandidate(artifact: CandidateArtifact): { staged: boolean; reason?: string } {
    return this.upgrader.stage(artifact)
  }

  /** Install the governance-backed verifier (see EngineRegistry.setArtifactVerifier). */
  setArtifactVerifier(v: ArtifactVerifier | undefined): void {
    this.upgrader.setVerifier(v)
  }

  async upgrade(candidate?: CandidateArtifact): Promise<UpgradeResult> {
    const r = await this.upgrader.upgrade(this.version, candidate)
    if (r.upgraded) this.version = r.toVersion
    return { id: this.id, ...r, timestamp: Date.now() }
  }

  async rollback(): Promise<void> {
    const prev = this.upgrader.rollback()
    if (prev) {
      this.version = prev
      return
    }
    if (this.prior) {
      this.version = this.prior
      this.prior = null
    }
  }
}
