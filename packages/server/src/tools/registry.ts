/**
 * Mira Tool Registry — 22+ tools with Zod schemas
 *
 * Design (Mira-inspired):
 *   - Every tool has: name, description, schema (Zod), execute(ctx, args)
 *   - Registry is the single source of truth for LLM tool definitions
 *   - toAISDKTools() converts Zod schemas → Vercel AI SDK v5 tool format + JSON Schema
 *   - MCP tools are registered dynamically at runtime (MCPManager → registry.register)
 *
 * Categories:
 *   File:      read, write, edit, glob, grep, lsp
 *   Execution: bash, task
 *   Planning:  todowrite, question, plan
 *   Web:       webfetch, websearch
 *   Memory:    memory_search, memory_write
 *   Session:   session_list, session_fork
 *   MCP:       mcp__* (dynamic)
 */

import { z } from 'zod'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { playbookPatchTargets } from '../playbooks/patch-targets.js'
import { checkStepGate } from '../playbooks/step-state.js'
import { isAbsolute, join, resolve } from 'node:path'
import type { Bus } from '../bus/index.js'
import type { JsonValue } from '../types/index.js'
import type { CoordinationHub } from '../agents/coordination.js'
import { applyAutonomyPolicy, type SessionAutonomyMode } from '../session/autonomy.js'
import type { MiraDB } from '../storage/db.js'
import {
  classifyBashArity,
  type PermissionDecision,
  type PermissionManager,
} from '../permission/index.js'
import { getConfig } from '../config/index.js'
import type { Gateway } from '../gateway/index.js'
import type { GuardrailsManager } from '../guardrails/index.js'
import {
  evaluateTaintDecision,
  isTaintSourceTool,
  markSessionTainted,
} from '../guardrails/taint.js'
import { scrubToolOutput } from '../compliance/redact.js'
import { adaptLegacyToolPayload } from '../middleware/protocol-version.js'
import { sideEffectJournalFor } from './idempotency-journal.js'
import { isDeferredName, rankTools, TOOL_SEARCH_NAME } from './tool-search.js'

const WORKFLOW_TOOL_NAME = 'run_workflow'
import { getAgentTemplates, isBashCommandAllowed, isKnownAgent } from '../agents/templates.js'
import type { ContainerSandbox } from '../sandbox/isolation.js'
import type { WorkspaceContext } from '../workspace/context.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { maxAutonomyForRole } from '../workspace/agent-capabilities.js'
import { verifyL5LeaseActive } from '../workspace/credential-broker.js'
import { assertCoreProtectedForWorkspace } from '../workspace/integrity-monitor.js'
import {
  confineToolPath,
  WorkspaceConfinementError,
  type WorkspaceActor,
} from '../workspace/permissions.js'
import { reviewEditPreExecution, editCriticEnabled } from './edit-critic.js'
import {
  isPathInAllowlist,
  isPlaybookBashAllowed,
  type PlaybookToolboxEnvelope,
} from '../playbooks/types.js'
import {
  buildAgentProjectContext,
  getEffectiveIsolatedCwd,
  type AgentProjectContext,
} from '../workspace/project-context.js'

const PROJECT_ISOLATED_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'patch',
  'glob',
  'grep',
  'bash',
  'diagnose',
  'plan',
  'analyze_image',
  'parse_document',
  'lsp',
  'revert',
  'revert_list',
  'config',
])

// Single source of truth for JSON values lives in types/index.ts
export type { JsonValue }

/** Typed error with a `code` property for tool execution failures. */
export function toolError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function tryParseJsonRelaxed(raw: string): { ok: true; value: JsonValue } | { ok: false } {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) as JsonValue }
  } catch {
    try {
      const noTrailingCommas = trimmed.replace(/,\s*([\]}])/g, '$1')
      return { ok: true, value: JSON.parse(noTrailingCommas) as JsonValue }
    } catch {
      return { ok: false }
    }
  }
}

function coerceToolArgs(rawArgs: JsonValue, issues: readonly z.ZodIssue[]): JsonValue {
  let root: JsonValue = rawArgs
  let changed = false

  if (typeof root === 'string') {
    const parsed = tryParseJsonRelaxed(root)
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      root = parsed.value
      changed = true
    }
  }

  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return changed ? root : rawArgs
  }

  const clone = { ...(root as Record<string, JsonValue>) }
  for (const issue of issues) {
    if (issue.path.length === 0) continue
    // Walk to parent container
    let target: Record<string, JsonValue> | JsonValue[] = clone
    let validWalk = true
    for (let i = 0; i < issue.path.length - 1; i++) {
      const seg = issue.path[i]
      if (typeof seg === 'symbol') {
        validWalk = false
        break
      }
      const next: JsonValue = (target as Record<string | number, JsonValue>)[seg]
      if (Array.isArray(next)) {
        const copy: JsonValue[] = [...next]
        ;(target as Record<string | number, JsonValue>)[seg] = copy
        target = copy
      } else if (next && typeof next === 'object') {
        const copy: Record<string, JsonValue> = { ...(next as Record<string, JsonValue>) }
        ;(target as Record<string | number, JsonValue>)[seg] = copy
        target = copy
      } else {
        validWalk = false
        break
      }
    }
    if (!validWalk) continue

    const leaf = issue.path[issue.path.length - 1]
    if (typeof leaf === 'symbol') continue
    const val = (target as Record<string | number, JsonValue>)[leaf]
    const expected = (issue as { expected?: string }).expected

    if (val === null && !Array.isArray(target)) {
      delete target[String(leaf)]
      changed = true
      continue
    }

    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (
        (expected === 'array' || expected === 'object' || expected === undefined) &&
        (trimmed.startsWith('[') || trimmed.startsWith('{'))
      ) {
        const parsed = tryParseJsonRelaxed(trimmed)
        if (parsed.ok) {
          ;(target as Record<string | number, JsonValue>)[leaf] = parsed.value
          changed = true
          continue
        }
      }
      if ((expected === 'number' || expected === 'int') && /^-?\d+(\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed)
        if (Number.isFinite(num)) {
          ;(target as Record<string | number, JsonValue>)[leaf] = num
          changed = true
          continue
        }
      }
      if (expected === 'boolean' && (trimmed === 'true' || trimmed === 'false')) {
        ;(target as Record<string | number, JsonValue>)[leaf] = trimmed === 'true'
        changed = true
        continue
      }
    }
  }

  return changed ? clone : rawArgs
}

// ── Tool Definition ────────────────────────────────────────────────

export interface ToolMetadata {
  riskLevel: 'low' | 'medium' | 'high'
  sideEffect: 'none' | 'read' | 'write' | 'destructive'
  isReadOnly: boolean
  isIdempotent: boolean
  maxCallsPerRun?: number
  timeoutMs?: number
}

export interface ToolDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string
  description: string
  schema: T
  /** category for TUI grouping + permission layer */
  category: 'file' | 'execution' | 'planning' | 'web' | 'memory' | 'session' | 'mcp' | 'other'
  /** if true, tool requires permission check (most do) */
  needsPermission?: boolean
  /** optional execution metadata for tool execution layer */
  metadata?: ToolMetadata
  /** execute with session context — args validated by schema in Registry.execute before call.
   *  Args are typed as z.output<T> so each tool's Zod schema drives exact destructured types. */
  execute: (args: z.output<T>, ctx: ToolContext) => Promise<JsonValue>
}

export interface ToolContext {
  sessionID: string
  messageID: string
  cwd?: string
  bus?: Bus
  db?: MiraDB
  signal?: AbortSignal
  /** Optional idempotency token preventing duplicate side effects across retries/forks */
  idempotencyKey?: string
  /** When true, return cached journal result instead of re-executing mutating side effects */
  replayMode?: boolean
  agent?: string | null
  workspaceId?: string
  projectId?: string
  targetFolder?: string
  ownerId?: string | null
  orgId?: string | null
  actor?: WorkspaceActor
  workspaceContext?: WorkspaceContext
  projectContext?: AgentProjectContext
  workspaceManager?: WorkspaceManager
  playbookBox?: PlaybookToolboxEnvelope
  coordination?: CoordinationHub
  /** injected by ToolRegistry — spawns an isolated subagent session */
  /** injected by ToolRegistry — backs the tool_search tool */
  toolSearch?: (args: { query: string; limit: number }) => JsonValue
  /** injected by ToolRegistry — runs an inner call through authorizeAndExecute (no approval token) */
  workflowExecute?: (tool: string, args: JsonValue, signal: AbortSignal) => Promise<JsonValue>
  subagentRunner?: (opts: {
    prompt: string
    parentID: string
    agent?: string
    model?: string
    title?: string
    cwd?: string
    projectId?: string
    projectName?: string
    targetFolder?: string
    workspaceId?: string
    signal?: AbortSignal
    onSessionCreated?: (childSessionID: string) => void | Promise<void>
  }) => Promise<{ sessionID: string; text: string; costUsd?: number; toolCalls?: number }>
  /** injected by ToolRegistry — forks a session at a message boundary */
  forkRunner?: (opts: {
    sourceSessionID: string
    messageID?: string
    title?: string
  }) => Promise<{ sessionID: string; copiedMessages: number }>
}

