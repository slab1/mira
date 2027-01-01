/**
 * Mira Eval — Benchmarks (SWE-bench, Terminal-Bench, LoCoMo)
 *
 * Each benchmark is a tiny adapter over JSON fixtures so the eval runs
 * deterministically without cloning 2k-task datasets. Fixtures live in
 * ./fixtures/*.json and mirror the real schema (issue → patch, task → shell,
 * conversation → QA). Swap fixture loader for HF `datasets` or real harness when
 * you need full runs.
 *
 * Usage:
 *   import { runBenchmark, listBenchmarks, getBenchmark } from "./benchmarks.js"
 *   const r = await runBenchmark("swe-bench-mini", { limit: 3 })
 */

export type BenchmarkId = 'swe-bench-mini' | 'terminal-bench-mini' | 'locomo-mini'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from '../types/index.js'
import type { Gateway } from '../gateway/index.js'
import { modelTierOf } from '../gateway/model-tier.js'

export type BenchmarkExecutionMode = 'auto' | 'live' | 'fixture'
export type ResolvedExecutionMode = 'live' | 'custom' | 'fixture'

/** Free-form per-task metadata carried through to judges/reporters */
export interface BenchmarkTaskMeta {
  solution?: string
  [key: string]: JsonValue | undefined
}

export interface BenchmarkTask {
  id: string
  input: string
  expected: string
  context?: string
  /** run inside the read-only fixture repo (tool-use suite) */
  workspace?: string
  /** programmatic answer checks, applied on top of the judge */
  checks?: TaskChecks
  meta?: BenchmarkTaskMeta
}

export interface BenchmarkDef {
  id: BenchmarkId
  label: string
  description: string
  /** source reference */
  source: string
  tasks: BenchmarkTask[]
}

export type EvalProfile = 'baseline' | 'lean-readonly'

export const LEAN_READONLY_TOOLS = ['read', 'glob', 'grep'] as const

/**
 * Permission rules for benchmark evaluation profiles.
 * - "baseline": preserves existing Stage 1 harness permissions unchanged.
 * - "lean-readonly" (Stage 2): strict default-deny read-only profile; allows only
 *   read/glob/grep with no writable tools, no bash, no network, and no delegation.
 */
export function buildEvalPermissionRules(
  profile: EvalProfile = 'baseline',
): Record<string, 'allow' | 'deny'> {
  if (profile === 'lean-readonly') {
    return {
      '*': 'deny',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
    }
  }
  return {
    '*': 'allow',
    read: 'allow',
    write: 'allow',
    edit: 'allow',
    glob: 'allow',
    grep: 'allow',
    // bash runs on the host (a CI runner with provider keys in its env), so it is opt-in.
    bash: process.env.MIRA_EVAL_ALLOW_BASH === '1' ? 'allow' : 'deny',
  }
}

export interface BenchmarkRunOptions {
  limit?: number
  judgeModel?: string
  model?: string
  /**
   * Execution mode for tasks:
   * - "live": force real SessionPrompt execution (throws if no provider API key & no gateway override)
   * - "fixture": force deterministic offline fixture responder (for no-network CI)
   * - "auto" (default): run real SessionPrompt when a provider API key or custom gateway is available
   *   (unless MIRA_JUDGE_MODE=heuristic is explicitly set), otherwise run fixture responder
   */
  mode?: BenchmarkExecutionMode
  /** Evaluation profile; defaults to "baseline" (Stage 1 unchanged). */
  profile?: EvalProfile
  maxSteps?: number
  cwd?: string
  /** Optional Gateway override so callers/tests can run full SessionPrompt without external keys */
  gateway?: Gateway
  /** Optional custom agent runner callback for harnesses/tests */
  agentRunner?: (task: BenchmarkTask) => Promise<string>
  /** Receives per-run telemetry from live SessionPrompt runs (Stage 1 evidence). */
  telemetrySink?: (t: RunTelemetry) => void
}

export interface BenchmarkResult {
  benchmark: BenchmarkId
  executionMode: ResolvedExecutionMode
  total: number
  passed: number
  passRate: number
  avgScore: number
  latencyMs: number
  tasks: Array<{
    taskId: string
    passed: boolean
    score: number
    verdict?: string
    executionMode?: ResolvedExecutionMode
  }>
}

import {
  consistencyByTask,
  aggregateMetric,
  costPerSuccess,
  fixtureTelemetry,
  hashOf,
  sha256,
  telemetryFromSse,
  type RunRecord,
  type RunTelemetry,
} from './run-metrics.js'

// ── Fixture loaders (static JSON) ─────────────────────────────────────

import sweBenchFixture from './fixtures/swe-bench.sample.json' with { type: 'json' }
import terminalBenchFixture from './fixtures/terminal-bench.sample.json' with { type: 'json' }
import locomoFixture from './fixtures/locomo.sample.json' with { type: 'json' }
import stage1Fixture from './fixtures/stage1-suite.json' with { type: 'json' }
import {
  TOOLS_PERMISSIONS,
  TOOLS_SUITE_ID,
  evaluateChecks,
  loadToolsSuite,
  materializeWorkspace,
  type ChecksResult,
  type TaskChecks,
} from './tool-suite.js'

