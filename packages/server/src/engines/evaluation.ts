/**
 * Evaluation Engine — Phase 3 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — wraps shared/eval + brio + verifier (benchmarks tiers)
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/evaluation.ts (EvaluationEngine) |
 * | 2 | Public interfaces | Implemented | MiraEngine{id:evaluation, capabilities:[benchmarks,brio,verifier,tiers]} |
 * | 3 | Events | Implemented | health reflects eval availability |
 * | 4 | Configuration | Implemented | no hardware change; colibri brio opportunistic |
 * | 5 | Tests | Implemented | health healthy |
 * | 6 | Security boundaries | Implemented | read-only |
 * | 7 | Operational procedures | Implemented | registered in index.ts |
 * | 8 | Migration strategy | Implemented | additive |
 * | 9 | Rollback strategy | Implemented | rollback() |
 * | 10 | Known limitations | Implemented | mock upgrade; brio probe opportunistic |
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'

export class EvaluationEngine implements MiraEngine {
  id = 'evaluation'
  version = '0.1.0'
  capabilities = ['benchmarks', 'brio', 'verifier', 'tiers']
  private prior: string | null = null

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let details: JsonValue = null
    let status: HealthReport['status'] = 'healthy'
    let message = 'evaluation ready (brio + verifier + tiers)'
    try {
      const hasBrio = await import('../tools/brio.js').then(
        (m) =>
          !!(m as Record<string, unknown>).tool ||
          !!(m as Record<string, unknown>).default ||
          !!(m as Record<string, unknown>).tools,
        () => false,
      )
      const hasBenchmarks = await import('../eval/benchmarks.js').then(
        () => true,
        () => false,
      )
      details = { brio: hasBrio, benchmarks: hasBenchmarks } as unknown as JsonValue
      if (!hasBrio) {
        status = 'degraded'
        message = 'brio not found'
      }
    } catch (e) {
      status = 'degraded'
      message = String(e).slice(0, 200)
      details = { error: message } as unknown as JsonValue
    }
    return {
      id: this.id,
      version: this.version,
      status,
      latencyMs: Date.now() - t0,
      message,
      details,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const t0 = Date.now()
    const h = await this.health()
    const details = h.details as Record<string, unknown>
    const checks = [
      { name: 'brio', passed: details?.brio === true },
      { name: 'benchmarks', passed: details?.benchmarks === true },
    ]
    const passed = checks.filter((check) => check.passed).length
    return {
      id: this.id,
      version: this.version,
      latencyMs: Date.now() - t0,
      successRate: Math.round((passed / checks.length) * 1000) / 1000,
      costDelta: 0,
      timestamp: Date.now(),
      details: {
        status: h.status,
        measured: true,
        unavailable: false,
        checks,
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'evaluation',
    scope: ['packages/server/src/eval/', 'packages/server/src/engines/evaluation.ts'],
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
