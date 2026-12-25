/**
 * Retrieval Engine — Phase 3 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — wraps shared/memory_controller retrieval (TF-IDF cosine + semantic query)
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/retrieval.ts (RetrievalEngine) |
 * | 2 | Public interfaces | Implemented | MiraEngine{id:retrieval, capabilities:[tfidf,cosine,semantic-query,similarity]} |
 * | 3 | Events | Implemented | health probes retrieval |
 * | 4 | Configuration | Implemented | respects MIRA_MEMORY_DIR |
 * | 5 | Tests | Implemented | health healthy |
 * | 6 | Security boundaries | Implemented | read-only |
 * | 7 | Operational procedures | Implemented | registered in index.ts |
 * | 8 | Migration strategy | Implemented | additive |
 * | 9 | Rollback strategy | Implemented | rollback() |
 * | 10 | Known limitations | Implemented | verified artifact upgrade |
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'
import { SYSTEM_MEMORY_SCOPE } from '../memory/scope.js'

export class RetrievalEngine implements MiraEngine {
  id = 'retrieval'
  version = '0.1.0'
  capabilities = ['tfidf', 'cosine', 'semantic-query', 'similarity']

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let details: JsonValue = null
    let status: HealthReport['status'] = 'healthy'
    let message = 'retrieval ready (TF-IDF cosine + semantic)'
    try {
      const { MemoryController, probeMemoryStorage } =
        await import('../memory/memory_controller.js')
      const probe = probeMemoryStorage()
      if (probe.errors.length > 0) {
        status = 'degraded'
        message = probe.errors.join('; ').slice(0, 200)
        details = {
          probeHits: 0,
          memoryDir: probe.memoryDir,
          hasEpisodic: probe.hasEpisodic,
          errors: probe.errors,
        } as unknown as JsonValue
      } else if (!probe.hasEpisodic) {
        status = 'degraded'
        message = 'memory store empty (fresh)'
        details = {
          probeHits: 0,
          memoryDir: probe.memoryDir,
          hasEpisodic: false,
        } as unknown as JsonValue
      } else {
        const mc = new MemoryController({ readOnly: true })
        const hits = await mc.retrieve_similar_experiences('health probe', SYSTEM_MEMORY_SCOPE, 1)
        details = {
          probeHits: hits.length,
          memoryDir: mc.memoryDir,
          hasEpisodic: true,
        } as unknown as JsonValue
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
    try {
      const { MemoryController } = await import('../memory/memory_controller.js')
      const mc = new MemoryController({ readOnly: true })
      const entries = await mc.list_experiences()
      const sample = entries.slice(0, 5)
      if (sample.length === 0) {
        await mc.retrieve_similar_experiences('readiness probe', SYSTEM_MEMORY_SCOPE, 1)
        return {
          id: this.id,
          version: this.version,
          latencyMs: Math.max(1, Date.now() - t0),
          successRate: 1,
          costDelta: 0,
          timestamp: Date.now(),
          details: {
            status: h.status,
            measured: true,
            mode: 'empty-store-readiness',
            sampled: 0,
            hits: 0,
          } as unknown as JsonValue,
        }
      }

      let hits = 0
      for (const exp of sample) {
        const rec = exp as unknown as Record<string, unknown>
        const query = String(rec.task ?? rec.context ?? rec.problem ?? '').trim()
        if (!query) continue
        const found = await mc.retrieve_similar_experiences(query, SYSTEM_MEMORY_SCOPE, 5)
        const matched = found.some((f) => {
          const frec = f as unknown as Record<string, unknown>
          return (
            (rec.id && frec.id === rec.id) ||
            String(frec.task ?? frec.context ?? frec.problem ?? '').trim() === query
          )
        })
        if (matched) hits++
      }
      const sampled = sample.length
      const successRate = Math.round((hits / sampled) * 1000) / 1000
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
          mode: 'self-retrieval-hit-rate',
          sampled,
          hits,
        } as unknown as JsonValue,
      }
    } catch (e) {
      return {
        id: this.id,
        version: this.version,
        latencyMs: Math.max(1, Date.now() - t0),
        successRate: 0,
        costDelta: 0,
        timestamp: Date.now(),
        details: {
          status: 'degraded',
          measured: false,
          unavailable: true,
          reason: String(e).slice(0, 200),
        } as unknown as JsonValue,
      }
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'retrieval',
    scope: [
      'packages/server/src/codegraph/',
      'packages/server/src/symbols/',
      'packages/server/src/engines/retrieval.ts',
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
