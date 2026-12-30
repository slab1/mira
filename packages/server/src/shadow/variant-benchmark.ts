/**
 * Variant Benchmark — real candidate measurement from a materialized tree
 *
 * Docs: MIRA_WEAKNESSES_AND_OBSTACLES.md §3/§5/§15 — the honest candidate.
 * `shadow/benchmark.ts` explicitly refuses to fabricate a candidate: a
 * self-benchmark of the registry engine compares production against itself and
 * "passes by construction", and the verifier-only measurement measures a verify
 * run, not the shipped code path.
 *
 * This module measures the candidate by RUNNING IT: given a materialized,
 * patched variant tree (governance/variant.ts), it executes real checks inside
 * that tree and reports what actually happened:
 *   - typecheck (tsc --noEmit) — the patched tree must compile
 *   - targeted category-profile behavioral/unit tests when present
 * Fail-closed by construction:
 *   - no materialized variant → NO measurement (never invent one)
 *   - a failing check → measurement with successRate 0 (the candidate is real
 *     and it is broken — that is the finding, not a missing instrument)
 *   - a check that cannot run (tooling absent) → treated as skipped, never as
 *     a pass (and fails `profilePassed` when required by an evaluation profile)
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/shadow/variant-benchmark.ts |
 * | 2 | Public interfaces | Implemented | measureVariant(opts), resolveEvaluationProfile(category), EVALUATION_PROFILES |
 * | 3 | Events | Implemented | none — pure measurement; callers record the result |
 * | 4 | Configuration | Implemented | MIRA_VARIANT_CHECKS (default profile/typecheck); per-check timeout via opts.timeoutMs (default 60s) |
 * | 5 | Tests | Implemented | packages/server/src/shadow/variant-benchmark.test.ts (no-variant, passing/failing trees, profiles) |
 * | 6 | Security boundaries | Implemented | runs only inside a disposable materialized tree; spawns with no shell interpolation of user input; cwd is the variant dir; never writes to the repo tree |
 * | 7 | Operational procedures | Implemented | shadow/start + evolution observe materialize a variant then call measureVariant; result feeds ShadowBenchmark as candidateMeasurement |
 * | 8 | Migration strategy | Implemented | additive; shadow/start keeps working without a variant |
 * | 9 | Rollback strategy | Implemented | variant trees are disposable (VariantWorkspace.dispose) |
 * | 10 | Known limitations | Implemented | behavioral traffic sampling continues in Canary Phase 5 |
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { JsonValue } from '../types/index.js'

import {
  compareGoldenReports,
  loadGoldenSuite,
  runGoldenSuite,
  type GoldenSuiteDelta,
  type GoldenSuiteReport,
} from './golden-suite.js'

export type VariantCheckKind = 'typecheck' | 'test' | 'golden'

export interface EvaluationProfile {
  name: string
  requiredChecks: VariantCheckKind[]
  targetTests: string[]
  minBehavioralScore: number
}

export const EVALUATION_PROFILES: Record<string, EvaluationProfile> = {
  security: {
    name: 'security',
    requiredChecks: ['typecheck', 'test'],
    targetTests: [
      'packages/server/src/evolution/security.test.ts',
      'packages/server/src/evolution/phase2.test.ts',
    ],
    minBehavioralScore: 1,
  },
  guardrails: {
    name: 'guardrails',
    requiredChecks: ['typecheck', 'test'],
    targetTests: [
      'packages/server/src/evolution/security.test.ts',
      'packages/server/src/evolution/phase2.test.ts',
    ],
    minBehavioralScore: 1,
  },
  memory: {
    name: 'memory',
    requiredChecks: ['typecheck', 'test'],
    targetTests: [
      'packages/server/src/memory/provenance.test.ts',
      'packages/server/src/memory/eviction.test.ts',
    ],
    minBehavioralScore: 1,
  },
  tool: {
    name: 'tool',
    requiredChecks: ['typecheck', 'test'],
    targetTests: ['packages/server/src/tools/tools.test.ts'],
    minBehavioralScore: 0.85,
  },
  model: {
    name: 'model',
    requiredChecks: ['typecheck', 'test'],
    targetTests: ['packages/server/src/engines/engines.test.ts'],
    minBehavioralScore: 0.85,
  },
  gateway: {
    name: 'gateway',
    requiredChecks: ['typecheck', 'test'],
    targetTests: ['packages/server/src/gateway/gateway.test.ts'],
    minBehavioralScore: 0.85,
  },
  agent: {
    name: 'agent',
    requiredChecks: ['typecheck', 'test'],
    targetTests: ['packages/server/src/agents/coordination.fencing.test.ts'],
    minBehavioralScore: 0.85,
  },
  evaluation: {
    name: 'evaluation',
    requiredChecks: ['typecheck', 'test'],
    targetTests: [
      'packages/server/src/evolution/verifier-integrity.test.ts',
      'packages/server/src/shadow/variant-benchmark.test.ts',
    ],
    minBehavioralScore: 1,
  },
  default: {
    name: 'default',
    requiredChecks: ['typecheck'],
    targetTests: [],
    minBehavioralScore: 0.8,
  },
}

export function resolveEvaluationProfile(category?: string): EvaluationProfile {
  const key = (category ?? 'default').trim().toLowerCase()
  return EVALUATION_PROFILES[key] ?? EVALUATION_PROFILES.default!
}

export interface VariantCheck {
  name: string
  /** 'pass' | 'fail' | 'skipped' — 'skipped' never counts as a pass. */
  outcome: 'pass' | 'fail' | 'skipped'
  exitCode?: number
  latencyMs: number
  detail?: string
}

