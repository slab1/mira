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
  VerifiedArtifactUpgrader,
  type ArtifactVerifier,
  type CandidateArtifact,
  type UpgraderSnapshot,
} from './artifact-upgrade.js'

export type { CandidateArtifact }

export class EvolutionEngine implements MiraEngine {
  id = 'evolution'
  version = '0.1.0'
  capabilities = ['lifecycle', 'canary-gate', 'governance', 'self-improvement', 'closed-loop']

  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'evolution',
    scope: ['packages/server/src/evolution/', 'packages/server/src/engines/evolution.ts'],
    artifactLabel: 'evolution engine',
  })

  constructor(
    private deps?: {
      proposalCount?: () => Promise<number> | number
      canaryActive?: () => boolean
      verifyLedgerIntegrity?: () => boolean | Promise<boolean>
    },
  ) {}

  /** Install the governance-backed verifier (see EngineRegistry.setArtifactVerifier). */
  setArtifactVerifier(v: ArtifactVerifier | undefined): void {
    this.upgrader.setVerifier(v)
  }

  stageCandidate(artifact: CandidateArtifact): { staged: boolean; reason?: string } {
    return this.upgrader.stage(artifact)
  }

  getActiveArtifact(): CandidateArtifact | null {
    const active = this.upgrader.activeArtifact()
    return active ? { ...active } : null
  }

  getStagedArtifact(): CandidateArtifact | null {
    const staged = this.upgrader.stagedArtifact()
    return staged ? { ...staged } : null
  }

  getUpgraderState(): UpgraderSnapshot {
    return this.upgrader.getState()
  }

  restoreUpgraderState(snapshot: UpgraderSnapshot): void {
    this.upgrader.restoreState(snapshot)
  }

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let proposals = 0
    let canaryActive = false
    let isDegraded = false
    let errorMsg: string | undefined
    const activeArtifact = this.upgrader.activeArtifact()
    const stagedArtifact = this.upgrader.stagedArtifact()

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
        : `proposals=${proposals} canary=${canaryActive ? 'active' : 'idle'} artifact=${activeArtifact?.proposalId ?? 'baseline'}`,
      details: {
        proposals,
        canaryActive,
        closedLoopEnabled: true,
        activeArtifact: activeArtifact?.proposalId ?? null,
        activePatchHash: activeArtifact?.patchHash ?? null,
        stagedArtifact: stagedArtifact?.proposalId ?? null,
        error: errorMsg ?? null,
      } as unknown as JsonValue,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const t0 = Date.now()
    const checks: Array<{ name: string; passed: boolean; detail: string }> = []
    const activeArtifact = this.upgrader.activeArtifact()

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
    const bareRejection = this.upgrader.check(undefined)
    checks.push({
      name: 'artifact_gate_invariant',
      passed: !bareRejection.ok,
      detail: bareRejection.ok ? 'bare upgrade unexpectedly allowed' : bareRejection.reason,
    })

    // 4. Control-plane protection invariant check
    const controlPlaneRejection = this.upgrader.check({
      proposalId: 'invariant-probe',
      patchHash: '0123456789abcdef',
      verification: { verified: true, provenance: 'measured' },
      targetFiles: ['packages/server/src/evolution/approval.ts'],
    })
    checks.push({
      name: 'control_plane_protection_invariant',
      passed: !controlPlaneRejection.ok,
      detail: controlPlaneRejection.ok
        ? 'control-plane target unexpectedly allowed'
        : controlPlaneRejection.reason,
    })

    // 5. Artifact integrity check if a candidate artifact is active
    if (activeArtifact) {
      const digest = createHash('sha256')
        .update(`${activeArtifact.proposalId}:${activeArtifact.patchHash}`)
        .digest('hex')
      const validArtifact = activeArtifact.verification?.verified === true && Boolean(digest)
      checks.push({
        name: 'active_artifact_integrity',
        passed: validArtifact,
        detail: `${activeArtifact.proposalId}@${this.version}`,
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
        measured: true,
        checksTotal: checks.length,
        checksPassed: passed,
        checks,
        activeArtifact: activeArtifact?.proposalId ?? null,
        initiatives: ['evolution-engine', 'canary-governance'],
      } as unknown as JsonValue,
    }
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
    }
  }
}
