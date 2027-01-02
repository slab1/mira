/**
 * Mira API Client — REST + WebSocket to Mira Server (Hono on :4096)
 *
 * Endpoints (from packages/server/src/index.ts):
 *   GET    /health
 *   GET    /session            → Session[]
 *   POST   /session            → Session
 *   GET    /session/:id        → Session
 *   DELETE /session/:id
 *   POST   /session/:id/prompt → SSE stream
 *   GET    /session/:id/message → Message[]
 *   GET    /session/:id/todo   → Todo[]
 *   POST   /session/:id/todo
 *   GET    /session/:id/jobs   → Job[] (task UI + TraceViewer DAG poll)
 *   GET    /job/:id            → Job (TraceViewer DAG poll)
 *   POST   /job/:id/cancel     → Job (TraceViewer per-node / cancel-all)
 *   GET    /session/:id/export?format=json|md → raw envelope / transcript
 *   GET    /session/:id/training-approval → { approved }
 *   POST   /session/:id/training-approval { approved } → { ok, approved }
 *   POST   /session/import     → { id, copiedMessages, copiedParts, copiedTodos }
 *   GET    /tools
 *   POST   /permission/check
 *   GET    /evolution/proposals?state=   → { proposals: PatchProposal[] }
 *   POST   /evolution/proposals/:id/advance  → { proposal }
 *   POST   /evolution/proposals/:id/promote  → { applied, prUrl? }
 *   POST   /evolution/proposals/:id/rollback → { ok: true }
 *   WS     /                   → BusEvent stream
 */

import { safeParseWsServerEvent } from '../realtime/ws-contract'

export type Session = {
  id: string
  title?: string
  model?: string
  provider?: string
  agent?: string
  createdAt: string
  updatedAt: string
  status?: string
  costUsd?: number | null
  tokensIn?: number | null
  tokensOut?: number | null
  cwd?: string | null
  projectId?: string | null
  workspaceId?: string | null
  selectedWorkingDirectory?: string | null
  projectContext?: AgentProjectContext | null
  /**
   * Parent session for subagent spawns (DB column `parent_id`, storage/db.ts).
   * `GET /session` returns the Drizzle property name `parentID`; exported /
   * imported envelopes may serialize the column name `parent_id` instead.
   * Always read via sessionParentId() — never field access directly.
   */
  parentID?: string | null
  parent_id?: string | null
}

/** Parent session id, tolerant of the two wire shapes (`parentID` / `parent_id`). */
export function sessionParentId(s: Session): string | null {
  return s.parentID ?? s.parent_id ?? null
}

export type Message = {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  parts?: Part[]
  createdAt: string
  /** optimistic flag — message is queued, not yet processed by the agent */
  queued?: boolean
  /** Stable render key: survives the optimistic-id → server-id swap so the DOM is not remounted. */
  clientKey?: string
  provenance?: Array<{
    nodeId: string
    label: string
    tier: 'episodic' | 'semantic' | 'procedural'
    kind: 'knowledge' | 'finding'
    source: string
    updatedAt: number
    accessCount: number
    snippet?: string
    tags?: string[]
  }>
}

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type AttachmentPayload = {
  id?: string
  name: string
  mimeType: string
  size: number
  kind: 'image' | 'text' | 'file'
  textContent?: string
  dataUrl?: string
}

export type Part = {
  /** Client/SSE spellings are snake_case; persisted rows from
   *  `GET /session/:id/message` use `tool-call` / `tool-result`. Normalize
   *  with normalizeMessages() in pages/Missions.tsx before rendering. */
  type: 'text' | 'tool_call' | 'tool_result' | 'reasoning' | 'file'
  text?: string
  tool?: string
  input?: JsonValue
  output?: JsonValue
  denied?: boolean
  layer?: 'explicit' | 'pattern' | 'BashArity' | 'lane'
  reason?: string
  matchedPattern?: string
  lane?: string
  // ── Attachment metadata (optimistic client / DB persisted rows) ────
  name?: string
  mimeType?: string
  size?: number
  kind?: 'image' | 'text' | 'file'
  dataUrl?: string
  // ── Wire aliases persisted by the server (parts table) ──────────────
  args?: JsonValue
  result?: JsonValue
  isError?: boolean
  toolCallID?: string
  createdAt?: number
}

export type Todo = {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority?: string
}

export type JsonSchema = {
  type?: string
  description?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  enum?: string[]
  items?: JsonSchema
  default?: JsonValue
  additionalProperties?: boolean | JsonSchema
}

export type ToolInfo = {
  name: string
  description: string
  parameters?: JsonSchema
}

export type Snapshot = {
  id: string
  sessionID: string
  messageID: string | null
  path: string
  existedBefore: boolean
  createdAt: number
}

export type ChangeEntry = {
  id: string
  type: 'create' | 'update' | string
  path: string
  diff: string
  agent: string | null
  tools: string[] | null
  before: string
  after: string | null
  tests: string | null
  verification: string | null
  snapshot: string | null
  rollback: string | null
  approval: string | null
  sessionId?: string | null
  messageId?: string | null
  createdAt: number
}

export type RevertChangeResult = {
  ok: boolean
  id: string
  sessionId: string
  path: string
  existedBefore: boolean
  action: 'restored' | 'deleted'
}

/** GET /session/:id/cost — live gateway spend + persisted totals (routes/session.ts). */
export type SessionCost = {
  sessionID: string
  tokensIn: number
  tokensOut: number
  costUSD: number
  requests: number
  persisted?: {
    tokensIn: number
    tokensOut: number
    costUSD: number
  }
}

export type Finding = {
  id: string
  sessionID: string | null
  source: string
  severity: 'info' | 'minor' | 'major' | 'critical'
  title: string
  evidence: string | null
  status: 'open' | 'resolved'
  createdAt: number
  updatedAt: number
  resolvedAt: number | null
}

export type Job = {
  id: string
  parentSessionID: string
  childSessionID: string | null
  agent: string | null
  prompt: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  result: string | null
  error: string | null
  createdAt: number
  updatedAt: number
}

export type MeProfile = {
  id: string
  owner: string
  name: string
  profile?: {
    bio?: string
    avatar?: string
    theme?: string
    locale?: string
    [key: string]: unknown
  } | null
  role?: 'viewer' | 'operator' | 'admin'
  org?: { id: string; name: string; role: string } | null
  createdAt: number
  updatedAt: number
}

export type BusEventType =
  | 'session.created'
  | 'session.updated'
  | 'session.deleted'
  | 'message.created'
  | 'message.updated'
  | 'part.created'
  | 'part.updated'
  | 'todo.updated'
  | 'job.created'
  | 'job.updated'
  | 'job.cancelled'
  | 'learning.updated'
  | 'permission.ask'
  | 'permission.reply'
  | 'question.ask'
  | 'question.reply'
  | 'server.heartbeat'
  | 'server.sync'
  | 'server.error'
  | 'doom_loop'
  | 'engine.health'
  | 'engine.benchmark'
  | 'engine.upgrade'
  | 'engine.rollback'
  | 'canary.started'
  | 'canary.completed'
  | 'canary.failed'
  | 'canary.updated'
  | 'canary.promoted'
  | 'canary.rollback'

export type BusEvent = {
  type: BusEventType | (string & {})
  payload?: JsonValue
  sessionID?: string
  sequence?: number
  timestamp: number
}

// ── Evolution governance — patch proposals ─────────────────────────
// Mirrors packages/server/src/patching/governance/types.ts exactly.

export type ProposalState =
  | 'PROPOSED'
  | 'BENCHMARK_PENDING'
  | 'BENCHMARK_PASSED'
  | 'BENCHMARK_FAILED'
  | 'SECURITY_PENDING'
  | 'SECURITY_PASSED'
  | 'SECURITY_FAILED'
  | 'CANARY_PENDING'
  | 'CANARY_PASSED'
  | 'CANARY_FAILED'
  | 'PROMOTED'
  | 'ROLLED_BACK'
  | 'REJECTED'

export type BenchmarkResult = {
  passed: boolean
  reason: string
  before?: unknown
  after?: unknown
  delta?: Record<string, number>
}

export type CanaryResult = {
  passed: boolean
  reason: string
  metrics?: Record<string, unknown>
}

export type CanaryConfig = {
  trafficPct: number
  durationMs: number
  slo?: { p50Ms?: number; p95Ms?: number; errorRate?: number }
}

export type PatchProposal = {
  id: string
  patchId: string
  painPointId: string
  kind: string
  targetFile: string | null
  reason: string
  change: string
  severity: string
  score: number
  state: ProposalState
  metadata: {
    verifyResult: unknown
    benchmark?: BenchmarkResult
    security?: unknown
    canary?: CanaryResult
  }
  createdAt: number
  updatedAt: number
  promotedAt?: number
  rolledBackAt?: number
  prUrl?: string
  canaryConfig?: CanaryConfig
}

export type GenerationStatus =
  'candidate' | 'verifying' | 'promoted_pending_approval' | 'promoted' | 'rejected' | 'pruned'

export type GenerationNodeDTO = {
  id: string
  parentId: string | null
  depth: number
  proposalId: string | null
  governanceProposalId?: string | null
  cycleId?: string | null
  appliedToWorkspace?: boolean
  strategyArm: string
  title: string
  targetFile: string | null
  patch: string
  patchHash: string
  summary: string
  status: GenerationStatus
  isActiveBase: boolean
  trainScore: number
  heldOutScore: number
  generalizationGap: number
  rewardHackingScore: number
  hackingFindings: Array<{
    id: string
    category: string
    severity: string
    penalty: number
    detail: string
  }>
  suiteBreakdown: Array<{
    domain: string
    score: number
    passed: boolean
    reason: string
  }>
  contextTokensUsed: number
  approvedBy: string | null
  rejectedReason: string | null
  createdAt: number
  updatedAt: number
  promotedAt: number | null
}

export type BanditArmDTO = {
  armId: string
  label: string
  description: string
  pulls: number
  successes: number
  totalReward: number
  meanReward: number
  lastUcbScore: number
  avgHeldOutDelta: number
  hackingBlockedCount: number
  consecutiveHackingBlocks?: number
  cooldownUntilPull?: number
  updatedAt: number
}

export type BoundedContextStatsDTO = {
  budgetTokens: number
  usedTokens: number
  utilizationPct: number
  retainedCount: number
  compactedCount: number
  truncatedCount: number
  prunedDeadEnds: number
  compactedDigest: string
}

export type LineageResponseDTO = {
  ok: boolean
  activeBase: GenerationNodeDTO
  generations: GenerationNodeDTO[]
  banditArms: BanditArmDTO[]
  contextStats: BoundedContextStatsDTO
  summary: {
    totalGenerations: number
    maxDepth: number
    pendingApprovalCount: number
    promotedCount: number
    rejectedCount: number
    prunedCount?: number
    hackingBlockedCount: number
    activeBaseId: string
    activeBaseDepth: number
    activeBaseHeldOutScore: number
  }
}

// ── Settings types ─────────────────────────────────────────────────
export type ThemeChoice = 'light' | 'dark' | 'system'

export type MiraConfig = {
  model: string
  smallModel?: string
  permission: Record<string, string | Record<string, string>>
  guardrails?: {
    enforce?: boolean
    allowedRoots?: string[]
    blockedPaths?: string[]
    blockedCommands?: string[]
    allowedCommands?: string[]
    maxOutputBytes?: number
    auditLogPath?: string
  }
  mcp: Record<string, MCPServerConfig>
  provider: Record<string, ProviderConfig>
  agents?: Record<
    string,
    { system: string; description?: string; tools?: string[]; permissions?: string }
  >
  loop?: {
    maxSteps?: number
    contextLimit?: number
    compactionThreshold?: number
    smallModel?: string
    permissionTimeoutMs?: number
  }
  features?: Record<string, boolean>
  tools?: Record<string, JsonValue>
  costCap?: { perSession?: number; perTask?: number }
}

export type PendingPermission = {
  sessionID: string
  toolCallID: string
  tool: string
  args?: Record<string, JsonValue>
  nonce: string
  reason?: string
  risk?: 'low' | 'medium' | 'high' | 'critical'
  blastRadius?: string
  canUndo?: boolean
  timeoutMs?: number
  expiresAt?: number
}

export type VoiceStatus = {
  available: boolean
  provider: 'gemini' | 'openai' | null
  model: string | null
  ttsAvailable?: boolean
  ttsProvider?: 'gemini' | 'openai' | null
  ttsModel?: string | null
  voices?: string[]
}

export type VoiceSpeakResponse = {
  ok: boolean
  audioBase64?: string
  mimeType?: string
  provider?: 'gemini' | 'openai'
  model?: string
  voice?: string
  error?: string
  code?: string
}

export type VoiceTranscribeResponse = {
  ok: boolean
  text?: string
  provider?: string
  model?: string
  error?: string
  code?: string
}

export type MCPServerConfig = {
  type: 'local' | 'remote'
  command?: string[]
  url?: string
  enabled: boolean
  env?: Record<string, string>
  headers?: Record<string, string>
}

export type ProviderConfig = {
  npm?: string
  kind?: string
  name: string
  options: { baseURL: string; apiKey: string }
  models: Record<string, { name: string; limit: { context: number; output: number } }>
}

export type ConfigSchema = {
  properties?: Record<
    string,
    { type: string; description?: string; default?: JsonValue; enum?: string[] }
  >
  required?: string[]
}

/** A provider model — server sends {id,name} objects, older shapes may be plain ids. */
export type ProviderModel = { id: string; name?: string }

export type ProviderEntry = {
  id: string
  name: string
  hasKey?: boolean
  isLocal?: boolean
  maskedKey?: string
  baseURL?: string
  status?: 'ok' | 'error' | 'unknown' | 'configured' | 'missing-key' | 'local'
  models?: Array<string | ProviderModel>
}

/** Extract the model id from either model shape (string id or {id,name} object). */
export function providerModelId(m: string | ProviderModel): string {
  return typeof m === 'string' ? m : (m?.id ?? '')
}

export type MCPServerEntry = {
  name: string
  type: string
  status: 'connected' | 'error' | 'disabled' | 'unknown'
  toolCount: number
  tools: Array<{ name: string; description: string }>
  error?: string
  config?: MCPServerConfig
}

/** Curated MCP Marketplace entry (GET /mcp/marketplace) with mcp.json snippet. */
export type MarketplaceServer = {
  name: string
  description: string
  type: 'local' | 'remote'
  command?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  category: string
  stars?: number
  config: MCPServerConfig
  install_snippet: { mcp: Record<string, MCPServerConfig> }
}

export type AgentEntry = {
  name: string
  description: string
  tools: string[]
  permissions: string
  custom: boolean
}

export type CommandEntry = {
  name: string
  description: string
  content?: string
  source: 'command' | 'skill' | 'built-in'
}

export type SkillEntry = {
  name: string
  description: string
}

export type SkillTrustTier =
  'packaged-core' | 'project-verified' | 'community-installed' | 'unverified'

export type SkillDiagnosticsEntry = {
  name: string
  description: string
  version: string
  trustTier: SkillTrustTier
  origin: 'builtin' | 'workspace' | 'community'
  sourceKind: 'packaged' | 'seeded-fallback' | 'local-project' | 'community-installed'
  contentHash: string
  triggers: string[]
  dependsOn: string[]
  conflictsWith: string[]
  scanPassed: boolean
  findingsCount: number
}

export type SkillDiagnosticWarning = {
  skillName: string
  code: string
  asi?: string
  severity: 'critical' | 'high' | 'medium' | 'low'
  message: string
}

export type QuarantinedSkillSummary = {
  name: string
  reasons: string[]
  findings: Array<{
    ruleId: string
    asi: string
    severity: 'critical' | 'high' | 'medium' | 'low'
    message: string
  }>
}

export type SkillsDiagnosticsResponse = {
  skills: SkillDiagnosticsEntry[]
  quarantined: QuarantinedSkillSummary[]
  warnings: SkillDiagnosticWarning[]
  loadedAt: number
}

/** Community registry entry (P3.4) — skills, agents and knowledge modules. */
export type CommunityEntry = {
  kind: 'skill' | 'agent' | 'knowledge' | 'vertical'
  name: string
  description: string
  category: string
  stars?: number
  version?: string
  author?: string
}

export type AgentProjectContext = {
  projectId: string
  projectName: string
  repositoryRoot: string
  selectedWorkingDirectory: string
  selectedSubpath?: string
  workspaceId: string
  isolatedWorkingDirectory: string
  branch: string
  baseCommit: string
  rolePolicy: 'readonly' | 'writable' | 'review-snapshot'
  autonomyLevel: string
}

export type DiscoveredProject = {
  projectId?: string
  name: string
  repositoryRoot: string
  canonicalPath: string
  gitRemote: string | null
  branch: string
  isGitRepo: boolean
  manifestKind?: string
  isMiraCore: boolean
  registered: boolean
  source: 'user' | 'env' | 'system' | 'discovered'
}

export type WorkspaceEntry = {
  id: string
  path: string
  name: string
  addedAt: number
  projectId?: string
  branch?: string
  isGitRepo?: boolean
  isMiraCore?: boolean
  manifestKind?: string
  source?: 'user' | 'env' | 'system'
}

/** One guardrail/audit decision row (GET /admin/audit). args/result are pre-parsed JSON when possible. */
export type AuditEntry = {
  id: string
  sessionID: string | null
  tool: string
  decision: 'allow' | 'deny' | 'warn' | string
  reason: string | null
  args: JsonValue | null
  result: JsonValue | null
  createdAt: number
}

/** Compliance violation report (P3.5) — deny/warn rows grouped by category. */
export type ViolationReport = {
  since: number
  until: number
  totalRows: number
  totalEvents: number
  byCategory: Array<{ category: string; rows: number; events: number; tools: string[] }>
  byTool: Array<{ tool: string; rows: number }>
  unscopedRows: number
}

/** Filters shared by GET /admin/audit and GET /admin/audit/export. */
export type AuditTrailParams = {
  tool?: string
  decision?: 'allow' | 'deny' | 'warn'
  sessionID?: string
  limit?: number
}

function auditTrailQuery(params: AuditTrailParams): string {
  const q = new URLSearchParams()
  if (params.tool) q.set('tool', params.tool)
  if (params.decision) q.set('decision', params.decision)
  if (params.sessionID) q.set('sessionID', params.sessionID)
  if (params.limit) q.set('limit', String(params.limit))
  return q.toString()
}

export type PermissionMatrix = Record<string, string | Record<string, string>>

export type GraphNode = {
  id: string
  label: string
  tier: string
  source: string
  tags: string[]
  entities: string[]
  createdAt: number
  updatedAt: number
  lastAccessedAt: number
  accessCount: number
  kind: 'knowledge' | 'finding'
  severity?: string
  status?: string
}

export type GraphEdge = {
  from: string
  to: string
  kind: 'related' | 'entity' | 'finding'
  label?: string
}

export type KnowledgeGraph = {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

const API_URL_KEY = 'mira_api_url'
const API_URL_WARN_ONCE = { runtime: false, query: false }

function pageOrigin(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return ''
    const loc = window.location
    if (loc.origin && loc.origin !== 'null') return loc.origin
    if (loc.protocol && loc.host) return `${loc.protocol}//${loc.host}`
  } catch {}
  return ''
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0'
}

/**
 * Normalize and validate an API base URL.
 * Allowed: empty (same-origin default), a same-origin absolute path ("/api"),
 * or an absolute http(s) URL without embedded credentials/query/hash.
 * `queryParam` additionally restricts shareable `?api=` links to https or
 * loopback http (no plain-http remote targets). Returns null when invalid.
 */