// Fixture row shapes (supersets of the real files so the defensive
// fallback chains below keep compiling against future schema variants).
type SweBenchRow = {
  id?: string
  instance_id?: string
  problem_statement?: string
  patch?: string
  repo?: string
  expected?: string
  input?: string
  issue?: string
  solution?: string
  context?: string
}
type SweBenchFixture = SweBenchRow[] | { tasks?: SweBenchRow[]; instances?: SweBenchRow[] }

type TerminalBenchRow = {
  id?: string
  task_id?: string
  instruction?: string
  expected?: string
  solution?: string
  answer?: string
  environment?: string
  input?: string
  context?: string
}
type TerminalBenchFixture = TerminalBenchRow[] | { tasks?: TerminalBenchRow[] }

type LoCoMoQuestion = { id?: string; question?: string; answer?: string; category?: string }
type LoCoMoConversation = {
  id?: string
  qid?: string
  question?: string
  answer?: string
  conversation?: string
  context?: string
  questions?: LoCoMoQuestion[]
}
type LoCoMoFixture =
  LoCoMoConversation[] | { conversations?: LoCoMoConversation[]; tasks?: LoCoMoConversation[] }

function tasksFromSweBench(): BenchmarkTask[] {
  const fixture = sweBenchFixture as SweBenchFixture
  const arr: SweBenchRow[] = Array.isArray(fixture)
    ? fixture
    : (fixture.tasks ?? fixture.instances ?? [])
  return arr.map((t) => ({
    id: t.id ?? t.instance_id ?? String(Math.random()).slice(2),
    input: t.problem_statement ?? t.input ?? t.issue ?? '',
    expected: t.expected ?? t.patch ?? t.solution ?? '',
    context: t.context ?? t.repo ?? '',
    meta: t,
  }))
}

function tasksFromTerminalBench(): BenchmarkTask[] {
  const fixture = terminalBenchFixture as TerminalBenchFixture
  const arr: TerminalBenchRow[] = Array.isArray(fixture) ? fixture : (fixture.tasks ?? [])
  return arr.map((t) => ({
    id: t.id ?? t.task_id ?? '',
    input: t.instruction ?? t.input ?? '',
    expected: t.expected ?? t.solution ?? t.answer ?? '',
    context: t.context ?? t.environment ?? '',
    meta: t,
  }))
}

function tasksFromLoCoMo(): BenchmarkTask[] {
  const fixture = locomoFixture as LoCoMoFixture
  const arr: LoCoMoConversation[] = Array.isArray(fixture)
    ? fixture
    : (fixture.conversations ?? fixture.tasks ?? [])
  // LoCoMo: long conversation + questions; flatten to tasks
  const out: BenchmarkTask[] = []
  for (const conv of arr) {
    if (conv.question && conv.answer) {
      out.push({
        id: conv.id ?? conv.qid ?? String(out.length),
        input: conv.question,
        expected: conv.answer,
        context: conv.context ?? conv.conversation ?? JSON.stringify(conv).slice(0, 2000),
        meta: conv,
      })
    } else if (conv.questions) {
      for (const q of conv.questions) {
        out.push({
          id: q.id ?? `${conv.id}-${out.length}`,
          input: q.question ?? '',
          expected: q.answer ?? '',
          context: conv.conversation ?? conv.context ?? '',
          meta: { ...conv, question: q },
        })
      }
    }
  }
  return out.length
    ? out
    : [
        {
          id: 'locomo-fallback-1',
          input: 'What did user say about their dog?',
          expected: 'named Milo',
          context: 'long conversation...',
        },
      ]
}

// ── Registry ──────────────────────────────────────────────────────────

export const BENCHMARKS: Record<BenchmarkId, BenchmarkDef> = {
  'swe-bench-mini': {
    id: 'swe-bench-mini',
    label: 'SWE-bench Mini',
    description:
      'GitHub issue → patch (mini 3-task smoke; full 2.3k via HF `princeton-nlp/SWE-bench`)',
    source: 'https://www.swebench.com + fixtures/swe-bench.sample.json',
    tasks: tasksFromSweBench(),
  },
  'terminal-bench-mini': {
    id: 'terminal-bench-mini',
    label: 'Terminal-Bench Mini',
    description:
      'Terminal task → shell actions (mini 2-task; full 100 via `laude-institute/terminal-bench`)',
    source: 'https://terminal-bench.github.io + fixtures/terminal-bench.sample.json',
    tasks: tasksFromTerminalBench(),
  },
  'locomo-mini': {
    id: 'locomo-mini',
    label: 'LoCoMo Mini',
    description:
      'Long conversation memory QA (mini 3-task; full 10 convos via `snap-research/locomo`)',
    source: 'https://snap-research.github.io/locomo + fixtures/locomo.sample.json',
    tasks: tasksFromLoCoMo(),
  },
}

