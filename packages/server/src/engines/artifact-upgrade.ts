/**
 * Verified-artifact upgrades shared by every MiraEngine.
 *
 * An engine "upgrade" here is the engine adopting a candidate artifact that already passed the
 * evolution pipeline (verification → governance → human-approved promotion): the engine records the
 * artifact and bumps its version, and can roll back to the previous one. It does NOT hot-load code;
 * source changes still ship through the PR/autopilot path. What this guarantees is that an engine
 * can never be bumped without evidence, and that the evidence is about *that engine's* files.
 *
 * Refused unless ALL hold:
 *  - an artifact is supplied (no bare semver bumps)
 *  - proposalId and patchHash present, verification.verified === true, provenance measured
 *  - it lists target files, every one inside this engine's scope and none on the control plane
 *  - the optional external verifier (governance gate) confirms the claim
 */
import { isProtectedControlPlanePath, normalizeRepoPath } from '../evolution/control-plane.js'
import type { UpgradeResult } from './registry.js'

export interface CandidateArtifact {
  proposalId: string
  version?: string
  patchHash: string
  verification: {
    verified: boolean
    provenance?: string
    timestamp?: number
  }
  targetFiles?: string[]
  appliedBy?: string
}

export type ArtifactVerifier = (
  artifact: CandidateArtifact,
) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string }

export function nextPatchVersion(version: string): string {
  const parts = version.split('.').map((n) => (Number.isFinite(Number(n)) ? Number(n) : 0))
  while (parts.length < 3) parts.push(0)
  parts[2] = (parts[2] ?? 0) + 1
  return parts.join('.')
}

export interface ArtifactUpgraderOptions {
  engineId: string
  /** Repo-relative path prefixes (or exact files) this engine owns. Omit to skip scope checks. */
  scope?: readonly string[]
  verifier?: ArtifactVerifier
  /** Wording for refusal messages, e.g. 'patch engine' (default 'engine'). */
  artifactLabel?: string
}

export interface UpgraderSnapshot {
  active: CandidateArtifact | null
  history: Array<{ version: string; artifact: CandidateArtifact | null }>
}

export class VerifiedArtifactUpgrader {
  private staged: CandidateArtifact | null = null
  private active: CandidateArtifact | null = null
  private history: Array<{ version: string; artifact: CandidateArtifact | null }> = []
  private verifier?: ArtifactVerifier

  constructor(private opts: ArtifactUpgraderOptions) {
    this.verifier = opts.verifier
  }

  setVerifier(v: ArtifactVerifier | undefined): void {
    this.verifier = v
  }

  activeArtifact(): CandidateArtifact | null {
    return this.active
  }

  stagedArtifact(): CandidateArtifact | null {
    return this.staged
  }

  getState(): UpgraderSnapshot {
    return {
      active: this.active ? { ...this.active } : null,
      history: this.history.map((h) => ({
        version: h.version,
        artifact: h.artifact ? { ...h.artifact } : null,
      })),
    }
  }

  restoreState(snapshot: UpgraderSnapshot): void {
    this.active = snapshot.active ? { ...snapshot.active } : null
    this.history = Array.isArray(snapshot.history)
      ? snapshot.history.map((h) => ({
          version: h.version,
          artifact: h.artifact ? { ...h.artifact } : null,
        }))
      : []
    this.staged = null
  }

  /** Synchronous shape/scope checks (no external verifier). */
  check(
    candidate?: CandidateArtifact,
  ): { ok: true; artifact: CandidateArtifact } | { ok: false; reason: string } {
    if (!candidate) {
      return {
        ok: false,
        reason: `refused upgrade: verified ${this.opts.artifactLabel ?? 'engine'} artifact required (bare semver bumps are not allowed)`,
      }
    }
    if (!candidate.proposalId?.trim() || !candidate.patchHash?.trim()) {
      return { ok: false, reason: 'refused upgrade: candidate proposalId and patchHash required' }
    }
    if (candidate.patchHash.trim().length < 8) {
      return { ok: false, reason: 'refused upgrade: candidate patchHash too short' }
    }
    if (candidate.verification?.verified !== true) {
      return { ok: false, reason: 'refused upgrade: candidate artifact is not verified' }
    }
    const prov = candidate.verification.provenance
    if (prov === 'heuristic' || prov === 'unavailable') {
      return {
        ok: false,
        reason: `refused upgrade: candidate provenance '${prov}' is not measured`,
      }
    }
    const scope = this.opts.scope
    if (scope) {
      const files = (candidate.targetFiles ?? []).map(normalizeRepoPath).filter(Boolean)
      if (files.length === 0) {
        return {
          ok: false,
          reason: `refused upgrade: targetFiles required to prove scope for engine ${this.opts.engineId}`,
        }
      }
      for (const f of files) {
        if (isProtectedControlPlanePath(f)) {
          return { ok: false, reason: `refused upgrade: ${f} is protected control-plane code` }
        }
        if (!scope.some((s) => f === s || f.startsWith(s.endsWith('/') ? s : `${s}/`))) {
          return {
            ok: false,
            reason: `refused upgrade: ${f} is outside engine ${this.opts.engineId} scope`,
          }
        }
      }
    }
    return { ok: true, artifact: candidate }
  }

  stage(candidate: CandidateArtifact): { staged: boolean; reason?: string } {
    const res = this.check(candidate)
    if (!res.ok) return { staged: false, reason: res.reason }
    this.staged = res.artifact
    return { staged: true }
  }

  /** Apply the supplied (or staged) artifact. Caller assigns the returned version. */
  async upgrade(
    currentVersion: string,
    candidate?: CandidateArtifact,
  ): Promise<Omit<UpgradeResult, 'id' | 'timestamp'>> {
    const resolved = candidate ?? this.staged ?? undefined
    const res = this.check(resolved)
    if (!res.ok) {
      return {
        fromVersion: currentVersion,
        toVersion: currentVersion,
        upgraded: false,
        reason: res.reason,
      }
    }
    if (this.verifier) {
      let verdict: { ok: boolean; reason?: string }
      try {
        verdict = await this.verifier(res.artifact)
      } catch (e) {
        verdict = { ok: false, reason: `verifier error: ${String(e).slice(0, 200)}` }
      }
      if (!verdict.ok) {
        return {
          fromVersion: currentVersion,
          toVersion: currentVersion,
          upgraded: false,
          reason: `refused upgrade: ${verdict.reason ?? 'artifact not confirmed by governance'}`,
        }
      }
    }
    this.history.push({
      version: currentVersion,
      artifact: this.active ? { ...this.active } : null,
    })
    const next = res.artifact.version?.trim() || nextPatchVersion(currentVersion)
    this.active = { ...res.artifact, version: next }
    this.staged = null
    return {
      fromVersion: currentVersion,
      toVersion: next,
      upgraded: true,
      reason: `applied verified artifact ${res.artifact.proposalId} (${res.artifact.patchHash.slice(0, 12)})`,
    }
  }

  /** Revert to the previous version; returns it, or null when there is nothing to roll back. */
  rollback(): string | null {
    const prev = this.history.pop()
    if (!prev) return null
    this.active = prev.artifact
    return prev.version
  }
}