export function normalizeApiUrl(raw: string, opts: { queryParam?: boolean } = {}): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('//')) return null
  if (trimmed.startsWith('/')) {
    if (/[?#\s\\]/.test(trimmed)) return null
    const path = trimmed.replace(/\/+$/, '')
    return path || ''
  }
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password || u.search || u.hash) return null
    if (opts.queryParam) {
      if (u.protocol !== 'https:' && !isLoopbackHost(u.hostname)) return null
    }
    const path = u.pathname.replace(/\/+$/, '')
    return `${u.origin}${path}`
  } catch {
    return null
  }
}

export function isValidApiUrl(raw: string): boolean {
  return normalizeApiUrl(raw) !== null
}

function isLoopbackApiUrl(raw: string): boolean {
  try {
    const u = new URL(raw, pageOrigin() || undefined)
    return isLoopbackHost(u.hostname)
  } catch {
    return false
  }
}

function getEnvBase(): string {
  try {
    const env = (import.meta as { env?: Record<string, string> }).env
    const raw = env?.VITE_API_URL ?? ''
    if (!raw.trim()) return ''
    return normalizeApiUrl(raw) ?? ''
  } catch {
    return ''
  }
}

type ApiUrlSource = 'stored' | 'query' | 'window' | 'none'
type ResolvedApiUrl = { url: string; source: ApiUrlSource }

function resolveRuntimeApiUrl(): ResolvedApiUrl {
  const warn = (message: string, value: unknown) => {
    if (API_URL_WARN_ONCE.runtime) return
    API_URL_WARN_ONCE.runtime = true
    console.warn(message, value)
  }
  try {
    if (typeof window === 'undefined') return { url: '', source: 'none' }

    // 1. Explicit user override persisted by setApiUrl() (AuthGate submit).
    let stored: string | null = null
    try {
      stored = window.localStorage.getItem(API_URL_KEY)
    } catch {}
    if (stored && stored.trim()) {
      const normalized = normalizeApiUrl(stored)
      if (normalized === null) {
        try {
          window.localStorage.removeItem(API_URL_KEY)
        } catch {}
        warn('[mira] stored API URL rejected: invalid URL', stored)
      } else if (!normalized) {
        try {
          window.localStorage.removeItem(API_URL_KEY)
        } catch {}
      } else if (
        window.location?.hostname &&
        window.location.hostname !== 'localhost' &&
        window.location.hostname !== '127.0.0.1' &&
        isLoopbackApiUrl(normalized)
      ) {
        // Safety: a remote page cannot reach a stored loopback address.
        try {
          window.localStorage.removeItem(API_URL_KEY)
        } catch {}
      } else {
        return { url: normalized, source: 'stored' }
      }
    }

    // 2. Shareable `?api=` link. Validated and normalized, but treated as an
    //    unconfirmed prefill: see hasUnconfirmedApiUrl() / token origin binding.
    try {
      const q = new URLSearchParams(window.location?.search ?? '').get('api')
      if (q && q.trim()) {
        const normalized = normalizeApiUrl(q, { queryParam: true })
        if (normalized !== null) return { url: normalized, source: 'query' }
        if (!API_URL_WARN_ONCE.query) {
          API_URL_WARN_ONCE.query = true
          console.warn('[mira] ?api= rejected: only https or loopback http URLs allowed', q)
        }
      }
    } catch {}

    // 3. Window-injected runtime config (runtime-config.json / watchdog).
    const w = window as { __MIRA_API_URL?: string }
    if (w.__MIRA_API_URL && w.__MIRA_API_URL.trim()) {
      const normalized = normalizeApiUrl(w.__MIRA_API_URL)
      if (normalized !== null) return { url: normalized, source: 'window' }
      warn('[mira] __MIRA_API_URL rejected: invalid URL', w.__MIRA_API_URL)
    }
  } catch (e) {
    warn('[mira] API URL resolution unavailable, using baked default', e)
  }
  return { url: '', source: 'none' }
}

export function getApiUrl(): string {
  return resolveRuntimeApiUrl().url || getEnvBase()
}

/**
 * True when a cross-origin `?api=` link is active but has not been confirmed
 * by the user through AuthGate. The app must not auto-authenticate or reuse a
 * stored token for that origin until the user explicitly connects.
 */
export function hasUnconfirmedApiUrl(): boolean {
  const runtime = resolveRuntimeApiUrl()
  if (runtime.source !== 'query' || !runtime.url) return false
  try {
    const origin = pageOrigin()
    if (!origin) return true
    return new URL(runtime.url, origin).origin !== origin
  } catch {
    return true
  }
}

/** Resolve the origin (scheme://host[:port]) an API base targets. */
export function resolveApiOrigin(apiUrl?: string): string {
  const origin = pageOrigin()
  const raw = apiUrl !== undefined ? normalizeApiUrl(apiUrl) : baseUrl()
  if (raw === null) return ''
  if (!raw) return origin
  try {
    return new URL(raw, origin || undefined).origin
  } catch {
    return apiUrl !== undefined ? '' : origin
  }
}

export function isSameOriginApiUrl(apiUrl: string): boolean {
  if (normalizeApiUrl(apiUrl) === null) return false
  return resolveApiOrigin(apiUrl) === pageOrigin()
}

export function resolveServerHost(fallback = 'unknown'): string {
  try {
    const u = getApiUrl()
    const winHost = typeof window !== 'undefined' ? window.location.host : ''
    if (u) {
      const origin = typeof window !== 'undefined' ? window.location.origin : undefined
      return new URL(u, origin).host || winHost || 'localhost'
    }
    return winHost || 'localhost'
  } catch {
    return (typeof window !== 'undefined' && window.location.host) || fallback
  }
}

export function setApiUrl(url: string): void {
  const normalized = normalizeApiUrl(url)
  try {
    if (normalized) window.localStorage.setItem(API_URL_KEY, normalized)
    else window.localStorage.removeItem(API_URL_KEY)
    try {
      window.dispatchEvent(
        new CustomEvent('mira:api-url-change', { detail: { url: normalized ?? '' } }),
      )
    } catch {}
  } catch {}
}

export function clearApiUrl(): void {
  try {
    window.localStorage.removeItem(API_URL_KEY)
  } catch {}
  try {
    window.dispatchEvent(new CustomEvent('mira:api-url-change', { detail: { url: '' } }))
  } catch {}
}

/**
 * Shared default when no explicit URL is configured.
 * Prefers the browser origin (tunnel / same-origin) → falls back to localhost.
 */
export function defaultApiUrl(): string {
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
    return window.location.origin
  }
  return 'http://127.0.0.1:4096'
}

function baseUrl(): string {
  const runtime = resolveRuntimeApiUrl().url
  if (runtime) return runtime
  const raw = getEnvBase()
  if (raw) return raw
  // In any standard browser environment without an explicit API URL override, use relative URLs ("")
  // so requests stay on the same origin/protocol and flow cleanly through Vite/Nginx proxies.
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) return ''
  return defaultApiUrl()
}

function baseUrlCandidates(): string[] {
  const b = baseUrl()
  if (!b) return [b]
  if (resolveRuntimeApiUrl().url || getEnvBase()) return [b]
  // Sweep the local port-rotation range for any loopback base (base first,
  // then 4096..4110 minus the base port). Non-loopback bases are returned as-is.
  let u: URL
  try {
    u = new URL(b)
  } catch {
    return [b]
  }
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return [b]
  const basePort = Number(u.port)
  const cands = [b]
  for (let p = 4096; p <= 4110; p++) {
    if (p === basePort) continue
    const cand = `${u.protocol}//${u.hostname}:${p}`
    if (!cands.includes(cand)) cands.push(cand)
  }
  return cands
}

// ── Auth (bearer token; servers with MIRA_TOKEN/MIRA_API_KEYS require it) ──
// Token sources (in priority order):
//  1. sessionStorage `mira_token` — written by setToken()/AuthGate, survives reload,
//     dispatched as `mira:token-change` (same-tab). sessionStorage is tab-scoped;
//     tokens are never persisted to localStorage.
//  2. VITE_API_URL is a build-time base URL, never a token. Tokens must never be
//     baked into the client bundle (previously ~/.mira/mira.env was inlined).
// Server side: ~/.mira/mira.env  →  MIRA_TOKEN=…  (auto-created 64-hex on first boot in dev;
//  existing file adopted, never overwritten; production without auth refuses to start).
//  Opt out: MIRA_NO_AUTOPROVISION=1. req() clears on 401 via clearTokenOn401.
const TOKEN_KEY = 'mira_token'
// Origin (scheme://host[:port]) the token was entered/validated against. A token
// is never attached to requests or WebSocket auth for a different API origin, so
// `?api=https://attacker.example` links cannot exfiltrate it.
const TOKEN_ORIGIN_KEY = 'mira_token_origin'
// Set when the user submits an empty token OR a 401 clears the credential, so
// `/auth/token` auto-discovery is not retried until an explicit token is entered.
const TOKEN_CLEARED_KEY = 'mira_token_cleared'
let memoryToken = ''
let memoryTokenOrigin = ''
let memoryTokenCleared = false

function secureSessionRead(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function secureSessionWrite(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, value)
  } catch {}
}

function purgeLegacyPersistentAuth(): void {
  try {
    // Legacy versions persisted the bearer token + markers in localStorage.
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(TOKEN_CLEARED_KEY)
    localStorage.removeItem(TOKEN_ORIGIN_KEY)
  } catch {}
}

function tokenWasCleared(): boolean {
  if (memoryTokenCleared) return true
  return secureSessionRead(TOKEN_CLEARED_KEY) === '1'
}

export class ApiError extends Error {
  status: number
  body: string
  code?: string
  constructor(status: number, message: string, body = '', code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
    if (code) this.code = code
  }
}

function summarizeHtmlErrorText(text: string, status: number, statusText: string): string {
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(text)
  const headingMatch = /<h1[^>]*>([^<]+)<\/h1>/i.exec(text)
  const rawHeading = (titleMatch?.[1] ?? headingMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()
  if (rawHeading) {
    return rawHeading.startsWith(String(status)) ? rawHeading : `${status} ${rawHeading}`
  }
  const stripped = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped) {
    const snippet = stripped.slice(0, 140)
    return snippet.startsWith(String(status)) ? snippet : `${status} ${snippet}`
  }
  return `${status}${statusText ? ` ${statusText}` : ''}`.trim()
}

export function parseHttpErrorBody(
  status: number,
  statusText: string,
  text: string,
  contentType = '',
  prefix = '',
): { message: string; code?: string } {
  let code: string | undefined
  const trimmed = text.trim()
  try {
    const j = JSON.parse(trimmed) as { error?: string; message?: string; code?: string }
    if (typeof j.code === 'string' && j.code) code = j.code
    if (typeof j.error === 'string' && j.error) {
      return { message: `${status} ${j.error}`, code }
    }
    if (typeof j.message === 'string' && j.message) {
      return { message: `${status} ${j.message}`, code }
    }
  } catch {}

  const isHtml =
    contentType.toLowerCase().includes('text/html') ||
    /^(?:<!doctype|<html\b|<head\b|<body\b)/i.test(trimmed)
  if (isHtml) {
    const summary = summarizeHtmlErrorText(trimmed, status, statusText)
    return { message: prefix ? `${prefix}: ${summary}` : summary, code }
  }

  const base = prefix
    ? `${prefix} ${status}${trimmed ? `: ${trimmed}` : ''}`
    : `${status}${statusText ? ` ${statusText}` : ''}${trimmed ? `: ${trimmed}` : ''}`
  return { message: base.trim(), code }
}

export async function ensureToken(opts: { forceDiscovery?: boolean } = {}): Promise<string> {
  const t = getToken()
  if (t && t !== 'dev-local-token-not-secret') return t
  // After an explicit clear/401, do not auto-discover/resurrect a token until
  // the user enters one (or explicitly submits the AuthGate form).
  if (tokenWasCleared() && !opts.forceDiscovery) return ''
  // Auto-discovery only applies to a same-origin (page origin) API base. Never
  // fetch a page-origin token and forward it to a cross-origin API URL.
  const page = pageOrigin()
  if (!page || resolveApiOrigin() !== page) return ''
  try {
    const res = await fetch('/auth/token')
      .then((r) => r.json())
      .catch(() => null)
    if (res?.token && res.token !== 'dev-local-token-not-secret') {
      setToken(res.token)
      return res.token
    }
  } catch {}
  try {
    const res = await fetch('/__mira/token')
      .then((r) => r.json())
      .catch(() => null)
    if (res?.token && res.token !== 'dev-local-token-not-secret') {
      setToken(res.token)
      return res.token
    }
  } catch {}
  return ''
}

export function getToken(): string {
  purgeLegacyPersistentAuth()
  let stored = secureSessionRead(TOKEN_KEY)
  if (!stored && memoryToken) stored = memoryToken
  if (!stored || stored === 'dev-local-token-not-secret') return ''
  const currentOrigin = resolveApiOrigin()
  const boundOrigin = secureSessionRead(TOKEN_ORIGIN_KEY) || memoryTokenOrigin
  if (boundOrigin) {
    return boundOrigin === currentOrigin ? stored : ''
  }
  // Legacy tab session created before origin binding existed: bind it lazily,
  // but never adopt it while a cross-origin `?api=` override is awaiting
  // explicit user confirmation.
  if (hasUnconfirmedApiUrl()) return ''
  if (currentOrigin) {
    memoryTokenOrigin = currentOrigin
    secureSessionWrite(TOKEN_ORIGIN_KEY, currentOrigin)
  }
  return stored
}

export function setToken(token: string): void {
  const prev = getToken()
  const hadCleared = tokenWasCleared()
  purgeLegacyPersistentAuth()
  memoryToken = token || ''
  memoryTokenOrigin = token ? resolveApiOrigin() : ''
  memoryTokenCleared = !token
  if (token) {
    secureSessionWrite(TOKEN_KEY, token)
    secureSessionWrite(TOKEN_ORIGIN_KEY, memoryTokenOrigin)
    secureSessionWrite(TOKEN_CLEARED_KEY, null)
  } else {
    secureSessionWrite(TOKEN_KEY, null)
    secureSessionWrite(TOKEN_ORIGIN_KEY, null)
    secureSessionWrite(TOKEN_CLEARED_KEY, '1')
  }
  const changed = token !== prev || (Boolean(token) && hadCleared) || (!token && !hadCleared)
  if (changed) {
    // notify same-tab listeners (sessionStorage is tab-scoped; no cross-tab sync)
    try {
      window.dispatchEvent(new CustomEvent('mira:token-change', { detail: { token } }))
    } catch {}
  }
}

export function clearTokenOn401(): void {
  memoryToken = ''
  memoryTokenOrigin = ''
  memoryTokenCleared = true
  purgeLegacyPersistentAuth()
  secureSessionWrite(TOKEN_KEY, null)
  secureSessionWrite(TOKEN_ORIGIN_KEY, null)
  secureSessionWrite(TOKEN_CLEARED_KEY, '1')
  try {
    window.dispatchEvent(new CustomEvent('mira:auth-invalid'))
  } catch {}
}

export async function validateToken(): Promise<boolean> {
  // Liveness first: /healthz needs no auth. If the server is down, the URL is
  // wrong, the tunnel expired, or the browser blocks the call (CORS), fail
  // LOUD — returning false here is what mislabels every outage as
  // "Invalid token". (Message keeps the 'Failed to fetch' marker so the
  // AuthGate's unreachable branch renders "Cannot reach server…".)
  await ensureToken().catch(() => '')
  try {
    await req('/healthz')
  } catch (e) {
    if (e instanceof ApiError) {
      // Server answered (even with an error status) → reachable; fall through
    } else {
      throw new Error(
        `Failed to fetch: server unreachable — check API URL / tunnel (${(e as Error)?.message ?? e})`,
      )
    }
  }
  try {
    await req<MiraConfig>('/config')
    return true
  } catch (e) {
    // 401 = wrong/expired token — the ONLY case that means "Invalid token"
    if (e instanceof ApiError && e.status === 401) return false
    // 403 = server reachable + token accepted, but this browser origin (or cwd)
    // is refused — most commonly CORS_ORIGINS missing the LAN/tunnel origin on
    // HOST=0.0.0.0 binds. Never call this "Invalid token".
    if (e instanceof ApiError && e.status === 403)
      throw new Error(
        `Server refused this origin (403 ${e.body || 'forbidden'}) — add this page's origin to CORS_ORIGINS on the server and restart`,
      )
    throw e
  }
}

function authHeaders(extra?: HeadersInit): HeadersInit {
  const t = getToken()
  return { ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(extra || {}) }
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504])
const IDEMPOTENT_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function isTransientGatewayStatus(status: number): boolean {
  return TRANSIENT_GATEWAY_STATUSES.has(status)
}

function parseRetryAfterMs(header: string | null, fallbackMs: number, maxMs = 3000): number {
  if (header) {
    const sec = Number(header.trim())
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(Math.round(sec * 1000), maxMs)
    }
  }
  return Math.min(fallbackMs, maxMs)
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const bases = baseUrlCandidates()
  const method = (init?.method || 'GET').toUpperCase()
  const hasIdempotencyKey = Boolean(new Headers(init?.headers).get('idempotency-key')?.trim())
  const canRetryRequest = IDEMPOTENT_HTTP_METHODS.has(method) || hasIdempotencyKey
  let lastErr: Error | null = null
  for (const base of bases) {
    const timeoutMs = 300_000
    const maxRetries = 3
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let signal: AbortSignal = controller.signal
      if (init?.signal) {
        const caller = init.signal as AbortSignal
        if (caller.aborted) {
          clearTimeout(timer)
          controller.abort((caller as AbortSignal & { reason?: string }).reason)
        } else {
          try {
            const anyFn = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any
            if (typeof anyFn === 'function') signal = anyFn([controller.signal, caller])
            else {
              caller.addEventListener(
                'abort',
                () => controller.abort((caller as AbortSignal & { reason?: string }).reason),
                { once: true },
              )
            }
          } catch {
            caller.addEventListener(
              'abort',
              () => controller.abort((caller as AbortSignal & { reason?: string }).reason),
              { once: true },
            )
          }
        }
      }
      try {
        const res = await fetch(`${base}${path}`, {
          ...init,
          mode: 'cors',
          signal,
          headers: { 'Content-Type': 'application/json', ...authHeaders(init?.headers) },
        })
        clearTimeout(timer)
        if (res.status === 401) {
          clearTokenOn401()
          throw new ApiError(401, 'unauthorized')
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '')
          const parsed = parseHttpErrorBody(
            res.status,
            res.statusText,
            text,
            res.headers.get('content-type') || '',
          )
          const apiErr = new ApiError(res.status, parsed.message, text, parsed.code)
          if (
            canRetryRequest &&
            isTransientGatewayStatus(res.status) &&
            attempt < maxRetries
          ) {
            lastErr = apiErr
            const delayMs = parseRetryAfterMs(
              res.headers.get('retry-after'),
              400 * 2 ** attempt,
            )
            await sleepWithAbort(delayMs, init?.signal)
            continue
          }
          throw apiErr
        }
        const ct = res.headers.get('content-type') || ''
        if (ct.includes('application/json')) return (await res.json()) as T
        if (ct.includes('text/html')) {
          throw new ApiError(
            res.status,
            `Unexpected HTML response for ${path} (check API proxy or server route)`,
          )
        }
        return (await res.json().catch(() => ({}) as T)) as T
      } catch (e) {
        clearTimeout(timer)
        if (e instanceof ApiError) throw e
        const err = e as Error
        const callerAborted = init?.signal ? (init.signal as AbortSignal).aborted : false
        if (callerAborted && err.name === 'AbortError') throw e
        const isAbort = err.name === 'AbortError'
        const shouldRetry =
          canRetryRequest && attempt < maxRetries && !isAbort && err instanceof TypeError
        if (shouldRetry) {
          lastErr = err
          await sleepWithAbort(Math.min(400 * 2 ** attempt, 3000), init?.signal)
          continue
        }
        if (isAbort) throw new Error(`request timeout after ${timeoutMs}ms: ${path}`)
        // Network TypeError — try next port candidate only when safe to replay
        if (canRetryRequest && err instanceof TypeError && bases.indexOf(base) < bases.length - 1) {
          lastErr = err
          break
        }
        throw e
      }
    }
  }
  throw lastErr ?? new Error('request failed')
}