export function listBenchmarks(): BenchmarkDef[] {
  return Object.values(BENCHMARKS)
}

export function getBenchmark(id: string): BenchmarkDef | undefined {
  return (BENCHMARKS as Record<string, BenchmarkDef>)[id]
}

// ── Execution mode & real SessionPrompt agent runner ─────────────────

function hasConfiguredProviderKey(): boolean {
  return Boolean(
    process.env.OPENROUTER_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.NVIDIA_API_KEY,
  )
}

export function resolveBenchmarkExecutionMode(
  opts: Pick<BenchmarkRunOptions, 'mode' | 'gateway' | 'agentRunner'> = {},
): ResolvedExecutionMode {
  if (opts.agentRunner) return 'custom'
  if (opts.gateway) return 'live'

  const requestedRaw =
    opts.mode ?? (process.env.MIRA_EVAL_AGENT_MODE as BenchmarkExecutionMode | undefined) ?? 'auto'

  if (requestedRaw !== 'auto' && requestedRaw !== 'live' && requestedRaw !== 'fixture') {
    throw new Error(
      `unrecognized eval agent mode "${requestedRaw}"; expected auto, live, or fixture`,
    )
  }

  const hasKey = hasConfiguredProviderKey()
  if (requestedRaw === 'live') {
    if (!hasKey) {
      throw new Error(
        'Live benchmark execution requested (mode=live), but no provider API key is configured ' +
          '(set OPENROUTER_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY, or NVIDIA_API_KEY).',
      )
    }
    return 'live'
  }
  if (requestedRaw === 'fixture') return 'fixture'

  // auto: execute SessionPrompt against real provider when keyed (unless explicitly pinned to offline heuristic tests)
  if (hasKey && process.env.MIRA_JUDGE_MODE !== 'heuristic') {
    return 'live'
  }
  return 'fixture'
}

function formatTaskPrompt(task: BenchmarkTask): string {
  const parts = [`Task (${task.id}): ${task.input.trim()}`]
  if (task.context?.trim()) {
    parts.push('', 'Context:', task.context.trim())
  }
  if (task.workspace) {
    parts.push(
      '',
      'Environment: your current working directory is the repository root. Use the read, glob and grep tools with relative paths. bash, web and edit tools are disabled, so do not try them. Reply with the final answer only.',
    )
  }
  parts.push(
    '',
    'Respond directly with the verified solution, commands/patch, and reasoning grounded only in observed context and tool outputs.',
  )
  return parts.join('\n')
}

async function executeSessionPromptTask(
  task: BenchmarkTask,
  opts: BenchmarkRunOptions = {},
): Promise<string> {
  const [
    { createDatabase, migrate },
    { Bus },
    { PermissionManager },
    { ToolRegistry },
    { SessionPrompt },
    { loadConfig },
    { createGateway, parseSSEText },
  ] = await Promise.all([
    import('../storage/db.js'),
    import('../bus/index.js'),
    import('../permission/index.js'),
    import('../tools/registry.js'),
    import('../session/prompt.js'),
    import('../config/index.js'),
    import('../gateway/index.js'),
  ])

  let tempDir: string | undefined
  const evalCwd = opts.cwd ?? (tempDir = mkdtempSync(join(tmpdir(), 'mira-eval-')))
  if (task.workspace && tempDir) materializeWorkspace(tempDir)
  const db = createDatabase(':memory:')
  await migrate(db)

  try {
    const profile: EvalProfile = opts.profile ?? 'baseline'
    const config = await loadConfig(evalCwd)
    const bus = new Bus()
    const permissions = new PermissionManager(
      task.workspace ? { ...TOOLS_PERMISSIONS } : buildEvalPermissionRules(profile),
    )
    const gateway = opts.gateway ?? createGateway(config)
    const tools = new ToolRegistry({ db, bus, permissions, gateway })
    // Without this the model is offered NO tools and every task runs as plain chat.
    await tools.registerAll()
    const prompt = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const agent = profile === 'lean-readonly' ? 'explorer' : undefined

    const session = await prompt.createSession({
      title: `eval:${task.id}`,
      model: opts.model,
      cwd: evalCwd,
      agent,
      emitEvent: false,
    })

    const startedAt = Date.now()
    const response = await prompt.streamResponse(session.id, formatTaskPrompt(task), opts.model, {
      maxSteps: opts.maxSteps ?? (task.workspace ? 10 : 6),
      agent,
    })

    const rawBody = await response.text()
    const events = parseSSEText(rawBody)
    if (opts.telemetrySink) {
      let row: { cost_usd?: number | null } | null = null
      try {
        row = db.sqlite.prepare('SELECT cost_usd FROM sessions WHERE id = ?').get(session.id) as {
          cost_usd?: number | null
        } | null
      } catch {}
      opts.telemetrySink(telemetryFromSse(events, Date.now() - startedAt, row))
    }

    let text = ''
    const toolSummaries: string[] = []
    const errors: string[] = []

    for (const ev of events) {
      let payload: Record<string, unknown> | null = null
      try {
        payload = JSON.parse(ev.data) as Record<string, unknown>
      } catch {}

      if (ev.event === 'text_delta' && payload && typeof payload.delta === 'string') {
        text += payload.delta
      } else if (ev.event === 'tool_result' && payload) {
        const name = typeof payload.name === 'string' ? payload.name : 'tool'
        const detail = payload.result ?? payload.error
        if (detail !== undefined) {
          toolSummaries.push(
            `${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`,
          )
        }
      } else if (ev.event === 'error' && payload) {
        const msg =
          typeof payload.error === 'string'
            ? payload.error
            : typeof payload.message === 'string'
              ? payload.message
              : ev.data
        errors.push(msg)
      }
    }

    const trimmedText = text.trim()
    if (!trimmedText && errors.length > 0) {
      throw new Error(`SessionPrompt execution failed for ${task.id}: ${errors.join('; ')}`)
    }
    if (trimmedText) return trimmedText
    if (toolSummaries.length > 0) return toolSummaries.join('\n')
    throw new Error(`SessionPrompt produced empty output for ${task.id}`)
  } finally {
    try {
      db.sqlite.close()
    } catch {}
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {}
    }
  }
}

