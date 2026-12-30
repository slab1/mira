/**
 * Shadow Golden Regression Suite
 *
 * Loads optional repo-scoped golden eval definitions from `.mira/golden-suite.json`,
 * runs each case without invoking a shell (argv array only), and computes
 * pass-rate and latency deltas against a baseline report.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'

export interface GoldenEvalCase {
  id: string
  description?: string
  /** Executable name or repo-relative path (never passed through a shell). */
  cmd: string
  args?: string[]
  timeoutMs?: number
  expectExitCode?: number
}

export interface GoldenSuiteDefinition {
  version: string
  cases: GoldenEvalCase[]
}

export interface GoldenCaseResult {
  id: string
  passed: boolean
  exitCode: number | null
  durationMs: number
  detail?: string
}

export interface GoldenSuiteReport {
  version: string
  timestamp: number
  total: number
  passed: number
  failed: number
  passRate: number
  totalDurationMs: number
  cases: GoldenCaseResult[]
}

export interface GoldenSuiteDelta {
  baselinePassRate: number
  candidatePassRate: number
  passRateDelta: number
  latencyDeltaMs: number
  regressedCases: string[]
  fixedCases: string[]
}

const MAX_CASES = 50
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 120_000
const ALLOWED_COMMANDS = new Set(['bun', 'node', 'npx', 'npm', 'python3', 'pytest', 'git'])

export function loadGoldenSuite(repoRoot: string): GoldenSuiteDefinition | null {
  const root = resolve(repoRoot)
  const path = resolve(root, '.mira', 'golden-suite.json')
  if (!path.startsWith(root + sep) || !existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      version?: unknown
      cases?: unknown
    }
    if (!Array.isArray(raw.cases)) return null
    const cases: GoldenEvalCase[] = []
    for (const item of raw.cases.slice(0, MAX_CASES)) {
      if (!item || typeof item !== 'object') continue
      const c = item as Record<string, unknown>
      const id = typeof c.id === 'string' ? c.id.trim() : ''
      const cmd = typeof c.cmd === 'string' ? c.cmd.trim() : ''
      if (!id || !cmd || !ALLOWED_COMMANDS.has(cmd)) continue
      const args = Array.isArray(c.args)
        ? c.args.filter((a): a is string => typeof a === 'string')
        : []
      const timeoutMs =
        typeof c.timeoutMs === 'number' && Number.isFinite(c.timeoutMs)
          ? Math.max(500, Math.min(MAX_TIMEOUT_MS, Math.round(c.timeoutMs)))
          : DEFAULT_TIMEOUT_MS
      const expectExitCode =
        typeof c.expectExitCode === 'number' && Number.isInteger(c.expectExitCode)
          ? c.expectExitCode
          : 0
      cases.push({
        id,
        description: typeof c.description === 'string' ? c.description.slice(0, 200) : undefined,
        cmd,
        args,
        timeoutMs,
        expectExitCode,
      })
    }
    return {
      version: typeof raw.version === 'string' ? raw.version : '1',
      cases,
    }
  } catch {
    return null
  }
}

export function runGoldenSuite(
  suite: GoldenSuiteDefinition,
  repoRoot: string,
  runner?: (c: GoldenEvalCase, cwd: string) => GoldenCaseResult,
): GoldenSuiteReport {
  const cwd = resolve(repoRoot)
  const cases: GoldenCaseResult[] = []
  let passed = 0
  let totalDurationMs = 0

  for (const c of suite.cases.slice(0, MAX_CASES)) {
    const start = Date.now()
    let result: GoldenCaseResult
    if (runner) {
      result = runner(c, cwd)
    } else if (!ALLOWED_COMMANDS.has(c.cmd)) {
      result = {
        id: c.id,
        passed: false,
        exitCode: null,
        durationMs: 0,
        detail: `command not allowlisted: ${c.cmd}`,
      }
    } else {
      const proc = spawnSync(c.cmd, c.args ?? [], {
        cwd,
        shell: false,
        timeout: c.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        encoding: 'utf8',
      })
      const durationMs = Date.now() - start
      const expected = c.expectExitCode ?? 0
      const ok = !proc.error && proc.status === expected
      result = {
        id: c.id,
        passed: ok,
        exitCode: proc.status,
        durationMs,
        ...(ok
          ? {}
          : {
              detail: (proc.error?.message ?? proc.stderr ?? proc.stdout ?? '').slice(0, 400),
            }),
      }
    }
    if (result.passed) passed++
    totalDurationMs += result.durationMs
    cases.push(result)
  }

  const total = cases.length
  return {
    version: suite.version,
    timestamp: Date.now(),
    total,
    passed,
    failed: total - passed,
    passRate: total > 0 ? Number((passed / total).toFixed(4)) : 1,
    totalDurationMs,
    cases,
  }
}

export function compareGoldenReports(
  baseline: GoldenSuiteReport,
  candidate: GoldenSuiteReport,
): GoldenSuiteDelta {
  const baseById = new Map(baseline.cases.map((c) => [c.id, c.passed]))
  const regressedCases: string[] = []
  const fixedCases: string[] = []
  for (const c of candidate.cases) {
    const prev = baseById.get(c.id)
    if (prev === true && !c.passed) regressedCases.push(c.id)
    if (prev === false && c.passed) fixedCases.push(c.id)
  }
  return {
    baselinePassRate: baseline.passRate,
    candidatePassRate: candidate.passRate,
    passRateDelta: Number((candidate.passRate - baseline.passRate).toFixed(4)),
    latencyDeltaMs: candidate.totalDurationMs - baseline.totalDurationMs,
    regressedCases,
    fixedCases,
  }
}
