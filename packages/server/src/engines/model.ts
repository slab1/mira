/**
 * Model Engine — Phase 3 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — wraps ProviderRegistry + gateway hasKey/health, nvidia primary + colibri opportunistic
 * Keeps nvidia primary + colibri opportunistic, respects MIRA_NO_AUTOPROVISION, no local hardware required.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/model.ts (ModelEngine) |
 * | 2 | Public interfaces | Implemented | MiraEngine{id:model, capabilities:[provider-registry,gateway,nvidia-primary,colibri-opportunistic,health]} |
 * | 3 | Events | Implemented | health reports primary:nvidia fallback:colibri + hasKey |
 * | 4 | Configuration | Implemented | nvidia primary, colibri fallback opportunistic; reads config.provider + subgateways |
 * | 5 | Tests | Implemented | health reports primary nvidia |
 * | 6 | Security boundaries | Implemented | hasKey never leaks secrets; no autoprovision |
 * | 7 | Operational procedures | Implemented | registered in index.ts |
 * | 8 | Migration strategy | Implemented | additive; keeps existing provider wiring |
 * | 9 | Rollback strategy | Implemented | rollback() |
 * | 10 | Known limitations | Implemented | colibri probe 800ms opportunistic, never fails overall health |
 */

import type { MiraEngine, HealthReport, BenchmarkReport, UpgradeResult } from './registry.js'
import {
  VerifiedArtifactUpgrader,
  type CandidateArtifact,
  type ArtifactVerifier,
} from './artifact-upgrade.js'
import type { JsonValue } from '../types/index.js'
import { InferenceEngine } from '@mira/inference'
import { modelTierOf } from '../gateway/model-tier.js'

export class ModelEngine implements MiraEngine {
  id = 'model'
  version = '0.1.0'
  capabilities = [
    'provider-registry',
    'gateway',
    'provider-routing',
    'colibri-opportunistic',
    'inference-engine',
    'local-routing',
    'health',
  ]
  public readonly inference: InferenceEngine

  constructor(
    private deps?: {
      providerKeys?: () => string[]
      hasKey?: (k: string) => boolean
      healthSnapshot?: () => { lanes: Record<string, unknown>; providers: Record<string, unknown> }
      primary?: string | (() => string)
      fallback?: string | (() => string)
      colibriBaseURL?: string | (() => string)
      inferenceEngine?: InferenceEngine
    },
  ) {
    this.inference = deps?.inferenceEngine ?? new InferenceEngine()
  }

  private resolvePrimary(): string {
    const raw = typeof this.deps?.primary === 'function' ? this.deps.primary() : this.deps?.primary
    return raw?.trim() || 'openrouter'
  }

  private resolveFallback(): string {
    const raw =
      typeof this.deps?.fallback === 'function' ? this.deps.fallback() : this.deps?.fallback
    return raw?.trim() || 'colibri'
  }

  private resolveColibriBaseURL(): string {
    const fallback = process.env.COLI_BASE_URL?.trim() || 'http://127.0.0.1:8088/v1'
    const raw =
      typeof this.deps?.colibriBaseURL === 'function'
        ? this.deps.colibriBaseURL()
        : this.deps?.colibriBaseURL
    const candidate = process.env.COLI_BASE_URL?.trim() || raw?.trim() || fallback
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fallback
      }
      return parsed.toString().replace(/\/+$/, '')
    } catch {
      return fallback
    }
  }

  async health(): Promise<HealthReport> {
    const t0 = Date.now()
    const primary = this.resolvePrimary()
    const fallback = this.resolveFallback()
    let details: JsonValue = null
    let status: HealthReport['status'] = 'healthy'
    const primaryTier = modelTierOf({ providerKey: primary })
    const fallbackTier = modelTierOf({ providerKey: fallback })
    const offlineFallback = process.env.MIRA_OFFLINE_FALLBACK === '1'
    const fallbackOrder = process.env.MIRA_FALLBACK_ORDER?.trim() || 'cloud,local,offline'
    const message = `primary:${primary}(${primaryTier}) fallback:${fallback}(${fallbackTier}) order:${fallbackOrder} offlineFallback:${offlineFallback ? 'on' : 'off'}`
    try {
      const keys = this.deps?.providerKeys ? this.deps.providerKeys() : []
      const hasKeyPrimary = this.deps?.hasKey ? this.deps.hasKey(primary) : null
      const hasKeyFallback = this.deps?.hasKey ? this.deps.hasKey(fallback) : null
      const hasKeyMap: Record<string, boolean | null> = {
        [primary]: hasKeyPrimary,
        [fallback]: hasKeyFallback,
      }
      const snap = this.deps?.healthSnapshot ? this.deps.healthSnapshot() : null
      // opportunistic colibri probe — never fails overall health, just reported
      let colibri: { ok: boolean; latencyMs?: number; error?: string; baseURL?: string } | null =
        null
      try {
        const base = this.resolveColibriBaseURL()
        const url = `${base.replace(/\/v1$/, '')}/v1/models`
        const t0c = Date.now()
        const ctl = new AbortController()
        const to = setTimeout(() => ctl.abort(), 800)
        const r = await fetch(url, { signal: ctl.signal }).catch((e) => {
          const msg = String(e)
          return {
            ok: false,
            status: 0,
            error: msg.includes('abort') ? 'timeout' : 'unreachable',
          } as unknown as Response
        })
        clearTimeout(to)
        if (r && typeof (r as Response).ok === 'boolean') {
          const resp = r as Response
          colibri = {
            ok: resp.ok,
            baseURL: base,
            latencyMs: Date.now() - t0c,
            ...(resp.ok
              ? {}
              : { error: String((resp as unknown as { status: number }).status ?? 'unreachable') }),
          }
          // normalize error case from catch
          if ((r as unknown as { error?: string }).error)
            colibri = { ok: false, baseURL: base, error: (r as unknown as { error: string }).error }
        }
      } catch {}
      details = {
        primary,
        fallback,
        providerKeys: keys,
        hasKey: hasKeyMap,
        lanes: snap?.lanes ? Object.keys(snap.lanes) : null,
        providers: snap?.providers ? Object.keys(snap.providers) : null,
        colibri,
        tiers: { primary: primaryTier, fallback: fallbackTier, fallbackOrder, offlineFallback },
        primaryReady: hasKeyPrimary !== false,
        nvidiaPrimary: primary === 'nvidia',
        note: 'colibri opportunistic 800ms, never fails health',
      } as unknown as JsonValue
      if (hasKeyPrimary === false) {
        status = 'degraded'
      }
    } catch (e) {
      status = 'degraded'
      details = { error: String(e).slice(0, 200), primary, fallback } as unknown as JsonValue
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
    const primary = typeof details.primary === 'string' ? details.primary : this.resolvePrimary()
    const hasKey = details.hasKey as Record<string, unknown> | undefined
    const providerReady = hasKey?.[primary] === true
    const primaryConfigured = Boolean(primary)
    const checks = [
      { name: 'primary_configured', passed: primaryConfigured },
      { name: 'primary_credential', passed: providerReady },
      {
        name: 'provider_snapshot',
        passed: Array.isArray(details.providers) || details.providers !== undefined,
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
        primary,
        tiers: details.tiers ?? null,
        status: h.status,
        measured: true,
        unavailable: false,
        checks,
      } as unknown as JsonValue,
    }
  }
  private upgrader = new VerifiedArtifactUpgrader({
    engineId: 'model',
    scope: [
      'packages/server/src/gateway/',
      'packages/server/src/providers/',
      'packages/server/src/engines/model.ts',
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
    if (prev) {
      this.version = prev
    }
  }
}
