/**
 * Patch Engine — Autonomous AST patching, hash-anchored edits, and snapshot rollbacks.
 *
 * Implements MiraEngine for EngineRegistry. Coordinates multi-layer fallback editing,
 * pre-edit snapshot creation, verification diffing, and zero-regression patch guarantees.
 */

import { writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'
import { applyEditWithFallback } from '../tools/edit-fallback.js'

export class PatchEngine implements MiraEngine {
  id = 'patch'
  version = '0.1.0'
  capabilities = [
    'autonomous-patching',
    'ast-diff',
    'verification-gates',
    'rollback-safety',
    'hash-anchored-edits',
  ]
  private prior: string | null = null

  constructor(
    private deps?: {
      snapshotCount?: () => Promise<number> | number
      activePatches?: () => number
      rollbackLatestSnapshot?: () => Promise<boolean> | boolean
    },
  ) {}

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    let snapshots = 0
    let editEngineWorking = false
    let isDegraded = false
    let errMessage = ''

    try {
      if (this.deps?.snapshotCount) {
        snapshots = await this.deps.snapshotCount()
      }
    } catch (e) {
      isDegraded = true
      errMessage = String(e)
    }

    let tmpDir: string | null = null
    try {
      tmpDir = mkdtempSync(join(tmpdir(), 'mira-patch-health-'))
      const tmpPath = join(tmpDir, 'test.txt')
      writeFileSync(tmpPath, 'line 1\nline 2\nline 3\n', 'utf-8')

      const res = await applyEditWithFallback(tmpPath, 'line 2', 'line 2 updated')
      editEngineWorking = res.ok && !!res.verification?.verified
    } catch (e) {
      editEngineWorking = false
      isDegraded = true
      errMessage = errMessage ? `${errMessage}; ${String(e)}` : String(e)
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true })
        } catch {}
      }
    }

    const latencyMs = Date.now() - t0
    return {
      id: this.id,
      version: this.version,
      status: isDegraded || !editEngineWorking ? 'degraded' : 'healthy',
      latencyMs,
      message:
        isDegraded || !editEngineWorking
          ? `degraded: ${errMessage || 'fallback edit engine failure'}`
          : `patch engine operational, snapshots=${snapshots}`,
      details: {
        snapshots,
        hashAnchoredFallbackLayers: 9,
        editEngineWorking,
        autoSnapshot: true,
      } as unknown as JsonValue,
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    const t0 = Date.now()
    const iterations = 5
    let passes = 0

    let tmpDir: string | null = null
    try {
      tmpDir = mkdtempSync(join(tmpdir(), 'mira-patch-bench-'))
      const tmpPath = join(tmpDir, 'test.txt')
      const doc = Array.from({ length: 20 }, (_, i) => `const val_${i} = ${i * 2}`).join('\n')
      writeFileSync(tmpPath, doc, 'utf-8')

      for (let i = 0; i < iterations; i++) {
        const res = await applyEditWithFallback(
          tmpPath,
          `const val_${i} = ${i * 2}`,
          `const val_${i} = ${i * 2 + 1}`,
        )
        if (res.ok) passes++
      }
    } catch {
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true })
        } catch {}
      }
    }

    const latencyMs = Math.max(1, Math.round((Date.now() - t0) / iterations))
    const successRate = passes / iterations

    return {
      id: this.id,
      version: this.version,
      latencyMs,
      successRate,
      costDelta: 0,
      timestamp: Date.now(),
      details: {
        iterations,
        passes,
        initiatives: ['autonomous-patch-engine', 'hash-anchored-edits'],
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'patch',
    artifactLabel: 'patch engine',
    scope: ['packages/server/src/patching/', 'packages/server/src/engines/patch.ts'],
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
    if (!this.prior) return
    if (this.deps?.rollbackLatestSnapshot) {
      const restored = await this.deps.rollbackLatestSnapshot()
      if (restored === false) {
        throw new Error('PatchEngine rollback failed: snapshot restoration failed')
      }
    }
    if (this.prior) {
      this.version = this.prior
      this.prior = null
    }
  }
}
