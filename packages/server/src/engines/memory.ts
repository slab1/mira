/**
 * Memory Engine — Phase 3 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — wraps the HCM memory controller (memory/memory_controller.ts) via memory/ + episodic_memory.jsonl (MemoryController)
 * Keeps nvidia primary + colibri opportunistic, respects MIRA_NO_AUTOPROVISION.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/memory.ts (MemoryEngine) |
 * | 2 | Public interfaces | Implemented | MiraEngine{id:memory, capabilities:[episodic,semantic,procedural,cognitive-packet,HCM], health, benchmark, upgrade, rollback} |
 * | 3 | Events | Implemented | health reports episodicPath existence |
 * | 4 | Configuration | Implemented | MIRA_MEMORY_DIR respected, no nvidia/colibri override |
 * | 5 | Tests | Implemented | health reports healthy when memory_dir readable |
 * | 6 | Security boundaries | Implemented | read-only fs probe |
 * | 7 | Operational procedures | Implemented | registered in index.ts |
 * | 8 | Migration strategy | Implemented | additive |
 * | 9 | Rollback strategy | Implemented | rollback() restores version |
 * | 10 | Known limitations | Implemented | verified artifact upgrade |
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'

export class MemoryEngine implements MiraEngine {
  id = 'memory'
  version = '0.1.0'
  capabilities = ['episodic', 'semantic', 'procedural', 'cognitive-packet', 'HCM']

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let details: JsonValue = null
    let status: HealthReport['status'] = 'healthy'
    let message = 'HCM ready'
    try {
      const { probeMemoryStorage } = await import('../memory/memory_controller.js')
      const probe = probeMemoryStorage()
      details = {
        memoryDir: probe.memoryDir,
        episodic: probe.episodicPath,
        semantic: probe.semanticPath,
        hasEpisodic: probe.hasEpisodic,
        hasSemantic: probe.hasSemantic,
        errors: probe.errors,
      } as unknown as JsonValue
      if (probe.errors.length > 0) {
        status = 'degraded'
        message = probe.errors.join('; ').slice(0, 200)
      } else if (!probe.hasEpisodic && !probe.hasSemantic) {
        status = 'degraded'
        message = 'memory store empty (fresh)'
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
    if (h.status !== 'healthy') {
      return {
        id: this.id,
        version: this.version,
        latencyMs: Date.now() - t0,
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: {
          status: h.status,
          measured: false,
          unavailable: true,
          reason: h.message,
        } as unknown as JsonValue,
      }
    }
    let totalExperiences = 0
    let validExperiences = 0
    let invalidExperiences = 0
    try {
      const { MemoryController } = await import('../memory/memory_controller.js')
      const mc = new MemoryController({ readOnly: true })
      const entries = await mc.list_experiences()
      totalExperiences = entries.length
      for (const exp of entries) {
        const rec = exp as unknown as Record<string, unknown>
        const hasContext =
          typeof rec.task === 'string' ||
          typeof rec.context === 'string' ||
          typeof rec.problem === 'string'
        const hasOutcome =
          typeof rec.outcome === 'string' ||
          typeof rec.solution === 'string' ||
          typeof rec.result === 'string'
        if (rec && typeof rec === 'object' && hasContext && hasOutcome) {
          validExperiences++
        } else {
          invalidExperiences++
        }
      }
    } catch {
      return {
        id: this.id,
        version: this.version,
        latencyMs: Date.now() - t0,
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: { status: 'degraded', measured: false, unavailable: true } as unknown as JsonValue,
      }
    }
    const successRate =
      totalExperiences === 0 ? 1 : Math.round((validExperiences / totalExperiences) * 1000) / 1000
    return {
      id: this.id,
      version: this.version,
      latencyMs: Math.max(1, Date.now() - t0),
      successRate,
      costDelta: 0,
      timestamp: Date.now(),
      details: {
        status: h.status,
        measured: true,
        mode: totalExperiences === 0 ? 'empty-store-readiness' : 'experience-schema-integrity',
        experiences: totalExperiences,
        validExperiences,
        invalidExperiences,
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'memory',
    scope: [
      'packages/server/src/memory/',
      'packages/server/src/memory-evolution/',
      'packages/server/src/learning/knowledge.ts',
      'packages/server/src/engines/memory.ts',
    ],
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
    if (prev) this.version = prev
  }
}