// ── Tool cache (TTL 30s) ───────────────────────────────────────────
const TOOL_CACHE_TTL = 30_000
let toolCache: { data: ToolInfo[]; ts: number } | null = null

async function listToolsRaw(): Promise<ToolInfo[]> {
  return req<ToolInfo[] | { tools: ToolInfo[] }>('/tools').then((r) =>
    Array.isArray(r) ? r : ((r as any)?.tools ?? []),
  )
}

async function listToolsCached(): Promise<ToolInfo[]> {
  if (toolCache && Date.now() - toolCache.ts < TOOL_CACHE_TTL) return toolCache.data
  const data = await listToolsRaw()
  toolCache = { data, ts: Date.now() }
  return data
}

function invalidateToolCache(): void {
  toolCache = null
}

// ── Online Deep Research DTOs ──────────────────────────────────────
export type ResearchMode = 'quick-grounded' | 'deep-investigation'
export type ResearchStatus =
  'planning' | 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'cancelled'

export type ResearchPlanTrack = {
  id: string
  title: string
  query: string
  focus: string
}

export type ResearchStep = {
  id: string
  kind: 'thought' | 'search_query' | 'url_read' | 'synthesis' | 'error'
  title: string
  detail?: string
  url?: string
  at: number
}

export type ResearchCitation = {
  index: number
  title: string
  url: string
  domain: string
  snippet?: string
}

