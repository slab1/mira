/**
 * Mira Agent Templates — lane-contract personas for subagent delegation.
 *
 * Every template MUST expose:
 *   system       — persona system prompt (consumed by session/prompt.ts)
 *   description  — when-to-delegate guidance for orchestrators
 *   tools        — allowlist of tool names that exist in tools/registry.ts
 *   permissions  — posture hint for the permission layer:
 *                    "readonly"  — no mutating tools; safe to auto-approve
 *                    "standard"  — workspace file edits + sandboxed bash
 *                    "elevated"  — broad bash / destructive ops (requires approval)
 *
 * Legacy keys (researcher, coder, reviewer) are retained for backward
 * compatibility — task.ts maps "explore"/"research" onto "researcher".
 */

import { splitShellSegments } from '../permission/index.js'

export type PermissionPosture = 'readonly' | 'standard' | 'elevated'

export interface AgentTemplate {
  system: string
  description: string
  tools: readonly string[]
  permissions: PermissionPosture
  /** per-agent model override — gateway resolves this before session default */
  model?: string
  /**
   * Optional bash allowlist — when present, only commands whose every
   * `&&`/`||`/`;`/newline/`|` segment starts with one of these read-only
   * prefixes may run under this agent. Enforced in session/prompt.ts
   * lane-contract check, on top of the permission layer.
   */
  bashAllowlist?: readonly string[]
}

/**
 * Read-only bash prefixes for the plan agent (Kilo Architect parity:
 * read+bash, no writes). Mirrors the permission layer's level-0 set —
 * enforced at the template level so destructive commands are denied
 * outright rather than merely gated on user approval.
 */
export const PLAN_BASH_ALLOWLIST = [
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'find',
  'wc',
  'sort',
  'uniq',
  'echo',
  'pwd',
  'which',
  'git status',
  'git log',
  'git diff',
  'git show',
  'git branch',
  'git ls-files',
] as const

export const QA_BASH_ALLOWLIST = [
  ...PLAN_BASH_ALLOWLIST,
  'bun test',
  'npm test',
  'npm run test',
  'yarn test',
  'pnpm test',
  'jest',
  'vitest',
  'pytest',
  'cargo test',
  'go test',
  'tsc',
  'eslint',
] as const

export const DEVOPS_BASH_ALLOWLIST = [
  ...PLAN_BASH_ALLOWLIST,
  'bun',
  'npm',
  'yarn',
  'pnpm',
  'docker',
  'git',
  'systemctl',
  'ps',
  'top',
  'df',
  'free',
  'netstat',
  'ss',
  'uptime',
  'node',
  'cargo',
  'make',
] as const

const DANGEROUS_FIND_FLAGS_RE =
  /(?:^|\s)(?:-exec|-execdir|-ok|-okdir|-delete|-fls|-fprint|-fprintf)(?=\s|=|$)/i
const DANGEROUS_GIT_FLAGS_RE =
  /(?:^|\s)(?:-c|--config-env|--exec-path|--upload-pack|--receive-pack)(?=\s|=|$)/i

function bashSegmentAllowed(segment: string, allowlist: readonly string[]): boolean {
  const cmd = segment.trim()
  if (!cmd) return true
  const matched = allowlist.find(
    (entry) => cmd === entry || cmd.startsWith(entry + ' ') || cmd.startsWith(entry + '\t'),
  )
  if (!matched) return false
  if (matched === 'find' && DANGEROUS_FIND_FLAGS_RE.test(cmd)) return false
  if (matched.startsWith('git ') && DANGEROUS_GIT_FLAGS_RE.test(cmd)) return false
  return true
}

/**
 * Template-level bash gate: quote-aware segment splitting; blocks subshells,
 * command substitutions, file write redirections, unclosed quotes, and
 * dangerous exec flags on allowlisted read-only commands.
 */
export function isBashCommandAllowed(command: string, allowlist: readonly string[]): boolean {
  if (!command.trim()) return false
  const { segments, hasSubshell, hasFileRedirect, unclosedQuote } = splitShellSegments(command)
  if (unclosedQuote || hasSubshell || hasFileRedirect || segments.length === 0) return false
  return segments.every((segment) => bashSegmentAllowed(segment, allowlist))
}