export interface RegistryDeps {
  db: MiraDB
  bus: Bus
  permissions: PermissionManager
  gateway: Gateway
  guardrails?: GuardrailsManager
  /** Optional container sandbox — when provided, bash can execute inside a container */
  sandbox?: ContainerSandbox
  coordination?: CoordinationHub
}

// ── Registry ───────────────────────────────────────────────────────

/**
 * Marker error for the strict-mode blast-radius block.
 *
 * The blast-radius check runs inside a `try { … } catch {}` (a cold or broken
 * code graph must never break an edit), so the deliberate block needs its own
 * type to travel through that catch and reach the caller. Any other error from
 * that block is swallowed, exactly as before.
 */
class BlastRadiusBlock extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BlastRadiusBlock'
  }
}

/**
 * Fan-in at which a blast-radius warning becomes a block, when
 * MIRA_STRICT_EDIT_TARGET=1. Tunable via MIRA_BLAST_RADIUS_BLOCK because the
 * right number is codebase-specific — a shared util with 12 importers is not
 * the same risk as a leaf module with 12.
 */
function blastRadiusBlockThreshold(): number {
  const raw = Number.parseInt(process.env.MIRA_BLAST_RADIUS_BLOCK ?? '', 10)
  if (Number.isFinite(raw) && raw >= 1) return raw
  return 10
}

/**
 * Argument names that carry a filesystem path across Mira's tools (read/write/edit/grep: path,
 * codegraph: filePath, lsp: file, glob: cwd, bash/other: workdir/cwd, plan: planFile).
 * Playbook path scopes must be enforced on all of them.
 */
export const PLAYBOOK_PATH_ARG_KEYS = [
  'filePath',
  'path',
  'target',
  'file',
  'cwd',
  'workdir',
  'planFile',
] as const

/**
 * Tools whose path argument is optional and defaults to the project root. bash is not listed: its
 * command can name any path regardless of workdir, so its scope is the bash allowlist, not this one.
 */
export const PLAYBOOK_ROOT_DEFAULTING_TOOLS: ReadonlySet<string> = new Set([
  'glob',
  'grep',
  'diagnose',
])

