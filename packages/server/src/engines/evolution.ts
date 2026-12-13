/**
 * Evolution Engine — Autonomous proposal lifecycle & self-improvement.
 *
 * Implements MiraEngine for EngineRegistry. Coordinates proposal creation,
 * verification gates, canary deployment, and governance state machine.
 */

import { createHash } from 'node:crypto'
import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import type { JsonValue } from '../types/index.js'
import {
  nextPatchVersion,
  type ArtifactVerifier,
  type CandidateArtifact,
} from './artifact-upgrade.js'

export type { CandidateArtifact }

export class EvolutionEngine implements MiraEngine {
  id = 'evolution'
  version = '0.1.0'
  capabilities = ['lifecycle', 'canary-gate', 'governance', 'self-improvement', 'closed-loop']
  private prior: string | null = null
  private activeArtifact: CandidateArtifact | null = null
  private stagedArtifact: CandidateArtifact | null = null
  private verifier?: ArtifactVerifier
  private priorArtifacts: Array<{ version: string; artifact: CandidateArtifact | null }> = []

  constructor(
    private deps?: {
      proposalCount?: () => Promise<number> | number
      canaryActive?: () => boolean
      verifyLedgerIntegrity?: () => boolean | Promise<boolean>
    },
  ) {}

  /** Install the governance-backed verifier (see EngineRegistry.setArtifactVerifier). */
  setArtifactVerifier(v: ArtifactVerifier | undefined): void {
    this.verifier = v
  }

  stageCandidate(artifact: CandidateArtifact): { staged: boolean; reason?: string } {
    if (!artifact || typeof artifact.proposalId !== 'string' || !artifact.proposalId.trim()) {
      return { staged: false, reason: 'candidate proposalId required' }
    }
    if (typeof artifact.patchHash !== 'string' || artifact.patchHash.trim().length < 8) {
      return { staged: false, reason: 'candidate patchHash required' }
    }
    if (artifact.verification?.verified !== true) {
      return { staged: false, reason: 'candidate artifact verification.verified must be true' }
    }
    if (
      artifact.verification.provenance === 'heuristic' ||
      artifact.verification.provenance === 'unavailable'
    ) {
      return {
        staged: false,
        reason: `candidate artifact provenance '${artifact.verification.provenance}' is insufficient for upgrade`,
      }
    }
    this.stagedArtifact = { ...artifact }
    return { staged: true }
  }

  getActiveArtifact(): CandidateArtifact | null {
    return this.activeArtifact ? { ...this.activeArtifact } : null
  }

  getStagedArtifact(): CandidateArtifact | null {
    return this.stagedArtifact ? { ...this.stagedArtifact } : null
  }

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let proposals = 0
    let canaryActive = false
    let isDegraded = false
    let errorMsg: string | undefined

    if (this.deps?.proposalCount) {
      try {
        proposals = await this.deps.proposalCount()
      } catch (e) {
        isDegraded = true
        errorMsg = String(e)
      }
    }
    if (this.deps?.canaryActive) {
      try {
        canaryActive = this.deps.canaryActive()
      } catch (e) {
        isDegraded = true
        errorMsg = errorMsg ? `${errorMsg}; ${String(e)}` : String(e)
      }
    }

