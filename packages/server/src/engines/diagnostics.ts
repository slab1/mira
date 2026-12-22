/**
 * Engine Diagnostics & Remediation Hints
 *
 * Normalizes engine HealthReport payloads for API consumers (Web & TUI) by
 * extracting structured check results, failing check descriptions, and
 * actionable remediation steps without altering core MiraEngine.health() types.
 */

import type { HealthReport } from './registry.js'

export interface EngineCheckItem {
  name: string
  passed: boolean
  detail: string
}

export interface EngineFailingCheck {
  name: string
  detail: string
}

export interface EnrichedHealthReport extends HealthReport {
  checks: EngineCheckItem[]
  failingChecks: EngineFailingCheck[]
  remediation: string[]
}

const DEFAULT_REMEDIATION: Record<string, string> = {
  agent: 'Inspect agent templates in packages/server/src/agents/templates.ts and verify readonly bashAllowlist entries match PLAN_BASH_ALLOWLIST without mutating tools.',
  model: 'Configure at least one primary provider API key (e.g. NVIDIA_API_KEY, OPENROUTER_API_KEY, ANTHROPIC_API_KEY) or check provider gateway connectivity.',
  shadow: 'Ensure workspace isolation runtime (git worktree, container runtime, or bwrap sandbox) is available before running shadow benchmarks.',
  memory: 'Verify Mira SQLite memory database initialized cleanly and knowledge store is writable.',
  retrieval: 'Verify knowledge entries or FTS index are initialized; run an indexing pass if retrieval probes fail.',
  learning: 'Ensure LearningScheduler is started and UsageLearner / KnowledgeBase dependencies are wired.',
  tool: 'Verify tool registry populated core tools cleanly on server startup.',
  security: 'Check guardrail configuration and security validator initialization in config/store.',
  evolution: 'Check EvolutionCoordinator dependencies (ledger, approval gate, rollback manager) and retry benchmark.',
  ledger: 'Verify evolution_ledger SQLite table integrity and writable database path.',
  research: 'Check research sanitizer/corroboration module and network reachability when web research is enabled.',
  patch: 'Verify PatchingEngine repository root and applier permissions; assign an isolated writable workspace for autopilot patching.',
  'self-healing': 'Verify RollbackManager and LoopGuard stores initialized cleanly on startup.',
  planning: 'Check planning engine configuration and task decomposition dependencies.',
  evaluation: 'Verify evaluator baseline & scoring modules initialized without errors.',
  registry: 'Inspect degraded/unhealthy individual engines listed below and run per-engine benchmarks.',
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function pushCheck(list: EngineCheckItem[], name: string, passed: boolean, detail: string): void {
  if (list.some((c) => c.name === name)) return
  list.push({ name, passed, detail })
}

export function enrichEngineHealthReport(
  report: HealthReport,
  allReports?: Record<string, HealthReport>,
): EnrichedHealthReport {
  const details = asRecord(report.details)
  const checks: EngineCheckItem[] = []
  const remediation: string[] = []
  const addRemediation = (hint: string) => {
    const trimmed = hint.trim()
    if (trimmed && !remediation.includes(trimmed)) remediation.push(trimmed)
  }

  // 1. Reuse explicit details.checks if engine already emitted them
  if (Array.isArray(details?.checks)) {
    for (const raw of details.checks) {
      const rec = asRecord(raw)
      if (!rec || typeof rec.name !== 'string') continue
      const passed = Boolean(rec.passed)
      const detail =
        typeof rec.detail === 'string' && rec.detail.trim()
          ? rec.detail.trim()
          : passed
            ? 'passed'
            : `check "${rec.name}" failed`
      pushCheck(checks, rec.name, passed, detail)
    }
  }

  // 2. Inspect common boolean/array health fields in details
  if (details) {
    if (typeof details.error === 'string' && details.error.trim()) {
      pushCheck(checks, 'runtime_probe', false, details.error.trim())
    }
    if (Array.isArray(details.invalidTemplates) && details.invalidTemplates.length > 0) {
      const bad = details.invalidTemplates.map(String).join(', ')
      pushCheck(checks, 'template_contract', false, `Malformed agent templates: ${bad}`)
      addRemediation(`Fix malformed template fields (system, description, tools, permissions) for: ${bad}.`)
    }
    if (Array.isArray(details.unsafeReadonlyTemplates) && details.unsafeReadonlyTemplates.length > 0) {
      const bad = details.unsafeReadonlyTemplates.map(String).join(', ')
      pushCheck(
        checks,
        'readonly_safety',
        false,
        `Readonly templates violate safety rules (forbidden write tools or un-allowlisted bash): ${bad}`,
      )
      addRemediation(
        `Remove mutating tools (write/edit/patch/revert) or restrict bashAllowlist to PLAN_BASH_ALLOWLIST for readonly agent(s): ${bad}.`,
      )
    }
    if (details.routingReady === false) {
      addRemediation('Register required core routing templates: general, coder, reviewer, researcher.')
    }
    if (details.subagentsReady === false) {
      addRemediation('Register required subagent templates: explorer and fixer.')
    }
    if (details.isolationVerified === false || details.isolated === false) {
      pushCheck(checks, 'shadow_isolation', false, 'Isolated shadow execution environment not verified')
      addRemediation(DEFAULT_REMEDIATION.shadow!)
    }
    if (details.hasPrimaryKey === false || details.primaryReady === false) {
      pushCheck(checks, 'primary_credential', false, 'Primary LLM provider credential unavailable')
      addRemediation(DEFAULT_REMEDIATION.model!)
    }
    if (details.scheduler === false) {
      pushCheck(checks, 'learning_scheduler', false, 'LearningScheduler unavailable or stopped')
      addRemediation(DEFAULT_REMEDIATION.learning!)
    }
    if (details.knowledge === false) {
      pushCheck(checks, 'knowledge_store', false, 'KnowledgeBase store unavailable')
      addRemediation(DEFAULT_REMEDIATION.memory!)
    }
  }

  // 3. Registry aggregate check if provided allReports
  if (report.id === 'registry' && allReports) {
    const nonHealthy = Object.values(allReports).filter((r) => r.status !== 'healthy')
    pushCheck(
      checks,
      'member_engines',
      nonHealthy.length === 0,
      nonHealthy.length === 0
        ? `All ${Object.keys(allReports).length} member engines healthy`
        : `${nonHealthy.length} engine(s) degraded/unhealthy: ${nonHealthy.map((r) => `${r.id} (${r.status})`).join(', ')}`,
    )
    if (nonHealthy.length > 0) {
      addRemediation(
        `Inspect failing checks on: ${nonHealthy.map((r) => r.id).join(', ')} and run benchmarks after remediation.`,
      )
    }
  }

  // 4. Fallback overall status check if no checks were synthesized yet or report is non-healthy without any failing check
  const hasFailingCheck = checks.some((c) => !c.passed)
  if (checks.length === 0 || (report.status !== 'healthy' && !hasFailingCheck)) {
    const ok = report.status === 'healthy'
    pushCheck(
      checks,
      'engine_status',
      ok,
      ok
        ? report.message || `${report.id} engine healthy`
        : report.message || `${report.id} reported status "${report.status}"`,
    )
  }

  const failingChecks: EngineFailingCheck[] = checks
    .filter((c) => !c.passed)
    .map((c) => ({ name: c.name, detail: c.detail }))

  if (report.status !== 'healthy' || failingChecks.length > 0) {
    addRemediation(
      DEFAULT_REMEDIATION[report.id] ??
        `Run benchmark for "${report.id}" engine and inspect server logs for error details.`,
    )
  }

  return {
    ...report,
    checks,
    failingChecks,
    remediation,
  }
}