export interface VariantMeasurement {
  version: string
  dir: string
  latencyMs: number
  successRate: number
  costDelta: number
  checks: VariantCheck[]
  profile?: string
  profilePassed?: boolean
  behavioralScore?: number
  goldenReport?: GoldenSuiteReport
  goldenDelta?: GoldenSuiteDelta
}

export interface VariantMeasureOptions {
  /** Absolute path to the materialized, patched tree (never the repo tree). */
  dir: string
  /** Version label for the candidate (e.g. `<engine>+exp:<simulationId>`). */
  version: string
  timeoutMs?: number
  /** Which checks to run — defaults to the resolved profile's requiredChecks (or ['typecheck']). */
  checks?: VariantCheckKind[]
  /** Optional improvement/engine category selecting an EvaluationProfile. */
  profile?: string
  /** Optional baseline golden report for regression delta gating via compareGoldenReports(). */
  baselineGoldenReport?: GoldenSuiteReport
}

interface CheckSpec {
  name: VariantCheckKind
  cmd: string
  args: string[]
}

/**
 * Resolve the REAL TypeScript compiler.
 *
 * Bare `npx tsc` in a tree without node_modules resolves the unrelated `tsc`
 * npm package (a deprecated placeholder that prints "This is not the tsc
 * command you are looking for") and — critically — EXITS 0. That would make
 * every broken candidate "pass" the shadow check, which is worse than having
 * no check at all. We only run a typecheck when the workspace compiler is
 * actually resolvable; otherwise the check is skipped (never a pass).
 */
function resolveTsc(variantDir?: string): string[] | null {
  const roots = [process.cwd(), ...(variantDir ? [variantDir] : []), import.meta.dir]
  const seen = new Set<string>()
  for (const root of roots) {
    let dir = root
    for (let i = 0; i < 8 && dir; i++) {
      if (seen.has(dir)) break
      seen.add(dir)
      const local = join(dir, 'node_modules', '.bin', 'tsc')
      if (existsSync(local)) {
        const tscJs = join(dir, 'node_modules', 'typescript', 'bin', 'tsc')
        if (existsSync(tscJs)) return [process.execPath, tscJs, '--noEmit']
        return [local, '--noEmit']
      }
      const parent = join(dir, '..')
      dir = parent === dir ? '' : parent
    }
  }
  return null
}

function findLocalTestFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f))
      .map((f) => join(dir, f))
  } catch {
    return []
  }
}

function run(spec: CheckSpec, dir: string, timeoutMs: number): Promise<VariantCheck> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    let settled = false
    const finish = (c: VariantCheck) => {
      if (settled) return
      settled = true
      resolve(c)
    }
    try {
      const proc = spawn(spec.cmd, spec.args, {
        cwd: dir,
        env: { ...process.env, MIRA_NO_AUTOPROVISION: '1', CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      })
      let stderr = ''
      proc.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < 2000) stderr += d.toString()
      })
      proc.on('error', (e) => {
        // Tooling absent (tsc/bun not found) — skipped, never a pass.
        finish({
          name: spec.name,
          outcome: 'skipped',
          latencyMs: Date.now() - t0,
          detail: String(e).slice(0, 200),
        })
      })
      proc.on('close', (code) => {
        const out = code === 0 ? 'pass' : 'fail'
        finish({
          name: spec.name,
          outcome: out,
          exitCode: code ?? undefined,
          latencyMs: Date.now() - t0,
          ...(code !== 0 && stderr ? { detail: stderr.slice(0, 400) } : {}),
        })
      })
    } catch (e) {
      finish({
        name: spec.name,
        outcome: 'skipped',
        latencyMs: Date.now() - t0,
        detail: String(e).slice(0, 200),
      })
    }
  })
}

/**
 * Measure a materialized candidate tree by running real checks inside it.
 * Returns null when there is no candidate to measure (fail-closed — the caller
 * then falls back to whatever it did before, never to a fabricated number).
 */