    const latencyMs = Date.now() - t0
    return {
      id: this.id,
      version: this.version,
      status: isDegraded ? 'degraded' : 'healthy',
      latencyMs,
      message: isDegraded
        ? `degraded: ${errorMsg}`
        : `proposals=${proposals} canary=${canaryActive ? 'active' : 'idle'} artifact=${this.activeArtifact?.proposalId ?? 'baseline'}`,
      details: {
        proposals,
        canaryActive,
        closedLoopEnabled: true,
        activeArtifact: this.activeArtifact?.proposalId ?? null,
        activePatchHash: this.activeArtifact?.patchHash ?? null,
        stagedArtifact: this.stagedArtifact?.proposalId ?? null,
        error: errorMsg ?? null,
      } as unknown as JsonValue,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const t0 = Date.now()
    const checks: Array<{ name: string; passed: boolean; detail: string }> = []

    // 1. Governance proposal store readability probe
    if (this.deps?.proposalCount) {
      try {
        const count = await this.deps.proposalCount()
        const valid = typeof count === 'number' && Number.isFinite(count) && count >= 0
        checks.push({
          name: 'proposal_store_probe',
          passed: valid,
          detail: valid ? `count=${count}` : 'invalid proposal count',
        })
      } catch (e) {
        checks.push({ name: 'proposal_store_probe', passed: false, detail: String(e) })
      }
    }

    // 2. Ledger integrity probe when wired
    if (this.deps?.verifyLedgerIntegrity) {
      try {
        const intact = await this.deps.verifyLedgerIntegrity()
        checks.push({
          name: 'ledger_integrity_probe',
          passed: Boolean(intact),
          detail: intact ? 'chain valid' : 'chain broken',
        })
      } catch (e) {
        checks.push({ name: 'ledger_integrity_probe', passed: false, detail: String(e) })
      }
    }

    // 3. Upgrade fail-closed invariant check (without mutating live state)
    const bareRejection = this.validateArtifactForUpgrade(undefined)
    checks.push({
      name: 'artifact_gate_invariant',
      passed: !bareRejection.ok,
      detail: bareRejection.ok ? 'bare upgrade unexpectedly allowed' : bareRejection.reason,
    })

    // 4. Artifact integrity check if a candidate artifact is active
    if (this.activeArtifact) {
      const digest = createHash('sha256')
        .update(`${this.activeArtifact.proposalId}:${this.activeArtifact.patchHash}`)
        .digest('hex')
      const validArtifact = this.activeArtifact.verification?.verified === true && Boolean(digest)
      checks.push({
        name: 'active_artifact_integrity',
        passed: validArtifact,
        detail: `${this.activeArtifact.proposalId}@${this.version}`,
      })
    }

    const passed = checks.filter((c) => c.passed).length
    const successRate = checks.length > 0 ? Math.round((passed / checks.length) * 1000) / 1000 : 0
    const latencyMs = Math.max(1, Date.now() - t0)

    return {
      id: this.id,
      version: this.version,
      latencyMs,
      successRate,
      costDelta: 0,
      timestamp: Date.now(),
      details: {
        mode: 'capability-probe',
        checksTotal: checks.length,
        checksPassed: passed,
        checks,
        activeArtifact: this.activeArtifact?.proposalId ?? null,
        initiatives: ['evolution-engine', 'canary-governance'],
      } as unknown as JsonValue,
    }
  }

  private validateArtifactForUpgrade(
    candidate?: CandidateArtifact,
  ): { ok: true; artifact: CandidateArtifact } | { ok: false; reason: string } {
    if (!candidate) {
      return {
        ok: false,
        reason: 'refused bare semver bump: verified candidate artifact required',
      }
    }
    if (!candidate.proposalId?.trim() || !candidate.patchHash?.trim()) {
      return {
        ok: false,
        reason: 'refused upgrade: candidate proposalId and patchHash required',
      }
    }
    if (candidate.verification?.verified !== true) {
      return {
        ok: false,
        reason: 'refused upgrade: candidate artifact is not verified',
      }
    }
    if (
      candidate.verification.provenance === 'heuristic' ||
      candidate.verification.provenance === 'unavailable'
    ) {
      return {
        ok: false,
        reason: `refused upgrade: candidate provenance '${candidate.verification.provenance}' is not measured`,
      }
    }
    return { ok: true, artifact: candidate }
  }

  async upgrade(candidate?: CandidateArtifact): Promise<UpgradeResult> {
    const resolved = candidate ?? this.stagedArtifact ?? undefined
    const check = this.validateArtifactForUpgrade(resolved)
    if (!check.ok) {
      return {
        id: this.id,
        fromVersion: this.version,
        toVersion: this.version,
        upgraded: false,
        reason: check.reason,
        timestamp: Date.now(),
      }
    }

    if (this.verifier) {
      let verdict: { ok: boolean; reason?: string }
      try {
        verdict = await this.verifier(check.artifact)
      } catch (e) {
        verdict = { ok: false, reason: `verifier error: ${String(e).slice(0, 200)}` }
      }
      if (!verdict.ok) {
        return {
          id: this.id,
          fromVersion: this.version,
          toVersion: this.version,
          upgraded: false,
          reason: `refused upgrade: ${verdict.reason ?? 'artifact not confirmed by governance'}`,
          timestamp: Date.now(),
        }
      }
    }

    const from = this.version
    this.prior = from
    this.priorArtifacts.push({
      version: from,
      artifact: this.activeArtifact ? { ...this.activeArtifact } : null,
    })

    const nextVer = check.artifact.version?.trim() || nextPatchVersion(from)
    this.version = nextVer
    this.activeArtifact = { ...check.artifact, version: nextVer }
    this.stagedArtifact = null

    return {
      id: this.id,
      fromVersion: from,
      toVersion: this.version,
      upgraded: true,
      reason: `applied verified artifact ${check.artifact.proposalId} (${check.artifact.patchHash.slice(0, 12)})`,
      timestamp: Date.now(),
    }
  }

  async rollback(): Promise<void> {
    const prev = this.priorArtifacts.pop()
    if (prev) {
      this.version = prev.version
      this.activeArtifact = prev.artifact
      this.prior = this.priorArtifacts[this.priorArtifacts.length - 1]?.version ?? null
      return
    }
    if (this.prior) {
      this.version = this.prior
      this.activeArtifact = null
      this.prior = null
    }
  }
}