export type ResearchRunDTO = {
  id: string
  sessionID: string | null
  branchSessionID: string | null
  query: string
  mode: ResearchMode
  status: ResearchStatus
  provider: string
  plan: ResearchPlanTrack[]
  steps: ResearchStep[]
  citations: ResearchCitation[]
  reportMarkdown: string
  error: string | null
  promotedMemoryId: string | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export type ResearchStreamEvent = {
  type: 'snapshot' | 'step' | 'citation' | 'status' | 'report' | 'done' | 'error'
  run: ResearchRunDTO
  payload?: unknown
}

// ── Mira Branches DTOs ─────────────────────────────────────────────
export type BranchNodeDTO = {
  id: string
  parentID: string | null
  title: string
  model: string
  branchKind: string
  forkedFromMessageId: string | null
  hypothesisLabel: string | null
  mergedIntoSessionId: string | null
  mergedAt: number | null
  messageCount: number
  verificationState: string | null
  researchRun: {
    id: string
    mode: ResearchMode
    status: ResearchStatus
    citationCount: number
    stepCount: number
  } | null
  createdAt: number
  updatedAt: number
}

export type BranchTreeResponse = {
  ok: boolean
  rootId: string
  activeId: string
  nodes: BranchNodeDTO[]
}

export type BranchCompareSide = {
  id: string
  title: string
  branchKind: string
  hypothesisLabel: string | null
  mergedAt: number | null
  messageCount: number
  verificationState: string
  costUsd: number
  tokensIn: number
  tokensOut: number
  conclusionPreview: string
  citationCount: number
}

export type BranchCompareResponse = {
  ok: boolean
  divergence: {
    sharedParentID: string | null
    leftForkedFromMessageId: string | null
    rightForkedFromMessageId: string | null
  }
  left: BranchCompareSide
  right: BranchCompareSide
  citations: {
    shared: ResearchCitation[]
    leftOnly: ResearchCitation[]
    rightOnly: ResearchCitation[]
  }
  files: {
    shared: string[]
    leftOnly: string[]
    rightOnly: string[]
  }
}

// ── Session Checkpoints DTOs ───────────────────────────────────────
export type CheckpointKind = 'manual' | 'auto' | 'pre-restore'

export type CheckpointFileSummary = {
  path: string
  existed: boolean
  sha256: string | null
  bytes: number
}

export type CheckpointDTO = {
  id: string
  sessionID: string
  messageID: string | null
  label: string
  note: string | null
  kind: CheckpointKind
  messageCount: number
  fileCount: number
  todoCount: number
  gitHead: string | null
  files: CheckpointFileSummary[]
  createdAt: number
}

export type CheckpointDiffItem = {
  path: string
  status: 'unchanged' | 'modified' | 'deleted' | 'created_since'
  existedAtCheckpoint: boolean
  existsNow: boolean
  checkpointContent: string | null
  currentContent: string | null
}

export type CheckpointDetailDTO = Omit<CheckpointDTO, 'files'> & {
  files: Array<CheckpointFileSummary & { content: string | null }>
  todos: Todo[]
}

export type RestoreCheckpointResponse = {
  ok: boolean
  checkpoint: CheckpointDTO
  safetyCheckpoint: CheckpointDTO | null
  restoredFiles: string[]
  removedFiles: string[]
  messagesDeleted: number
  todosRestored: number
}

// ── Review Completeness Manifest DTOs ──────────────────────────────
export type ReviewSectionId =
  | 'changed_files'
  | 'callers_dependents'
  | 'tool_event_registrations'
  | 'adapters_hooks'
  | 'configuration_schema_migrations'
  | 'expected_tests'
  | 'analysis_limitations'

export type ReviewDisposition = 'pending' | 'inspected' | 'tested' | 'not_applicable' | 'unresolved'

export type ReviewCoverageManifest = {
  version: 1
  id: string
  sessionID: string
  baseRef: string
  baseSha: string
  headRef: string
  headSha: string
  candidateHash?: string
  generatedAt: number
  updatedAt: number
  state: 'in_progress' | 'complete' | 'blocked'
  diff: {
    changedFiles: Array<{ path: string; status: string }>
    truncated: boolean
  }
  graph: {
    complete: boolean
    indexedFiles: number
    discoveredSourceFiles: number
    truncated: boolean
    caveats: string[]
  }
  sections: Array<{
    id: ReviewSectionId
    candidatePaths: string[]
    disposition: ReviewDisposition
    evidenceRefs: string[]
    reason?: string
    testCommand?: string
  }>
  items: Array<{
    id: string
    kind: 'changed_file' | 'dependent'
    path: string
    sourcePath?: string
    provenance?: string
    detail?: string
    disposition: ReviewDisposition
    evidenceRefs: string[]
    reason?: string
    testCommand?: string
  }>
  findings: Array<{
    id: string
    title: string
    severity: string
    disposition: string
    rationale?: string
  }>
  blockers: string[]
}

export type StreamStatusSnapshot = {
  streamId: string
  sessionID?: string
  sessionId?: string
  messageId: string
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  currentSequence: number
  earliestRetainedSeq?: number
  earliestRetainedSequence?: number
  hasMemoryReplay?: boolean
  inMemoryReplayAvailable?: boolean
  updatedAt: number
  closedAt?: number
  idempotencyKey?: string
}

export type PendingQuestionSnapshot = {
  questionID: string
  sessionID: string
  questions: Array<{
    question: string
    header: string
    options: Array<{ label: string; description: string }>
    multiple?: boolean
  }>
  createdAt: number
}

export type StreamStatusResponse = {
  activeStream: StreamStatusSnapshot | null
  pendingQuestions: PendingQuestionSnapshot[]
}

export type StreamProgress = {
  lastEventId?: string
  streamId?: string
  sawTerminal: boolean
  lastAppliedSeqByStream?: Map<string, number>
}

export const TERMINAL_STREAM_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted'])

export function createIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {}
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function parseSseEventId(eventId: string): { streamId?: string; sequence?: number } {
  if (!eventId) return {}
  const idx = eventId.lastIndexOf(':')
  if (idx > 0) {
    const streamId = eventId.slice(0, idx)
    const seq = Number(eventId.slice(idx + 1))
    return Number.isInteger(seq) && seq >= 0 ? { streamId, sequence: seq } : { streamId }
  }
  const seq = Number(eventId)
  return Number.isInteger(seq) && seq >= 0 ? { sequence: seq } : {}
}

export async function consumeWebSseResponse(
  res: Response,
  opts: {
    onChunk: (chunk: string) => void
    onEvent?: (event: { type: string; payload: JsonValue }) => void
    onStreamId?: (streamId: string) => void
    onEventId?: (eventId: string, streamId?: string) => void
  },
  progress: StreamProgress,
): Promise<void> {
  if (!res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const seqByStream = (progress.lastAppliedSeqByStream ??= new Map<string, number>())

  const processFrame = (f: string) => {
    const allLines = f.split(/\r?\n/)
    let eventId = ''
    let eventType = ''
    const dataLines: string[] = []
    for (const l of allLines) {
      if (l.startsWith(':')) continue
      if (l.startsWith('id:')) eventId = l.slice(3).trim()
      else if (l.startsWith('event:')) eventType = l.slice(6).trim()
      else if (l.startsWith('data:')) {
        const d = l.slice(5)
        dataLines.push(d.startsWith(' ') ? d.slice(1) : d)
      }
    }
    if (dataLines.length === 0 && !eventType) {
      if (eventId) progress.lastEventId = eventId
      return
    }
    const data = dataLines.join('\n')
    if (data === '[DONE]') {
      if (eventId) progress.lastEventId = eventId
      progress.sawTerminal = true
      return
    }
    if (!data) return

    let parsed: JsonValue | undefined
    let parsedOk = false
    try {
      parsed = JSON.parse(data) as JsonValue
      parsedOk = true
    } catch {}

    const payloadObj =
      parsedOk && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, JsonValue>)
        : null
    const parsedId = parseSseEventId(eventId)
    const frameStreamId =
      (typeof payloadObj?.stream_id === 'string' && payloadObj.stream_id) ||
      parsedId.streamId ||
      progress.streamId
    if (frameStreamId && progress.streamId !== frameStreamId) {
      progress.streamId = frameStreamId
      opts.onStreamId?.(frameStreamId)
    }

    const isControlResync =
      eventType === 'stream_resync_required' || eventType === 'stream_overflow'
    if (isControlResync) {
      if (eventType === 'stream_resync_required' && frameStreamId) {
        // Allow following retained tail events to apply cleanly
        seqByStream.delete(frameStreamId)
      }
    } else if (eventId) {
      if (parsedId.sequence !== undefined) {
        const streamKey = frameStreamId || '_default'
        const prevSeq = seqByStream.get(streamKey) ?? -1
        if (parsedId.sequence <= prevSeq) {
          return
        }
        seqByStream.set(streamKey, parsedId.sequence)
      }
      progress.lastEventId = eventId
      opts.onEventId?.(eventId, frameStreamId)
    }

    if (eventType === 'finish' || eventType === 'aborted') {
      progress.sawTerminal = true
    } else if (eventType === 'error' && payloadObj?.terminal === true) {
      progress.sawTerminal = true
    } else if (eventType === 'stream_status' && payloadObj) {
      const status = payloadObj.status
      if (typeof status === 'string' && TERMINAL_STREAM_STATUSES.has(status)) {
        progress.sawTerminal = true
      }
    }

    if (eventType && opts.onEvent) {
      opts.onEvent({
        type: eventType,
        payload: parsedOk ? parsed! : (data as unknown as JsonValue),
      })
    }

    if (!eventType || eventType === 'text_delta' || eventType === 'text-delta') {
      if (parsedOk) {
        const j = parsed as unknown as {
          textDelta?: string
          text?: string
          content?: string
          delta?: string
          delta_?: string
        }
        const text =
          j?.textDelta ??
          j?.text ??
          j?.content ??
          j?.delta ??
          j?.delta_ ??
          (typeof j === 'string' ? j : '')
        if (text) opts.onChunk(String(text))
        else if (!eventType) opts.onChunk(data)
      } else if (!eventType) {
        opts.onChunk(data)
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read()
    buf += decoder.decode(value, { stream: !done })
    const frames = buf.split(/\r?\n\r?\n/)
    buf = frames.pop() || ''
    for (const f of frames) {
      if (f.trim()) processFrame(f)
    }
    if (done) break
  }
  if (buf.trim()) processFrame(buf)
}

// ── REST ─────────────────────────────────────────────────────────────
const messagePageMeta = new WeakMap<Message[], { hasMore: boolean; totalCount: number }>()

export function getMessagePageMeta(
  msgs: Message[],
): { hasMore: boolean; totalCount: number } | undefined {
  return messagePageMeta.get(msgs)
}

export type GatewayCapabilitiesResponse = {
  ok: boolean
  fallbackOrder: Array<'cloud' | 'local' | 'offline'>
  localRuntimes: Array<{
    id: string
    name: string
    baseURL: string
    reachable: boolean
    modelCount: number
  }>
  offlineModels: {
    installedRuntimes: Array<{ id: string; bin: string; installed: boolean }>
    onDiskModels: Array<{
      name: string
      format: string
      source: string
      family: string
      status: 'on-disk'
      sizeBytes: number | null
      quant?: string
      suggestedRuntime: string
    }>
    builtIn: {
      id: string
      name: string
      status: string
      capabilities: string[]
    }
  }
  slots: Record<
    string,
    {
      slot: string
      tier: 'cloud' | 'local' | 'offline'
      provider: string
      model: string | null
      available: boolean
      mode: 'llm' | 'rule-based' | 'extractive' | 'keyword-fallback'
      isRuleBasedFallback: boolean
      source: 'env' | 'config' | 'cloud' | 'local' | 'offline'
      policy: 'auto' | 'local-only' | 'cloud-first'
      savedModel: string | null
      note?: string
      fallbackOrder: Array<'cloud' | 'local' | 'offline'>
    }
  >
}

export type CapabilitySlotKey = 'chat' | 'reasoning' | 'vision' | 'embed' | 'compact' | 'classify' | 'extract'
export type CapabilitySlotPolicy = 'auto' | 'local-only' | 'cloud-first'

export type OfflineCatalogModel = {
  id: string
  name: string
  description: string
  family: 'chat' | 'reasoning' | 'embed'
  quant: string
  purposes: CapabilitySlotKey[]
  primaryPurpose: CapabilitySlotKey
  ollamaTag: string
  ggufFilename: string
  sizeBytes: number
  minRamGb: number
  recommendedRamGb: number
  contextWindow?: number
  fit: 'recommended' | 'fits' | 'too-large'
  fitReason: string
  installedInOllama: boolean
  installedOnDisk: boolean
  installed: boolean
  assignedSlots: CapabilitySlotKey[]
  recommendedModelId: string
}

export type OfflineDownloadJob = {
  id: string
  catalogId: string
  modelName: string
  method: 'ollama' | 'gguf'
  status: 'queued' | 'downloading' | 'verifying' | 'ready' | 'failed' | 'cancelled'
  detail: string
  bytesDownloaded: number
  totalBytes: number | null
  progressPct: number | null
  sha256: string | null
  assignedSlots: CapabilitySlotKey[]
  assignedModelId: string | null
  startedAt: number
  updatedAt: number
  error?: string
}

export type OfflineMicroBundle = {
  id: string
  name: string
  description: string
  totalSizeBytes: number
  models: Array<{
    catalogId: string
    role: string
    slots: CapabilitySlotKey[]
  }>
  pipelineStages: string[]
}

export type ManagedRuntimeJob = {
  id: string
  status: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'failed'
  detail: string
  bytesDownloaded: number
  totalBytes: number | null
  progressPct: number | null
  sha256: string | null
  startedAt: number
  updatedAt: number
  error?: string
}

export type ManagedRuntimeStatus = {
  supported: boolean
  platform: string
  arch: string
  releaseTag: string
  asset: { filename: string; sizeBytes: number } | null
  installed: boolean
  source: 'managed' | 'system' | null
  job: ManagedRuntimeJob | null
}

export type OfflineCatalogResponse = {
  ok: boolean
  hardware: {
    totalRamGb: number
    freeRamGb: number
    freeDiskGb: number | null
    freeDiskBytes: number | null
    modelsDirLabel: string
  }
  catalog: OfflineCatalogModel[]
  bundles?: OfflineMicroBundle[]
  managedRuntime?: ManagedRuntimeStatus
  runnerSlots?: {
    slm: {
      running: boolean
      model: string | null
      port: number
      baseURL: string
      healthy?: boolean
      lastUsedAt?: number | null
      idleTimeoutMs?: number
      availableRuntimes?: Record<string, boolean>
    }
    embed: {
      running: boolean
      model: string | null
      port: number
      baseURL: string
      healthy?: boolean
      lastUsedAt?: number | null
      idleTimeoutMs?: number
      availableRuntimes?: Record<string, boolean>
    }
  }
  onDiskModels?: Array<{
    name: string
    format: string
    source: string
    family: string
    status: 'on-disk'
    sizeBytes: number | null
    quant?: string
    suggestedRuntime: string
  }>
  installedRuntimes?: Array<{ id: string; bin: string; installed: boolean }>
  scanSources?: Array<{
    source: string
    label: string
    origin: 'default' | 'env' | 'config'
    exists: boolean
    modelCount: number
  }>
  downloads: OfflineDownloadJob[]
  slotBindings: Partial<Record<CapabilitySlotKey, string>>
  slotPolicies: Partial<Record<CapabilitySlotKey, CapabilitySlotPolicy>>
  localRuntimes: Array<{
    id: string
    name: string
    reachable: boolean
    modelCount: number
    models: Array<{ id: string; name: string }>
  }>
}

export const api = {
  health: () =>
    req<{
      ok: boolean
      version: string
      tools: number
      providers?: number
      colibri?: { ok: boolean; baseURL: string; latencyMs?: number; error?: string }
    }>('/health'),

  listSessions: () =>
    req<Session[] | { sessions: Session[] }>('/session').then((r) =>
      Array.isArray(r) ? r : ((r as any)?.sessions ?? []),
    ),
  createSession: (
    body: Partial<Session> & {
      targetFolder?: string
      projectName?: string
      allocateWorkspace?: boolean
    } = {},
  ) => req<Session>('/session', { method: 'POST', body: JSON.stringify(body) }),
  getSession: (id: string) => req<Session>(`/session/${id}`),
  listChildren: (id: string) =>
    req<Session[] | { sessions: Session[] }>(`/session/${id}/children`).then((r) =>
      Array.isArray(r) ? r : ((r as any)?.sessions ?? []),
    ),
  forkSession: (
    id: string,
    body: {
      messageID?: string
      title?: string
      branchKind?: string
      hypothesisLabel?: string
    } = {},
  ) =>
    req<{ id: string; session: Session | null; copiedMessages: number }>(`/session/${id}/fork`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateSession: (id: string, patch: Partial<{ title: string; model: string; agent: string }>) =>
    req<Session>(`/session/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteSession: (id: string) => req<{ ok: boolean }>(`/session/${id}`, { method: 'DELETE' }),

  /** Owner opt-in for using a session to train models (default off). */
  getTrainingApproval: (id: string) =>
    req<{ approved: boolean }>(`/session/${encodeURIComponent(id)}/training-approval`),
  setTrainingApproval: (id: string, approved: boolean) =>
    req<{ ok: boolean; approved: boolean }>(
      `/session/${encodeURIComponent(id)}/training-approval`,
      { method: 'POST', body: JSON.stringify({ approved }) },
    ),

  /** Live server-enforced autonomy policy and governance snapshot for a session. */
  getSessionGovernance: (id: string) =>
    req<{
      ok: boolean
      explicit: boolean
      governance: {
        sessionID: string
        autonomyMode: 'watch' | 'assist' | 'autonomous'
        role: 'viewer' | 'operator' | 'admin'
        guardrailsEnforced: boolean
        canMutate: boolean
        askBeforeMutate: boolean
        source: 'server'
        can: string[]
        cannot: string[]
        updatedAt: number | null
        updatedBy: string | null
      }
    }>(`/session/${encodeURIComponent(id)}/governance`),
  setSessionAutonomy: (id: string, mode: 'watch' | 'assist' | 'autonomous') =>
    req<{
      ok: boolean
      sessionID: string
      mode: 'watch' | 'assist' | 'autonomous'
      explicit: boolean
      updatedAt: number
      updatedBy: string | null
      governance: {
        sessionID: string
        autonomyMode: 'watch' | 'assist' | 'autonomous'
        role: 'viewer' | 'operator' | 'admin'
        guardrailsEnforced: boolean
        canMutate: boolean
        askBeforeMutate: boolean
        source: 'server'
        can: string[]
        cannot: string[]
        updatedAt: number | null
        updatedBy: string | null
      }
    }>(`/session/${encodeURIComponent(id)}/autonomy`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  getMessages: async (
    id: string,
    opts?: { limit?: number; before?: string },
  ): Promise<Message[]> => {
    const page = await api.getMessagesPage(id, opts)
    messagePageMeta.set(page.messages, { hasMore: page.hasMore, totalCount: page.totalCount })
    return page.messages
  },
  getMessagesPage: async (
    id: string,
    opts: { limit?: number; before?: string } = {},
  ): Promise<{ messages: Message[]; hasMore: boolean; totalCount: number }> => {
    const q = new URLSearchParams()
    if (opts.limit !== undefined) q.set('limit', String(opts.limit))
    if (opts.before) q.set('before', opts.before)
    const qs = q.toString() ? `?${q}` : ''
    const res = await fetch(`${baseUrl()}/session/${encodeURIComponent(id)}/message${qs}`, {
      mode: 'cors',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
    })
    if (res.status === 401) {
      clearTokenOn401()
      throw new ApiError(401, 'unauthorized')
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const parsed = parseHttpErrorBody(
        res.status,
        res.statusText,
        text,
        res.headers.get('content-type') || '',
      )
      throw new ApiError(res.status, parsed.message, text, parsed.code)
    }
    const raw = (await res.json()) as Message[] | { messages?: Message[] }
    const messages = Array.isArray(raw) ? raw : (raw?.messages ?? [])
    const totalHdr = Number(res.headers.get('X-Total-Count'))
    const hasMoreHdr = res.headers.get('X-Has-More')
    const hasMore = hasMoreHdr === 'true' ? true : hasMoreHdr === 'false' ? false : false
    return {
      messages,
      hasMore,
      totalCount: Number.isFinite(totalHdr) ? totalHdr : messages.length,
    }
  },
  getStreamStatus: (id: string, opts: { streamId?: string; idempotencyKey?: string } = {}) => {
    const q = new URLSearchParams()
    if (opts.streamId) q.set('streamId', opts.streamId)
    if (opts.idempotencyKey) q.set('idempotencyKey', opts.idempotencyKey)
    const qs = q.toString() ? `?${q}` : ''
    return req<StreamStatusResponse>(`/session/${encodeURIComponent(id)}/stream/status${qs}`)
  },
  getTodos: (id: string) =>
    req<Todo[] | { todos: Todo[] }>(`/session/${id}/todo`).then((r) =>
      Array.isArray(r) ? r : ((r as any)?.todos ?? []),
    ),
  setTodos: (id: string, todos: Todo[]) =>
    req<Todo[]>(`/session/${id}/todo`, { method: 'POST', body: JSON.stringify(todos) }),

  listTools: () => listToolsRaw(),
  listToolsCached,
  invalidateToolCache,

  /** Gateway cost/latency stats for the process */
  devHealth: () =>
    req<{
      ok: boolean
      tools: number
      gateway: {
        requests: number
        inputTokens: number
        outputTokens: number
        costUSD: number
        avgLatencyMs: number
      }
    }>('/dev/health'),

  /** Queue a message while the agent is streaming (processed after current turn) */
  queuePrompt: (id: string, prompt: string, attachments?: AttachmentPayload[]) =>
    req<{ position: number }>(`/session/${id}/queue`, {
      method: 'POST',
      body: JSON.stringify({
        prompt,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      }),
    }),
  getQueue: (id: string) => req<string[]>(`/session/${id}/queue`),
  clearQueue: (id: string) =>
    req<{ cleared: number }>(`/session/${id}/queue`, { method: 'DELETE' }),

  /** File snapshot undo — revert last mutation or rewind to a message */
  revertSession: (id: string, messageID?: string, opts?: { filesOnly?: boolean }) =>
    req<{ ok: boolean; reverted: number; files: string[]; messagesDeleted?: number }>(
      `/session/${id}/revert`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(messageID ? { messageID } : {}),
          ...(opts?.filesOnly ? { filesOnly: true } : {}),
        }),
      },
    ),

  listSnapshots: (id: string) => req<Snapshot[]>(`/session/${id}/snapshots`),

  /** GET /session/:id/cost — tokens/cost for one session (live + persisted totals) */
  getSessionCost: (id: string) => req<SessionCost>(`/session/${encodeURIComponent(id)}/cost`),

  getSnapshot: (id: string, snapshotId: string) =>
    req<{
      path: string
      snapshotContent: string | null
      currentContent: string | null
      existedBefore: boolean
    }>(`/session/${id}/snapshots/${snapshotId}`),

  /** GET /changes — workspace-wide file snapshots with real unified diffs and post-change content */
  listChanges: (
    params: { limit?: number; sessionId?: string; type?: 'create' | 'update'; q?: string } = {},
  ) => {
    const q = new URLSearchParams()
    if (params.limit) q.set('limit', String(params.limit))
    if (params.sessionId) q.set('sessionId', params.sessionId)
    if (params.type) q.set('type', params.type)
    if (params.q) q.set('q', params.q)
    const qs = q.toString() ? `?${q}` : ''
    return req<ChangeEntry[] | { changes?: ChangeEntry[]; items?: ChangeEntry[] }>(
      `/changes${qs}`,
    ).then((r) =>
      Array.isArray(r)
        ? r
        : Array.isArray(r?.changes)
          ? r.changes
          : Array.isArray(r?.items)
            ? r.items
            : [],
    )
  },

  /** GET /changes/:id — inspect a single file change snapshot */
  getChange: (id: string) => req<ChangeEntry>(`/changes/${encodeURIComponent(id)}`),

  /** POST /changes/:id/revert — rewind a single file snapshot */
  revertChange: (id: string) =>
    req<RevertChangeResult>(`/changes/${encodeURIComponent(id)}/revert`, {
      method: 'POST',
    }),

  listFindings: (params: { status?: string; limit?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.status) q.set('status', params.status)
    if (params.limit) q.set('limit', String(params.limit))
    const qs = q.toString() ? `?${q}` : ''
    return req<Finding[]>(`/finding${qs}`)
  },
  resolveFinding: (id: string) =>
    req<Finding>(`/finding/${encodeURIComponent(id)}/resolve`, { method: 'POST' }),

  listJobs: (sessionId: string) =>
    req<Job[] | { jobs: Job[] }>(`/session/${encodeURIComponent(sessionId)}/jobs`).then((r) =>
      Array.isArray(r) ? r : ((r as any)?.jobs ?? []),
    ),
  getJob: (id: string) => req<Job>(`/job/${encodeURIComponent(id)}`),
  cancelJob: (id: string) => req<Job>(`/job/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),

  /** Abort the current streaming prompt for a session (POST /session/:id/abort) */
  abortPrompt: (id: string) =>
    req<{ ok: boolean }>(`/session/${encodeURIComponent(id)}/abort`, { method: 'POST' }).catch(
      () => ({ ok: false }) as { ok: boolean },
    ),

  /**
   * Export session — raw text for download in caller.
   * `json` returns the versioned envelope; `md` the transcript.
   * Raw fetch (not req()) because the body is text, not JSON —
   * same pattern as getScoreMarkdown/streamPrompt.
   */
  exportSession: async (id: string, format: 'json' | 'md' = 'md'): Promise<string> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const res = await fetch(
        `${baseUrl()}/session/${encodeURIComponent(id)}/export?format=${format}`,
        {
          mode: 'cors',
          signal: controller.signal,
          headers: authHeaders(),
        },
      )
      if (res.status === 401) {
        clearTokenOn401()
        throw new ApiError(401, 'unauthorized')
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        const parsed = parseHttpErrorBody(
          res.status,
          res.statusText,
          t,
          res.headers.get('content-type') || '',
        )
        throw new ApiError(res.status, parsed.message, t, parsed.code)
      }
      return await res.text()
    } catch (e) {
      if (e instanceof ApiError) throw e
      if ((e as Error).name === 'AbortError')
        throw new Error(`request timeout after 10000ms: /session/${id}/export`)
      throw e
    } finally {
      clearTimeout(timer)
    }
  },

  /**
   * Import a session from a versioned envelope (as produced by
   * exportSession(id, 'json')). Server copies content under fresh ids.
   */
  importSession: (envelope: unknown) =>
    req<{ id: string; copiedMessages?: number; copiedParts?: number; copiedTodos?: number }>(
      '/session/import',
      { method: 'POST', body: JSON.stringify(envelope) },
    ),

  checkPermission: (body: Record<string, JsonValue>) =>
    req<{
      action?: string
      allowed?: boolean
      reason?: string
      matchedPattern?: string
      arity?: number
      lane?: { agent: string; permissions: string; allowed?: string[]; blocked?: boolean }
    }>('/permission/check', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listPendingPermissions: (sessionID?: string) =>
    req<{ pending: PendingPermission[] }>(
      sessionID
        ? `/permission/pending?sessionID=${encodeURIComponent(sessionID)}`
        : '/permission/pending',
    ),

  replyPermission: (body: { toolCallID: string; nonce: string; decision: 'allow' | 'deny' }) =>
    req<{ ok: boolean; status: string; decision: string }>('/permission/reply', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  voiceStatus: () => req<VoiceStatus>('/voice/status'),

  transcribeVoice: (body: {
    audioBase64: string
    mimeType?: string
    language?: string
    filename?: string
  }) =>
    req<VoiceTranscribeResponse>('/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  speakVoice: (body: {
    text: string
    voice?: string
    language?: string
    signal?: AbortSignal
  }) => {
    const { signal, ...payload } = body
    return req<VoiceSpeakResponse>('/voice/speak', {
      method: 'POST',
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    })
  },

  checkGuardrails: (body: { tool: string; args?: Record<string, JsonValue>; sessionID?: string }) =>
    req<{ decision: 'allow' | 'deny' | 'warn'; reason?: string; tool: string; sessionID: string }>(
      '/guardrails/check',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),

  previewAgent: (name: string) =>
    req<{
      agent: string
      permissions: string
      allowed: string[]
      blocked: string[]
      allowlist: string[]
    }>(`/agents/${encodeURIComponent(name)}/preview`),

  // ── Identity (/me) ───────────────────────────────────────────────
  getMe: () => req<MeProfile>('/me'),
  updateMe: (patch: { name?: string; profile?: Record<string, unknown> | null }) =>
    req<MeProfile>('/me', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  // ── Settings ─────────────────────────────────────────────────────
  getConfig: (cwd?: string) =>
    req<MiraConfig>(cwd ? `/config?cwd=${encodeURIComponent(cwd)}` : '/config'),
  getConfigSchema: () => req<ConfigSchema>('/config/schema'),
  patchConfig: (patch: Partial<MiraConfig>, cwd?: string) =>
    req<MiraConfig>(cwd ? `/config?cwd=${encodeURIComponent(cwd)}` : '/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  listProviders: () => req<ProviderEntry[] | Record<string, ProviderConfig>>('/providers'),
  listLocalProviders: () =>
    req<{
      ok: boolean
      providers: Array<{
        id: string
        name: string
        baseURL: string
        status: 'local'
        reachable: boolean
        models: Array<{ id: string; name: string; context: number }>
      }>
    }>('/providers/local'),
  /** Models whose endpoint rejected reasoning_effort or chat_template_kwargs (cached server-side). */
  getThinkingStatus: () =>
    req<{
      ok: boolean
      rejectedReasoningEffort: string[]
      rejectedChatTemplateKwargs: string[]
    }>('/providers/thinking-status'),
  /** Lane + provider health: GET /gateway/health (canonical) + aliases /provider/health, /providers/health */
  getGatewayHealth: () =>
    req<{
      ok: boolean
      gateway: {
        requests: number
        inputTokens: number
        outputTokens: number
        costUSD: number
        avgLatencyMs: number
        byModel: Record<string, unknown>
      }
      costCap?: { perTask?: number; perSession?: number }
      lanes: Record<
        string,
        {
          lane: string
          circuit: 'closed' | 'open' | 'half-open'
          state: 'closed' | 'open' | 'half-open'
          failureCount: number
          successCount: number
          latencyMs: number
          cooldownUntil: number | null
          rateLimit: { rps: number; burst: number; available: number }
          stats: {
            requests: number
            inputTokens: number
            outputTokens: number
            costUSD: number
            avgLatencyMs: number
            byModel: Record<string, unknown>
          }
          costCap?: { perTask?: number; perSession?: number }
        }
      >
      providers: Record<
        string,
        {
          providerKey: string
          state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
          status: 'healthy' | 'degraded' | 'down'
          latencyMs: number
          failureCount: number
          successCount: number
          consecutiveFailures: number
          cooldownUntil: number | null
        }
      >
      laneStats: Record<
        string,
        {
          requests: number
          inputTokens: number
          outputTokens: number
          costUSD: number
          avgLatencyMs: number
        }
      >
      timestamp: number
    }>('/gateway/health'),
  getGatewayCapabilities: () => req<GatewayCapabilitiesResponse>('/gateway/capabilities'),
  getOfflineCatalog: (refresh = false) =>
    req<OfflineCatalogResponse>(`/models/offline/catalog${refresh ? '?refresh=1' : ''}`),
  getOfflineModelPaths: (refresh = false) =>
    req<{
      ok: boolean
      modelDirs: string[]
      scanSources: NonNullable<OfflineCatalogResponse['scanSources']>
      onDiskModels: NonNullable<OfflineCatalogResponse['onDiskModels']>
      installedRuntimes: NonNullable<OfflineCatalogResponse['installedRuntimes']>
    }>(`/models/offline/paths${refresh ? '?refresh=1' : ''}`),
  addOfflineModelPath: (path: string) =>
    req<{
      ok: boolean
      modelDirs: string[]
      scanSources: NonNullable<OfflineCatalogResponse['scanSources']>
      onDiskModels: NonNullable<OfflineCatalogResponse['onDiskModels']>
      installedRuntimes: NonNullable<OfflineCatalogResponse['installedRuntimes']>
    }>('/models/offline/paths', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  removeOfflineModelPath: (path: string) =>
    req<{
      ok: boolean
      removed: boolean
      modelDirs: string[]
      scanSources: NonNullable<OfflineCatalogResponse['scanSources']>
      onDiskModels: NonNullable<OfflineCatalogResponse['onDiskModels']>
      installedRuntimes: NonNullable<OfflineCatalogResponse['installedRuntimes']>
    }>(`/models/offline/paths?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),
  getOfflineDownloads: () => req<{ ok: boolean; downloads: OfflineDownloadJob[] }>('/models/offline/downloads'),
  getOfflineRuntime: () =>
    req<{ ok: boolean; runtime: ManagedRuntimeStatus }>('/models/offline/runtime'),
  installOfflineRuntime: () =>
    req<{ ok: boolean; runtime: ManagedRuntimeStatus; job: ManagedRuntimeJob }>(
      '/models/offline/runtime/install',
      { method: 'POST' },
    ),
  getOfflineRunner: (probe = true) =>
    req<{
      ok: boolean
      runner: NonNullable<OfflineCatalogResponse['runnerSlots']>['slm']
      runnerSlots?: OfflineCatalogResponse['runnerSlots']
      managedRuntime?: ManagedRuntimeStatus
    }>(`/models/offline/runner${probe ? '' : '?probe=0'}`),
  startOfflineRunner: (body: {
    runtime: 'llama-server' | 'mlx-lm'
    model: string
    slot?: 'slm' | 'embed'
    port?: number
  }) =>
    req<{
      ok: boolean
      slot?: 'slm' | 'embed'
      runner: NonNullable<OfflineCatalogResponse['runnerSlots']>['slm']
      runnerSlots?: OfflineCatalogResponse['runnerSlots']
    }>('/models/offline/runner/start', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stopOfflineRunner: (slot?: 'slm' | 'embed') =>
    req<{
      ok: boolean
      runner: NonNullable<OfflineCatalogResponse['runnerSlots']>['slm']
      runnerSlots?: OfflineCatalogResponse['runnerSlots']
    }>('/models/offline/runner/stop', {
      method: 'POST',
      body: JSON.stringify(slot ? { slot } : {}),
    }),
  startOfflineDownload: (body: {
    catalogId: string
    method?: 'auto' | 'ollama' | 'gguf'
    assignSlots?: CapabilitySlotKey[]
    assignPolicy?: CapabilitySlotPolicy
  }) =>
    req<{ ok: boolean; job: OfflineDownloadJob }>('/models/offline/download', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  installOfflineBundle: (body: {
    bundleId: string
    method?: 'auto' | 'ollama' | 'gguf'
    assignPolicy?: CapabilitySlotPolicy
  }) =>
    req<{ ok: boolean; bundleId: string; jobs: OfflineDownloadJob[] }>(
      '/models/offline/bundles/install',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  cancelOfflineDownload: (id: string) =>
    req<{ ok: boolean; job: OfflineDownloadJob }>(
      `/models/offline/downloads/${encodeURIComponent(id)}/cancel`,
      { method: 'POST' },
    ),
  assignCapabilitySlot: (body: {
    slot: CapabilitySlotKey
    model?: string | null
    policy?: CapabilitySlotPolicy
  }) =>
    req<{
      ok: boolean
      slot: CapabilitySlotKey
      model: string | null
      policy: CapabilitySlotPolicy
      capabilities: GatewayCapabilitiesResponse
    }>('/models/offline/assign', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteOfflineModel: (id: string, source?: 'gguf' | 'ollama') =>
    req<{ ok: boolean; removed: boolean; clearedSlots: CapabilitySlotKey[] }>(
      `/models/offline/${encodeURIComponent(id)}${source ? `?source=${source}` : ''}`,
      { method: 'DELETE' },
    ),
  getProviderHealth: () =>
    req<{
      ok: boolean
      gateway: {
        requests: number
        inputTokens: number
        outputTokens: number
        costUSD: number
        avgLatencyMs: number
        byModel: Record<string, unknown>
      }
      costCap?: { perTask?: number; perSession?: number }
      lanes: Record<
        string,
        {
          lane: string
          circuit: 'closed' | 'open' | 'half-open'
          state: string
          failureCount: number
          latencyMs: number
          cooldownUntil: number | null
          stats: { avgLatencyMs: number; costUSD: number }
        }
      >
      providers: Record<
        string,
        {
          providerKey: string
          state: string
          status: string
          latencyMs: number
          failureCount: number
          consecutiveFailures: number
          cooldownUntil: number | null
        }
      >
      laneStats: Record<string, unknown>
      timestamp: number
    }>('/provider/health'),
  testProvider: (id: string) =>
    req<{ ok: boolean; latencyMs?: number; error?: string }>(
      `/providers/${encodeURIComponent(id)}/test`,
      { method: 'POST' },
    ),
  testProviderCredentials: (body: { providerId: string; apiKey: string; baseURL?: string }) =>
    req<{
      ok: boolean
      providerId?: string
      modelCount?: number
      latencyMs?: number
      error?: string
    }>('/providers/test-credentials', { method: 'POST', body: JSON.stringify(body) }),
  listProviderModels: (id: string, refresh = false) =>
    req<{
      ok: boolean
      models?: { id: string; name?: string }[]
      warning?: string
      error?: string
    }>(`/providers/${encodeURIComponent(id)}/models${refresh ? '?refresh=1' : ''}`),
  getBenchmarkCatalog: (cwd?: string) =>
    req<{
      ok: boolean
      defaultModel: string
      smallModel: string
      gatewayAvgLatencyMs: number | null
      models: Array<{
        id: string
        name: string
        providerId: string
        providerName: string
        hasKey: boolean
        context: number | null
        outputLimit: number | null
        inputPer1M: number
        outputPer1M: number
        priced: boolean
        providerHealth: { status?: string; state?: string; latencyMs?: number } | null
        telemetry: {
          requests: number
          inputTokens: number
          outputTokens: number
          costUSD: number
        } | null
      }>
    }>(
      cwd
        ? `/providers/benchmark/catalog?cwd=${encodeURIComponent(cwd)}`
        : '/providers/benchmark/catalog',
    ),
  runModelBenchmark: (body: {
    models: string[]
    prompt?: string
    system?: string
    maxTokens?: number
  }) =>
    req<{
      ok: boolean
      prompt: string
      maxTokens: number
      timestamp: number
      results: Array<{
        modelId: string
        providerId: string
        ok: boolean
        latencyMs: number
        inputTokens: number | null
        outputTokens: number | null
        tokensPerSec: number | null
        costUsd: number | null
        costPer1kMeasured: number | null
        inputPer1M: number
        outputPer1M: number
        priced: boolean
        outputPreview: string
        error?: string
      }>
    }>('/providers/benchmark', { method: 'POST', body: JSON.stringify(body) }),
  removeProvider: (id: string) =>
    req<{ ok: boolean }>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listMcp: () => req<MCPServerEntry[]>('/mcp'),
  listMcpMarketplace: (q: string, limit = 5) =>
    req<{ query: string; count: number; servers: MarketplaceServer[] }>(
      `/mcp/marketplace?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
  addMcpFromMarketplace: (name: string) =>
    req<MCPServerEntry>(`/mcp/marketplace/${encodeURIComponent(name)}`, { method: 'POST' }),

  // ── Community registry (P3.4) — skills / agents / knowledge modules ──
  listCommunityRegistry: (
    opts: { kind?: 'skill' | 'agent' | 'knowledge' | 'vertical'; q?: string; limit?: number } = {},
  ) => {
    const p = new URLSearchParams()
    if (opts.kind) p.set('kind', opts.kind)
    if (opts.q) p.set('q', opts.q)
    p.set('limit', String(opts.limit ?? 20))
    return req<{ query: string; count: number; entries: CommunityEntry[] }>(
      `/community/registry?${p.toString()}`,
    )
  },
  /** Install by kind + name — knowledge modules are seed-only (no uninstall). */
  installCommunityEntry: (entry: CommunityEntry, cwd?: string) => {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    const seg = entry.kind === 'knowledge' ? 'knowledge' : `${entry.kind}s`
    return req<{ installed: string; kind: string }>(
      `/community/${seg}/${encodeURIComponent(entry.name)}${qs}`,
      { method: 'POST' },
    )
  },
  uninstallCommunityEntry: (kind: 'skill' | 'agent', name: string, cwd?: string) => {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    return req<{ removed: string }>(`/community/${kind}s/${encodeURIComponent(name)}${qs}`, {
      method: 'DELETE',
    })
  },
  listInstalledCommunitySkills: (cwd?: string) =>
    req<{ cwd: string; installed: string[] }>(
      `/community/skills${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`,
    ),
  listInstalledCommunityAgents: (cwd?: string) =>
    req<{ cwd: string; installed: string[] }>(
      `/community/agents${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`,
    ),

  // ── Compliance (P3.5) — violations, retention ────────────────────
  getViolationReport: (opts: { days?: number; org?: string } = {}) =>
    req<{ report: ViolationReport; orgID: string | null }>(
      `/admin/compliance/violations?days=${opts.days ?? 30}${opts.org ? `&org=${encodeURIComponent(opts.org)}` : ''}`,
    ),
  getRetentionStatus: () =>
    req<{ effectiveRetentionDays: number; totalRows: number; auditLogPath: string }>(
      '/admin/compliance/retention',
    ),
  runRetentionSweep: (body: { retentionDays?: number; maxRows?: number } = {}) =>
    req<{
      result: { deletedByAge: number; deletedByCap: number; remaining: number }
      effectiveRetentionDays: number
    }>('/admin/compliance/retention', { method: 'POST', body: JSON.stringify(body) }),
  addMcp: (body: {
    name: string
    type: 'local' | 'remote'
    command?: string[]
    url?: string
    enabled?: boolean
    env?: Record<string, string>
    headers?: Record<string, string>
  }) => req<MCPServerEntry>('/mcp', { method: 'POST', body: JSON.stringify(body) }),
  toggleMcp: (name: string, enabled: boolean) =>
    req<MCPServerEntry>(`/mcp/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  testMcp: (name: string) =>
    req<{ ok: boolean; toolCount?: number; error?: string }>(
      `/mcp/${encodeURIComponent(name)}/test`,
      { method: 'POST' },
    ),
  removeMcp: (name: string) =>
    req<{ ok: boolean }>(`/mcp/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // ── Workspaces (P2-2 project lifecycle) ──────────────────────────
  listWorkspaces: () =>
    req<{ workspaces: WorkspaceEntry[] }>('/workspaces').then((r) => r.workspaces),
  addWorkspace: (path: string) =>
    req<{ workspace: WorkspaceEntry; workspaces: WorkspaceEntry[] }>('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  removeWorkspace: (id: string) =>
    req<{ ok: boolean; removed: WorkspaceEntry; workspaces: WorkspaceEntry[] }>(
      `/workspaces/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  listProjects: (roots?: string[]) => {
    const qs = roots && roots.length > 0 ? `?roots=${encodeURIComponent(roots.join(','))}` : ''
    return req<{ projects: DiscoveredProject[] }>(`/workspaces/projects${qs}`).then(
      (r) => r.projects,
    )
  },
  discoverProjects: (roots?: string[]) =>
    req<{ projects: DiscoveredProject[] }>('/workspaces/projects/discover', {
      method: 'POST',
      body: JSON.stringify(roots ? { roots } : {}),
    }).then((r) => r.projects),
  resolveProject: (body: {
    projectId?: string
    projectName?: string
    workspaceId?: string
    cwd?: string
    targetFolder?: string
    repositoryPath?: string
  }) =>
    req<{
      ok: boolean
      project: {
        id: string
        name: string
        repoPath: string
        canonicalPath: string
        defaultBranch: string
      }
      repositoryRoot: string
      selectedWorkingDirectory: string
      selectedSubpath: string | null
      matchedBy: string
    }>('/workspaces/projects/resolve', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listAgents: () =>
    req<AgentEntry[] | { agents: AgentEntry[] }>('/agents').then((r) =>
      Array.isArray(r) ? r : ((r as any)?.agents ?? []),
    ),
  listCommands: () =>
    req<CommandEntry[] | string[] | { commands: CommandEntry[] | string[] }>('/commands').then(
      (r) => (Array.isArray(r) ? r : ((r as any)?.commands ?? [])),
    ),
  listSkills: () =>
    req<SkillEntry[] | string[] | { skills: SkillEntry[] | string[] }>('/skills').then((r) =>
      Array.isArray(r) ? r : ((r as any)?.skills ?? []),
    ),
  getSkillsDiagnostics: (cwd?: string) =>
    req<SkillsDiagnosticsResponse>(
      `/skills/diagnostics${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`,
    ),

  // ── Audit trail (P3.2) — admin-only query + export ───────────────
  listAuditTrail: (params: AuditTrailParams = {}) => {
    const qs = auditTrailQuery(params)
    return req<{ count: number; entries: AuditEntry[] }>(`/admin/audit${qs ? `?${qs}` : ''}`)
  },
  /** Download the audit trail with the same filters as listAuditTrail. */
  exportAuditTrail: async (
    params: AuditTrailParams = {},
    format: 'csv' | 'json' = 'csv',
  ): Promise<void> => {
    const qs = auditTrailQuery(params)
    const res = await fetch(
      `${baseUrl()}/admin/audit/export?format=${format}${qs ? `&${qs}` : ''}`,
      { mode: 'cors', headers: authHeaders() },
    )
    if (res.status === 401) {
      clearTokenOn401()
      throw new ApiError(401, 'unauthorized')
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      const parsed = parseHttpErrorBody(
        res.status,
        res.statusText,
        t,
        res.headers.get('content-type') || '',
        'audit export failed',
      )
      throw new ApiError(res.status, parsed.message, t, parsed.code)
    }
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    try {
      const a = document.createElement('a')
      a.href = url
      a.download = `mira-audit-${Date.now()}.${format}`
      document.body.appendChild(a)
      a.click()
      a.remove()
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 5000)
    }
  },
  getWorkspaceTree: (cwd?: string) =>
    req<{ files: Array<{ path: string; isDir: boolean; size: number; mtime: number }> | string[] }>(
      cwd ? `/workspace/tree?cwd=${encodeURIComponent(cwd)}` : '/workspace/tree',
    ).then((r) => {
      const files = (r as { files: unknown }).files as Array<string | { path: string }>
      if (!Array.isArray(files)) return []
      return files.map((f) => (typeof f === 'string' ? f : f.path))
    }),
  getWorkspaceTreePage: (opts?: {
    cwd?: string
    cursor?: string | null
    limit?: number
    includeDirs?: boolean
  }) => {
    const params = new URLSearchParams()
    if (opts?.cwd) params.set('cwd', opts.cwd)
    if (opts?.cursor) params.set('cursor', opts.cursor)
    if (opts?.limit) params.set('limit', String(opts.limit))
    if (opts?.includeDirs !== false) params.set('includeDirs', 'true')
    const qs = params.toString()
    return req<{
      files: Array<{ path: string; isDir: boolean; size: number; mtime: number }>
      truncated: boolean
      cwd: string
      nextCursor: string | null
    }>(qs ? `/workspace/tree?${qs}` : '/workspace/tree')
  },
  readWorkspaceFile: (path: string, cwd?: string) => {
    const params = new URLSearchParams({ path })
    if (cwd) params.set('cwd', cwd)
    return req<{
      ok: boolean
      path: string
      cwd: string
      size: number
      mtime: number
      binary: boolean
      tooLarge: boolean
      content: string | null
      lines: number
    }>(`/workspace/file?${params.toString()}`)
  },
  writeWorkspaceFile: (body: {
    path: string
    content: string
    cwd?: string
    sessionId?: string
    createOnly?: boolean
  }) =>
    req<{
      ok: boolean
      path: string
      cwd: string
      size: number
      mtime: number
      created: boolean
      snapshotId: string | null
    }>('/workspace/file', {
      method: body.createOnly ? 'POST' : 'PUT',
      body: JSON.stringify({
        path: body.path,
        content: body.content,
        ...(body.cwd ? { cwd: body.cwd } : {}),
        ...(body.sessionId ? { sessionId: body.sessionId } : {}),
      }),
    }),
  getWorkspaceGitStatus: (cwd?: string) => {
    const params = new URLSearchParams()
    if (cwd) params.set('cwd', cwd)
    const qs = params.toString()
    return req<{
      isGitRepo: boolean
      branch: string | null
      files: Record<string, string>
    }>(qs ? `/workspace/git-status?${qs}` : '/workspace/git-status')
  },
  getPermission: (cwd?: string) =>
    req<PermissionMatrix>(cwd ? `/permission?cwd=${encodeURIComponent(cwd)}` : '/permission'),

  // ── Knowledge Graph (H2-1 Memory v2 read + H3-E mutations) ────
  getKnowledgeGraph: (limit = 100) => req<KnowledgeGraph>(`/knowledge/graph?limit=${limit}`),
  getLearningGraph: (limit = 100) => req<KnowledgeGraph>(`/learning/graph?limit=${limit}`),
  /** H3-E: bump lastAccessedAt so a stale node reads fresh (200 entry / 404 {error}). */
  touchKnowledge: (id: string) =>
    req<GraphNode>(`/knowledge/${encodeURIComponent(id)}/touch`, { method: 'POST' }),
  /** H3-E: seed a knowledge entry {title 1-200, content 1-4000, tier, tags?, sessionID?} (201 entry). */
  seedKnowledge: (body: {
    title: string
    content: string
    tier?: string
    tags?: string[]
    sessionID?: string
  }) => req<GraphNode>('/knowledge', { method: 'POST', body: JSON.stringify(body) }),
  /** H3-E: promote an unresolved finding into memory (201 {finding, entry} / 404 / 409). */
  promoteFinding: (id: string, tier?: string) =>
    req<{ finding: Finding; entry: GraphNode }>(`/finding/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify(tier ? { tier } : {}),
    }),
  /** H3-E: delete a knowledge entry (200 {ok:true} / 404 {error}). */
  deleteKnowledge: (id: string) =>
    req<{ ok: boolean; id: string }>(`/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ── Mira Score GA (H2-2) — per-session {score,cost,doomLoops,toolErrors,memoryHits} + trace ──
  getScore: (sessionID: string) =>
    req<{
      sessionID: string
      score: number
      cost: number
      costUSD: number
      doomLoops: number
      toolErrors: number
      memoryHits: number
      traceId: string
      spanId: string
      requestId: string
      durationMs: number
      model: string
      toolCalls: number
      steps: number
      totalTokensIn: number
      totalTokensOut: number
      success: boolean
      toolMetrics?: Array<{
        tool: string
        durationMs: number
        isError: boolean
        errorKind?: string
        timestamp: number
      }>
    }>(`/learning/score?sessionID=${encodeURIComponent(sessionID)}`),
  getScoreBadgeUrl: (sessionID: string) =>
    `${baseUrl()}/learning/score?sessionID=${encodeURIComponent(sessionID)}&format=badge`,
  getScoreMarkdown: async (sessionID: string): Promise<string> => {
    const res = await fetch(
      `${baseUrl()}/learning/score?sessionID=${encodeURIComponent(sessionID)}&format=markdown`,
      {
        headers: authHeaders(),
        mode: 'cors',
      },
    )
    if (!res.ok) throw new ApiError(res.status, `score markdown ${res.status}`)
    return res.text()
  },
  getTrace: (sessionID: string) =>
    req<{
      sessionID: string
      requestId: string
      traceId: string
      spanId: string
      durationMs: number
      model: string
      toolCalls: number
      toolErrors: number
      doomLoops: number
      spans: Array<{
        name: string
        traceId: string
        spanId: string
        startMs: number
        endMs?: number
        durationMs?: number
        status: string
        attributes: Record<string, JsonValue>
      }>
      toolMetrics: Array<{
        tool: string
        durationMs: number
        isError: boolean
        errorKind?: string
        timestamp: number
        sessionID: string
      }>
      metric: {
        sessionID: string
        model: string
        steps: number
        totalTokensIn: number
        totalTokensOut: number
        latencyMs: number
        toolCalls: number
        toolErrors: number
        doomLoops: number
        success: boolean
      } | null
    }>(`/learning/trace?sessionID=${encodeURIComponent(sessionID)}`),

  listTelemetryTraces: (sessionID?: string, limit = 25) => {
    const q = new URLSearchParams()
    if (sessionID) q.set('sessionID', sessionID)
    q.set('limit', String(limit))
    return req<{ traces: GenAITraceSummary[]; count: number }>(`/telemetry/traces?${q.toString()}`)
  },
  getTelemetryTrace: (traceId: string) =>
    req<{
      trace: GenAITraceSummary
      hasReplaySnapshot: boolean
      snapshotSummary: {
        systemPromptHash: string
        gitHead: string | null
        toolCallsCount: number
        retrievedMemoryCount: number
        capturedAt: number
      } | null
    }>(`/telemetry/traces/${encodeURIComponent(traceId)}`),
  replayTrace: (traceId: string, overrideModel?: string) =>
    req<TraceReplayReport>(`/telemetry/traces/${encodeURIComponent(traceId)}/replay`, {
      method: 'POST',
      body: JSON.stringify(overrideModel ? { overrideModel } : {}),
    }),
  getTelemetryCost: (tenantId = 'default', period: 'day' | 'week' | 'month' | 'all' = 'all') =>
    req<TelemetryCostResponse>(
      `/telemetry/cost?tenantId=${encodeURIComponent(tenantId)}&period=${encodeURIComponent(period)}`,
    ),
  getRepoMap: (opts?: { cwd?: string; focus?: string[]; maxTokens?: number }) => {
    const q = new URLSearchParams()
    if (opts?.cwd) q.set('cwd', opts.cwd)
    if (opts?.focus?.length) q.set('focus', opts.focus.join(','))
    if (opts?.maxTokens) q.set('maxTokens', String(opts.maxTokens))
    const qs = q.toString()
    return req<RepoMapResponse>(qs ? `/workspace/repo-map?${qs}` : '/workspace/repo-map')
  },
  getWorkspaceImpact: (file: string, cwd?: string) => {
    const q = new URLSearchParams({ file })
    if (cwd) q.set('cwd', cwd)
    return req<BlastRadiusResponse>(`/workspace/impact?${q.toString()}`)
  },

  /**
   * Stream prompt response via SSE (POST /session/:id/prompt) with idempotency keys,
   * automatic transient-drop resumption against GET /session/:id/stream using Last-Event-ID,
   * and authoritative DB stream-status reconciliation before completion.
   */
  streamPrompt: async (
    id: string,
    prompt: string,
    opts: {
      model?: string
      attachments?: AttachmentPayload[]
      idempotencyKey?: string
      playbookId?: string
      preflightAnswers?: Record<string, string>
      hitlConfirmed?: boolean
      reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
      onChunk: (chunk: string) => void
      onEvent?: (event: { type: string; payload: JsonValue }) => void
      onStreamId?: (streamId: string) => void
      onEventId?: (eventId: string, streamId?: string) => void
      signal?: AbortSignal
    },
  ) => {
    const idempotencyKey = opts.idempotencyKey || createIdempotencyKey()
    const headers = {
      ...authHeaders({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Idempotency-Key': idempotencyKey,
      }),
    }
    const postBody = JSON.stringify({
      prompt,
      model: opts.model,
      idempotencyKey,
      ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      ...(opts.playbookId ? { playbookId: opts.playbookId } : {}),
      ...(opts.preflightAnswers ? { preflightAnswers: opts.preflightAnswers } : {}),
      ...(opts.hitlConfirmed !== undefined ? { hitlConfirmed: opts.hitlConfirmed } : {}),
      ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
    })

    const sendPromptPost = async () => {
      const res = await fetch(`${baseUrl()}/session/${encodeURIComponent(id)}/prompt`, {
        method: 'POST',
        mode: 'cors',
        headers,
        body: postBody,
        signal: opts.signal,
      })
      if (res.status === 401) {
        clearTokenOn401()
        throw new ApiError(401, 'unauthorized')
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        const parsed = parseHttpErrorBody(
          res.status,
          res.statusText,
          t,
          res.headers.get('content-type') || '',
          'prompt failed',
        )
        throw new ApiError(res.status, parsed.message, t, parsed.code)
      }
      return res
    }

    const progress: StreamProgress = {
      lastEventId: undefined,
      streamId: undefined,
      sawTerminal: false,
      lastAppliedSeqByStream: new Map(),
    }
    let initialErr: unknown = null

    const runInitialPost = async () => {
      const res = await sendPromptPost()
      if (!res.body) {
        const t = await res.text()
        opts.onChunk(t)
        progress.sawTerminal = true
        return
      }
      await consumeWebSseResponse(res, opts, progress)
    }

    try {
      await runInitialPost()
    } catch (err) {
      if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') throw err
      const isTransientGateway =
        err instanceof ApiError && isTransientGatewayStatus(err.status)
      if (err instanceof ApiError && !isTransientGateway) throw err
      initialErr = err
      // Connection dropped (or transient 502/503/504 gateway response) before the first SSE id: frame arrived — check if the server
      // already accepted and started the turn under this Idempotency-Key before retrying POST.
      let postRetry = 0
      const maxInitialPostRetries = 4
      while (
        !progress.lastEventId &&
        !progress.sawTerminal &&
        !opts.signal?.aborted &&
        postRetry < maxInitialPostRetries
      ) {
        const statusCheck = await api.getStreamStatus(id, { idempotencyKey }).catch(() => null)
        if (statusCheck?.activeStream) {
          progress.streamId = statusCheck.activeStream.streamId
          opts.onStreamId?.(statusCheck.activeStream.streamId)
          if (TERMINAL_STREAM_STATUSES.has(statusCheck.activeStream.status)) {
            opts.onEvent?.({
              type: 'stream_resync_required',
              payload: {
                stream_id: statusCheck.activeStream.streamId,
                message_id: statusCheck.activeStream.messageId,
                reason:
                  statusCheck.activeStream.status === 'interrupted'
                    ? 'server_restarted'
                    : 'idempotent_replay',
                current_status: statusCheck.activeStream.status,
                last_sequence: statusCheck.activeStream.currentSequence,
              },
            })
            opts.onEvent?.({
              type: 'stream_status',
              payload: {
                stream_id: statusCheck.activeStream.streamId,
                message_id: statusCheck.activeStream.messageId,
                status: statusCheck.activeStream.status,
              },
            })
            progress.sawTerminal = true
            return
          }
          progress.lastEventId = `${statusCheck.activeStream.streamId}:0`
          initialErr = null
          break
        }
        postRetry++
        const delayMs = Math.min(400 * 2 ** (postRetry - 1), 2500)
        await sleepWithAbort(delayMs, opts.signal)
        try {
          await runInitialPost()
          initialErr = null
          break
        } catch (retryErr) {
          if (opts.signal?.aborted || (retryErr as Error)?.name === 'AbortError') throw retryErr
          const retryTransientGateway =
            retryErr instanceof ApiError && isTransientGatewayStatus(retryErr.status)
          if (retryErr instanceof ApiError && !retryTransientGateway) throw retryErr
          initialErr = retryErr
        }
      }
    }

    let consecutiveFailures = 0
    let totalReconnects = 0
    const maxConsecutiveFailures = 6
    const maxTotalReconnects = 24
    while (
      !progress.sawTerminal &&
      !opts.signal?.aborted &&
      (progress.lastEventId || progress.streamId) &&
      consecutiveFailures < maxConsecutiveFailures &&
      totalReconnects < maxTotalReconnects
    ) {
      const attemptNum = consecutiveFailures + 1
      const delayMs = Math.min(400 * 2 ** (attemptNum - 1), 3000)
      try {
        await sleepWithAbort(delayMs, opts.signal)
      } catch {
        break
      }
      if (opts.signal?.aborted) break
      totalReconnects++
      const prevEventId = progress.lastEventId
      const cursor = progress.lastEventId ?? `${progress.streamId}:0`
      try {
        const resumed = await api.resumeStream(id, cursor, {
          streamId: progress.streamId,
          onChunk: opts.onChunk,
          onEvent: opts.onEvent,
          onStreamId: opts.onStreamId,
          onEventId: opts.onEventId,
          signal: opts.signal,
          progress,
        })
        initialErr = null
        if (resumed.notFound) break
        if (progress.lastEventId !== prevEventId) {
          consecutiveFailures = 0
        } else {
          consecutiveFailures++
        }
      } catch (err) {
        if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') break
        initialErr = err
        if (
          err instanceof ApiError &&
          (err.status === 400 ||
            err.status === 401 ||
            err.status === 403 ||
            err.status === 404 ||
            err.status === 409)
        ) {
          break
        }
        consecutiveFailures++
      }
    }

    if (!progress.sawTerminal && !opts.signal?.aborted) {
      const statusCheck = await api
        .getStreamStatus(id, { streamId: progress.streamId, idempotencyKey })
        .catch(() => null)
      const active = statusCheck?.activeStream
      if (active && TERMINAL_STREAM_STATUSES.has(active.status)) {
        opts.onEvent?.({
          type: 'stream_resync_required',
          payload: {
            stream_id: active.streamId,
            message_id: active.messageId,
            reason: active.status === 'interrupted' ? 'server_restarted' : 'stream_terminal',
            current_status: active.status,
            last_sequence: active.currentSequence,
          },
        })
        opts.onEvent?.({
          type: 'stream_status',
          payload: {
            stream_id: active.streamId,
            message_id: active.messageId,
            status: active.status,
          },
        })
        progress.sawTerminal = true
        return
      }
      const fallbackMsg =
        initialErr instanceof Error
          ? initialErr.message
          : 'Stream disconnected before completion and recovery was exhausted'
      throw new ApiError(503, fallbackMsg, '', 'STREAM_RECOVERY_EXHAUSTED')
    }
  },

  /**
   * Resume an interrupted or active SSE chat stream (GET /session/:id/stream)
   * starting after `lastEventId`.
   */
  resumeStream: async (
    id: string,
    lastEventId: string,
    opts: {
      streamId?: string
      onChunk: (chunk: string) => void
      onEvent?: (event: { type: string; payload: JsonValue }) => void
      onStreamId?: (streamId: string) => void
      onEventId?: (eventId: string, streamId?: string) => void
      signal?: AbortSignal
      progress?: StreamProgress
    },
  ): Promise<StreamProgress & { notFound?: boolean }> => {
    const progress: StreamProgress = opts.progress ?? {
      lastEventId,
      streamId: opts.streamId,
      sawTerminal: false,
      lastAppliedSeqByStream: new Map(),
    }
    const q = new URLSearchParams()
    if (lastEventId) q.set('lastEventId', lastEventId)
    if (opts.streamId) q.set('streamId', opts.streamId)
    const res = await fetch(
      `${baseUrl()}/session/${encodeURIComponent(id)}/stream?${q.toString()}`,
      {
        method: 'GET',
        mode: 'cors',
        headers: authHeaders({
          Accept: 'text/event-stream',
          ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
        }),
        signal: opts.signal,
      },
    )
    if (res.status === 401) {
      clearTokenOn401()
      throw new ApiError(401, 'unauthorized')
    }
    if (res.status === 404) {
      return { ...progress, notFound: true }
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      const parsed = parseHttpErrorBody(
        res.status,
        res.statusText,
        t,
        res.headers.get('content-type') || '',
        'resume failed',
      )
      throw new ApiError(res.status, parsed.message, t, parsed.code)
    }
    if (!res.body) return progress
    await consumeWebSseResponse(res, opts, progress)
    return progress
  },

  /**
   * Reattach to an already-active or recently-completed stream (e.g. after browser refresh)
   * with retry and terminal DB status reconciliation.
   */
  attachStream: async (
    id: string,
    opts: {
      streamId: string
      lastEventId?: string
      onChunk: (chunk: string) => void
      onEvent?: (event: { type: string; payload: JsonValue }) => void
      onStreamId?: (streamId: string) => void
      onEventId?: (eventId: string, streamId?: string) => void
      signal?: AbortSignal
    },
  ): Promise<void> => {
    const progress: StreamProgress = {
      lastEventId: opts.lastEventId || `${opts.streamId}:0`,
      streamId: opts.streamId,
      sawTerminal: false,
      lastAppliedSeqByStream: new Map(),
    }
    let lastErr: unknown = null
    let consecutiveFailures = 0
    let totalReconnects = 0
    const maxConsecutiveFailures = 6
    const maxTotalReconnects = 24
    while (
      !progress.sawTerminal &&
      !opts.signal?.aborted &&
      consecutiveFailures < maxConsecutiveFailures &&
      totalReconnects < maxTotalReconnects
    ) {
      if (totalReconnects > 0) {
        const attemptNum = Math.max(1, consecutiveFailures)
        const delayMs = Math.min(400 * 2 ** (attemptNum - 1), 3000)
        await sleepWithAbort(delayMs, opts.signal)
      }
      totalReconnects++
      const prevEventId = progress.lastEventId
      const cursor = progress.lastEventId ?? `${opts.streamId}:0`
      try {
        const res = await api.resumeStream(id, cursor, {
          streamId: opts.streamId,
          onChunk: opts.onChunk,
          onEvent: opts.onEvent,
          onStreamId: opts.onStreamId,
          onEventId: opts.onEventId,
          signal: opts.signal,
          progress,
        })
        lastErr = null
        if (res.notFound) break
        if (progress.lastEventId !== prevEventId) {
          consecutiveFailures = 0
        } else {
          consecutiveFailures++
        }
      } catch (err) {
        if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') throw err
        lastErr = err
        if (
          err instanceof ApiError &&
          (err.status === 400 ||
            err.status === 401 ||
            err.status === 403 ||
            err.status === 404 ||
            err.status === 409)
        ) {
          break
        }
        consecutiveFailures++
      }
    }
    if (!progress.sawTerminal && !opts.signal?.aborted) {
      const statusCheck = await api
        .getStreamStatus(id, { streamId: opts.streamId })
        .catch(() => null)
      const active = statusCheck?.activeStream
      if (active && TERMINAL_STREAM_STATUSES.has(active.status)) {
        opts.onEvent?.({
          type: 'stream_resync_required',
          payload: {
            stream_id: active.streamId,
            message_id: active.messageId,
            reason: active.status === 'interrupted' ? 'server_restarted' : 'stream_terminal',
            current_status: active.status,
            last_sequence: active.currentSequence,
          },
        })
        opts.onEvent?.({
          type: 'stream_status',
          payload: {
            stream_id: active.streamId,
            message_id: active.messageId,
            status: active.status,
          },
        })
        progress.sawTerminal = true
        return
      }
      throw new ApiError(
        503,
        lastErr instanceof Error ? lastErr.message : 'Unable to reattach to active stream',
        '',
        'STREAM_RECOVERY_EXHAUSTED',
      )
    }
  },

  // Autopilot / learning / pending approval endpoints
  getLearningSchedulerStatus: async (): Promise<SchedulerStatus> => {
    const raw = await req<{
      status?: string
      nextRunAt?: string | null
      lastRunAt?: string | null
      paused?: boolean
      assignedWorkspaceId?: string | null
      assignedWorkspaceValid?: boolean
      assignedWorkspaceReason?: string | null
      assignedWorkspaceBaseBranch?: string | null
      cycleHistory?: AutopilotCycleRecord[]
      scheduler?: {
        started?: boolean
        paused?: boolean
        running?: string[]
        lastRun?: Record<string, number | null>
        intervals?: Record<string, number>
        cycleHistory?: AutopilotCycleRecord[]
      }
    }>('/learning/status')
    const s = raw.scheduler
    const cycleHistory = Array.isArray(raw.cycleHistory)
      ? raw.cycleHistory
      : Array.isArray(s?.cycleHistory)
        ? s.cycleHistory
        : undefined
    if (!s) {
      return {
        status: raw.status ?? (raw.paused ? 'paused' : 'idle'),
        paused: raw.paused,
        nextRunAt: raw.nextRunAt ?? undefined,
        lastRunAt: raw.lastRunAt ?? undefined,
        assignedWorkspaceId: raw.assignedWorkspaceId ?? null,
        assignedWorkspaceValid: raw.assignedWorkspaceValid,
        assignedWorkspaceReason: raw.assignedWorkspaceReason ?? null,
        assignedWorkspaceBaseBranch: raw.assignedWorkspaceBaseBranch ?? null,
        ...(cycleHistory ? { cycleHistory } : {}),
      }
    }
    const paused = Boolean(raw.paused ?? s.paused)
    const status =
      s.running && s.running.length > 0
        ? 'running'
        : paused
          ? 'paused'
          : s.started
            ? 'idle'
            : 'stopped'
    const lastTimestamps = Object.values(s.lastRun ?? {}).filter(
      (v): v is number => typeof v === 'number' && v > 0,
    )
    const lastMs = lastTimestamps.length ? Math.max(...lastTimestamps) : null
    const patchLast = s.lastRun?.patching ?? s.lastRun?.improvement ?? s.lastRun?.online ?? null
    const patchInterval =
      s.intervals?.patchingMs ?? s.intervals?.improvementMs ?? s.intervals?.onlineMs ?? null
    const nextMs = patchLast && patchInterval ? patchLast + patchInterval : null
    return {
      status,
      started: s.started,
      paused,
      running: s.running,
      intervals: s.intervals,
      lastRunAt: raw.lastRunAt ?? (lastMs ? new Date(lastMs).toISOString() : undefined),
      nextRunAt: raw.nextRunAt ?? (nextMs ? new Date(nextMs).toISOString() : undefined),
      assignedWorkspaceId: raw.assignedWorkspaceId ?? null,
      assignedWorkspaceValid: raw.assignedWorkspaceValid,
      assignedWorkspaceReason: raw.assignedWorkspaceReason ?? null,
      assignedWorkspaceBaseBranch: raw.assignedWorkspaceBaseBranch ?? null,
      ...(cycleHistory ? { cycleHistory } : {}),
    }
  },
  triggerLearning: (kind: 'online' | 'consolidation' | 'maintenance' | 'patching' = 'patching') =>
    req<{
      ok?: boolean
      trigger?: string
      result?: unknown
      status?: SchedulerStatus
      error?: string
    }>('/learning/trigger', { method: 'POST', body: JSON.stringify({ kind }) }),
  pauseLearning: () =>
    req<{ ok: boolean; paused: boolean; scheduler?: unknown }>('/learning/pause', {
      method: 'POST',
    }),
  resumeLearning: () =>
    req<{ ok: boolean; paused: boolean; scheduler?: unknown }>('/learning/resume', {
      method: 'POST',
    }),
  listAutopilotCycles: async (limit = 20): Promise<AutopilotCycleRecord[]> => {
    const res = await req<{ cycles?: AutopilotCycleRecord[] }>(
      `/learning/cycles?limit=${encodeURIComponent(String(limit))}`,
    )
    return Array.isArray(res.cycles) ? res.cycles : []
  },
  getAutopilotWorkspace: async (): Promise<AutopilotWorkspaceState> => {
    const res = await req<AutopilotWorkspaceState & { ok?: boolean }>('/autopilot/workspace')
    return {
      workspaceId: res.workspaceId ?? null,
      baseBranch: res.baseBranch ?? null,
      valid: res.valid !== false,
      reason: res.reason,
      workspace: res.workspace ?? null,
    }
  },
  assignAutopilotWorkspace: async (
    workspaceId: string | null,
    opts?: { baseBranch?: string | null },
  ): Promise<AutopilotWorkspaceState> => {
    if (workspaceId === null) {
      const res = await req<AutopilotWorkspaceState & { ok?: boolean }>('/autopilot/workspace', {
        method: 'DELETE',
      })
      return {
        workspaceId: res.workspaceId ?? null,
        baseBranch: res.baseBranch ?? null,
        valid: true,
        workspace: res.workspace ?? null,
      }
    }
    const res = await req<AutopilotWorkspaceState & { ok?: boolean }>('/autopilot/workspace', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        ...(opts?.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
      }),
    })
    return {
      workspaceId: res.workspaceId ?? null,
      baseBranch: res.baseBranch ?? null,
      valid: true,
      workspace: res.workspace ?? null,
    }
  },
  listAgentWorkspaces: async (): Promise<AutopilotWorkspaceSummary[]> => {
    const res = await req<{ workspaces?: AutopilotWorkspaceSummary[] }>('/workspaces/agents')
    return res.workspaces ?? []
  },
  allocateAgentWorkspace: async (input: {
    repositoryPath: string
    projectId?: string
    projectName?: string
    agentId?: string
    isolationMode?: 'worktree' | 'copy' | 'shared-readonly' | 'sandbox'
    rolePolicy?: 'readonly' | 'writable' | 'review-snapshot' | 'candidate'
    executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
    ttlMs?: number
  }): Promise<AutopilotWorkspaceSummary> => {
    const res = await req<{ workspace: AutopilotWorkspaceSummary }>('/workspaces/allocate', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    return res.workspace
  },
  createMiraDevWorkspace: async (input: {
    branch: string
    optIn: boolean
    ttlMs?: number
  }): Promise<{ ok: boolean; lease: L5LeaseSummary; workspace: AutopilotWorkspaceSummary }> =>
    req<{ ok: boolean; lease: L5LeaseSummary; workspace: AutopilotWorkspaceSummary }>(
      '/workspaces/mira-dev',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  renewWorkspaceLease: async (
    workspaceId: string,
    ttlMs?: number,
  ): Promise<{ ok: boolean; workspace: AutopilotWorkspaceSummary }> =>
    req<{ ok: boolean; workspace: AutopilotWorkspaceSummary }>(
      `/workspaces/agents/${encodeURIComponent(workspaceId)}/renew`,
      {
        method: 'POST',
        body: JSON.stringify(ttlMs !== undefined ? { ttlMs } : {}),
      },
    ),
  listL5Leases: async (includeRevoked = false): Promise<L5LeaseSummary[]> => {
    const q = includeRevoked ? '?all=1' : ''
    const res = await req<{ ok?: boolean; leases?: L5LeaseSummary[] }>(`/workspaces/mira-dev${q}`)
    return res.leases ?? []
  },
  renewL5Lease: async (
    workspaceOrLeaseId: string,
    ttlMs?: number,
  ): Promise<{ ok: boolean; lease: L5LeaseSummary; workspace: AutopilotWorkspaceSummary | null }> =>
    req<{ ok: boolean; lease: L5LeaseSummary; workspace: AutopilotWorkspaceSummary | null }>(
      `/workspaces/mira-dev/${encodeURIComponent(workspaceOrLeaseId)}/renew`,
      {
        method: 'POST',
        body: JSON.stringify(ttlMs !== undefined ? { ttlMs } : {}),
      },
    ),
  revokeL5Lease: async (
    workspaceOrLeaseId: string,
    reason = 'Revoked by operator in Web UI',
  ): Promise<{ ok: boolean; revoked: boolean }> =>
    req<{ ok: boolean; revoked: boolean }>(
      `/workspaces/mira-dev/${encodeURIComponent(workspaceOrLeaseId)}/revoke`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
    ),
  getLearningLastEvalDelta: async (): Promise<EvalDelta> => {
    const r = await req<{
      delta?: number
      score?: number
      previousScore?: number
      sessionID?: string
    }>('/learning/score')
    return {
      delta: typeof r.delta === 'number' ? r.delta : 0,
      sessionID: r.sessionID ?? '',
      previousScore: typeof r.previousScore === 'number' ? r.previousScore : undefined,
      currentScore: typeof r.score === 'number' ? r.score : undefined,
    }
  },
  listPendingPatches: async (): Promise<Patch[]> => {
    const [approvalsRes, lineageRes] = await Promise.allSettled([
      req<{
        pending?: Array<{
          id: string
          title?: string
          cause?: string
          painPointId?: string
          affectedEngine?: string
          targetFile?: string | null
          change?: string
          artifactHash?: string | null
        }>
      }>('/evolution/approvals'),
      req<{
        generations?: Array<{
          id: string
          strategyArm: string
          title: string
          summary: string
          targetFile: string | null
          patch: string
          patchHash: string
        }>
      }>('/evolution/lineage?status=promoted_pending_approval'),
    ])
    const out: Patch[] = []
    const seen = new Set<string>()
    if (lineageRes.status === 'fulfilled') {
      for (const g of lineageRes.value.generations ?? []) {
        seen.add(g.id)
        out.push({
          id: g.id,
          painPointId: g.strategyArm || 'lineage',
          reason: g.summary || g.title,
          change: g.patch || '',
          targetFile: g.targetFile,
          expectedHash: g.patchHash,
          source: 'generation',
        })
      }
    }
    if (approvalsRes.status === 'fulfilled') {
      for (const p of approvalsRes.value.pending ?? []) {
        if (seen.has(p.id)) continue
        out.push({
          id: p.id,
          painPointId: p.painPointId ?? p.affectedEngine ?? 'evolution',
          reason: p.title || p.cause || p.id,
          change: p.change ?? '',
          targetFile: p.targetFile ?? null,
          expectedHash: p.artifactHash ?? undefined,
          source: 'approval',
        })
      }
    }
    return out
  },
  approvePatch: async (
    id: string,
    opts?: { expectedHash?: string | null; source?: 'approval' | 'generation' },
  ): Promise<{ ok: boolean; id: string }> => {
    const isGen = opts?.source === 'generation' || id.startsWith('gen_')
    const bodyPayload = opts?.expectedHash ? { expectedHash: opts.expectedHash } : {}
    if (isGen) {
      const res = await req<{ ok: boolean; error?: string }>(
        `/evolution/generations/${encodeURIComponent(id)}/promote`,
        {
          method: 'POST',
          body: JSON.stringify(bodyPayload),
        },
      )
      if (!res.ok) throw new Error(res.error ?? `Failed to promote generation ${id}`)
      return { ok: true, id }
    }
    const res = await req<{ ok?: boolean; approved?: boolean; reason?: string }>(
      `/evolution/approve/${encodeURIComponent(id)}`,
      {
        method: 'POST',
        body: JSON.stringify(bodyPayload),
      },
    )
    if (res.approved === false) {
      throw new Error(res.reason ?? `Approval rejected for ${id}`)
    }
    return { ok: true, id }
  },
  denyPatch: async (
    id: string,
    opts?: { reason?: string; source?: 'approval' | 'generation' },
  ): Promise<{ ok: boolean; id: string }> => {
    const isGen = opts?.source === 'generation' || id.startsWith('gen_')
    const reason = opts?.reason?.trim() || 'Denied by human operator'
    if (isGen) {
      const res = await req<{ ok?: boolean; error?: string }>(
        `/evolution/generations/${encodeURIComponent(id)}/reject`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        },
      )
      if (!res.ok) throw new Error(res.error ?? `Failed to reject generation ${id}`)
      return { ok: true, id }
    }
    const res = await req<{ ok?: boolean; denied?: boolean; reason?: string; error?: string }>(
      `/evolution/deny/${encodeURIComponent(id)}`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      },
    )
    if (res.denied === false) {
      throw new Error(res.reason ?? res.error ?? `Denial rejected for ${id}`)
    }
    return { ok: true, id }
  },
  listEngines: async (): Promise<EngineInfo[]> => {
    const res = await req<{ engines?: EngineInfo[] }>('/engines')
    return Array.isArray(res.engines) ? res.engines : []
  },
  getEnginesHealth: () =>
    req<{
      ok: boolean
      count: number
      health: Record<string, EngineHealthReport>
      timestamp?: number
    }>('/engines/health'),
  getEngineHealth: (id: string) =>
    req<{ ok: boolean; id: string; health: EngineHealthReport }>(
      `/engines/${encodeURIComponent(id)}/health`,
    ),
  benchmarkEngine: (id: string) =>
    req<{ ok: boolean; id: string; benchmark: EngineBenchmarkReport }>(
      `/engines/${encodeURIComponent(id)}/benchmark`,
      { method: 'POST' },
    ),
  rollbackEngine: (id: string) =>
    req<{ ok: boolean; id: string; rolledBack: boolean; version: string }>(
      `/engines/${encodeURIComponent(id)}/rollback`,
      { method: 'POST' },
    ),
  listCanaries: async (): Promise<CanarySummary[]> => {
    const res = await req<{ canaries?: CanarySummary[] }>('/canary')
    return Array.isArray(res.canaries) ? res.canaries : []
  },
  getCanary: (id: string) =>
    req<{ ok: boolean; canary: CanaryDetail }>(`/canary/${encodeURIComponent(id)}`),
  startCanary: (input: {
    candidateId: string
    traffic?: number
    duration?: number
    minSamples?: number
    minWindowMs?: number
    proposalId?: string
  }) =>
    req<{ ok: boolean; canaryId: string; candidateId: string; traffic: number }>('/canary/start', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  promoteCanary: (id: string) =>
    req<{ ok: boolean; id: string; canaryId: string; promoted: boolean; reason?: string }>(
      `/canary/${encodeURIComponent(id)}/promote`,
      { method: 'POST' },
    ),
  rollbackCanary: (id: string) =>
    req<{ ok: boolean; id: string; canaryId: string; rolledback: boolean; reason?: string }>(
      `/canary/${encodeURIComponent(id)}/rollback`,
      { method: 'POST' },
    ),
  getModelEval: (model: string) =>
    req<ModelEval>(`/eval/model/${encodeURIComponent(model)}`).then((d) => ({
      model: d.model,
      score: d.successRate != null ? Math.round(d.successRate * 100) : 0,
      successRate: d.successRate ?? undefined,
      sessions: d.sessions ?? 0,
      lastEvalAt: d.lastEvalAt ?? undefined,
    })),
  reorderQueue: (id: string, orderedItems: string[]) =>
    req<{ ok: boolean }>(`/session/${id}/queue/reorder`, {
      method: 'POST',
      body: JSON.stringify({ texts: orderedItems }),
    }),
  deleteQueueItem: (id: string, text: string) =>
    req<{ ok: boolean; deleted: boolean }>(`/session/${id}/queue/item`, {
      method: 'DELETE',
      body: JSON.stringify({ text }),
    }),

  // ── Evolution proposals (governance pipeline) ───────────────────
  /** GET /evolution/proposals?state=<optional> → { proposals } (404 until the server lane ships). */
  listProposals: (state?: string) =>
    req<{ proposals: PatchProposal[] }>(
      state ? `/evolution/proposals?state=${encodeURIComponent(state)}` : '/evolution/proposals',
    ),
  /** POST /evolution/proposals/:id/advance → { proposal } */
  advanceProposal: (id: string) =>
    req<{ proposal: PatchProposal }>(`/evolution/proposals/${encodeURIComponent(id)}/advance`, {
      method: 'POST',
    }),
  /** POST /evolution/proposals/:id/promote → { applied, prUrl? } */
  promoteProposal: (id: string) =>
    req<{ applied: boolean; prUrl?: string }>(
      `/evolution/proposals/${encodeURIComponent(id)}/promote`,
      { method: 'POST' },
    ),
  /** POST /evolution/proposals/:id/rollback { reason } → { ok: true } */
  rollbackProposal: (id: string, reason: string) =>
    req<{ ok: true }>(`/evolution/proposals/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  exportProposalMarkdown: async (id: string): Promise<string> => {
    const base = baseUrlCandidates()[0] ?? ''
    const res = await fetch(
      `${base}/evolution/proposals/${encodeURIComponent(id)}/github-markdown`,
      { headers: authHeaders() },
    )
    if (res.status === 401) {
      clearTokenOn401()
      throw new ApiError(401, 'unauthorized')
    }
    if (!res.ok) throw new ApiError(res.status, `${res.status} ${res.statusText}`)
    return await res.text()
  },

  // ── AIDE² Recursive Lineage & Bandit Search ───────────────────
  getEvolutionLineage: (status?: string) =>
    req<LineageResponseDTO>(
      status ? `/evolution/lineage?status=${encodeURIComponent(status)}` : '/evolution/lineage',
    ),

  runBanditSearchStep: (opts?: {
    k?: number
    budgetTokens?: number
    strategyArm?: string
    goal?: string
    targetFile?: string
  }) =>
    req<
      LineageResponseDTO & {
        stepResult: {
          stepId: string
          selectedArms?: string[]
          bestCandidateId: string | null
          skippedReason?: string
          candidates?: unknown[]
        }
      }
    >('/evolution/search/step', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  coordinateEvolution: (input: {
    failure: string
    changedFiles?: string[]
    patch?: string
    evidence?: JsonValue
  }) =>
    req<{
      ok: boolean
      cycle: {
        cycleId: string
        state: string
        verdict?: string
        synthesized?: boolean
        hasCandidate?: boolean
        variantMaterialized?: boolean
        governanceProposalId?: string
        shadowId?: string
        error?: string
      }
    }>('/evolution/coordinate', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  promoteGeneration: (id: string, expectedHash?: string) =>
    req<{
      ok: boolean
      generation: GenerationNodeDTO
      activeBase: GenerationNodeDTO
      appliedToWorkspace?: boolean
    }>(`/evolution/generations/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify(expectedHash ? { expectedHash } : {}),
    }),

  rejectGeneration: (id: string, reason?: string) =>
    req<{ ok: boolean; generation: GenerationNodeDTO; activeBase: GenerationNodeDTO }>(
      `/evolution/generations/${encodeURIComponent(id)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      },
    ),

  rollbackGeneration: (id: string, opts?: { targetId?: string; reason?: string }) =>
    req<{
      ok: boolean
      restoredBase: GenerationNodeDTO
      rolledBackFromId?: string
      activeBase: GenerationNodeDTO
    }>(`/evolution/generations/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  pruneGenerations: (opts?: { keepLatest?: number; maxAgeMs?: number }) =>
    req<{ ok: boolean; prunedCount: number; prunedIds: string[] }>('/evolution/generations/prune', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  getEvolutionRoi: (windowDays = 30) =>
    req<{
      ok: boolean
      roi: {
        totalCycles: number
        promoted: number
        rejected: number
        rolledBack: number
        blocked: number
        inProgress: number
        successRate: number | null
        rollbackRate: number | null
        avgTimeToPromoteMs: number | null
        recentWindowDays: number
        recentCycles: number
      }
    }>(`/evolution/roi?windowDays=${encodeURIComponent(String(windowDays))}`),

  getEvolutionPruning: (staleDays = 45) =>
    req<{
      ok: boolean
      count: number
      staleDays: number
      candidates: Array<{
        id: string
        kind: 'skill' | 'playbook'
        reason: string
        failureRate: number
        daysSinceUse: number | null
        recommendation: string
      }>
    }>(`/evolution/pruning?staleDays=${encodeURIComponent(String(staleDays))}`),

  getEvolutionDrift: () =>
    req<{
      ok: boolean
      total: number
      regressed: number
      entries: Array<{
        signatureHash: string
        failure: string
        targetFile: string | null
        lastStatus: string
        lastDetail: string | null
      }>
    }>('/evolution/drift'),

  replayEvolutionDrift: (opts?: { force?: boolean; model?: string; version?: string }) =>
    req<{
      ok: boolean
      report: {
        checkedAt: number
        currentFingerprint: string
        drifted: number
        clean: number
        regressed: number
      }
    }>('/evolution/drift/replay', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  exportDpoDataset: async (limit = 500): Promise<{ exported: number }> => {
    const res = await fetch(
      `${baseUrl()}/admin/training/dpo?limit=${encodeURIComponent(String(limit))}`,
      { mode: 'cors', headers: authHeaders() },
    )
    if (res.status === 401) {
      clearTokenOn401()
      throw new ApiError(401, 'unauthorized')
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      const parsed = parseHttpErrorBody(
        res.status,
        res.statusText,
        t,
        res.headers.get('content-type') || '',
        'DPO export failed',
      )
      throw new ApiError(res.status, parsed.message, t, parsed.code)
    }
    const exported = Number(res.headers.get('X-Exported') ?? '0') || 0
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    try {
      const a = document.createElement('a')
      a.href = url
      a.download = `mira-dpo-pairs-${Date.now()}.ndjson`
      document.body.appendChild(a)
      a.click()
      a.remove()
    } finally {
      URL.revokeObjectURL(url)
    }
    return { exported }
  },

  // ── Online Deep Research ───────────────────────────────────────────
  researchStatus: () =>
    req<{
      ok: boolean
      modes: ResearchMode[]
      groundingProvider: string
      geminiConfigured: boolean
    }>('/research/status'),

  listResearchRuns: (sessionId?: string) =>
    req<{ ok: boolean; runs: ResearchRunDTO[] }>(
      sessionId ? `/research/runs?sessionId=${encodeURIComponent(sessionId)}` : '/research/runs',
    ).then((r) => r.runs ?? []),

  getResearchRun: (id: string) =>
    req<{ ok: boolean; run: ResearchRunDTO }>(`/research/runs/${encodeURIComponent(id)}`).then(
      (r) => r.run,
    ),

  startResearchRun: (body: {
    query: string
    mode?: ResearchMode
    autoRun?: boolean
    sessionID?: string | null
    branchSessionID?: string | null
  }) =>
    req<{ ok: boolean; run: ResearchRunDTO }>('/research/runs', {
      method: 'POST',
      body: JSON.stringify(body),
    }).then((r) => r.run),

  approveResearchRun: (id: string, plan?: ResearchPlanTrack[]) =>
    req<{ ok: boolean; run: ResearchRunDTO }>(`/research/runs/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(plan ? { plan } : {}),
    }).then((r) => r.run),

  cancelResearchRun: (id: string) =>
    req<{ ok: boolean; run: ResearchRunDTO }>(`/research/runs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }).then((r) => r.run),

  promoteResearchToMemory: (id: string, title?: string) =>
    req<{ ok: boolean; entry: { id: string; title: string } }>(
      `/research/runs/${encodeURIComponent(id)}/promote-memory`,
      {
        method: 'POST',
        body: JSON.stringify(title ? { title } : {}),
      },
    ),

  streamResearchRun: async (
    id: string,
    onEvent: (ev: ResearchStreamEvent) => void,
    signal?: AbortSignal,
  ) => {
    const res = await fetch(`${baseUrl()}/research/runs/${encodeURIComponent(id)}/stream`, {
      method: 'GET',
      mode: 'cors',
      headers: authHeaders({ Accept: 'text/event-stream' }),
      signal,
    })
    if (res.status === 401) {
      clearTokenOn401()
      throw new ApiError(401, 'unauthorized')
    }
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => '')
      const parsed = parseHttpErrorBody(
        res.status,
        res.statusText,
        txt,
        res.headers.get('content-type') || '',
        `Failed to stream research run ${id}`,
      )
      throw new ApiError(res.status, parsed.message, txt, parsed.code)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const dispatchFrame = (frame: string) => {
      const dataLines: string[] = []
      for (const l of frame.split('\n')) {
        if (l.startsWith('data:')) dataLines.push(l.slice(5).trim())
      }
      if (dataLines.length === 0) return
      try {
        const parsed = JSON.parse(dataLines.join('\n')) as ResearchStreamEvent
        onEvent(parsed)
      } catch {}
    }
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        buf += decoder.decode()
        if (buf.trim()) {
          for (const f of buf.replace(/\r\n/g, '\n').split('\n\n')) {
            if (f.trim()) dispatchFrame(f)
          }
        }
        break
      }
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      const frames = buf.split('\n\n')
      buf = frames.pop() || ''
      for (const f of frames) {
        dispatchFrame(f)
      }
    }
  },

  // ── Mira Branches (Tree, Fan-Out, Compare, Merge) ──────────────────
  getSessionTree: (id: string) =>
    req<BranchTreeResponse>(`/session/${encodeURIComponent(id)}/tree`),

  fanoutSession: (
    id: string,
    body: {
      messageID?: string
      mode?: 'research' | 'chat'
      researchTier?: ResearchMode
      autoRun?: boolean
      hypotheses: Array<{ label: string; query: string }>
    },
  ) =>
    req<{
      ok: boolean
      parentSessionId: string
      branches: Array<{ sessionId: string; label: string; researchRunId?: string }>
    }>(`/session/${encodeURIComponent(id)}/fanout`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  compareBranches: (left: string, right: string) =>
    req<BranchCompareResponse>(
      `/session/compare?left=${encodeURIComponent(left)}&right=${encodeURIComponent(right)}`,
    ),

  mergeBranch: (
    id: string,
    body: { targetSessionId?: string; summary?: string; promoteToMemory?: boolean } = {},
  ) =>
    req<{ ok: boolean; mergedInto: string; messageId: string; memoryEntryId: string | null }>(
      `/session/${encodeURIComponent(id)}/merge`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),

  // ── Session Checkpoints (Savepoints, Diff & Restore) ────────────────
  listCheckpoints: (id: string) =>
    req<{ ok: boolean; checkpoints: CheckpointDTO[] }>(
      `/session/${encodeURIComponent(id)}/checkpoints`,
    ).then((r) => r.checkpoints ?? []),

  createCheckpoint: (
    id: string,
    body: {
      label?: string
      note?: string
      messageID?: string
      kind?: 'manual' | 'auto'
      paths?: string[]
    } = {},
  ) =>
    req<{ ok: boolean; checkpoint: CheckpointDTO }>(
      `/session/${encodeURIComponent(id)}/checkpoints`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ).then((r) => r.checkpoint),

  getCheckpoint: (id: string, checkpointId: string, includeDiff = true) =>
    req<{ ok: boolean; checkpoint: CheckpointDetailDTO; diffs: CheckpointDiffItem[] }>(
      `/session/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}?diff=${includeDiff ? '1' : '0'}`,
    ),

  restoreCheckpoint: (
    id: string,
    checkpointId: string,
    body: {
      restoreFiles?: boolean
      restoreConversation?: boolean
      createSafetyCheckpoint?: boolean
    } = {},
  ) =>
    req<RestoreCheckpointResponse>(
      `/session/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),

  branchFromCheckpoint: (
    id: string,
    checkpointId: string,
    body: { title?: string; hypothesisLabel?: string } = {},
  ) =>
    req<{
      ok: boolean
      id: string
      session: Session | null
      copiedMessages: number
      checkpointId: string
    }>(
      `/session/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}/branch`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),

  deleteCheckpoint: (id: string, checkpointId: string) =>
    req<{ ok: boolean }>(
      `/session/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}`,
      { method: 'DELETE' },
    ),

  // ── Review Completeness Manifests ──────────────────────────────────
  listReviewManifests: (sessionId?: string) =>
    req<{ ok: boolean; manifests: ReviewCoverageManifest[] }>(
      sessionId
        ? `/review/coverage?sessionId=${encodeURIComponent(sessionId)}`
        : '/review/coverage',
    ).then((r) => r.manifests ?? []),

  getSessionReviewManifest: (sessionId: string) =>
    req<{
      ok: boolean
      latest: ReviewCoverageManifest | null
      manifests: ReviewCoverageManifest[]
    }>(`/review/coverage/session/${encodeURIComponent(sessionId)}`),

  generateReviewManifest: (sessionID: string, opts?: { baseRef?: string; headRef?: string }) =>
    req<{ ok: boolean; manifest: ReviewCoverageManifest }>('/review/coverage/generate', {
      method: 'POST',
      body: JSON.stringify({ sessionID, ...opts }),
    }).then((r) => r.manifest),

  updateReviewManifest: (
    id: string,
    patch: {
      section?: {
        id: ReviewSectionId
        disposition: ReviewDisposition
        reason?: string
        evidenceRefs?: string[]
      }
      item?: {
        id: string
        disposition: ReviewDisposition
        reason?: string
        evidenceRefs?: string[]
        testCommand?: string
      }
    },
  ) =>
    req<{ ok: boolean; manifest: ReviewCoverageManifest }>(
      `/review/coverage/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ).then((r) => r.manifest),
}

/** Add or update a permission rule for a tool pattern */
export async function addPermissionRule(
  tool: string,
  pattern: string,
  action: 'allow' | 'deny' | 'ask',
): Promise<MiraConfig> {
  // Patch config with permission update; server merges permission objects
  return api.patchConfig({ permission: { [tool]: { [pattern]: action } } })
}

// ── WebSocket (GlobalBus → Worker → RPC → TUI) ───────────────────
export type WSGapInfo = {
  expected: number
  received: number
  reset: boolean
}

export type WSEvents = {
  open: () => void
  event: (e: BusEvent) => void
  gap: (info: WSGapInfo) => void
  close: (info?: { code?: number; reason?: string }) => void
  error: (err: Event) => void
}

/**
 * Build a WebSocket URL for an API-relative endpoint (e.g. `/ws`, `/terminal`),
 * preserving any path prefix in the configured API base URL. Relative bases
 * (`/api`) resolve against the current page origin; an empty base targets the
 * page origin at the root.
 */
function buildWsUrl(endpoint: string): string {
  const loc = typeof window !== 'undefined' ? window.location : undefined
  const proto = loc?.protocol || 'http:'
  const host = loc?.host || 'localhost'
  const href = loc?.href || `${proto}//${host}${loc?.pathname || '/'}`
  const base = baseUrl()
  let target: URL
  try {
    target = new URL(base || '/', href)
  } catch {
    target = new URL('/', `${proto}//${host}/`)
  }
  const wsProto = proto === 'https:' || target.protocol === 'https:' ? 'wss:' : 'ws:'
  const prefix = target.pathname.replace(/\/+$/, '')
  return `${wsProto}//${target.host}${prefix}${endpoint}`
}

export function getWsUrl(): string {
  return buildWsUrl('/ws')
}

export function getTerminalWsUrl(opts: { cwd?: string; projectId?: string } = {}): string {
  // Auth is sent as the first WebSocket message (createTerminalSocket) - never
  // put the bearer token in the URL where proxies/logs can record it.
  const params = new URLSearchParams()
  if (opts.cwd) params.set('cwd', opts.cwd)
  if (opts.projectId) params.set('projectId', opts.projectId)
  const qs = params.toString() ? `?${params.toString()}` : ''
  return `${buildWsUrl('/terminal')}${qs}`
}

export type TerminalWSEvents = {
  open: () => void
  data: (data: string) => void
  connected: (info: {
    cwd?: string
    pty?: boolean
    sandbox?: boolean
    platform?: string
    env?: Record<string, string>
  }) => void
  exit: (code: number) => void
  close: (info?: { code?: number; reason?: string }) => void
  error: (err: Event) => void
}

export function createTerminalSocket(
  opts: { cwd?: string; projectId?: string } = {},
  handlers: Partial<TerminalWSEvents> = {},
): {
  connect: () => WebSocket
  disconnect: () => void
  sendInput: (data: string) => void
  sendSignal: (signal: string) => void
  resize: (cols: number, rows: number) => void
  get ws(): WebSocket | null
} {
  let ws: WebSocket | null = null

  function doConnect(): WebSocket {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
      return ws
    ws = new WebSocket(getTerminalWsUrl(opts))
    ws.onopen = async () => {
      let t = getToken()
      if (!t || t === 'dev-local-token-not-secret') {
        const fetched = await ensureToken().catch(() => '')
        if (fetched) t = fetched
      }
      if (t && t !== 'dev-local-token-not-secret') {
        try {
          ws?.send(
            JSON.stringify({
              type: 'auth',
              token: t,
              ...(opts.cwd ? { cwd: opts.cwd } : {}),
              ...(opts.projectId ? { projectId: opts.projectId } : {}),
            }),
          )
        } catch {}
      }
      handlers.open?.()
    }
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.type === 'terminal.output' || msg.type === 'output' || msg.type === 'data') {
          const text = msg.payload?.data ?? msg.data ?? msg.text ?? ''
          if (text) handlers.data?.(String(text))
        } else if (msg.type === 'terminal.connected') {
          handlers.connected?.(msg.payload ?? msg)
        } else if (msg.type === 'terminal.exit') {
          handlers.exit?.(msg.payload?.code ?? msg.code ?? 0)
        } else if (msg.type === 'terminal.error') {
          const errMsg = msg.payload?.error ?? msg.error ?? ''
          if (errMsg) handlers.data?.(`\r\n[error] ${String(errMsg)}\r\n`)
        }
      } catch {
        if (typeof ev.data === 'string') {
          handlers.data?.(ev.data)
        }
      }
    }
    ws.onclose = (ev) => handlers.close?.({ code: ev.code, reason: ev.reason })
    ws.onerror = (e) => handlers.error?.(e as Event)
    return ws
  }

  return {
    get ws() {
      return ws
    },
    connect: doConnect,
    disconnect() {
      try {
        ws?.close()
      } catch {}
      ws = null
    },
    sendInput(data: string) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'terminal.input', data }))
      }
    },
    sendSignal(signal: string) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'terminal.signal', signal }))
      }
    },
    resize(cols: number, rows: number) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'terminal.resize', cols, rows }))
      }
    },
  }
}

