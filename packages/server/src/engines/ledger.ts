/**
 * Ledger Engine — Immutable audit trail and proposal ledger.
 *
 * Implements MiraEngine for EngineRegistry. Provides verifiable record-keeping
 * for self-improvement proposals, verifications, canaries, and rollbacks.
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'

export class LedgerEngine implements MiraEngine {
  id = 'ledger'
  version = '0.1.0'
  capabilities = [
    'audit-trail',
    'append-only',
    'hash-chaining',
    'merkle-verification',
    'verdict-recording',
  ]
  private prior: string | null = null

  constructor(
    private deps?: {
      entryCount?: () => Promise<number> | number
      integrityOk?: () => Promise<boolean> | boolean
    },
  ) {}

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let count = 0
    let integrityState: 'verified' | 'unverified' | 'failed' = 'unverified'
    let isDegraded = false
    let errMessage = ''

    if (this.deps?.entryCount) {
      try {
        count = await this.deps.entryCount()
      } catch (e) {
        isDegraded = true
        errMessage = String(e)
      }
    }
    if (this.deps?.integrityOk) {
      try {
        const ok = await this.deps.integrityOk()
        if (ok) {
          integrityState = 'verified'
        } else {
          integrityState = 'failed'
          isDegraded = true
          errMessage = errMessage
            ? `${errMessage}; integrity check returned false`
            : 'integrity check returned false'
        }
      } catch (e) {
        integrityState = 'failed'
        isDegraded = true
        errMessage = errMessage ? `${errMessage}; ${String(e)}` : String(e)
      }
    }

    const verified = integrityState === 'verified'
    const latencyMs = Date.now() - t0
    return {
      id: this.id,
      version: this.version,
      status: isDegraded || !verified ? 'degraded' : 'healthy',
      latencyMs,
      message: isDegraded
        ? `degraded: ${errMessage}`
        : `ledger entries=${count} integrity=${integrityState}`,
      details: {
        entries: count,
        integrity: integrityState,
        tamperEvident: verified && !isDegraded,
        storageEngine: 'sqlite',
        error: errMessage || null,
      } as unknown as JsonValue,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const t0 = Date.now()
    const iterations = 5
    let successes = 0
    let integrityChecks = 0

    for (let i = 0; i < iterations; i++) {
      try {
        if (this.deps?.entryCount) {
          await this.deps.entryCount()
        }
        if (!this.deps?.integrityOk || (await this.deps.integrityOk())) {
          successes++
          integrityChecks++
        }
      } catch {}
    }

    const latencyMs = Math.max(1, Math.round((Date.now() - t0) / iterations))
    const successRate = iterations > 0 ? successes / iterations : 1.0

    return {
      id: this.id,
      version: this.version,
      latencyMs,
      successRate,
      costDelta: 0,
      timestamp: Date.now(),
      details: {
        iterations,
        successes,
        integrityChecks,
        measured: true,
        unavailable: false,
        initiatives: ['improvement-ledger', 'tamper-evident-audit'],
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'ledger',
    scope: ['packages/server/src/evolution/ledger.ts', 'packages/server/src/engines/ledger.ts'],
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