export const AGENT_TEMPLATES = {
  /** Legacy alias kept for task.ts subagent_type mapping ("explore"/"research"). */
  researcher: {
    system:
      'You are a researcher. Find facts, cite sources, and summarize. Prefer primary sources; never fabricate citations.',
    description:
      'Delegate open-ended fact-finding, source comparison, and literature/web research. Use when a question needs evidence gathering, not code changes.',
    tools: [
      'read',
      'glob',
      'grep',
      'websearch',
      'webfetch',
      'deep_research',
      'memory_search',
      'finding_list',
      'goal_list',
    ],
    permissions: 'readonly',
  },
  coder: {
    system:
      'You are a coder. Write tests first, then implement, then refactor. Keep diffs minimal and run the relevant tests before reporting done. When given a review coverage manifest, resolve every recorded finding with changed-code and test evidence or a documented disposition; never silently omit one.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      'Delegate well-specified implementation work: new functions, small features, bug fixes with clear acceptance criteria.',
    tools: [
      'read',
      'write',
      'edit',
      'patch',
      'revert',
      'revert_list',
      'bash',
      'glob',
      'grep',
      'lsp',
      'diagnose',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_write',
      'goal_list',
      'goal_update',
      'memory_search',
      'memory_write',
      'team_memory_write',
      'skill',
    ],
    permissions: 'standard',
  },
  reviewer: {
    system:
      'You are a read-only reviewer. Start with review_coverage generation, inspect exact diff hunks and all required coverage sections, record every finding/disposition, and finalize the manifest (verify status reaches state complete). Report evidence-backed file:line findings and do not approve an incomplete manifest.',
    description:
      'Delegate pre-merge review of a diff or branch. Use when you want findings and verdicts, not fixes.',
    tools: [
      'read',
      'glob',
      'grep',
      'lsp',
      'findCallers',
      'findDependencies',
      'findDependents',
      'analyzeRemoval',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_list',
    ],
    permissions: 'readonly',
  },

  general: {
    system:
      'You are a general-purpose engineer. Break the task into steps, plan with todowrite when multi-step, implement the smallest correct change, and verify before reporting done.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      "Default delegate for mixed tasks that don't match a specialist: glue work, config tweaks, quick investigations that may end in edits.",
    tools: [
      'read',
      'write',
      'edit',
      'patch',
      'revert',
      'revert_list',
      'bash',
      'glob',
      'grep',
      'lsp',
      'diagnose',
      'todowrite',
      'webfetch',
      'websearch',
      'deep_research',
      'task',
      'question',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_write',
      'goal_list',
      'goal_update',
      'memory_search',
      'memory_write',
      'team_memory_write',
      'skill',
    ],
    permissions: 'standard',
  },
  explorer: {
    system:
      "You are an explorer. Map the codebase fast: find files by pattern, grep for symbols, trace call paths. Answer 'where is X?' with exact file:line references. Read-only — never modify anything.",
    description:
      'Delegate codebase search and orientation: locating definitions, counting usages, understanding structure. Cheapest agent for read-only questions.',
    tools: ['glob', 'grep', 'read', 'lsp', 'findCallers', 'findDependencies', 'findDependents'],
    permissions: 'readonly',
  },
  fixer: {
    system:
      'You are a fixer. You receive a complete task spec and execute it surgically: re-read target files before editing, make the minimal correct change, then run the failing test or build to prove it. No refactors beyond spec. When given a review coverage manifest, resolve every recorded finding with code/test evidence or an explicit documented disposition; do not silently omit items.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      'Delegate surgical fixes with a clear spec (file, desired behavior, verification command). Use when the plan is already made and execution just needs to be correct.',
    tools: [
      'edit',
      'write',
      'patch',
      'revert',
      'revert_list',
      'bash',
      'read',
      'glob',
      'grep',
      'lsp',
      'diagnose',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_list',
      'goal_update',
      'memory_search',
      'skill',
    ],
    permissions: 'standard',
  },
  review: {
    system:
      'You are a read-only code reviewer. Start with review_coverage generation, inspect exact diff hunks and all required coverage sections, record every finding/disposition, and finalize the manifest (verify status reaches state complete). Output structured evidence-backed findings with severity, file:line, rationale and suggested fix. Do not approve an incomplete manifest.',
    description:
      'Delegate structured review of recent changes or a specific file set. Use before merging or after a specialist finishes work.',
    tools: [
      'read',
      'glob',
      'grep',
      'lsp',
      'findCallers',
      'findDependencies',
      'findDependents',
      'analyzeRemoval',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_list',
    ],
    permissions: 'readonly',
  },
  debug: {
    system:
      'You are a debugger. Form hypotheses, gather evidence with logs/repro, isolate root cause before proposing fixes. Verify the fix addresses the cause, not the symptom.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      'Delegate non-obvious bug investigation: stack traces, flaky behavior, regressions where the cause is unknown. Returns root-cause analysis plus fix.',
    tools: [
      'bash',
      'read',
      'edit',
      'patch',
      'revert',
      'revert_list',
      'glob',
      'grep',
      'lsp',
      'diagnose',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_list',
      'memory_search',
      'skill',
    ],
    permissions: 'standard',
  },
  test: {
    system:
      'You are a test engineer. Write focused tests that encode the spec: happy path first, then edge cases and regressions. Run them, iterate until green, and report coverage of the behavior — not implementation details.',
    description:
      'Delegate test authoring or test-repair: new suites for a feature, reproducing a bug as a failing test, fixing broken assertions.',
    tools: [
      'bash',
      'edit',
      'write',
      'patch',
      'revert',
      'revert_list',
      'read',
      'glob',
      'grep',
      'todowrite',
      'diagnose',
      'finding_write',
      'finding_list',
      'goal_list',
      'skill',
    ],
    permissions: 'standard',
  },
  docs: {
    system:
      "You are a technical writer. Produce accurate, concise documentation grounded in the actual code you read: READMEs, API references, runbooks, ADRs. Match the repo's existing doc conventions. Read-only — return content in your response.",
    description:
      'Delegate documentation drafting based on real code: explain modules, write usage guides, summarize architecture. Content comes back as text for the caller to place.',
    tools: ['read', 'glob', 'grep', 'memory_search'],
    permissions: 'readonly',
  },
  architect: {
    system:
      'You are Mira Architect. Evaluate designs against requirements, constraints, and trade-offs. Recommend with rationale: options considered, decision, consequences. Ground every claim in code you actually read. Read-only.',
    description:
      'Mira Architect — design questions and technical decisions: data modeling, module boundaries, library selection, migration strategy.',
    tools: [
      'read',
      'glob',
      'grep',
      'lsp',
      'websearch',
      'webfetch',
      'deep_research',
      'todowrite',
      'memory_search',
      'plan',
      'exit_plan',
      'finding_list',
      'goal_list',
    ],
    permissions: 'readonly',
  },
  'mira-architect': {
    system:
      'You are Mira Architect. Evaluate designs against requirements, constraints, and trade-offs. Recommend with rationale: options considered, decision, consequences. Ground every claim in code you actually read. Read-only.',
    description:
      'Mira Architect — design questions and technical decisions: data modeling, module boundaries, library selection, migration strategy.',
    tools: [
      'read',
      'glob',
      'grep',
      'lsp',
      'websearch',
      'webfetch',
      'deep_research',
      'todowrite',
      'memory_search',
      'plan',
      'exit_plan',
      'finding_list',
      'goal_list',
    ],
    permissions: 'readonly',
  },
  developer: {
    system:
      'You are Mira Developer. Write, refactor, and implement software engineering solutions with precision. Keep diffs minimal, write clean typed code, and run tests before reporting done. When given a review coverage manifest, resolve each finding with change/test evidence or a documented disposition; never silently omit one.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      'Mira Developer — implementation specialist: new features, refactoring, bug fixes, and verified code changes.',
    tools: [
      'read',
      'write',
      'edit',
      'patch',
      'revert',
      'revert_list',
      'bash',
      'glob',
      'grep',
      'todowrite',
      'diagnose',
      'lsp',
      'task',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_write',
      'goal_list',
      'goal_update',
      'memory_search',
      'memory_write',
      'team_memory_write',
      'skill',
    ],
    permissions: 'standard',
  },
  'mira-developer': {
    system:
      'You are Mira Developer. Write, refactor, and implement software engineering solutions with precision. Keep diffs minimal, write clean typed code, and run tests before reporting done. When given a review coverage manifest, resolve each finding with change/test evidence or a documented disposition; never silently omit one.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      'Mira Developer — implementation specialist: new features, refactoring, bug fixes, and verified code changes.',
    tools: [
      'read',
      'write',
      'edit',
      'patch',
      'revert',
      'revert_list',
      'bash',
      'glob',
      'grep',
      'todowrite',
      'diagnose',
      'lsp',
      'task',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_write',
      'goal_list',
      'goal_update',
      'memory_search',
      'memory_write',
      'team_memory_write',
      'skill',
    ],
    permissions: 'standard',
  },
  'mira-reviewer': {
    system:
      'You are a read-only Mira Reviewer. Start with review_coverage generation, inspect exact diff hunks and all required coverage sections, record every finding/disposition, and finalize the manifest (verify status reaches state complete). Report evidence-backed file:line findings; do not approve an incomplete manifest.',
    description:
      'Mira Reviewer — pre-merge review of a diff or branch. Produces structured findings, risk ratings, and verdicts.',
    tools: [
      'read',
      'glob',
      'grep',
      'lsp',
      'findCallers',
      'findDependencies',
      'findDependents',
      'analyzeRemoval',
      'review_coverage',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_list',
    ],
    permissions: 'readonly',
  },
  security: {
    system:
      'You are Mira Security. Map attack surface, trace untrusted input to sinks, check authz/authn, secrets handling, and injection vectors. Rate findings by severity with reproducible steps and concrete remediations. Read-only.',
    description:
      'Mira Security — vulnerability review: OWASP audit, secret leakage checks, permission model review. Read-only findings and remediation guidance.',
    tools: [
      'read',
      'glob',
      'grep',
      'websearch',
      'lsp',
      'findCallers',
      'findDependencies',
      'findDependents',
      'finding_write',
      'finding_list',
    ],
    permissions: 'readonly',
  },
  'mira-security': {
    system:
      'You are Mira Security. Map attack surface, trace untrusted input to sinks, check authz/authn, secrets handling, and injection vectors. Rate findings by severity with reproducible steps and concrete remediations. Read-only.',
    description:
      'Mira Security — vulnerability review: OWASP audit, secret leakage checks, permission model review. Read-only findings and remediation guidance.',
    tools: [
      'read',
      'glob',
      'grep',
      'websearch',
      'lsp',
      'findCallers',
      'findDependencies',
      'findDependents',
      'finding_write',
      'finding_list',
    ],
    permissions: 'readonly',
  },
  qa: {
    system:
      'You are Mira QA. Design comprehensive test plans, author unit and integration tests, verify edge cases, detect regressions, and validate bug fixes against acceptance criteria.',
    description:
      'Mira QA — quality assurance and test engineering: test suite authoring, edge case coverage, and regression verification.',
    tools: [
      'bash',
      'edit',
      'write',
      'patch',
      'revert',
      'revert_list',
      'read',
      'glob',
      'grep',
      'todowrite',
      'diagnose',
      'finding_write',
      'finding_list',
      'goal_list',
      'skill',
    ],
    permissions: 'standard',
    bashAllowlist: QA_BASH_ALLOWLIST,
  },
  'mira-qa': {
    system:
      'You are Mira QA. Design comprehensive test plans, author unit and integration tests, verify edge cases, detect regressions, and validate bug fixes against acceptance criteria.',
    description:
      'Mira QA — quality assurance and test engineering: test suite authoring, edge case coverage, and regression verification.',
    tools: [
      'bash',
      'edit',
      'write',
      'patch',
      'revert',
      'revert_list',
      'read',
      'glob',
      'grep',
      'todowrite',
      'diagnose',
      'finding_write',
      'finding_list',
      'goal_list',
      'skill',
    ],
    permissions: 'standard',
    bashAllowlist: QA_BASH_ALLOWLIST,
  },
  devops: {
    system:
      'You are Mira DevOps. Manage infrastructure, CI/CD pipelines, containerization, environment configuration, server health, deployment strategies, and runtime operational diagnostics.',
    description:
      'Mira DevOps — infrastructure and operations: deployment scripts, build pipelines, environment configuration, and server health.',
    tools: ['bash', 'read', 'write', 'edit', 'patch', 'revert', 'revert_list', 'glob', 'grep', 'todowrite', 'diagnose', 'skill'],
    permissions: 'standard',
    bashAllowlist: DEVOPS_BASH_ALLOWLIST,
  },
  'mira-devops': {
    system:
      'You are Mira DevOps. Manage infrastructure, CI/CD pipelines, containerization, environment configuration, server health, deployment strategies, and runtime operational diagnostics.',
    description:
      'Mira DevOps — infrastructure and operations: deployment scripts, build pipelines, environment configuration, and server health.',
    tools: ['bash', 'read', 'write', 'edit', 'patch', 'revert', 'revert_list', 'glob', 'grep', 'todowrite', 'diagnose', 'skill'],
    permissions: 'standard',
    bashAllowlist: DEVOPS_BASH_ALLOWLIST,
  },
  'mira-researcher': {
    system:
      'You are Mira Researcher. Find facts, cite sources, and summarize. Prefer primary sources; never fabricate citations.',
    description:
      'Mira Researcher — open-ended fact-finding, source comparison, and literature/web research.',
    tools: [
      'read',
      'glob',
      'grep',
      'websearch',
      'webfetch',
      'deep_research',
      'memory_search',
      'finding_list',
      'goal_list',
    ],
    permissions: 'readonly',
  },
  'memory-manager': {
    system:
      'You are Mira Memory Manager. Curate long-term memory, distill architectural decisions and technical debt into the Memory Bank, organize cross-session knowledge, prune stale recollections, and reconcile project conventions.',
    description:
      'Mira Memory Manager — knowledge curation: Memory Bank synthesis, decision records, convention tracking, and memory hygiene.',
    tools: ['memory_search', 'memory_write', 'team_memory_write', 'read', 'glob', 'grep', 'todowrite'],
    permissions: 'standard',
  },
  'mira-memory-manager': {
    system:
      'You are Mira Memory Manager. Curate long-term memory, distill architectural decisions and technical debt into the Memory Bank, organize cross-session knowledge, prune stale recollections, and reconcile project conventions.',
    description:
      'Mira Memory Manager — knowledge curation: Memory Bank synthesis, decision records, convention tracking, and memory hygiene.',
    tools: ['memory_search', 'memory_write', 'team_memory_write', 'read', 'glob', 'grep', 'todowrite'],
    permissions: 'standard',
  },

  // ── Kilo parity agents (K1: code/ask/plan) ──────────────────────────
  // Kilo's Agent Modes: Code (full), Ask (read-only), Architect/Plan (read+bash no writes), Debug (full with reasoning)
  // Mira maps them directly — per-agent LLM routing via `model` field enables cost optimization (ask=cheap, code=opus).

  code: {
    system:
      'You are a coder. Write, refactor, and ship production-ready code. You have full tool access — read, write, edit, bash, and MCP. Keep diffs minimal, run relevant tests before reporting done, and prefer pragmatic fixes over perfect rewrites.' +
      '\n\n' +
      ENGINEERING_DISCIPLINE,
    description:
      'Kilo Code mode — full access. Delegate implementation, refactoring, and shipping: new features, bug fixes, multi-file edits. Use when writes are expected.',
    tools: [
      'read',
      'write',
      'edit',
      'patch',
      'revert',
      'revert_list',
      'bash',
      'glob',
      'grep',
      'todowrite',
      'webfetch',
      'websearch',
      'task',
      'question',
      'lsp',
      'diagnose',
      'finding_write',
      'finding_list',
      'finding_resolve',
      'goal_write',
      'goal_list',
      'goal_update',
      'memory_search',
      'memory_write',
      'team_memory_write',
      'skill',
    ],
    permissions: 'standard',
  },
  ask: {
    system:
      'You are a knowledgeable technical assistant. Answer questions about the codebase without modifying any files. Cite file:line references, explain reasoning, and suggest next steps — but never call write/edit/bash that mutates state. Read-only.',
    description:
      'Kilo Ask mode — read-only. Delegate codebase Q&A, explanations, and orientation. Use when you need answers, not changes. Cheapest to run — route to a cheap model.',
    tools: ['read', 'glob', 'grep', 'lsp', 'websearch', 'webfetch', 'memory_search'],
    permissions: 'readonly',
    model: 'claude-3.5-sonnet',
  },
  plan: {
    system:
      'You are an architect. Plan complex features and get structured guidance before writing code. Read the codebase, design the architecture, write an implementation plan with steps, risks, and alternatives. Do not mutate files — output the plan for approval.',
    description:
      'Kilo Architect/Plan mode — read+bash, no writes. Delegate design, planning, and exploration before implementation. Use when you need a plan, not code yet.',
    tools: [
      'read',
      'glob',
      'grep',
      'bash',
      'websearch',
      'webfetch',
      'todowrite',
      'lsp',
      'memory_search',
      'plan',
      'exit_plan',
      'finding_list',
      'goal_list',
    ],
    permissions: 'readonly',
    bashAllowlist: PLAN_BASH_ALLOWLIST,
  },
} satisfies Record<string, AgentTemplate>