export function createSocket(handlers: Partial<WSEvents> = {}): {
  connect: () => WebSocket
  disconnect: () => void
  send: (msg: JsonValue) => void
  reconnect: () => void
  get ws(): WebSocket | null
} {
  let ws: WebSocket | null = null
  let lastSequence = 0
  let lastSentToken = ''
  let closingIntentionally: WebSocket | null = null

  function wsUrl(): string {
    return getWsUrl()
  }

  function detachAndClose(sock: WebSocket | null): void {
    if (!sock) return
    if (closingIntentionally === sock) closingIntentionally = null
    sock.onopen = null
    sock.onmessage = null
    sock.onclose = null
    sock.onerror = null
    try {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close()
      }
    } catch {}
  }

  function doConnect(): WebSocket {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return ws
    }
    detachAndClose(closingIntentionally)
    detachAndClose(ws)
    // fresh baseUrl + token on each connect (handles VITE_API_URL watchdog redeploy)
    const sock = new WebSocket(wsUrl())
    ws = sock
    lastSentToken = ''
    sock.onopen = async () => {
      if (ws !== sock) return
      // Servers with auth enabled close unauthenticated sockets after 5s —
      // browsers cannot set WS headers, so authenticate via first message.
      let t = getToken()
      if (!t) {
        t = await ensureToken().catch(() => '')
      }
      if (ws !== sock) return
      if (t && sock.readyState === WebSocket.OPEN) {
        try {
          sock.send(JSON.stringify({ type: 'auth', token: t }))
          lastSentToken = t
        } catch {}
      }
      handlers.open?.()
    }
    sock.onmessage = (ev) => {
      if (ws !== sock) return
      const parsed = safeParseWsServerEvent(ev.data)
      if (!parsed.ok) return
      const data = parsed.data as unknown as BusEvent
      const seq =
        typeof data.sequence === 'number' && Number.isFinite(data.sequence)
          ? data.sequence
          : undefined
      if (seq !== undefined) {
        if (seq > 0 && lastSequence > 0) {
          if (seq < lastSequence) {
            handlers.gap?.({ expected: lastSequence + 1, received: seq, reset: true })
          } else if (
            (data.type === 'server.heartbeat' && seq > lastSequence) ||
            (data.type !== 'server.heartbeat' &&
              data.type !== 'server.sync' &&
              seq > lastSequence + 1)
          ) {
            handlers.gap?.({ expected: lastSequence + 1, received: seq, reset: false })
          }
        }
        if (seq > lastSequence || seq < lastSequence) {
          lastSequence = seq
        }
      }
      handlers.event?.(data)
    }
    sock.onclose = (ev?: CloseEvent) => {
      const info = ev ? { code: ev.code, reason: ev.reason } : undefined
      if (closingIntentionally === sock) {
        closingIntentionally = null
        handlers.close?.(info)
        return
      }
      if (ws !== sock) return
      ws = null
      lastSentToken = ''
      handlers.close?.(info)
    }
    sock.onerror = (e) => {
      if (ws !== sock) return
      handlers.error?.(e as Event)
    }
    return sock
  }

  // re-auth on token change (cross-tab or in-tab)
  if (typeof window !== 'undefined') {
    const onTokenChange = () => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        const t = getToken()
        try {
          if (t) {
            if (t !== lastSentToken) {
              ws.send(JSON.stringify({ type: 'auth', token: t }))
              lastSentToken = t
            }
          } else {
            // token cleared — close to allow clean re-auth
            ws.close()
          }
        } catch {}
      }
    }
    window.addEventListener('mira:auth-invalid', onTokenChange)
    window.addEventListener('mira:token-change', onTokenChange)
  }

  return {
    get ws() {
      return ws
    },
    connect() {
      return doConnect()
    },
    disconnect() {
      // Clear first: a close handler that runs synchronously must see no socket,
      // so the store does not treat an intentional disconnect as a drop and arm a reconnect.
      const old = ws
      ws = null
      lastSentToken = ''
      if (old) {
        closingIntentionally = old
        old.onopen = null
        old.onmessage = null
        old.onerror = null
        try {
          old.close()
        } catch {}
      }
    },
    reconnect() {
      const old = ws
      ws = null
      lastSentToken = ''
      detachAndClose(old)
      return doConnect()
    },
    send(msg: JsonValue) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    },
  }
}