export async function measureVariant(
  opts: VariantMeasureOptions,
): Promise<VariantMeasurement | null> {
  if (!opts?.dir) return null
  const dir = String(opts.dir)
  const timeoutMs = opts.timeoutMs ?? 60_000
  const profile = opts.profile ? resolveEvaluationProfile(opts.profile) : undefined
  const wanted = opts.checks ?? profile?.requiredChecks ?? ['typecheck']
  const t0 = Date.now()

  const results: VariantCheck[] = []
  let goldenReport: GoldenSuiteReport | undefined
  let goldenDelta: GoldenSuiteDelta | undefined
  const recordGoldenCheck = (suite: NonNullable<ReturnType<typeof loadGoldenSuite>>) => {
    goldenReport = runGoldenSuite(suite, dir)
    if (opts.baselineGoldenReport) {
      goldenDelta = compareGoldenReports(opts.baselineGoldenReport, goldenReport)
    }
    const regressed = goldenDelta?.regressedCases ?? []
    const passedGolden = goldenReport.failed === 0 && regressed.length === 0
    const detail =
      regressed.length > 0
        ? `${goldenReport.passed}/${goldenReport.total} golden cases passed (${regressed.length} regressed vs baseline: ${regressed.slice(0, 3).join(', ')})`
        : `${goldenReport.passed}/${goldenReport.total} golden cases passed`
    results.push({
      name: 'golden',
      outcome: passedGolden ? 'pass' : 'fail',
      latencyMs: goldenReport.totalDurationMs,
      detail,
    })
  }
  for (const name of wanted) {
    if (name === 'typecheck') {
      const tsc = resolveTsc(dir)
      if (!tsc) {
        // No real compiler resolvable — skipped, never counted as a pass.
        results.push({
          name: 'typecheck',
          outcome: 'skipped',
          latencyMs: 0,
          detail:
            'no real TypeScript compiler resolvable (bare npx tsc is the deprecated placeholder package and exits 0)',
        })
        continue
      }
      results.push(
        await run({ name: 'typecheck', cmd: tsc[0]!, args: tsc.slice(1) }, dir, timeoutMs),
      )
      continue
    }
    if (name === 'test') {
      const targetTests = (profile?.targetTests ?? []).filter((rel) => existsSync(join(dir, rel)))
      const localTests = targetTests.length === 0 ? findLocalTestFiles(dir) : []
      const testArgs =
        targetTests.length > 0
          ? ['test', ...targetTests]
          : localTests.length > 0
            ? ['test', ...localTests]
            : null
      if (!testArgs) {
        // Fail closed on missing test evidence: skipped never counts as passing.
        results.push({
          name: 'test',
          outcome: 'skipped',
          latencyMs: 0,
          detail: `no matching target tests found in variant tree for profile "${profile?.name ?? 'default'}"`,
        })
        continue
      }
      results.push(await run({ name: 'test', cmd: 'bun', args: testArgs }, dir, timeoutMs))
      continue
    }
    if (name === 'golden') {
      const suite = loadGoldenSuite(dir)
      if (!suite || suite.cases.length === 0) {
        results.push({
          name: 'golden',
          outcome: 'skipped',
          latencyMs: 0,
          detail: 'no .mira/golden-suite.json found in variant tree',
        })
        continue
      }
      recordGoldenCheck(suite)
      continue
    }
  }

  if (!wanted.includes('golden')) {
    const suite = loadGoldenSuite(dir)
    if (suite && suite.cases.length > 0) {
      recordGoldenCheck(suite)
    }
  }

  // No check produced a verdict → no measurement (never invent one).
  const decided = results.filter((c) => c.outcome !== 'skipped')
  if (decided.length === 0) return null

  const passed = decided.filter((c) => c.outcome === 'pass').length
  const totalWithRequired = profile ? results.length : decided.length
  const behavioralScore =
    totalWithRequired > 0 ? Math.round((passed / totalWithRequired) * 1000) / 1000 : 0

  let profilePassed: boolean | undefined
  if (profile) {
    const requiredOk = profile.requiredChecks.every((reqName) =>
      results.some((r) => r.name === reqName && r.outcome === 'pass'),
    )
    profilePassed = requiredOk && behavioralScore >= profile.minBehavioralScore
  }

  return {
    version: String(opts.version ?? 'candidate'),
    dir,
    latencyMs: Date.now() - t0,
    successRate: passed / decided.length,
    // Candidate execution cost is the measured check time, normalized against
    // the §16 cost baseline per task (0.18).
    costDelta: Math.max(0, (Date.now() - t0) / 1000 / 0.18),
    checks: results,
    ...(profile
      ? {
          profile: profile.name,
          profilePassed,
          behavioralScore,
        }
      : {}),
    ...(goldenReport ? { goldenReport } : {}),
    ...(goldenDelta ? { goldenDelta } : {}),
  }
}

/** Measurement detail shaped for the shadow record / Bus payload. */
export function measurementToJson(m: VariantMeasurement): JsonValue {
  return {
    version: m.version,
    latencyMs: m.latencyMs,
    successRate: m.successRate,
    costDelta: m.costDelta,
    checks: m.checks,
    ...(m.profile !== undefined ? { profile: m.profile } : {}),
    ...(m.profilePassed !== undefined ? { profilePassed: m.profilePassed } : {}),
    ...(m.behavioralScore !== undefined ? { behavioralScore: m.behavioralScore } : {}),
    ...(m.goldenDelta !== undefined ? { goldenDelta: m.goldenDelta } : {}),
    source: 'variant-tree-execution',
  } as unknown as JsonValue
}