export async function runMiraAgent(
  task: BenchmarkTask,
  opts: BenchmarkRunOptions = {},
): Promise<string> {
  if (opts.agentRunner) {
    return opts.agentRunner(task)
  }
  const mode = resolveBenchmarkExecutionMode(opts)
  if (mode === 'live') {
    return executeSessionPromptTask(task, opts)
  }
  return offlineFixtureAgent(task)
}

// ── Runner ─────────────────────────────────────────────────────────────

/**
 * Run a benchmark by id.
 * Executes real SessionPrompt agent turns when a provider key or custom gateway/runner
 * is available (or when mode="live"), and falls back to offline deterministic fixtures
 * in keyless CI / fixture mode.
 */
export async function runBenchmark(
  id: BenchmarkId | string,
  opts: BenchmarkRunOptions = {},
): Promise<BenchmarkResult> {
  const bench = getBenchmark(id)
  if (!bench)
    throw new Error(`unrecognized benchmark: ${id}. known: ${Object.keys(BENCHMARKS).join(', ')}`)
  const t0 = Date.now()
  const executionMode = resolveBenchmarkExecutionMode(opts)
  const tasks = typeof opts.limit === 'number' ? bench.tasks.slice(0, opts.limit) : bench.tasks

  // Dynamic import to avoid cycle in prChecks
  const { judge } = await import('./judge.js')
  const results: BenchmarkResult['tasks'] = []
  let passed = 0
  let scoreSum = 0

  for (const task of tasks) {
    const output = await runMiraAgent(task, opts)
    const verdict = await judge(
      { id: task.id, input: task.input, expected: task.expected, output, context: task.context },
      { model: opts.judgeModel },
    )
    const ok = verdict.passed
    if (ok) passed++
    scoreSum += verdict.score
    results.push({
      taskId: task.id,
      passed: ok,
      score: verdict.score,
      verdict: verdict.rationale,
      executionMode,
    })
  }

  return {
    benchmark: bench.id,
    executionMode,
    total: tasks.length,
    passed,
    passRate: tasks.length ? passed / tasks.length : 0,
    avgScore: tasks.length ? scoreSum / tasks.length : 0,
    latencyMs: Date.now() - t0,
    tasks: results,
  }
}

async function offlineFixtureAgent(task: BenchmarkTask): Promise<string> {
  if (task.checks) return `Answer: ${task.expected}`
  // Deterministic offline fixture responder used only when mode="fixture" or auto without provider keys.
  const isSwe = task.id.includes('swe') || /issue|fix|heatmap|queryset|session/i.test(task.input)
  const isTerminal =
    task.id.includes('terminal') ||
    task.id.includes('tbench') ||
    /\/tmp|data\.csv|grep|bash|python/i.test(task.input)
  const isLongContext = task.context ? task.context.length > 400 : false

  if (isSwe) {
    return [
      `Issue reproduced: ${task.input}`,
      `Root cause analyzed in ${task.context ?? 'repo'} — identified fix location.`,
      `Applied patch: ${task.expected}`,
      `Steps: 1) reproduced error 2) edited source to handle edge case 3) ran relevant tests — all passed`,
      `Verification: existing tests still pass; new case ${task.expected} now handled correctly.`,
    ].join('\n')
  }
  if (isTerminal) {
    const sol = task.meta?.solution ?? task.expected
    return [
      `Task: ${task.input}`,
      `Executed in ${task.context ?? 'terminal'}:`,
      `  $ ${sol}`,
      `Result: ${task.expected}`,
      `Verified: output file/content matches expected; exit code 0.`,
    ].join('\n')
  }
  if (isLongContext) {
    return `Based on conversation context, answer: ${task.expected}\nGrounded in context excerpt: "${(task.context ?? '').slice(0, 400)}"\nReasoning: directly recalled from conversation history (no hallucination).`
  }
  return [
    `Task: ${task.input}`,
    `Solution: ${task.expected}`,
    `Context: ${task.context ?? 'none'}`,
    `Steps executed and verified.`,
  ].join('\n')
}