// ── Autopilot / eval types
export type AutopilotWorkspaceSummary = {
  workspaceId: string
  projectId: string
  projectName?: string
  branch: string
  isolationMode: string
  rolePolicy: string
  autonomyLevel?: string | null
  status: string
  isMiraCoreDev?: boolean
  expiresAt?: number | null
}
export type AutopilotWorkspaceState = {
  workspaceId: string | null
  baseBranch?: string | null
  valid: boolean
  reason?: string
  workspace: AutopilotWorkspaceSummary | null
}
export type AutopilotCycleRecord = {
  cycleId: string
  kind: 'online' | 'consolidation' | 'maintenance' | 'patching'
  startedAt: number
  finishedAt: number
  durationMs: number
  status: 'completed' | 'failed' | 'skipped'
  summary: string
  error?: string
  workspaceId?: string | null
}
export type L5LeaseSummary = {
  leaseId: string
  actorId: string
  branch: string
  sessionId?: string | null
  issuedAt: number
  expiresAt: number
  revoked: boolean
  revokedReason?: string
  workspaceId: string | null
  workspaceStatus: string | null
  expired: boolean
}
export type EngineCheckItem = {
  name: string
  passed: boolean
  detail: string
  remediation?: string
}
export type EngineFailingCheck = {
  name: string
  detail: string
  remediation: string
}
export type EngineInfo = {
  id: string
  version: string
  capabilities: string[]
  priorVersion?: string | null
  canRollback?: boolean
}
export type EngineHealthReport = {
  id: string
  version: string
  status: 'healthy' | 'degraded' | 'unhealthy'
  latencyMs: number
  message?: string
  timestamp: number
  capabilities?: string[]
  details?: Record<string, unknown>
  checks?: EngineCheckItem[]
  failingChecks?: EngineFailingCheck[]
  remediation?: string[]
}
export type EngineBenchmarkReport = {
  id: string
  version: string
  passed?: boolean
  latencyMs?: number
  successRate?: number
  scorePct?: number
  costDelta?: number
  metrics?: Record<string, number>
  durationMs?: number
  message?: string
  checks?: EngineCheckItem[]
  details?: Record<string, unknown>
  timestamp: number
}
export type CanaryMetricsSnapshot = {
  // Server monitor shape (CanaryMetrics)
  success?: number
  errors?: number
  regression?: number
  latency?: number
  cost?: number
  // Normalized/alias fields
  sampleCount?: number
  errorRate?: number
  avgLatencyMs?: number
  p95LatencyMs?: number
  costUSD?: number
  successRate?: number
  regressionRate?: number
  timestamp: number
}
export type CanaryEvaluation = {
  canaryId?: string
  decision?: 'promote' | 'rollback' | 'hold'
  passed?: boolean
  eligible?: boolean
  gatePassed?: boolean
  samples?: number
  recommendation?: 'promote' | 'rollback' | 'hold'
  reason: string
  checks?: Array<{ name: string; passed: boolean; detail: string }>
}
export type CanaryAttribution = {
  canaryId?: string
  routed?: { canary: number; default: number; sharePct: number }
  recorded?: { canary: number; default: number }
  totalSamples?: number
  canarySamples?: number
  defaultSamples?: number
  canaryShare?: number
}
export type CanarySummary = {
  canaryId: string
  candidateId: string
  candidateVersion: string
  parentVersion: string
  traffic: number
  durationMs: number
  startedAt: number
  expiresAt: number
  status: 'running' | 'promoted' | 'rolledback' | 'expired'
  lane: string
  health?: 'healthy' | 'degraded' | 'failed'
  baseline?: CanaryMetricsSnapshot
  metrics?: CanaryMetricsSnapshot
  attribution?: CanaryAttribution
  evaluation?: CanaryEvaluation | null
}
export type CanaryDetail = CanarySummary & {
  latest?: CanaryMetricsSnapshot
  metricsList?: CanaryMetricsSnapshot[]
}
export type SchedulerStatus = {
  status: string
  nextRunAt?: string
  lastRunAt?: string
  started?: boolean
  paused?: boolean
  running?: string[]
  intervals?: Record<string, number>
  assignedWorkspaceId?: string | null
  assignedWorkspaceValid?: boolean
  assignedWorkspaceReason?: string | null
  assignedWorkspaceBaseBranch?: string | null
  cycleHistory?: AutopilotCycleRecord[]
}
export type EvalDelta = {
  delta: number
  sessionID: string
  previousScore?: number
  currentScore?: number
}
export type Patch = {
  id: string
  painPointId: string
  reason: string
  change: string
  targetFile?: string | null
  expectedHash?: string | null
  source?: 'approval' | 'generation'
}
export type ModelEval = {
  model: string
  score: number
  successRate?: number
  sessions?: number
  lastEvalAt?: string
}