export function playbookPathCandidates(args: Record<string, JsonValue>): string[] {
  const out: string[] = []
  for (const key of PLAYBOOK_PATH_ARG_KEYS) {
    const v = args[key]
    if (typeof v === 'string' && v.length > 0) out.push(v)
  }
  return out
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>()
  private subagentRunner?: ToolContext['subagentRunner']
  private defaultCtx: Partial<ToolContext> = {}
  /** sessionID -> tool name -> call count for maxCallsPerRun enforcement */
  private callCounts = new Map<string, Map<string, number>>()

  private static readonly APPROVAL_HMAC_KEY = randomBytes(32)
  private static readonly APPROVAL_DEFAULT_TTL_MS = 5 * 60 * 1000
  private static readonly MAX_PENDING_APPROVAL_NONCES = 1000
  private static pendingApprovalNonces = new Map<string, number>()

  private static canonicalizeForHash(value: unknown): string {
    if (value === null || value === undefined) return 'null'
    if (typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) {
      return `[${value.map((item) => ToolRegistry.canonicalizeForHash(item)).join(',')}]`
    }
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${ToolRegistry.canonicalizeForHash(obj[k])}`).join(',')}}`
  }

  private static hashApprovalArgs(args: JsonValue | undefined): string {
    return createHash('sha256')
      .update(ToolRegistry.canonicalizeForHash(args ?? {}))
      .digest('hex')
  }

  /**
   * Issue an HMAC-signed, single-use approval token cryptographically bound to
   * `(sessionID, tool, canonicalArgsHash)` with an expiration timestamp.
   */
  static issueApprovalToken(claims: {
    sessionID: string
    tool: string
    args?: JsonValue
    ttlMs?: number
  }): string {
    const now = Date.now()
    const ttlMs = Math.max(
      1,
      Math.min(claims.ttlMs ?? ToolRegistry.APPROVAL_DEFAULT_TTL_MS, 60 * 60 * 1000),
    )
    const exp = now + ttlMs
    const jti = randomUUID()

    // Prune expired nonces and bound table size
    for (const [id, nonceExp] of ToolRegistry.pendingApprovalNonces.entries()) {
      if (nonceExp < now) ToolRegistry.pendingApprovalNonces.delete(id)
    }
    while (ToolRegistry.pendingApprovalNonces.size >= ToolRegistry.MAX_PENDING_APPROVAL_NONCES) {
      const oldest = ToolRegistry.pendingApprovalNonces.keys().next().value
      if (oldest === undefined) break
      ToolRegistry.pendingApprovalNonces.delete(oldest)
    }
    ToolRegistry.pendingApprovalNonces.set(jti, exp)

    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        sid: claims.sessionID,
        tool: claims.tool,
        ah: ToolRegistry.hashApprovalArgs(claims.args),
        jti,
        exp,
      }),
      'utf-8',
    ).toString('base64url')

    const sig = createHmac('sha256', ToolRegistry.APPROVAL_HMAC_KEY)
      .update(payload)
      .digest('base64url')
    return `${payload}.${sig}`
  }

  /**
   * Verify signature, expiration, `(sessionID, tool, args)` binding, and
   * single-use nonce consumption for a human-approval token.
   */
  static verifyAndConsumeApprovalToken(
    token: string | undefined,
    expected: { sessionID: string; tool: string; args?: JsonValue },
  ): boolean {
    if (!token || typeof token !== 'string') return false
    const dot = token.indexOf('.')
    if (dot <= 0 || dot === token.length - 1) return false
    const payload = token.slice(0, dot)
    const sig = token.slice(dot + 1)

    const expectedSig = createHmac('sha256', ToolRegistry.APPROVAL_HMAC_KEY)
      .update(payload)
      .digest('base64url')
    const sigBuf = Buffer.from(sig, 'utf-8')
    const expectedBuf = Buffer.from(expectedSig, 'utf-8')
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return false
    }

    let parsed: {
      v?: number
      sid?: string
      tool?: string
      ah?: string
      jti?: string
      exp?: number
    }
    try {
      parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as typeof parsed
    } catch {
      return false
    }

    const now = Date.now()
    if (
      parsed.v !== 1 ||
      typeof parsed.sid !== 'string' ||
      typeof parsed.tool !== 'string' ||
      typeof parsed.ah !== 'string' ||
      typeof parsed.jti !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return false
    }
    if (now > parsed.exp) {
      ToolRegistry.pendingApprovalNonces.delete(parsed.jti)
      return false
    }
    if (
      parsed.sid !== expected.sessionID ||
      parsed.tool !== expected.tool ||
      parsed.ah !== ToolRegistry.hashApprovalArgs(expected.args)
    ) {
      return false
    }

    const nonceExp = ToolRegistry.pendingApprovalNonces.get(parsed.jti)
    if (nonceExp === undefined || now > nonceExp) {
      ToolRegistry.pendingApprovalNonces.delete(parsed.jti)
      return false
    }
    ToolRegistry.pendingApprovalNonces.delete(parsed.jti)
    return true
  }

  /** Cap on tracked sessions per map — oldest-inserted evicted beyond this. */
  private static MAX_TRACKED_SESSIONS = 200

  constructor(private deps: RegistryDeps) {
    // Evict per-session state when a session is deleted (unbounded memory growth)
    deps.bus.subscribe('session.deleted', (event) => {
      if (!event.sessionID) return
      this.callCounts.delete(event.sessionID)
      this.readPaths.delete(event.sessionID)
      this.touchPaths.delete(event.sessionID)
      void import('./browser.js')
        .then((m) => m.closeBrowserForSession(event.sessionID!))
        .catch(() => {})
    })
  }

  /** Insert with a size cap: oldest-inserted session evicted beyond the cap. */
  private trackSession<T>(map: Map<string, T>, sessionID: string, make: () => T): T {
    let set = map.get(sessionID)
    if (!set) {
      if (map.size >= ToolRegistry.MAX_TRACKED_SESSIONS) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      set = make()
      map.set(sessionID, set)
    }
    return set
  }

  /** Wire a subagent runner (called at bootstrap after SessionPrompt exists) */
  setSubagentRunner(fn: NonNullable<ToolContext['subagentRunner']>) {
    this.subagentRunner = fn
  }

  /** Inject default context (db, bus, runners) available to every tool call */
  setDefaultCtx(partial: Partial<ToolContext>) {
    this.defaultCtx = { ...this.defaultCtx, ...partial }
  }

  /** Register a single tool */
  register<T extends z.ZodTypeAny>(def: ToolDef<T>) {
    const existing = this.tools.get(def.name)
    if (existing) {
      // Allow re-register of same MCP tool after disconnect (unregister → register cycle may race)
      if (existing.category === 'mcp' && def.category === 'mcp') {
        console.warn(`[tools] overwriting mcp tool ${def.name}`)
      } else {
        throw new Error(
          `Tool ${def.name} already registered — collision rejected (existing: ${existing.category})`,
        )
      }
    }
    this.tools.set(def.name, def as ToolDef)
  }

  /** Register all built-in tools (called at startup) */
  async registerAll() {
    const modules = [
      () => import('./bash.js'),
      () => import('./read.js'),
      () => import('./write.js'),
      () => import('./edit.js'),
      () => import('./glob.js'),
      () => import('./grep.js'),
      () => import('./codegraph.js'),
      () => import('./codegraph-impact.js'),
      () => import('./websearch.js'),
      () => import('./webfetch.js'),
      () => import('./todowrite.js'),
      () => import('./task.js'),
      () => import('./orchestrate.js'),
      () => import('./mcp_marketplace.js'),
      () => import('./browser.js'),
      () => import('./findings.js'),
      () => import('./think.js'),
      () => import('./tool-search.js'),
      () => import('./run-workflow.js'),
      () => import('./revert.js'),
      () => import('./goals.js'),
      () => import('./team_memory.js'),
      () => import('./question.js'),
      () => import('./lsp.js'),
      () => import('./memory.js'),
      () => import('./session.js'),
      () => import('./brio.js'),
      () => import('./review-coverage.js'),
      () => import('./other.js'),
    ]
    for (const load of modules) {
      const mod = (await load()) as Record<string, unknown>
      // Prefer the module's `tools` array — it is the COMPLETE set for that
      // module. Several modules export `default = <one tool>` alongside a
      // `tools` array with more (edit.ts: [edit, patch]; memory.ts adds
      // memory_write; session.ts adds session_fork; other.ts has many). The old
      // `default ?? tools` ordering silently dropped every one of those extras,
      // so `patch` and friends were unregisterable. `tool` remains as a last
      // resort for modules that only re-export a single tool (grep.ts).
      const asDefs = (v: unknown): ToolDef[] => {
        if (!v) return []
        return (Array.isArray(v) ? v : [v]).filter(
          (d): d is ToolDef =>
            !!d &&
            typeof (d as ToolDef).name === 'string' &&
            typeof (d as ToolDef).execute === 'function',
        )
      }
      const defs: ToolDef[] = [...asDefs(mod.tools), ...asDefs(mod.default), ...asDefs(mod.tool)]
      for (const d of defs) {
        // First definition wins (a module may re-export another's tool).
        if (this.tools.has(d.name)) continue
        this.register(d)
      }
    }
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name)
  }
  count(): number {
    return this.tools.size
  }
  unregister(name: string): boolean {
    return this.tools.delete(name)
  }
  list(): Array<{ name: string; description: string; category: string }> {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      category: t.category,
    }))
  }

  // ── Read-before-edit guard ─────────────────────────────────────────
  /** sessionID → set of absolute file paths successfully read this session */
  private readPaths = new Map<string, Set<string>>()
  private static MUTATING = new Set(['edit', 'write', 'patch'])
  /** Disable with MIRA_READ_GUARD=0 (tests / scripted migrations). */
  private static READ_GUARD_ON = process.env.MIRA_READ_GUARD !== '0'

  private recordRead(sessionID: string, absPath: string): void {
    this.trackSession(this.readPaths, sessionID, () => new Set<string>()).add(absPath)
  }

  /** sessionID → absolute paths this session has mutated (used by target analysis) */
  private touchPaths = new Map<string, Set<string>>()

  private recordTouch(sessionID: string, absPath: string): void {
    this.trackSession(this.touchPaths, sessionID, () => new Set<string>()).add(absPath)
  }

  /**
   * Wrong-file signals for a mutation target (see tools/edit-target.ts).
   * Advisory by default — warnings ride along in the tool result so the agent
   * can correct itself. Strict mode (MIRA_STRICT_EDIT_TARGET=1) blocks only on
   * the high-confidence same-basename signal.
   */
  private async analyzeTarget(
    sessionID: string,
    cwd: string,
    absPath: string,
    editContext?: { oldString?: string },
  ): Promise<{ warnings: string[]; blocking?: string }> {
    const { analyzeEditTarget, analyzeTaskRelevance, recentUserPrompts, strictEditTarget } =
      await import('./edit-target.js')
    const sessionTouches = this.touchPaths.get(sessionID)
    const signal = analyzeEditTarget({
      target: absPath,
      cwd,
      sessionReads: this.readPaths.get(sessionID),
      sessionTouches,
    })
    // Task-intent signals (module boundary / task text / symbol binding). Advisory only.
    let fileContent: string | undefined
    if (editContext?.oldString) {
      try {
        fileContent = await Bun.file(absPath).text()
      } catch {}
    }
    const recentPrompts = recentUserPrompts(this.deps.db, sessionID)
    const relevance = analyzeTaskRelevance({
      target: absPath,
      cwd,
      sessionID,
      sessionTouches,
      recentPrompts: recentPrompts,
      fileContent,
      oldString: editContext?.oldString,
    })
    // Embedding relevance (P3.6 groundwork) — semantic distance between the
    // task text and the file content. Only when an embedder exists (API key),
    // only advisory, cached so each text embeds at most once.
    if (recentPrompts.length > 0) {
      try {
        const { analyzeEmbeddingRelevance } = await import('./embed-relevance.js')
        const emb = await analyzeEmbeddingRelevance({
          taskText: recentPrompts.join('\n'),
          fileContent: fileContent ?? '',
          db: this.deps.db,
        })
        if (emb.warning) relevance.warnings.push(emb.warning)
      } catch {}
    }
    const strict = strictEditTarget()
    const blocking =
      strict && signal.nearMiss?.kind === 'same-basename-read' ? signal.warnings[0] : undefined
    return {
      warnings: blocking ? [] : [...signal.warnings, ...relevance.warnings],
      blocking,
    }
  }

  private assertReadBeforeMutation(sessionID: string, absPath: string): void {
    if (!ToolRegistry.READ_GUARD_ON) return
    let exists = false
    try {
      exists = existsSync(absPath)
    } catch {}
    if (!exists) return // creating a brand-new file is fine
    if (this.readPaths.get(sessionID)?.has(absPath)) return
    throw new Error(
      `Read-before-edit guard: "${absPath}" exists but was not read in this session. ` +
        `Call the read tool on it first (safety: never blind-overwrite unknown content). ` +
        `Disable via MIRA_READ_GUARD=0.`,
    )
  }

  private checkPlaybookToolboxViolation(
    toolName: string,
    argsObj: Record<string, JsonValue>,
    pBox: PlaybookToolboxEnvelope,
    cwd: string,
  ): { code: string; message: string } | null {
    if (pBox.allowedTools.length > 0 && !pBox.allowedTools.includes(toolName)) {
      return {
        code: 'PLAYBOOK_TOOL_NOT_ALLOWED',
        message: `Playbook "${pBox.playbookId}@${pBox.playbookVersion}" disallows tool "${toolName}"`,
      }
    }
    if (pBox.deniedTools.includes(toolName)) {
      return {
        code: 'PLAYBOOK_TOOL_DENIED',
        message: `Playbook "${pBox.playbookId}@${pBox.playbookVersion}" explicitly denies tool "${toolName}"`,
      }
    }
    const mutatingTools = new Set(['write', 'edit', 'patch', 'todowrite'])
    if (pBox.permissionsCap === 'readonly') {
      if (mutatingTools.has(toolName) || toolName === 'bash') {
        return {
          code: 'PLAYBOOK_READONLY_VIOLATION',
          message: `Playbook "${pBox.playbookId}" permissionsCap is readonly; tool "${toolName}" is forbidden`,
        }
      }
    } else if (pBox.permissionsCap === 'restricted' && mutatingTools.has(toolName)) {
      return {
        code: 'PLAYBOOK_RESTRICTED_VIOLATION',
        message: `Playbook "${pBox.playbookId}" permissionsCap is restricted; mutating tool "${toolName}" is forbidden`,
      }
    }
    if (
      toolName === 'bash' &&
      (pBox.permissionsCap === 'restricted' || pBox.bashAllowlist.length > 0)
    ) {
      const cmd = typeof argsObj.command === 'string' ? argsObj.command : ''
      if (!isPlaybookBashAllowed(cmd, pBox.bashAllowlist)) {
        return {
          code: 'PLAYBOOK_BASH_NOT_ALLOWED',
          message: `Playbook "${pBox.playbookId}" bash allowlist disallows command: ${cmd.slice(0, 80)}`,
        }
      }
    }
    if (pBox.pathAllowlist.length > 0) {
      // Tools that silently default to the project root must name an explicit path under a path scope;
      // otherwise "no path" would mean "the whole repo" and slip past the allowlist.
      const given = playbookPathCandidates(argsObj)
      if (given.length === 0 && PLAYBOOK_ROOT_DEFAULTING_TOOLS.has(toolName)) {
        return {
          code: 'PLAYBOOK_PATH_REQUIRED',
          message: `Playbook "${pBox.playbookId}" restricts paths to [${pBox.pathAllowlist.join(', ')}]; "${toolName}" must be given an explicit path (${toolName === 'glob' ? 'cwd' : toolName === 'grep' ? 'path' : 'cwd'}) inside it`,
        }
      }
      // Check EVERY path-like argument, not just the first one found.
      for (const candidatePath of given) {
        if (!isPathInAllowlist(candidatePath, pBox.pathAllowlist, cwd)) {
          return {
            code: 'PLAYBOOK_PATH_NOT_ALLOWED',
            message: `Playbook "${pBox.playbookId}" pathAllowlist forbids access to "${candidatePath}"`,
          }
        }
      }
    }
    // `patch` carries its targets inside the diff text; a path allowlist must cover every one.
    if (toolName === 'patch' && pBox.pathAllowlist.length > 0) {
      const diff = typeof argsObj.patch === 'string' ? argsObj.patch : ''
      const base = typeof argsObj.cwd === 'string' && argsObj.cwd ? argsObj.cwd : '.'
      const targets = playbookPatchTargets(diff)
      if (targets.length === 0) {
        return {
          code: 'PLAYBOOK_PATCH_TARGETS_UNVERIFIABLE',
          message: `Playbook "${pBox.playbookId}" restricts paths to [${pBox.pathAllowlist.join(', ')}]; the patch names no file the policy can check, so it is refused`,
        }
      }
      for (const t of targets) {
        const candidate = isAbsolute(t) ? t : join(base, t)
        if (!isPathInAllowlist(candidate, pBox.pathAllowlist, cwd)) {
          return {
            code: 'PLAYBOOK_PATH_NOT_ALLOWED',
            message: `Playbook "${pBox.playbookId}" pathAllowlist forbids patching "${t}"`,
          }
        }
      }
    }
    if (pBox.stepGate) {
      const stepViolation = checkStepGate(toolName, pBox.stepGate)
      if (stepViolation) return stepViolation
    }
    return null
  }

  /**
   * Shared authorization boundary (lane contracts + PermissionManager + L0->L2
   * workspace escalation gate) used by both SessionPrompt and programmatic callers.
   */
  async authorizeToolCall(opts: {
    sessionID: string
    tool: string
    args: JsonValue
    agent?: string | null
    workspaceContext?: WorkspaceContext
    workspaceManager?: WorkspaceManager
    enforcePerAgentProfiles?: boolean
    playbookBox?: PlaybookToolboxEnvelope
    autonomyMode?: SessionAutonomyMode
    cwd?: string
  }): Promise<{ decision: PermissionDecision; pendingWriteEscalation: boolean }> {
    let perm: PermissionDecision | null = null
    const enforceProfiles =
      opts.enforcePerAgentProfiles ?? getConfig().features?.perAgentPermissionProfiles !== false

    let rawArgs = opts.args
    if (typeof rawArgs === 'string') {
      const relaxed = tryParseJsonRelaxed(rawArgs)
      if (relaxed.ok) rawArgs = relaxed.value
    }
    const argsObj =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, JsonValue>)
        : {}

    if (opts.agent && enforceProfiles) {
      const tpl = getAgentTemplates()[opts.agent]
      if (!perm && tpl?.permissions === 'readonly') {
        const mutating = new Set(['write', 'edit', 'patch', 'todowrite', 'revert'])
        const isLspRename =
          opts.tool === 'lsp' && (argsObj.operation === 'rename' || argsObj.action === 'rename')
        const isConfigSet = opts.tool === 'config' && argsObj.action === 'set'
        if (mutating.has(opts.tool) || isLspRename || isConfigSet) {
          perm = {
            action: 'deny',
            reason: `lane contract: agent "${opts.agent}" is readonly — ${opts.tool} blocked`,
          }
        } else if (opts.tool === 'bash') {
          const cmd = argsObj.command as string | undefined
          if (cmd) {
            const allowed = tpl.bashAllowlist?.length
              ? isBashCommandAllowed(cmd, tpl.bashAllowlist)
              : false
            const { level } = classifyBashArity(cmd)
            if (!allowed && level > 0) {
              perm = {
                action: 'deny',
                reason: `lane contract: readonly agent "${opts.agent}" — bash level ${level} blocked (${cmd.slice(0, 60)})`,
              }
            }
          } else if (!tpl.bashAllowlist?.length) {
            perm = {
              action: 'deny',
              reason: `lane contract: readonly agent "${opts.agent}" — bash blocked`,
            }
          }
        }
      }
      if (!perm && tpl?.bashAllowlist?.length && opts.tool === 'bash') {
        const cmd = argsObj.command as string | undefined
        if (!cmd || !isBashCommandAllowed(cmd, tpl.bashAllowlist)) {
          perm = {
            action: 'deny',
            reason: `lane contract: agent "${opts.agent}" — bash command not in template allowlist (${(cmd ?? '').slice(0, 60)})`,
          }
        }
      }
      if (!perm && tpl?.tools && !tpl.tools.includes(opts.tool)) {
        perm = {
          action: 'deny',
          reason: `lane contract: agent "${opts.agent}" cannot use tool "${opts.tool}"`,
        }
      }
    }

    // Playbook narrow-only envelope check (Phase 1 Security Invariant: can only restrict, never widen)
    if (!perm && opts.playbookBox) {
      const pBox = opts.playbookBox
      const violation = this.checkPlaybookToolboxViolation(
        opts.tool,
        argsObj,
        pBox,
        opts.cwd ?? this.defaultCtx.cwd ?? process.cwd(),
      )
      if (violation) {
        perm = {
          action: 'deny',
          reason: violation.message,
        }
        this.deps.bus.publish({
          type: 'playbook.tool.denied',
          sessionID: opts.sessionID,
          payload: {
            playbookId: pBox.playbookId,
            playbookVersion: pBox.playbookVersion,
            tool: opts.tool,
            code: violation.code,
            reason: violation.message,
          },
          timestamp: Date.now(),
        })
      }
    }

    if (!perm) {
      perm = await this.deps.permissions.check({
        sessionID: opts.sessionID,
        tool: opts.tool,
        args: argsObj,
      })
    }

    const mutatingCmd = opts.tool === 'bash' ? (argsObj.command as string | undefined) : undefined
    const isMutatingToolCall =
      opts.tool === 'write' ||
      opts.tool === 'edit' ||
      opts.tool === 'patch' ||
      opts.tool === 'revert' ||
      (opts.tool === 'lsp' && (argsObj.operation === 'rename' || argsObj.action === 'rename')) ||
      (opts.tool === 'config' && argsObj.action === 'set') ||
      (opts.tool === 'bash' && Boolean(mutatingCmd) && classifyBashArity(mutatingCmd!).level > 0)

    let pendingWriteEscalation = false
    if (
      perm.action !== 'deny' &&
      opts.workspaceContext &&
      opts.workspaceManager &&
      opts.workspaceContext.rolePolicy === 'readonly' &&
      isMutatingToolCall
    ) {
      const roleCeiling = maxAutonomyForRole(opts.workspaceContext.agentId, {
        allowL5: Boolean(opts.workspaceContext.isMiraCoreDev),
      })
      if (roleCeiling === 'L0') {
        perm = {
          action: 'deny',
          reason: `Workspace ${opts.workspaceContext.workspaceId} role "${opts.workspaceContext.agentId ?? 'readonly'}" is restricted to L0 readonly and cannot escalate for ${opts.tool}`,
        }
      } else {
        pendingWriteEscalation = true
        perm = {
          ...perm,
          action: 'ask',
          reason: `Write escalation required: promote isolated workspace ${opts.workspaceContext.workspaceId} from readonly (L0) to writable (L2) for "${opts.tool}"`,
          risk: perm.risk ?? {
            riskLevel: 'medium',
            isReversible: true,
            sideEffect: 'write',
            actionClass: 1,
          },
        }
      }
    }

    if (opts.autonomyMode) {
      perm = applyAutonomyPolicy(opts.autonomyMode, opts.tool, isMutatingToolCall, perm)
    }

    perm = evaluateTaintDecision(opts.sessionID, opts.tool, argsObj, perm, this.deps.bus)

    return { decision: perm, pendingWriteEscalation }
  }

  /**
   * Programmatic entrypoint enforcing PermissionManager + lane contracts +
   * workspace escalation before invoking `execute()`. Non-interactive calls
   * fail closed when `decision.action !== 'allow'`.
   */
  async authorizeAndExecute(
    name: string,
    args: JsonValue,
    ctx: ToolContext & { approvalToken?: string },
  ): Promise<JsonValue> {
    const wsManager = ctx.workspaceManager ?? this.defaultCtx.workspaceManager
    const activeWorkspace =
      ctx.workspaceContext ??
      (wsManager
        ? ((ctx.workspaceId ? wsManager.getWorkspace(ctx.workspaceId) : undefined) ??
          wsManager.getWorkspaceForSession(ctx.sessionID))
        : undefined)

    const { decision } = await this.authorizeToolCall({
      sessionID: ctx.sessionID,
      tool: name,
      args,
      agent: ctx.agent ?? this.defaultCtx.agent,
      workspaceContext: activeWorkspace,
      workspaceManager: wsManager,
      playbookBox: ctx.playbookBox ?? this.defaultCtx.playbookBox,
      cwd: ctx.cwd ?? this.defaultCtx.cwd,
    })

    const hasValidApproval =
      decision.action === 'allow' ||
      (decision.action === 'ask' &&
        ToolRegistry.verifyAndConsumeApprovalToken(ctx.approvalToken, {
          sessionID: ctx.sessionID,
          tool: name,
          args,
        }))

    if (decision.action === 'deny' || !hasValidApproval) {
      throw toolError(
        'TOOL_PERMISSION_DENIED',
        `Permission ${decision.action} for ${name}: ${decision.reason}`,
      )
    }

    return this.execute(name, args, ctx)
  }

  /** Execute a tool by name (called by SessionPrompt.loop or authorizeAndExecute) */
  async execute(name: string, args: JsonValue, ctx: ToolContext): Promise<JsonValue> {
    const tool = this.tools.get(name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    const fullCtx: ToolContext = {
      ...this.defaultCtx,
      ...ctx,
      coordination: ctx.coordination ?? this.defaultCtx.coordination ?? this.deps.coordination,
      cwd: ctx.cwd ?? this.defaultCtx.cwd ?? process.cwd(),
      subagentRunner: ctx.subagentRunner ?? this.subagentRunner,
      toolSearch: (a) => this.searchDeferred(a.query, a.limit, ctx.sessionID, ctx.agent ?? null),
      workflowExecute: (tool, args, signal) => {
        const { approvalToken: _drop, ...inner } = ctx as ToolContext & { approvalToken?: string }
        void _drop
        return this.authorizeAndExecute(tool, args, { ...inner, signal })
      },
    }

    // Resolve bound workspace context for this session/call
    const wsManager = fullCtx.workspaceManager
    let activeWorkspace = fullCtx.workspaceContext
    if (!activeWorkspace && wsManager) {
      activeWorkspace =
        (fullCtx.workspaceId ? wsManager.getWorkspace(fullCtx.workspaceId) : undefined) ??
        wsManager.getWorkspaceForSession(ctx.sessionID)
    }
    if (activeWorkspace) {
      fullCtx.workspaceContext = activeWorkspace
      fullCtx.workspaceId = activeWorkspace.workspaceId
      fullCtx.projectId = activeWorkspace.projectId
      const projectCtx =
        fullCtx.projectContext && fullCtx.projectContext.workspaceId === activeWorkspace.workspaceId
          ? fullCtx.projectContext
          : buildAgentProjectContext(activeWorkspace, {
              project: wsManager?.getProject(activeWorkspace.projectId),
            })
      fullCtx.projectContext = projectCtx
      fullCtx.cwd = getEffectiveIsolatedCwd(projectCtx)
    } else if (wsManager && PROJECT_ISOLATED_TOOLS.has(name)) {
      throw new WorkspaceConfinementError(
        `Refusing unisolated execution of "${name}": session ${ctx.sessionID} has no bound isolated workspace`,
      )
    }

    // Agent allowlist enforcement
    if (fullCtx.agent && isKnownAgent(fullCtx.agent)) {
      const tpl = getAgentTemplates()[fullCtx.agent]
      if (tpl) {
        if (tpl.tools && !tpl.tools.includes(name)) {
          const err = toolError(
            'AGENT_TOOL_NOT_ALLOWED',
            `Agent "${fullCtx.agent}" cannot use tool "${name}"`,
          )
          ctx.bus?.publish({
            type: 'agent.tool.denied',
            sessionID: ctx.sessionID,
            payload: { agent: fullCtx.agent, tool: name, reason: err.message },
            timestamp: Date.now(),
          })
          throw err
        }
        // Permission posture enforcement
        if (tpl.permissions === 'readonly') {
          const MUTATING_TOOLS = new Set(['write', 'edit', 'patch', 'revert'])
          const isLspRename =
            name === 'lsp' &&
            ((args as Record<string, JsonValue>)?.operation === 'rename' ||
              (args as Record<string, JsonValue>)?.action === 'rename')
          const isConfigSet =
            name === 'config' && (args as Record<string, JsonValue>)?.action === 'set'
          const isBlockedBash =
            name === 'bash' && (!tpl.bashAllowlist || tpl.bashAllowlist.length === 0)
          if (MUTATING_TOOLS.has(name) || isLspRename || isConfigSet || isBlockedBash) {
            const err = toolError(
              'AGENT_PERMISSION_DENIED',
              `Agent "${fullCtx.agent}" is readonly and cannot use "${name}"`,
            )
            ctx.bus?.publish({
              type: 'agent.tool.denied',
              sessionID: ctx.sessionID,
              payload: { agent: fullCtx.agent, tool: name, reason: err.message },
              timestamp: Date.now(),
            })
            throw err
          }
        }
        // Bash allowlist enforcement
        if (name === 'bash' && tpl.bashAllowlist && tpl.bashAllowlist.length > 0) {
          const cmd = (args as Record<string, JsonValue>)?.command as string | undefined
          if (!cmd || !isBashCommandAllowed(cmd, tpl.bashAllowlist)) {
            const err = toolError(
              'AGENT_BASH_NOT_ALLOWED',
              `Agent "${fullCtx.agent}" bash command not allowed: ${cmd ?? ''}`,
            )
            ctx.bus?.publish({
              type: 'agent.tool.denied',
              sessionID: ctx.sessionID,
              payload: { agent: fullCtx.agent, tool: name, reason: err.message },
              timestamp: Date.now(),
            })
            throw err
          }
        }
      }
    }

    // Playbook Narrow-Only Toolbox Enforcement (Phase 1 Security Invariant)
    if (fullCtx.playbookBox) {
      const pBox = fullCtx.playbookBox
      const argsObj =
        args && typeof args === 'object' && !Array.isArray(args)
          ? (args as Record<string, JsonValue>)
          : {}
      const violation = this.checkPlaybookToolboxViolation(
        name,
        argsObj,
        pBox,
        fullCtx.cwd ?? process.cwd(),
      )
      if (violation) {
        const bus = fullCtx.bus ?? this.deps.bus
        bus?.publish({
          type: 'playbook.tool.denied',
          sessionID: ctx.sessionID,
          payload: {
            playbookId: pBox.playbookId,
            playbookVersion: pBox.playbookVersion,
            tool: name,
            code: violation.code,
            reason: violation.message,
          },
          timestamp: Date.now(),
        })
        throw toolError(violation.code, violation.message)
      }
    }

    // Emit agent.tool.allowed after all allowlist enforcement passes
    if (fullCtx.agent && isKnownAgent(fullCtx.agent)) {
      ctx.bus?.publish({
        type: 'agent.tool.allowed',
        sessionID: ctx.sessionID,
        payload: { agent: fullCtx.agent, tool: name },
        timestamp: Date.now(),
      })
    }

    // Zod validation — iteratively coerce common LLM serialization quirks (e.g. a stringified
    // JSON array whose elements contain `null` optional fields) before failing fast.
    // Gap 18: adapt legacy client tool payloads (v1 renamed fields -> v2 canonical schema)
    // before Zod validation runs so stale cached Tauri/Web UI clients stay compatible.
    let currentArgs: JsonValue = adaptLegacyToolPayload(name, args).args
    let parsed = await tool.schema.safeParseAsync(currentArgs)
    for (let pass = 0; pass < 3 && !parsed.success; pass++) {
      const coerced = coerceToolArgs(currentArgs, parsed.error.issues)
      if (coerced === currentArgs) break
      currentArgs = coerced
      parsed = await tool.schema.safeParseAsync(currentArgs)
    }
    if (!parsed.success) {
      throw new Error(`Invalid args for ${name}: ${parsed.error.message}`)
    }
    const parsedArgs: Record<string, JsonValue> = parsed.data as Record<string, JsonValue>

    // Enforce L5 lease validity & workspace confinement, rolePolicy, autonomyLevel, and Mira Core protection
    if (
      activeWorkspace &&
      (activeWorkspace.isMiraCoreDev || activeWorkspace.autonomyLevel === 'L5')
    ) {
      verifyL5LeaseActive(activeWorkspace.l5LeaseId, {
        branch: activeWorkspace.branch,
        sessionId: fullCtx.sessionID,
      })
    }

    if (activeWorkspace) {
      const toolBaseCwd = fullCtx.cwd ?? activeWorkspace.workingDirectory
      if (name === 'read' || name === 'write' || name === 'edit') {
        const target =
          typeof parsedArgs.path === 'string'
            ? parsedArgs.path
            : typeof parsedArgs.file === 'string'
              ? parsedArgs.file
              : ''
        if (target) {
          confineToolPath(activeWorkspace, target, name === 'read' ? 'read' : 'write', toolBaseCwd)
        }
      } else if (name === 'patch') {
        if (typeof parsedArgs.cwd === 'string' && parsedArgs.cwd) {
          confineToolPath(activeWorkspace, parsedArgs.cwd, 'write', toolBaseCwd)
        } else {
          confineToolPath(activeWorkspace, '.', 'write', toolBaseCwd)
        }
        if (typeof parsedArgs.patch === 'string' && parsedArgs.patch) {
          const { extractPatchPaths } = await import('../guardrails/index.js')
          for (const rel of extractPatchPaths(parsedArgs.patch)) {
            confineToolPath(activeWorkspace, rel, 'write', toolBaseCwd)
          }
        }
      } else if (name === 'glob' || name === 'grep') {
        const dirArg =
          typeof parsedArgs.path === 'string'
            ? parsedArgs.path
            : typeof parsedArgs.cwd === 'string'
              ? parsedArgs.cwd
              : '.'
        confineToolPath(activeWorkspace, dirArg || '.', 'read', toolBaseCwd)
      } else if (name === 'bash') {
        const workdirArg =
          typeof parsedArgs.workdir === 'string' && parsedArgs.workdir ? parsedArgs.workdir : '.'
        confineToolPath(activeWorkspace, workdirArg, 'read', toolBaseCwd)
        if (activeWorkspace.rolePolicy === 'readonly') {
          throw toolError(
            'WORKSPACE_READONLY',
            `Workspace ${activeWorkspace.workspaceId} is readonly; bash execution is forbidden`,
          )
        }
      }
    } else if (fullCtx.cwd) {
      // Even without an attached WorkspaceContext, ordinary sessions running from a user project
      // directory must NEVER read or modify Mira Core files.
      if (
        name === 'read' ||
        name === 'write' ||
        name === 'edit' ||
        name === 'glob' ||
        name === 'grep'
      ) {
        const target =
          typeof parsedArgs.path === 'string'
            ? parsedArgs.path
            : typeof parsedArgs.file === 'string'
              ? parsedArgs.file
              : typeof parsedArgs.cwd === 'string'
                ? parsedArgs.cwd
                : ''
        if (target) {
          assertCoreProtectedForWorkspace(
            undefined,
            target,
            name === 'read' || name === 'glob' || name === 'grep' ? 'read' : 'write',
            fullCtx.cwd,
          )
        }
      } else if (name === 'patch') {
        const patchBase =
          typeof parsedArgs.cwd === 'string' && parsedArgs.cwd ? parsedArgs.cwd : fullCtx.cwd
        assertCoreProtectedForWorkspace(undefined, patchBase, 'write', fullCtx.cwd)
        if (typeof parsedArgs.patch === 'string' && parsedArgs.patch) {
          const { extractPatchPaths } = await import('../guardrails/index.js')
          for (const rel of extractPatchPaths(parsedArgs.patch)) {
            assertCoreProtectedForWorkspace(undefined, rel, 'write', patchBase)
          }
        }
      }
    }

    // Guardrails pre-check — per-project isolation: use workspace root when active
    if (this.deps.guardrails) {
      const check = await this.deps.guardrails.check(name, parsedArgs, {
        sessionID: ctx.sessionID,
        cwd: fullCtx.cwd,
        ...(activeWorkspace
          ? {
              workspaceAllowedRoots: [activeWorkspace.workingDirectory],
              workspaceContext: {
                isMiraCoreDev: activeWorkspace.isMiraCoreDev,
                executionProfile: activeWorkspace.executionProfile,
                trustClass: activeWorkspace.trustClass,
                repositoryPath: activeWorkspace.repositoryPath,
              },
            }
          : {}),
      })
      if (check.decision === 'deny') {
        throw new Error(`Guardrail denied ${name}: ${check.reason ?? 'blocked'}`)
      }
    }

    // File size limit — prevent OOM from huge files.
    if (this.deps.guardrails && ['read', 'write', 'edit'].includes(name)) {
      const maxFileBytes = this.deps.guardrails.config.maxFileBytes
      if (name === 'read' || name === 'edit') {
        const path =
          typeof parsedArgs.path === 'string'
            ? parsedArgs.path
            : typeof parsedArgs.file === 'string'
              ? parsedArgs.file
              : ''
        if (path) {
          try {
            const { statSync } = await import('node:fs')
            const fileStat = statSync(path)
            if (fileStat.size > maxFileBytes) {
              throw new Error(
                `Guardrail blocked ${name}: file "${path}" exceeds ${maxFileBytes} bytes`,
              )
            }
          } catch (e) {
            if (e instanceof Error && e.message.includes('exceeds')) throw e
            // File doesn't exist yet (new file) — that's fine
          }
        }
      }
      if (name === 'write' || name === 'edit') {
        const content =
          typeof parsedArgs.content === 'string'
            ? parsedArgs.content
            : typeof parsedArgs.newString === 'string'
              ? parsedArgs.newString
              : ''
        if (content && Buffer.byteLength(content, 'utf8') > maxFileBytes) {
          throw new Error(`Guardrail blocked ${name}: content exceeds ${maxFileBytes} bytes`)
        }
      }
    }

    // Tool execution layer: maxCallsPerRun enforcement
    const metadata = tool.metadata
    if (metadata?.maxCallsPerRun) {
      let sessionMap = this.callCounts.get(ctx.sessionID)
      if (!sessionMap) {
        sessionMap = new Map<string, number>()
        this.callCounts.set(ctx.sessionID, sessionMap)
      }
      const count = sessionMap.get(name) ?? 0
      if (count >= metadata.maxCallsPerRun) {
        const err = toolError(
          'TOOL_RATE_LIMIT',
          `Tool ${name} rate limit exceeded (${metadata.maxCallsPerRun} per run)`,
        )
        throw err
      }
      sessionMap.set(name, count + 1)
    }

    let result: JsonValue | null = null
    let error: JsonValue | null = null

    // Snapshot target files BEFORE mutation (edit/write/patch) — enables /undo
    const MUTATING = ToolRegistry.MUTATING
    /** Wrong-file advisories surfaced in the tool result (default: warn). */
    const targetWarnings: string[] = []
    /** Absolute paths this call mutates — in scope for the post-execution critic. */
    const targets: string[] = []
    const isLspRename =
      name === 'lsp' &&
      ((parsed.data as Record<string, JsonValue>)?.operation === 'rename' ||
        (parsed.data as Record<string, JsonValue>)?.action === 'rename')
    if (MUTATING.has(name) || name === 'revert' || isLspRename) {
      const rec = parsed.data as Record<string, string>
      const base = fullCtx.cwd ?? process.cwd()
      const p = rec?.path ?? rec?.file
      if (typeof p === 'string' && p) {
        const abs = resolve(base, p)
        // Read-before-edit guard — throws OUTSIDE the snapshot try so it propagates
        if (MUTATING.has(name)) {
          this.assertReadBeforeMutation(ctx.sessionID, abs)
        }
        targets.push(abs)
      } else if (name === 'patch' && typeof rec?.patch === 'string' && rec.patch) {
        // patch has no path/file arg — derive target(s) from unified diff headers
        // (--- / +++ / diff --git), skipping /dev/null, resolved against patch cwd
        try {
          const { extractPatchPaths } = await import('../guardrails/index.js')
          const patchCwd = typeof rec.cwd === 'string' && rec.cwd ? rec.cwd : base
          for (const rel of extractPatchPaths(rec.patch)) {
            const abs = resolve(patchCwd, rel)
            // Same read-before-edit discipline as the single-file branch —
            // a multi-file diff must not be a way around it.
            this.assertReadBeforeMutation(ctx.sessionID, abs)
            targets.push(abs)
          }
        } catch (e) {
          // extractPatchPaths/guard failures must not silently disable the check
          console.warn(`[tools] patch snapshot path extraction failed: ${String(e)}`)
          throw new Error(
            `Read-before-edit guard: cannot verify patch targets (${String(e)}). ` +
              `Refusing an unverifiable multi-file patch.`,
          )
        }
      }
      for (const abs of [...new Set(targets)]) {
        // Wrong-file analysis before the snapshot, so a blocked edit writes nothing.
        const signal = await this.analyzeTarget(ctx.sessionID, base, abs, {
          oldString:
            name === 'edit' && typeof rec?.oldString === 'string' ? rec.oldString : undefined,
        })
        if (signal.blocking) {
          throw new Error(
            `Edit-target guard: ${signal.blocking} ` +
              `Strict mode — set MIRA_STRICT_EDIT_TARGET=0 to downgrade this to a warning.`,
          )
        }
        targetWarnings.push(...signal.warnings)

        // Pre-execution edit critic — second model judges whether the proposed
        // change serves the task BEFORE it is applied. Blocks on 'unrelated'.
        if (
          this.deps.gateway &&
          (name === 'edit' || name === 'write' || name === 'patch') &&
          editCriticEnabled()
        ) {
          const oldStr = name === 'edit' && typeof rec?.oldString === 'string' ? rec.oldString : ''
          const newStr = name === 'edit' && typeof rec?.newString === 'string' ? rec.newString : ''
          // For write/patch, oldString may be empty — still review the new content.
          const criticInput = {
            sessionID: ctx.sessionID,
            path: abs,
            cwd: base,
            oldString: oldStr,
            newString: newStr,
          }
          try {
            const criticResult = await reviewEditPreExecution(
              this.deps.db,
              this.deps.gateway,
              criticInput,
            )
            if (criticResult.verdict === 'unrelated') {
              throw new Error(
                `Edit critic (pre-execution): ${criticResult.reason ?? 'change does not match task intent — edit blocked'}. ` +
                  `Set MIRA_EDIT_CRITIC=0 to disable.`,
              )
            }
          } catch (e) {
            // Re-throw deliberate critic blocks; swallow critic errors (conservative: allow edit).
            if (e instanceof Error && e.message.includes('Edit critic (pre-execution)')) throw e
            console.warn(`[tools] edit-critic pre-execution failed for ${abs}: ${String(e)}`)
          }
        }

        // Blast radius — reverse deps from the already-built code
        // graph. Never triggers a build: on a cold graph this is skipped so the
        // edit path stays fast. Under strict edit-target mode a HIGH-fan-in
        // edit (a hub many files import) blocks instead of warning; below the
        // threshold it stays an advisory, because blast radius alone says
        // nothing about whether the edit is correct.
        if (['edit', 'write', 'patch'].includes(name)) {
          try {
            const { codeGraphFor } = await import('../codegraph/index.js')
            const graph = codeGraphFor(this.deps.db)
            if (graph.stats().files > 0) {
              // findDependents indexes project-relative paths
              const rel = abs.startsWith(base) ? abs.slice(base.length).replace(/^[/\\]/, '') : abs
              const dependents = graph.findDependents(rel, 50)
              if (dependents.length > 0) {
                const shown = dependents.slice(0, 3)
                const message =
                  `Blast radius: ${dependents.length} file(s) import this file ` +
                  `(${shown.join(', ')}${dependents.length > 3 ? ', …' : ''}) — verify they still compile.`
                // Strict mode promotes a genuinely high-fan-in edit to a block:
                // one mistake here breaks every one of those dependents.
                const { strictEditTarget } = await import('./edit-target.js')
                if (strictEditTarget() && dependents.length >= blastRadiusBlockThreshold()) {
                  throw new BlastRadiusBlock(
                    `Blast-radius guard: ${message} ` +
                      `High fan-in (${dependents.length} dependents ≥ ${blastRadiusBlockThreshold()}) — ` +
                      `set MIRA_STRICT_EDIT_TARGET=0 to downgrade this to a warning.`,
                  )
                }
                targetWarnings.push(message)
              }
            }
          } catch (e) {
            // Re-throw the deliberate strict-mode block; swallow only real
            // graph failures (a cold/broken graph must not break the edit).
            if (e instanceof BlastRadiusBlock) throw e
            // any other error (graph unavailable, findDependents throw) → advisory
            // path simply doesn't run; the edit proceeds as before.
          }
        }
        try {
          const { snapshotFile } = await import('../storage/snapshots.js')
          snapshotFile(this.deps.db, {
            sessionID: ctx.sessionID,
            messageID: ctx.messageID,
            path: abs,
          })
          this.recordTouch(ctx.sessionID, abs)
        } catch (e) {
          console.warn(`[tools] snapshot failed for ${abs}: ${String(e)}`)
        }
      }
    }

    try {
      const timeoutMs = metadata?.timeoutMs ?? 30_000
      // Create an AbortController for the timeout — when it fires, we abort
      // the signal so tools (like bash) can kill their underlying processes.
      const timeoutController = new AbortController()
      const callerSignal = fullCtx.signal
      const timeoutSignal = callerSignal
        ? AbortSignal.any([timeoutController.signal, callerSignal])
        : timeoutController.signal
      // Inject the combined signal into the execution context
      fullCtx.signal = timeoutSignal
      const useJournal =
        Boolean(fullCtx.idempotencyKey) ||
        (Boolean(fullCtx.replayMode) && metadata?.isIdempotent === false)
      const execPromise = useJournal
        ? sideEffectJournalFor(fullCtx.db ?? this.deps.db)
            .runIdempotent(
              {
                sessionID: fullCtx.sessionID,
                tool: name,
                args: parsedArgs,
                explicitKey: fullCtx.idempotencyKey,
                passthroughOnly: fullCtx.replayMode === true && !fullCtx.idempotencyKey,
              },
              () => tool.execute(parsedArgs, fullCtx),
            )
            .then((entry) => entry.result)
        : tool.execute(parsedArgs, fullCtx)
      // Observe late rejections after timeout so they cannot trigger unhandledRejection
      void execPromise.catch(() => {})
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timeoutController.abort()
          const err = toolError('TOOL_TIMEOUT', `Tool ${name} timed out after ${timeoutMs}ms`)
          reject(err)
        }, timeoutMs)
        timeoutHandle.unref?.()
      })
      try {
        result = await Promise.race([execPromise, timeoutPromise])
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
      }
      // Track successful reads so later mutations of the same path are permitted
      if (name === 'read') {
        const p =
          (parsedArgs as Record<string, string>)?.path ??
          (parsedArgs as Record<string, string>)?.file
        if (typeof p === 'string' && p)
          this.recordRead(ctx.sessionID, resolve(fullCtx.cwd ?? process.cwd(), p))
      }
      // Result normalization
      if (result !== null && typeof result !== 'object') {
        result = { ok: true, data: result } as JsonValue
      }
      // Surface wrong-file advisories so the agent can reconsider the target
      if (
        targetWarnings.length > 0 &&
        result !== null &&
        typeof result === 'object' &&
        !Array.isArray(result)
      ) {
        result = {
          ...(result as Record<string, JsonValue>),
          editTargetWarnings: targetWarnings as unknown as JsonValue,
        } as JsonValue
      }
      // Edit critic (opt-in): a second model judges whether the change serves
      // the task. Fire-and-forget — never blocks or fails the tool result.
      if (MUTATING.has(name) && targets.length > 0 && this.deps.gateway) {
        const criticTargets = [...new Set(targets)]
        const criticSession = ctx.sessionID
        const criticCwd = fullCtx.cwd ?? process.cwd()
        const gateway = this.deps.gateway
        const criticDb = this.deps.db
        const criticBus = this.deps.bus
        void (async () => {
          const { reviewEdit } = await import('./edit-critic.js')
          for (const t of criticTargets) {
            try {
              const review = await reviewEdit(criticDb, gateway, {
                sessionID: criticSession,
                path: t,
                cwd: criticCwd,
              })
              if (review && review.verdict === 'unrelated') {
                criticBus.publish({
                  type: 'edit.critic',
                  sessionID: criticSession,
                  payload: {
                    path: t,
                    verdict: review.verdict,
                    reason: review.reason ?? null,
                    reverted: review.reverted ?? false,
                  },
                  timestamp: Date.now(),
                })
              }
            } catch {}
          }
        })()
      }
      if (isTaintSourceTool(name)) {
        const detail =
          typeof (parsedArgs as Record<string, JsonValue>).url === 'string'
            ? String((parsedArgs as Record<string, JsonValue>).url)
            : typeof (parsedArgs as Record<string, JsonValue>).query === 'string'
              ? String((parsedArgs as Record<string, JsonValue>).query)
              : 'external untrusted response'
        markSessionTainted(ctx.sessionID, name, detail)
        ;(ctx.bus ?? this.deps.bus)?.publish({
          type: 'guardrail.taint.flagged' as import('../types/index.js').BusEventType,
          sessionID: ctx.sessionID,
          payload: { phase: 'source_ingested', tool: name, detail },
          timestamp: Date.now(),
        })
      }
      // Emit tool.executed on success
      ctx.bus?.publish({
        type: 'tool.executed',
        sessionID: ctx.sessionID,
        payload: { messageID: ctx.messageID, tool: name, success: true },
        timestamp: Date.now(),
      })
    } catch (e) {
      error = String(e) as JsonValue
      // Emit tool.executed on error
      ctx.bus?.publish({
        type: 'tool.executed',
        sessionID: ctx.sessionID,
        payload: {
          messageID: ctx.messageID,
          tool: name,
          success: false,
          error,
          errorCode: (e as { code?: string } | null | undefined)?.code,
        },
        timestamp: Date.now(),
      })
      throw e
    } finally {
      // Guardrails post-execution audit log
      if (this.deps.guardrails) {
        await this.deps.guardrails.logResult({
          sessionID: ctx.sessionID,
          tool: name,
          args: parsedArgs,
          decision: error ? 'deny' : 'allow',
          result: result ?? undefined,
          error: error ?? undefined,
        })
      }
    }
    return scrubToolOutput(result) as JsonValue
  }

  /**
   * Convert registry → Vercel AI SDK v5 `tools` object
   * Each tool becomes: { description, parameters: zodSchema, execute }
   * The gateway passes this directly to streamText({ tools })
   */
  toAISDKTools(): Record<
    string,
    {
      description: string
      parameters: z.ZodTypeAny
      execute?: (args: Record<string, JsonValue>, ctx: ToolContext) => Promise<JsonValue>
    }
  > {
    const out: Record<
      string,
      {
        description: string
        parameters: z.ZodTypeAny
        execute?: (args: Record<string, JsonValue>, ctx: ToolContext) => Promise<JsonValue>
      }
    > = {}
    for (const [name, def] of this.tools) {
      // Only offered via applyToolSearch() when deferral is active.
      if (name === TOOL_SEARCH_NAME || name === WORKFLOW_TOOL_NAME) continue
      out[name] = {
        description: def.description,
        parameters: def.schema,
      }
    }
    return out
  }

  /** run_workflow is never in the default toolset; only agents that list it are offered it. */
  optInToolDefs(allowlist: readonly string[]): ReturnType<ToolRegistry['toAISDKTools']> {
    const def = this.tools.get(WORKFLOW_TOOL_NAME)
    if (!def || !allowlist.includes(WORKFLOW_TOOL_NAME)) return {}
    return { [WORKFLOW_TOOL_NAME]: { description: def.description, parameters: def.schema } }
  }

  // ── Tool search (deferred MCP schemas) ─────────────────────────────
  private readonly loadedDeferred = new Map<string, Set<string>>()

  static isToolSearchEnabled(): boolean {
    return process.env.MIRA_TOOL_SEARCH === '1' || getConfig().features?.toolSearch === true
  }

  /** Allowlisted agents keep today's behaviour unless they explicitly list tool_search. */
  private deferralApplies(agent: string | null | undefined): boolean {
    if (!ToolRegistry.isToolSearchEnabled()) return false
    if (!agent || !isKnownAgent(agent)) return true
    const tpl = getAgentTemplates()[agent]
    if (!tpl?.tools?.length) return true
    return tpl.tools.includes(TOOL_SEARCH_NAME)
  }

  /**
   * Hide not-yet-loaded MCP tool schemas from the model and offer tool_search instead.
   * `visible` is the already lane-filtered toolset; this never adds a tool the agent
   * could not already see (except tool_search itself).
   */
  applyToolSearch<T extends Record<string, unknown>>(
    visible: T,
    sessionID: string,
    agent?: string | null,
  ): Record<string, unknown> {
    if (!this.deferralApplies(agent)) return visible
    const loaded = this.loadedDeferred.get(sessionID)
    const out: Record<string, unknown> = {}
    let hasDeferred = false
    for (const [name, def] of Object.entries(visible)) {
      if (isDeferredName(name) && !loaded?.has(name)) {
        hasDeferred = true
        continue
      }
      out[name] = def
    }
    const search = this.tools.get(TOOL_SEARCH_NAME)
    if (hasDeferred && search) {
      out[TOOL_SEARCH_NAME] = { description: search.description, parameters: search.schema }
    }
    return out
  }

  /** Rank deferred tools the agent may use, mark the matches loaded for this session. */
  searchDeferred(query: string, limit: number, sessionID: string, agent: string | null): JsonValue {
    let allow: Set<string> | null = null
    if (agent && isKnownAgent(agent)) {
      const tpl = getAgentTemplates()[agent]
      if (tpl?.tools?.length) allow = new Set(tpl.tools)
    }
    const candidates = [...this.tools.values()]
      .filter((t) => isDeferredName(t.name) && (!allow || allow.has(t.name)))
      .map((t) => ({ name: t.name, description: t.description }))
    const hits = rankTools(candidates, query, limit)
    if (hits.length > 0) {
      let set = this.loadedDeferred.get(sessionID)
      if (!set) {
        set = new Set()
        this.loadedDeferred.set(sessionID, set)
        if (this.loadedDeferred.size > 500) {
          const oldest = this.loadedDeferred.keys().next().value
          if (oldest !== undefined) this.loadedDeferred.delete(oldest)
        }
      }
      for (const h of hits) set.add(h.name)
    }
    return {
      ok: true,
      matches: hits.map((h) => ({
        name: h.name,
        description: h.description,
        parameters: z.toJSONSchema(this.tools.get(h.name)!.schema) as JsonValue,
      })),
      note:
        hits.length > 0
          ? 'These tools are now callable. Call them by name.'
          : `No matching tools among ${candidates.length} available. Try different keywords.`,
    }
  }

  /** For OpenAI-compatible / JSON Schema consumers (debugging) */
  toJsonSchema(): Array<{ name: string; description: string; parameters: JsonValue }> {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      // Zod v4 exports a top-level z.toJSONSchema(schema): ZodStandardJSONSchemaPayload,
      // which is structurally a JSON-schema object (JsonValue-compatible). Using the
      // real typed API instead of a guarded cast keeps this correct if Zod v4 drifts.
      parameters: z.toJSONSchema(t.schema) as JsonValue,
    }))
  }
}