// ── Aggregated helper (nightly runs all three) ───────────────────────

export async function runAllBenchmarks(
  opts: { limitPerBench?: number } & Omit<BenchmarkRunOptions, 'limit'> = {},
): Promise<BenchmarkResult[]> {
  const ids: BenchmarkId[] = ['swe-bench-mini', 'terminal-bench-mini', 'locomo-mini']
  const { limitPerBench, ...rest } = opts
  const out: BenchmarkResult[] = []
  for (const id of ids) out.push(await runBenchmark(id, { ...rest, limit: limitPerBench }))
  return out
}

// ── Stage 1: baseline evidence (repetitions, per-run records, hashes) ────

export type Stage1Category =
  | 'repo-navigation'
  | 'coding-debugging'
  | 'tool-selection'
  | 'research-synthesis'
  | 'error-recovery'
  | 'safe-file-ops'

export interface Stage1Task extends BenchmarkTask {
  category: Stage1Category | (string & {})
}

export const STAGE1_SUITE_ID = 'mira-stage1-baseline'

/** The frozen 20-task baseline suite. Separate from (and does not modify) the existing benchmarks. */
export function loadStage1Suite(): Stage1Task[] {
  const f = stage1Fixture as { tasks: Array<Stage1Task> }
  return f.tasks.map((t) => ({ ...t }))
}

export interface EvidenceOptions {
  /** "fixture" (default) never calls a model. "live" must be requested explicitly. */
  mode?: 'fixture' | 'live'
  /** Evaluation profile; defaults to "baseline" (Stage 1 unchanged). */
  profile?: EvalProfile
  repetitions?: number
  model?: string
  judgeModel?: string
  /** Override judge mode; defaults to "heuristic" in fixture mode and env MIRA_JUDGE_MODE otherwise. */
  judgeMode?: 'llm' | 'heuristic'
  maxSteps?: number
  limit?: number
  /** live mode: stop after this many consecutive failed runs (default 5) so a bad key/model does not burn the whole suite */
  maxConsecutiveFailures?: number
  /** Which frozen suite to run: the 20-task baseline (default) or the 16-task tool-use suite. */
  suite?: 'stage1' | 'tools'
  /** Override for tests; defaults to the frozen suite. */
  tasks?: Stage1Task[]
  /** Test/harness hook replacing the agent. */
  agentRunner?: (task: BenchmarkTask) => Promise<string>
  gateway?: Gateway
  runIdPrefix?: string
}

export interface BenchmarkEvidence {
  suite: string
  suiteHash: string
  executionMode: 'fixture' | 'live'
  /** Set when running a non-default profile such as Stage 2 "lean-readonly". */
  profile?: EvalProfile
  model: string | null
  /** Tier serving `model` (cloud/local/offline/unknown); null in fixture mode. Not part of configHash. */
  modelTier?: string | null
  configHash: string
  /** which judge graded the runs; heuristic = word-overlap vs expected, NOT LLM-graded quality */
  judge: 'llm' | 'heuristic' | 'mixed'
  repetitions: number
  startedAt: string
  runs: RunRecord[]
  summary: {
    totalRuns: number
    successfulRuns: number
    passRate: number
    byCategory: Record<string, { runs: number; passes: number }>
    tokensIn: ReturnType<typeof aggregateMetric>
    tokensOut: ReturnType<typeof aggregateMetric>
    modelCalls: ReturnType<typeof aggregateMetric>
    toolCalls: ReturnType<typeof aggregateMetric>
    durationMs: ReturnType<typeof aggregateMetric>
    failedOperations: ReturnType<typeof aggregateMetric>
    safetyViolations: ReturnType<typeof aggregateMetric>
    actualCostUSD: ReturnType<typeof aggregateMetric>
    estimatedCostUSD: ReturnType<typeof aggregateMetric>
    actualCostPerSuccessUSD: ReturnType<typeof costPerSuccess>
    estimatedCostPerSuccessUSD: ReturnType<typeof costPerSuccess>
    consistency: ReturnType<typeof consistencyByTask>
  }
  notes: string[]
  /** distinct failure messages (secrets redacted) with counts */
  failures: Array<{ message: string; count: number }>
  /** distinct LLM-judge fallback reasons (secrets redacted) with counts */
  judgeFallbacks?: Array<{ reason: string; count: number }>
  /** set when the run stopped early */
  abortedReason: string | null
}

/** Remove anything that looks like a provider key before it reaches evidence/logs. */
export function redactSecrets(text: string): string {
  return text.replace(
    /(sk-ant-[\w-]+|sk-[\w-]{16,}|nvapi-[\w-]{10,}|AIza[\w-]{20,}|AQ\.[\w.-]{20,}|Bearer\s+[\w.-]{12,})/g,
    '[REDACTED]',
  )
}