export type SandboxStatusReport = {
  ok: boolean
  containerRuntime: 'docker' | 'podman' | null
  containerHealthy: boolean
  containerDetail?: string
  bwrapAvailable: boolean
  sidecarAvailable: boolean
  embeddedRootfsAvailable: boolean
  embeddedRootfs?: {
    available: boolean
    bwrapBinary: string | null
    rootfsDir: string | null
    preset: string | null
    sha256: string | null
    reason?: string
  }
  warmSessionsEnabled: boolean
  activeSessions: Array<{
    sessionId: string
    workspaceId: string
    provider: string
    runtime: string
    image: string
    writable: boolean
    networkMode: string
    execCount: number
  }>
  presets: Array<{
    id: string
    label: string
    image: string
    tools: string[]
  }>
  egressProxies?: Array<{ workspaceId: string; socketPath: string; mode: string }>
  procMounted: boolean
  compliantForUntrusted: boolean
  preferredProvider: string
  diagnostics: string[]
  remediation: string[]
}

export type GenAISpanSummary = {
  spanId: string
  traceId: string
  parentSpanId?: string
  name: string
  operationName: string
  startMs: number
  endMs?: number
  durationMs?: number
  status: 'ok' | 'error'
  error?: string
  attributes: Record<string, JsonValue>
}