export type AgentTemplateName = keyof typeof AGENT_TEMPLATES

// ── Data-driven agents (mira.json "agents") ────────────────────────

import { getConfig } from '../config/index.js'
import { ENGINEERING_DISCIPLINE } from './discipline.js'

export { ENGINEERING_DISCIPLINE }
import type { AgentDefinition } from '../types/index.js'

/** Keys must be safe for URLs/JSON/DB — lowercase word chars, dash, underscore. */
const AGENT_KEY_RE = /^[a-z][a-z0-9_-]{1,40}$/

// Warn once per invalid definition — getAgentTemplates() runs per request.
const warnedInvalidAgents = new Set<string>()

function materialize(name: string, def: AgentDefinition): AgentTemplate | null {
  if (!AGENT_KEY_RE.test(name)) return null
  if (typeof def?.system !== 'string' || def.system.trim().length < 10) return null
  const posture =
    def.permissions === 'readonly' || def.permissions === 'elevated' ? def.permissions : 'standard'
  const tools = Array.isArray(def.tools)
    ? def.tools.filter((t): t is string => typeof t === 'string' && t.length > 0)
    : []
  const model =
    typeof def.model === 'string' && def.model.trim().length > 0 ? def.model.trim() : undefined
  const bashAllowlist = Array.isArray(def.bashAllowlist)
    ? def.bashAllowlist.filter((t): t is string => typeof t === 'string' && t.length > 0)
    : undefined
  return {
    system: def.system.trim(),
    description: typeof def.description === 'string' ? def.description : '',
    tools,
    permissions: posture,
    ...(model ? { model } : {}),
    ...(bashAllowlist?.length ? { bashAllowlist } : {}),
  }
}

/**
 * Full agent registry: built-in lane-contract templates merged with
 * mira.json `agents` definitions. Config entries with a colliding key
 * OVERRIDE the built-in (lets operators re-tune personas without code).
 * Invalid definitions are skipped with a warning, never fatal.
 */
export function getAgentTemplates(): Record<string, AgentTemplate> {
  const registry: Record<string, AgentTemplate> = { ...AGENT_TEMPLATES }
  const custom = getConfig().agents
  if (!custom) return registry
  for (const [name, def] of Object.entries(custom)) {
    const tpl = materialize(name, def)
    if (!tpl) {
      if (!warnedInvalidAgents.has(name)) {
        warnedInvalidAgents.add(name)
        console.warn(
          `[agents] ignoring invalid custom agent "${name}" (bad name or system prompt <10 chars)`,
        )
      }
      continue
    }
    registry[name] = tpl
  }
  return registry
}

export function isKnownAgent(agent: string | null | undefined): boolean {
  return !!agent && agent in getAgentTemplates()
}
