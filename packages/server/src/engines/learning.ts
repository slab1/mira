/**
 * Learning Engine — Phase 3 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — wraps shared/learning scheduler + platforms/skill_synthesizer (online + DCS)
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/learning.ts (LearningEngine) |
 * | 2 | Public interfaces | Implemented | MiraEngine{id:learning, capabilities:[scheduler,knowledge,skill-synthesizer,online]} |
 * | 3 | Events | Implemented | health probes scheduler existence |
 * | 4 | Configuration | Implemented | no autoprovision side effect |
 * | 5 | Tests | Implemented | health healthy when scheduler module exists |
 * | 6 | Security boundaries | Implemented | read-only probe |
 * | 7 | Operational procedures | Implemented | registered in index.ts |
 * | 8 | Migration strategy | Implemented | additive |
 * | 9 | Rollback strategy | Implemented | rollback() |
 * | 10 | Known limitations | Implemented | upgrades require a verified external engine artifact |
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'

export class LearningEngine implements MiraEngine {
  id = 'learning'
  version = '0.1.0'
  capabilities = ['scheduler', 'knowledge', 'skill-synthesizer', 'online']
  private prior: string | null = null
  constructor(
    private deps?: {
      schedulerStatus?: () => unknown
      skillSynthesizerAvailable?: () => boolean
    },
  ) {}

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let schedulerStatus: unknown = null
    let schedulerStatusError: string | null = null
    const checks = {
      scheduler: await this.importAvailable('../learning/scheduler.js'),
      knowledge: await this.importAvailable('../learning/knowledge.js'),
      online: await this.importAvailable('../learning/online.js'),
      usage: await this.importAvailable('../learning/usage.js'),
      improvement: await this.importAvailable('../learning/improvement.js'),
      skillSynthesizer: this.deps?.skillSynthesizerAvailable
        ? this.deps.skillSynthesizerAvailable()
        : await this.importAvailable('../../../../platforms/skill_synthesizer.ts'),
    }

    if (this.deps?.schedulerStatus) {
      try {
        schedulerStatus = this.deps.schedulerStatus()
      } catch (e) {
        schedulerStatusError = String(e).slice(0, 300)
      }
    }

    const statusRecord =
      schedulerStatus && typeof schedulerStatus === 'object'
        ? (schedulerStatus as Record<string, unknown>)
        : null
    const schedulerStarted =
      statusRecord && typeof statusRecord.started === 'boolean' ? statusRecord.started : null
    const allModulesAvailable =
      checks.scheduler &&
      checks.knowledge &&
      checks.online &&
      checks.usage &&
      checks.improvement &&
      checks.skillSynthesizer
    const status: HealthReport['status'] =
      allModulesAvailable && !schedulerStatusError && schedulerStarted !== false
        ? 'healthy'
        : 'degraded'

    const missing = Object.entries(checks)
      .filter(([, available]) => !available)
      .map(([name]) => name)
    const message =
      status === 'healthy'
        ? `learning ready; scheduler=${schedulerStarted === null ? 'unknown' : schedulerStarted ? 'started' : 'stopped'}`
        : `learning degraded${missing.length ? `; missing=${missing.join(',')}` : ''}${schedulerStarted === false ? '; scheduler=stopped' : ''}${schedulerStatusError ? `; schedulerStatus=${schedulerStatusError}` : ''}`
    const details = {
      ...checks,
      schedulerStatus,
      schedulerStatusError,
      missing,
    } as unknown as JsonValue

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
      { name: 'scheduler_module', passed: details.scheduler === true },
      { name: 'knowledge_module', passed: details.knowledge === true },
      {
        name: 'online_usage_improvement',
        passed: details.online === true && details.usage === true && details.improvement === true,
      },
      { name: 'skill_synthesizer', passed: details.skillSynthesizer === true },
      {
        name: 'scheduler_status',
        passed:
          details.schedulerStatusError === null &&
          (details.schedulerStatus === null ||
            (typeof details.schedulerStatus === 'object' &&
              typeof (details.schedulerStatus as Record<string, unknown>).started === 'boolean')),
      },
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
        health: h.status,
        measured: true,
        unavailable: false,
        checks,
      } as unknown as JsonValue,
    }
  }

  private async importAvailable(specifier: string): Promise<boolean> {
    try {
      await import(specifier)
      return true
    } catch {
      return false
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'learning',
    scope: ['packages/server/src/learning/', 'packages/server/src/engines/learning.ts'],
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