export type GenAITraceSummary = {
  traceId: string
  sessionId?: string
  orgId?: string
  ownerId?: string
  agent?: string
  model: string
  operationName: string
  startMs: number
  endMs?: number
  durationMs?: number
  inputTokens: number
  outputTokens: number
  costUSD: number
  status: 'ok' | 'error' | 'running'
  scrubbed: boolean
  captureContent: boolean
  hasReplaySnapshot: boolean
  spans: GenAISpanSummary[]
}

export type TraceReplayStepResult = {
  step: number
  tool: string
  matchedOriginal: boolean
  isError: boolean
  durationMs: number
  argsSummary: JsonValue
  outputPreview?: JsonValue
}

export type TraceReplayReport = {
  traceId: string
  sessionId: string
  originalModel: string
  replayModel: string
  deterministicMatch: boolean
  originalCostUSD: number
  projectedCostUSD: number
  costDeltaUSD: number
  inputTokens: number
  outputTokens: number
  totalSteps: number
  errorSteps: number
  gitHead?: string | null
  retrievedMemoryIds: string[]
  steps: TraceReplayStepResult[]
  replayedAt: number
  mode: 'deterministic-dry-run' | 'model-projection'
}

export type TelemetryCostResponse = {
  pricingVersion: string
  report: {
    tenantId: string
    period: string
    totalUsed: number
    totalReserved: number
    operations: Record<string, { count: number; total: number }>
    topOperations: Array<{ operation: string; count: number; total: number }>
  }
  attribution: {
    pricingVersion: string
    tenantId: string
    period: string
    totalUSD: number
    totalInputTokens: number
    totalOutputTokens: number
    byModel: Record<
      string,
      { runs: number; usd: number; inputTokens: number; outputTokens: number }
    >
    byAgent: Record<string, { runs: number; usd: number }>
    bySession: Record<string, { runs: number; usd: number }>
  }
  circuitBreaker: {
    tenantId: string
    tripped: boolean
    status: 'healthy' | 'warning' | 'critical' | 'exhausted'
    usagePercent: number
    available: number
    reason?: string
  }
}

export type RepoMapResponse = {
  cwd: string
  totalFiles: number
  includedFiles: number
  focusFiles: string[]
  maxTokens: number
  estimatedTokens: number
  files: Array<{
    file: string
    score: number
    dependentsCount: number
    dependenciesCount: number
    topSymbols: Array<{ name: string; kind: string; line: number; signature: string }>
  }>
  rendered: string
}

export type BlastRadiusResponse = {
  cwd: string
  file: string
  targets: string[]
  riskTier: 'low' | 'medium' | 'high'
  impactedProdFiles: Array<{ file: string; distance: number; isTest: boolean }>
  impactedTestFiles: Array<{ file: string; distance: number; isTest: boolean }>
  exportedSymbolCallers: Array<{ symbol: string; definedIn: string; callers: string[] }>
  recommendedTestCommand: string | null
}