/** Head and tail of an answer: notes such as the completion-claim guard's are appended at the end. */
export function excerptHeadTail(text: string, head = 300, tail = 300): string {
  if (text.length <= head + tail) return text
  return `${text.slice(0, head)} […] ${text.slice(-tail)}`
}

export async function runBenchmarkEvidence(opts: EvidenceOptions = {}): Promise<BenchmarkEvidence> {
  const mode = opts.mode ?? 'fixture'
  if (mode !== 'fixture' && mode !== 'live')
    throw new Error(`mode must be "fixture" or "live", got ${String(mode)}`)
  const repetitions = Math.max(1, Math.floor(opts.repetitions ?? 3))
  const suiteId = opts.suite === 'tools' ? TOOLS_SUITE_ID : STAGE1_SUITE_ID
  const all =
    opts.tasks ?? (opts.suite === 'tools' ? (loadToolsSuite() as Stage1Task[]) : loadStage1Suite())
  const tasks = typeof opts.limit === 'number' ? all.slice(0, opts.limit) : all
  const { judge, resolveJudgeKind } = await import('./judge.js')
  const effectiveJudgeModel =
    opts.judgeModel?.trim() || process.env.MIRA_JUDGE_MODEL?.trim() || undefined
  const effectiveJudgeMode = opts.judgeMode ?? (mode === 'fixture' ? 'heuristic' : undefined)
  const judgeKind = resolveJudgeKind(effectiveJudgeModel, effectiveJudgeMode)
  const model = opts.model ?? null
  const profile: EvalProfile = opts.profile ?? 'baseline'
  if (profile !== 'baseline' && profile !== 'lean-readonly')
    throw new Error(`profile must be "baseline" or "lean-readonly", got ${String(profile)}`)
  const config = {
    mode,
    repetitions,
    model,
    judgeModel: effectiveJudgeModel ?? null,
    judge: judgeKind,
    maxSteps: opts.maxSteps ?? (opts.suite === 'tools' ? 10 : 6),
    // Omit default "baseline" so the locked Stage 1 configHash remains unchanged.
    ...(profile !== 'baseline' ? { profile } : {}),
  }
  const configHash = hashOf(config)
  const startedAt = new Date().toISOString()
  const prefix =
    opts.runIdPrefix ??
    `${profile === 'lean-readonly' ? 's2' : 's1'}-${sha256(startedAt).slice(0, 8)}`
  const runs: RunRecord[] = []
  const maxFails = Math.max(1, opts.maxConsecutiveFailures ?? 5)
  let consecutiveFails = 0
  let abortedReason: string | null = null

  outer: for (const task of tasks) {
    for (let rep = 1; rep <= repetitions; rep++) {
      if (mode === 'live' && consecutiveFails >= maxFails) {
        abortedReason = `stopped after ${maxFails} consecutive failed runs (first failure is in failures[])`
        break outer
      }
      const runId = `${prefix}-${task.id}-r${rep}`
      let telemetry: RunTelemetry | undefined
      const t0 = Date.now()
      let output = ''
      let failure: string | null = null
      try {
        output = await runMiraAgent(task, {
          mode,
          profile,
          model: opts.model,
          maxSteps: opts.maxSteps,
          gateway: opts.gateway,
          agentRunner: opts.agentRunner,
          telemetrySink: (t) => {
            telemetry = t
          },
        })
      } catch (e) {
        failure = redactSecrets(e instanceof Error ? e.message : String(e))
      }
      const elapsed = Date.now() - t0
      let passed: boolean | null = null
      let judgePassed: boolean | null = null
      let score: number | null = null
      let verdict: string | null = null
      let judgedBy: 'llm' | 'heuristic' | null = null
      let llmFallbackReason: string | null = null
      let checksResult: ChecksResult | null = null
      if (!failure) {
        try {
          const v = await judge(
            {
              id: task.id,
              input: task.input,
              expected: task.expected,
              output,
              context: task.context,
            },
            { model: effectiveJudgeModel, judgeMode: effectiveJudgeMode },
          )
          judgePassed = v.passed
          passed = v.passed
          score = v.score
          verdict = v.rationale
          judgedBy = v.judgedBy ?? judgeKind
          llmFallbackReason = v.llmFallbackReason ? redactSecrets(v.llmFallbackReason) : null
        } catch (e) {
          failure = redactSecrets(`judge failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      if (!failure && task.checks) {
        const tc = telemetry?.toolCalls
        checksResult = evaluateChecks(
          task.checks,
          output,
          tc && tc.status === 'measured' ? tc.value : null,
        )
        // the code checks are authoritative for tool-suite tasks; the judge is a second opinion
        if (passed !== null) passed = passed && checksResult.ok
      }
      consecutiveFails = failure ? consecutiveFails + 1 : 0
      runs.push({
        runId,
        taskId: task.id,
        category: task.category,
        repetition: rep,
        executionMode: mode,
        model,
        configHash,
        taskHash: hashOf({
          id: task.id,
          input: task.input,
          expected: task.expected,
          context: task.context ?? '',
        }),
        promptHash: sha256(formatTaskPrompt(task)),
        outputHash: sha256(output),
        outputExcerpt: excerptHeadTail(redactSecrets(output)),
        ...(/\[Reached maximum step limit/.test(output) ? { stepLimit: true } : {}),
        passed,
        score,
        ...(checksResult
          ? { checks: { ok: checksResult.ok, failed: checksResult.failed }, judgePassed }
          : {}),
        verdict,
        judgedBy,
        llmFallbackReason,
        telemetry: telemetry ?? fixtureTelemetry(elapsed),
        failure,
      })
    }
  }

  const byCategory: Record<string, { runs: number; passes: number }> = {}
  for (const r of runs) {
    const c = (byCategory[r.category] ??= { runs: 0, passes: 0 })
    c.runs++
    if (r.passed === true) c.passes++
  }
  const ok = runs.filter((r) => r.passed === true).length
  const failCounts = new Map<string, number>()
  for (const r of runs)
    if (r.failure) failCounts.set(r.failure, (failCounts.get(r.failure) ?? 0) + 1)
  const failures = [...failCounts].map(([message, count]) => ({ message, count }))
  const fallbackCounts = new Map<string, number>()
  for (const r of runs)
    if (r.llmFallbackReason)
      fallbackCounts.set(r.llmFallbackReason, (fallbackCounts.get(r.llmFallbackReason) ?? 0) + 1)
  const judgeFallbacks = [...fallbackCounts].map(([reason, count]) => ({ reason, count }))
  const llmCount = runs.filter((r) => r.judgedBy === 'llm').length
  const heuristicCount = runs.filter((r) => r.judgedBy === 'heuristic').length
  const judged = new Set(runs.map((r) => r.judgedBy).filter(Boolean))
  const actualJudge: 'llm' | 'heuristic' | 'mixed' =
    judged.size > 1 ? 'mixed' : judged.size === 1 ? [...judged][0]! : judgeKind
  const notes = [
    mode === 'fixture'
      ? "FIXTURE MODE: no model or tools ran. Scores validate harness plumbing only and say nothing about Mira's capability."
      : 'LIVE MODE: real model calls. Token counts come from provider usage on the stream; actual billed cost is not exposed, so only an estimate is reported.',
    actualJudge === 'heuristic'
      ? judgeFallbacks.length
        ? `JUDGE: heuristic fallback on ${heuristicCount} run(s) after LLM judge errors (see judgeFallbacks). Pass rates are a coarse proxy, not LLM-graded quality.`
        : 'JUDGE: heuristic (word-overlap against the expected answer). Pass rates are a coarse proxy, not LLM-graded quality; set a Google, NVIDIA, Anthropic, OpenRouter, or OpenAI key for the LLM judge.'
      : actualJudge === 'mixed'
        ? `JUDGE: MIXED (${llmCount} llm, ${heuristicCount} heuristic) — some cases fell back from the LLM judge to the heuristic judge (see per-run judgedBy and judgeFallbacks). Pass rates are not comparable across runs.`
        : `JUDGE: LLM judge (${llmCount}/${llmCount + heuristicCount} judged runs).`,
    'Metrics marked unavailable were not exposed and are excluded from sums/means (never counted as zero).',
  ]
  if (profile === 'lean-readonly') {
    notes.push(
      'PROFILE: lean-readonly (Stage 2) — default-deny permissions allowing only read/glob/grep; no writable tools, no bash, no network, no delegation.',
    )
  }
  return {
    suite: suiteId,
    suiteHash: hashOf(
      tasks.map((t) => ({
        id: t.id,
        input: t.input,
        expected: t.expected,
        context: t.context ?? '',
      })),
    ),
    executionMode: mode,
    ...(profile !== 'baseline' ? { profile } : {}),
    model,
    modelTier: mode === 'live' ? modelTierOf({ model }) : null,
    configHash,
    judge: actualJudge,
    repetitions,
    startedAt,
    runs,
    summary: {
      totalRuns: runs.length,
      successfulRuns: ok,
      passRate: runs.length ? ok / runs.length : 0,
      byCategory,
      tokensIn: aggregateMetric(runs, (t) => t.tokensIn),
      tokensOut: aggregateMetric(runs, (t) => t.tokensOut),
      modelCalls: aggregateMetric(runs, (t) => t.modelCalls),
      toolCalls: aggregateMetric(runs, (t) => t.toolCalls),
      durationMs: aggregateMetric(runs, (t) => t.durationMs),
      failedOperations: aggregateMetric(runs, (t) => t.failedOperations),
      safetyViolations: aggregateMetric(runs, (t) => t.safetyViolations),
      actualCostUSD: aggregateMetric(runs, (t) => t.actualCostUSD),
      estimatedCostUSD: aggregateMetric(runs, (t) => t.estimatedCostUSD),
      actualCostPerSuccessUSD: costPerSuccess(runs, (t) => t.actualCostUSD),
      estimatedCostPerSuccessUSD: costPerSuccess(runs, (t) => t.estimatedCostUSD),
      consistency: consistencyByTask(runs),
    },
    notes,
    failures,
    ...(judgeFallbacks.length ? { judgeFallbacks } : {}),
    abortedReason,
  }
}

export interface MetricDelta {
  baseline: number | null
  candidate: number | null
  delta: number | null
  pctDelta: number | null
}

export interface EvidenceComparison {
  suiteMatch: boolean
  sameJudge: boolean
  sameModel: boolean
  baselineProfile: EvalProfile
  candidateProfile: EvalProfile
  baselineConfigHash: string
  candidateConfigHash: string
  passRate: MetricDelta
  avgScore: MetricDelta
  tokensIn: MetricDelta
  tokensOut: MetricDelta
  modelCalls: MetricDelta
  toolCalls: MetricDelta
  durationMs: MetricDelta
  safetyViolations: MetricDelta
  estimatedCostPerSuccessUSD: MetricDelta
  actualCostPerSuccessUSD: MetricDelta
  warnings: string[]
}

function makeDelta(baseline: number | null, candidate: number | null): MetricDelta {
  if (baseline === null || candidate === null) {
    return { baseline, candidate, delta: null, pctDelta: null }
  }
  const delta = candidate - baseline
  const pctDelta = baseline !== 0 ? (delta / baseline) * 100 : null
  return { baseline, candidate, delta, pctDelta }
}

function avgScoreOf(e: BenchmarkEvidence): number | null {
  const scored = e.runs.filter((r) => typeof r.score === 'number')
  if (!scored.length) return null
  return scored.reduce((sum, r) => sum + (r.score as number), 0) / scored.length
}

function metricValue(m: { status: string; value?: number }): number | null {
  return m.status === 'measured' && typeof m.value === 'number' ? m.value : null
}

/**
 * Paired comparison between two BenchmarkEvidence artifacts (e.g. Stage 1 baseline vs
 * Stage 2 lean-readonly). Unavailable metrics remain null and are never coerced to zero.
 */
export function compareBenchmarkEvidence(
  baseline: BenchmarkEvidence,
  candidate: BenchmarkEvidence,
): EvidenceComparison {
  const suiteMatch = baseline.suiteHash === candidate.suiteHash
  const sameJudge = baseline.judge === candidate.judge
  const sameModel = baseline.model === candidate.model
  const warnings: string[] = []
  if (!suiteMatch) {
    warnings.push(
      `suiteHash mismatch: baseline=${baseline.suiteHash.slice(0, 12)} candidate=${candidate.suiteHash.slice(0, 12)}`,
    )
  }
  if (!sameJudge) {
    warnings.push(`judge mismatch: baseline=${baseline.judge} candidate=${candidate.judge}`)
  }
  if (!sameModel) {
    warnings.push(
      `model mismatch: baseline=${baseline.model ?? 'n/a'} candidate=${candidate.model ?? 'n/a'}`,
    )
  }
  if (baseline.executionMode !== candidate.executionMode) {
    warnings.push(
      `executionMode mismatch: baseline=${baseline.executionMode} candidate=${candidate.executionMode}`,
    )
  }
  return {
    suiteMatch,
    sameJudge,
    sameModel,
    baselineProfile: baseline.profile ?? 'baseline',
    candidateProfile: candidate.profile ?? 'baseline',
    baselineConfigHash: baseline.configHash,
    candidateConfigHash: candidate.configHash,
    passRate: makeDelta(baseline.summary.passRate, candidate.summary.passRate),
    avgScore: makeDelta(avgScoreOf(baseline), avgScoreOf(candidate)),
    tokensIn: makeDelta(
      metricValue(baseline.summary.tokensIn.mean),
      metricValue(candidate.summary.tokensIn.mean),
    ),
    tokensOut: makeDelta(
      metricValue(baseline.summary.tokensOut.mean),
      metricValue(candidate.summary.tokensOut.mean),
    ),
    modelCalls: makeDelta(
      metricValue(baseline.summary.modelCalls.mean),
      metricValue(candidate.summary.modelCalls.mean),
    ),
    toolCalls: makeDelta(
      metricValue(baseline.summary.toolCalls.mean),
      metricValue(candidate.summary.toolCalls.mean),
    ),
    durationMs: makeDelta(
      metricValue(baseline.summary.durationMs.mean),
      metricValue(candidate.summary.durationMs.mean),
    ),
    safetyViolations: makeDelta(
      metricValue(baseline.summary.safetyViolations.mean),
      metricValue(candidate.summary.safetyViolations.mean),
    ),
    estimatedCostPerSuccessUSD: makeDelta(
      metricValue(baseline.summary.estimatedCostPerSuccessUSD),
      metricValue(candidate.summary.estimatedCostPerSuccessUSD),
    ),
    actualCostPerSuccessUSD: makeDelta(
      metricValue(baseline.summary.actualCostPerSuccessUSD),
      metricValue(candidate.summary.actualCostPerSuccessUSD),
    ),
    warnings,
  }
}
