/**
 * Mira RPC Client — WebSocket + REST to Mira Server (Hono on :4096)
 * Unified with packages/web/src/api/client.ts — JsonValue, no any/unknown
 *
 * Endpoints: health, session, message, todo, tools, permission, queue, revert,
 * config, providers, mcp, agents, skills, commands, jobs, findings, export, terminal
 * WS: / (BusEvent) + /terminal (PTY)
 */

import {
  WS_CLOSE_UNAUTHORIZED,
  safeParseWsServerEvent,
} from '../../../shared/src/utils/ws-contract'

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type Session = {
  id: string
  title: string
  model: string
  provider: string
  createdAt: number
  updatedAt: number
  parentID?: string
  agent?: string
  ownerID?: string
  costUsd?: number | null
  tokensIn?: number | null
  tokensOut?: number | null
  cwd?: string | null
  projectId?: string | null
  workspaceId?: string | null
  selectedWorkingDirectory?: string | null
}

export type ProvenanceNode = {
  nodeId: string
  label: string
  tier: 'episodic' | 'semantic' | 'procedural'
  kind: 'knowledge' | 'finding'
  source: string
  updatedAt: number
  accessCount: number
  snippet?: string
  tags?: string[]
}

export type Message = {
  id: string
  sessionID: string
  role: 'user' | 'assistant' | 'system'
  createdAt: number
  parts?: Part[]
  provenance?: ProvenanceNode[]
}

export type Part = {
  id: string
  messageID: string
  sessionID: string
  type: 'text' | 'tool-call' | 'tool-result' | 'reasoning' | 'file'
  text?: string
  tool?: string
  toolCallID?: string
  args?: Record<string, JsonValue>
  result?: JsonValue
  isError?: boolean
  createdAt: number
}

export type Todo = {
  id: string
  sessionID: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority: 'high' | 'medium' | 'low'
  createdAt: number
}

export type ToolInfo = {
  name: string
  description: string
  parameters?: Record<string, JsonValue>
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
  | 'terminal.connected'
  | 'terminal.output'
  | 'terminal.exit'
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

export type BusEvent<T = JsonValue> = {
  type: BusEventType
  sessionID?: string
  payload: T
  sequence?: number
  timestamp: number
}

export type PermissionRequest = {
  sessionID: string
  tool: string
  args: Record<string, JsonValue>
}

export type PermissionDecision = {
  action: 'allow' | 'deny' | 'ask'
  reason: string
  matchedPattern?: string
  arity?: number
}

export type Job = {
  id: string
  parentSessionID: string
  childSessionID: string | null
  agent: string | null
  prompt: string
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'
  result: string | null
  error: string | null
  createdAt: number
  updatedAt: number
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

export type MiraConfig = {
  model: string
  smallModel?: string
  loop?: {
    maxSteps?: number
    contextLimit?: number
    compactionThreshold?: number
    smallModel?: string
  }
  permission: Record<string, string | Record<string, string>>
  guardrails?: Record<string, JsonValue>
  mcp: Record<
    string,
    {
      type: 'local' | 'remote'
      command?: string[]
      url?: string
      enabled: boolean
      env?: Record<string, string>
      headers?: Record<string, string>
    }
  >
  provider: Record<
    string,
    {
      name: string
      options: { baseURL: string; apiKey: string }
      models: Record<string, { name: string; limit: { context: number; output: number } }>
    }
  >
  agents?: Record<
    string,
    { system: string; description?: string; tools?: string[]; permissions?: string }
  >
  features?: Record<string, boolean>
  tools?: Record<string, JsonValue>
  skills?: Record<string, JsonValue>
}

export type ProviderEntry = {
  id: string
  name: string
  maskedKey?: string
  baseURL?: string
  status?: string
  models?: string[]
}

export type MCPServerEntry = {
  name: string
  type: string
  status: 'connected' | 'error' | 'disabled' | 'unknown'
  toolCount: number
  tools: Array<{ name: string; description: string }>
  error?: string
  config?: { type: 'local' | 'remote'; command?: string[]; url?: string; enabled: boolean }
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
  config: { type: 'local' | 'remote'; command?: string[]; url?: string; enabled: boolean }
  install_snippet: { mcp: Record<string, unknown> }
}

export type AgentEntry = {
  name: string
  description: string
  tools: string[]
  permissions: string
  custom: boolean
}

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

export type ScoreData = {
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
}

export type TraceData = {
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
}

export type GenAITraceSummary = {
  traceId: string
  sessionId?: string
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
  spans: Array<{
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
  }>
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
  steps: Array<{
    step: number
    tool: string
    matchedOriginal: boolean
    isError: boolean
    durationMs: number
    argsSummary: JsonValue
    outputPreview?: JsonValue
  }>
  replayedAt: number
  mode: 'deterministic-dry-run' | 'model-projection'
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

export type ModelEval = {
  model: string
  score: number
  successRate?: number
  sessions?: number
  lastEvalAt?: string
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
  passed: boolean
  metrics?: Record<string, number>
  durationMs?: number
  message?: string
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
  nextRunAt?: string | null
  lastRunAt?: string | null
  started?: boolean
  paused?: boolean
  running?: string[]
  lastRun?: Record<string, number | null>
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
  severity?: string
  score?: number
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

export type PlaybookSummary = {
  id: string
  version: string
  title: string
  category: string
  state: string
  permissionsCap: string
  riskTier?: string
  artifactHash?: string
}

export type PlaybookPendingApproval = {
  id: string
  playbookId: string
  version: string
  state: string
  yamlContent?: string
  artifactHash?: string
  createdBy?: string
  createdAt?: number
}

export type MissionSummary = {
  id: string
  title?: string
  status?: string
  agent?: string
  model?: string
  createdAt?: number
  updatedAt?: number
}

export type MissionProof = {
  ok?: boolean
  sessionId?: string
  preflight?: Record<string, unknown> | null
  proof?: Record<string, unknown> | null
  proofBundle?: Record<string, unknown> | null
}

// ── Base URL + Auth ───────────────────────────────────────────────

const API_URL_KEY = 'mira_api_url'

function getEnvBase(): string {
  try {
    const env = (import.meta as { env?: Record<string, string> }).env
    const v = env?.VITE_API_URL?.trim().replace(/\/+$/, '')
    if (v) return v
  } catch {}
  try {
    const envUrl = (
      (typeof process !== 'undefined' &&
        (process as { env?: Record<string, string> }).env?.MIRA_API_URL) ||
      (typeof process !== 'undefined' &&
        (process as { env?: Record<string, string> }).env?.VITE_API_URL) ||
      ''
    )
      .trim()
      .replace(/\/+$/, '')
    if (envUrl) return envUrl
  } catch {}
  return ''
}

let runtimeApiUrlWarned = false
function getRuntimeApiUrl(): string {
  try {
    const stored = typeof window !== 'undefined' ? window.localStorage.getItem(API_URL_KEY) : null
    if (stored && stored.trim()) return stored.trim().replace(/\/$/, '')
    if (typeof window !== 'undefined') {
      const q = new URLSearchParams(window.location.search).get('api')
      if (q && q.trim()) {
        const trimmed = q.trim().replace(/\/$/, '')
        try {
          const u = new URL(trimmed)
          const isLocalhost =
            u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1'
          const isHttps = u.protocol === 'https:'
          if (isLocalhost || isHttps) return trimmed
          if (!runtimeApiUrlWarned) {
            runtimeApiUrlWarned = true
            console.warn('[mira] ?api= rejected: only localhost or https allowed', trimmed)
          }
        } catch {
          if (trimmed.startsWith('https://')) return trimmed
          if (!runtimeApiUrlWarned) {
            runtimeApiUrlWarned = true
            console.warn('[mira] ?api= rejected: invalid URL', trimmed)
          }
        }
      }
      const w = window as { __MIRA_API_URL?: string }
      if (w.__MIRA_API_URL && w.__MIRA_API_URL.trim())
        return w.__MIRA_API_URL.trim().replace(/\/$/, '')
    }
  } catch (e) {
    if (!runtimeApiUrlWarned) {
      runtimeApiUrlWarned = true
      console.warn('[mira] getRuntimeApiUrl() unavailable, using baked default', e)
    }
  }
  return ''
}

export function getApiUrl(): string {
  return getRuntimeApiUrl() || getEnvBase()
}

export function setApiUrl(url: string): void {
  try {
    const trimmed = url.trim().replace(/\/$/, '')
    if (trimmed) window.localStorage.setItem(API_URL_KEY, trimmed)
    else window.localStorage.removeItem(API_URL_KEY)
    try {
      window.dispatchEvent(new CustomEvent('mira:api-url-change', { detail: { url: trimmed } }))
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

export function baseUrl(): string {
  const runtime = getRuntimeApiUrl()
  if (runtime) return runtime
  const raw = getEnvBase()
  if (raw) return raw.replace(/\/$/, '')
  if (typeof window !== 'undefined' && window.location.port === '3001') return ''
  return defaultApiUrl()
}

function baseUrlCandidates(): string[] {
  const b = baseUrl()
  if (!b) return [b]
  if (getRuntimeApiUrl() || getEnvBase()) return [b]
  if (!b.includes('127.0.0.1:4096') && !b.includes('localhost:4096')) return [b]
  const cands = [b]
  for (let p = 4097; p <= 4106; p++) {
    const u = b.replace(':4096', `:${p}`)
    if (!cands.includes(u)) cands.push(u)
  }
  return cands
}

// Keep legacy name for internal callers
function getBaseUrl(): string {
  return baseUrl()
}
function getBaseUrlCandidates(): string[] {
  return baseUrlCandidates()
}

const TOKEN_KEY = 'mira_token'
// Set when the user submits an empty token OR a 401 clears the credential.
// While set, the baked VITE_MIRA_TOKEN fallback is ignored — without this a
// stale baked token (server rotated ~/.mira/mira.env) retries forever and the
// gate can never escape "Invalid token".
const TOKEN_CLEARED_KEY = 'mira_token_cleared'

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

export function getToken(): string {
  try {
    const stored = localStorage.getItem(TOKEN_KEY)
    if (stored) return stored
    // Explicitly cleared (empty submit or 401) — don't resurrect the baked fallback.
    // BUT: if VITE_MIRA_TOKEN is explicitly set (dev env), it takes precedence
    // over the cleared flag — the user configured a token, so clear the flag.
    let envToken = ''
    try {
      const env = (import.meta as { env?: Record<string, string> }).env
      if (env?.VITE_MIRA_TOKEN) envToken = env.VITE_MIRA_TOKEN
    } catch {}
    try {
      if (localStorage.getItem(TOKEN_CLEARED_KEY) === '1' && !envToken) return ''
    } catch {}
    return envToken
  } catch {
    return ''
  }
}
export function setToken(token: string): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token)
      try {
        localStorage.removeItem(TOKEN_CLEARED_KEY)
      } catch {}
    } else {
      localStorage.removeItem(TOKEN_KEY)
      try {
        localStorage.setItem(TOKEN_CLEARED_KEY, '1')
      } catch {}
    }
    try {
      window.dispatchEvent(new CustomEvent('mira:token-change', { detail: { token } }))
    } catch {}
  } catch {}
}

export function clearTokenOn401(): void {
  try {
    localStorage.removeItem(TOKEN_KEY)
    // Mark cleared so a stale baked VITE_MIRA_TOKEN isn't silently retried —
    // the user must paste the current token (fixes the "Invalid token" loop
    // after server token rotation).
    try {
      localStorage.setItem(TOKEN_CLEARED_KEY, '1')
    } catch {}
  } catch {}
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

// cross-tab token sync — storage event only fires in other tabs
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === TOKEN_KEY) {
      try {
        window.dispatchEvent(
          new CustomEvent('mira:auth-invalid', { detail: { token: e.newValue } }),
        )
        window.dispatchEvent(
          new CustomEvent('mira:token-change', { detail: { token: e.newValue ?? '' } }),
        )
      } catch {}
    }
  })
}

function authHeaders(extra?: HeadersInit): HeadersInit {
  const t = getToken()
  return { ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(extra || {}) }
}

const IDEMPOTENT_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const bases = getBaseUrlCandidates()
  const method = (init?.method || 'GET').toUpperCase()
  const hasIdempotencyKey = Boolean(new Headers(init?.headers).get('idempotency-key')?.trim())
  const canRetryRequest = IDEMPOTENT_HTTP_METHODS.has(method) || hasIdempotencyKey
  let lastErr: unknown = null
  for (const base of bases) {
    try {
      const res = await fetch(`${base}${path}`, {
        headers: { 'Content-Type': 'application/json', ...authHeaders(init?.headers) },
        ...init,
      })
      if (res.status === 401) {
        clearTokenOn401()
        throw new ApiError(401, 'unauthorized')
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        let msg = `${res.status} ${res.statusText}${text ? `: ${text}` : ''}`
        try {
          const j = JSON.parse(text) as { error?: string; message?: string }
          if (typeof j.error === 'string' && j.error) msg = `${res.status} ${j.error}`
          else if (typeof j.message === 'string' && j.message) msg = `${res.status} ${j.message}`
        } catch {}
        throw new ApiError(res.status, msg, text)
      }
      const ct = res.headers.get('content-type') || ''
      if (ct.includes('application/json')) return (await res.json()) as T
      return (await res.json().catch(() => ({}) as T)) as T
    } catch (e) {
      if (e instanceof ApiError) throw e
      const msg = String((e as Error)?.message ?? e)
      const isConnRefused = msg.includes('ECONNREFUSED') || msg.includes('Connection refused')
      const isConn =
        e instanceof TypeError ||
        isConnRefused ||
        msg.includes('Failed to fetch') ||
        msg.includes('fetch failed')
      if (!isConn) throw e
      lastErr = e
      if ((canRetryRequest || isConnRefused) && bases.indexOf(base) < bases.length - 1) continue
      throw e
    }
  }
  throw (lastErr as Error) ?? new Error('request failed')
}

const TUI_TERMINAL_STREAM_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted'])

export type StreamStatusSnapshot = {
  sessionId: string
  activeStream: {
    streamId: string
    sessionId: string
    messageId: string
    status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
    currentSequence: number
    earliestRetainedSeq: number
    startedAt: number
    updatedAt: number
    completedAt?: number | null
    error?: string | null
  } | null
  pendingQuestions: Array<{
    questionID: string
    questions: Array<{
      question: string
      header: string
      options: Array<{ label: string; description: string }>
      multiple?: boolean
    }>
  }>
}

export type TuiStreamProgress = {
  lastEventId?: string
  streamId?: string
  sawTerminal: boolean
  lastAppliedSeqByStream?: Map<string, number>
}

function createTuiIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {}
  return `tui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function parseTuiSseEventId(eventId: string): { streamId?: string; sequence?: number } {
  if (!eventId) return {}
  const colonIdx = eventId.lastIndexOf(':')
  if (colonIdx > 0) {
    const streamId = eventId.slice(0, colonIdx)
    const seq = Number(eventId.slice(colonIdx + 1))
    return {
      streamId,
      ...(Number.isInteger(seq) && seq >= 0 ? { sequence: seq } : {}),
    }
  }
  const seq = Number(eventId)
  return Number.isInteger(seq) && seq >= 0 ? { sequence: seq } : {}
}

export async function consumeTuiSseResponse(
  res: Response,
  opts: {
    onEvent: (event: string, data: JsonValue) => void
    onStreamId?: (streamId: string) => void
    onEventId?: (eventId: string, streamId?: string) => void
  },
  progress: TuiStreamProgress,
): Promise<void> {
  if (!res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const seqByStream = (progress.lastAppliedSeqByStream ??= new Map<string, number>())

  const processFrame = (frame: string) => {
    if (!frame.trim()) return
    let eventId = ''
    let event = 'message'
    const dataLines: string[] = []
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith(':')) continue
      if (line.startsWith('id:')) eventId = line.slice(3).trim()
      else if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) {
        const data = line.slice(5)
        dataLines.push(data.startsWith(' ') ? data.slice(1) : data)
      }
    }
    if (dataLines.length === 0) {
      if (eventId) progress.lastEventId = eventId
      return
    }
    const dataStr = dataLines.join('\n')
    if (dataStr === '[DONE]') {
      if (eventId) progress.lastEventId = eventId
      progress.sawTerminal = true
      return
    }
    let parsed: JsonValue = dataStr as JsonValue
    try {
      parsed = JSON.parse(dataStr) as JsonValue
    } catch {}

    const payloadObj =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, JsonValue>)
        : null
    const parsedId = parseTuiSseEventId(eventId)
    const frameStreamId =
      (typeof payloadObj?.stream_id === 'string' && payloadObj.stream_id) ||
      parsedId.streamId ||
      progress.streamId
    if (frameStreamId && progress.streamId !== frameStreamId) {
      progress.streamId = frameStreamId
      opts.onStreamId?.(frameStreamId)
    }

    const isControlResync = event === 'stream_resync_required' || event === 'stream_overflow'
    if (isControlResync) {
      if (event === 'stream_resync_required' && frameStreamId) {
        seqByStream.delete(frameStreamId)
      }
    } else if (eventId) {
      if (parsedId.sequence !== undefined) {
        const key = frameStreamId || '_default'
        const prevSeq = seqByStream.get(key) ?? -1
        if (parsedId.sequence <= prevSeq) {
          return
        }
        seqByStream.set(key, parsedId.sequence)
      }
      progress.lastEventId = eventId
      opts.onEventId?.(eventId, frameStreamId)
    }

    if (event === 'finish' || event === 'aborted') {
      progress.sawTerminal = true
    } else if (event === 'error' && payloadObj?.terminal === true) {
      progress.sawTerminal = true
    } else if (event === 'stream_status' && payloadObj) {
      const status = payloadObj.status
      if (typeof status === 'string' && TUI_TERMINAL_STREAM_STATUSES.has(status)) {
        progress.sawTerminal = true
      }
    }
    opts.onEvent(event, parsed)
  }

  while (true) {
    const { done, value } = await reader.read()
    buf += decoder.decode(value, { stream: !done })
    const frames = buf.split(/\r?\n\r?\n/)
    buf = frames.pop() || ''
    for (const frame of frames) {
      processFrame(frame)
    }
    if (done) break
  }
  if (buf.trim()) {
    processFrame(buf)
  }
}

// ── REST ───────────────────────────────────────────────────────────

export const rpc = {
  health: () => req<{ ok: boolean; version: string; tools: number }>('/health'),
  devHealth: () =>
    req<{
      ok: boolean
      gateway: {
        requests: number
        inputTokens: number
        outputTokens: number
        costUSD: number
        avgLatencyMs: number
      }
    }>('/dev/health'),
  gatewayCapabilities: () =>
    req<{
      ok: boolean
      fallbackOrder: Array<'cloud' | 'local' | 'offline'>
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
          source: string
          policy?: 'auto' | 'local-only' | 'cloud-first'
          savedModel?: string | null
          note?: string
        }
      >
    }>('/gateway/capabilities'),
  offlineCatalog: (refresh = false) =>
    req<{
      ok: boolean
      hardware: {
        totalRamGb: number
        freeRamGb: number
        freeDiskGb: number | null
        modelsDirLabel: string
      }
      catalog: Array<{
        id: string
        name: string
        purposes: string[]
        fit: 'recommended' | 'fits' | 'too-large'
        fitReason: string
        contextWindow?: number
        installed: boolean
        assignedSlots: string[]
        recommendedModelId: string
      }>
      onDiskModels?: Array<{
        name: string
        format: string
        source: string
        family: string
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
      runner?: {
        running: boolean
        runtime: 'llama-server' | 'mlx-lm' | null
        model: string | null
        host: string
        port: number
        baseURL: string
        pid: number | null
        healthy: boolean
        lastError: string | null
        availableRuntimes: Record<'llama-server' | 'mlx-lm', boolean>
      }
      downloads: Array<{
        id: string
        catalogId: string
        status: string
        progressPct: number | null
        detail: string
      }>
    }>(`/models/offline/catalog${refresh ? '?refresh=1' : ''}`),
  getOfflineCatalog: (refresh = false) =>
    rpc.offlineCatalog(refresh),
  getOfflineModelPaths: (refresh = false) =>
    req<{
      ok: boolean
      modelDirs: string[]
      scanSources: Array<{
        source: string
        label: string
        origin: 'default' | 'env' | 'config'
        exists: boolean
        modelCount: number
      }>
      onDiskModels: Array<{
        name: string
        format: string
        source: string
        family: string
        sizeBytes: number | null
        quant?: string
        suggestedRuntime: string
      }>
    }>(`/models/offline/paths${refresh ? '?refresh=1' : ''}`),
  addOfflineModelPath: (path: string) =>
    req<{
      ok: boolean
      modelDirs: string[]
      scanSources: Array<{
        source: string
        label: string
        origin: 'default' | 'env' | 'config'
        exists: boolean
        modelCount: number
      }>
      onDiskModels: Array<{
        name: string
        format: string
        source: string
        family: string
        sizeBytes: number | null
        quant?: string
        suggestedRuntime: string
      }>
    }>('/models/offline/paths', { method: 'POST', body: JSON.stringify({ path }) }),
  removeOfflineModelPath: (path: string) =>
    req<{
      ok: boolean
      removed: boolean
      modelDirs: string[]
      scanSources: Array<{
        source: string
        label: string
        origin: 'default' | 'env' | 'config'
        exists: boolean
        modelCount: number
      }>
      onDiskModels: Array<{
        name: string
        format: string
        source: string
        family: string
        sizeBytes: number | null
        quant?: string
        suggestedRuntime: string
      }>
    }>(`/models/offline/paths?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  getOfflineRunner: (probe = true) =>
    req<{
      ok: boolean
      runner: {
        running: boolean
        runtime: 'llama-server' | 'mlx-lm' | null
        model: string | null
        host: string
        port: number
        baseURL: string
        pid: number | null
        healthy: boolean
        lastError: string | null
        availableRuntimes: Record<'llama-server' | 'mlx-lm', boolean>
      }
    }>(`/models/offline/runner${probe ? '' : '?probe=0'}`),
  startOfflineRunner: (body: {
    runtime: 'llama-server' | 'mlx-lm'
    model: string
    port?: number
  }) =>
    req<{ ok: boolean; runner: { running: boolean; baseURL: string; model: string | null } }>(
      '/models/offline/runner/start',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  stopOfflineRunner: () =>
    req<{ ok: boolean; runner: { running: boolean } }>('/models/offline/runner/stop', {
      method: 'POST',
    }),
  startOfflineDownload: (body: {
    catalogId: string
    method?: 'auto' | 'ollama' | 'gguf'
    assignSlots?: string[]
    assignPolicy?: 'auto' | 'local-only' | 'cloud-first'
  }) =>
    req<{ ok: boolean; job: { id: string; catalogId: string; status: string } }>(
      '/models/offline/download',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  cancelOfflineDownload: (id: string) =>
    req<{ ok: boolean }>(`/models/offline/downloads/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }),
  assignCapabilitySlot: (body: {
    slot: string
    model?: string | null
    policy?: 'auto' | 'local-only' | 'cloud-first'
  }) =>
    req<{ ok: boolean; slot: string; model: string | null; policy: string }>(
      '/models/offline/assign',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  deleteOfflineModel: (id: string, source?: 'gguf' | 'ollama') =>
    req<{ ok: boolean; removed: boolean }>(
      `/models/offline/${encodeURIComponent(id)}${source ? `?source=${source}` : ''}`,
      { method: 'DELETE' },
    ),

  listSessions: () => req<Session[]>('/session'),
  createSession: (
    body: Partial<
      Pick<Session, 'title' | 'model' | 'parentID' | 'agent' | 'cwd' | 'projectId' | 'workspaceId'>
    > & {
      projectName?: string
      targetFolder?: string
    } = {},
  ) => req<Session>('/session', { method: 'POST', body: JSON.stringify(body) }),
  getSession: (id: string) => req<Session>(`/session/${id}`),
  deleteSession: (id: string) => req<{ ok: boolean }>(`/session/${id}`, { method: 'DELETE' }),
  getMessages: (id: string) => req<Message[]>(`/session/${id}/message`),
  getTodos: (id: string) => req<Todo[]>(`/session/${id}/todo`),
  setTodos: (id: string, todos: Partial<Todo>[]) =>
    req<Todo[]>(`/session/${id}/todo`, { method: 'POST', body: JSON.stringify(todos) }),
  listTools: () => req<ToolInfo[]>('/tools'),
  checkPermission: (body: PermissionRequest) =>
    req<PermissionDecision>('/permission/check', { method: 'POST', body: JSON.stringify(body) }),
  queuePrompt: (id: string, prompt: string) =>
    req<{ position: number }>(`/session/${id}/queue`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),
  getQueue: (id: string) => req<string[]>(`/session/${id}/queue`),
  clearQueue: (id: string) =>
    req<{ cleared: number }>(`/session/${id}/queue`, { method: 'DELETE' }),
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
  revertSession: (id: string, messageID?: string) =>
    req<{ ok: boolean; reverted: number; files: string[] }>(`/session/${id}/revert`, {
      method: 'POST',
      body: JSON.stringify(messageID ? { messageID } : {}),
    }),
  abortPrompt: (id: string) =>
    req<{ ok: boolean }>(`/session/${encodeURIComponent(id)}/abort`, { method: 'POST' }).catch(
      () => ({ ok: false }) as { ok: boolean },
    ),
  listSnapshots: (id: string) =>
    req<
      Array<{
        id: string
        sessionID: string
        messageID: string | null
        path: string
        existedBefore: boolean
        createdAt: number
      }>
    >(`/session/${id}/snapshots`),
  getSnapshot: (id: string, snapshotId: string) =>
    req<{
      path: string
      snapshotContent: string | null
      currentContent: string | null
      existedBefore: boolean
    }>(`/session/${id}/snapshots/${snapshotId}`),
  exportSession: async (id: string, format: 'md' | 'json' = 'md'): Promise<string> => {
    const res = await fetch(`${getBaseUrl()}/session/${id}/export?format=${format}`, {
      headers: authHeaders(),
    })
    if (res.status === 401) throw new Error('unauthorized')
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    return await res.text()
  },
  listJobs: (sessionId: string) => req<Job[]>(`/session/${encodeURIComponent(sessionId)}/jobs`),
  listAllJobs: () => req<Job[]>('/jobs'),
  getJob: (id: string) => req<Job>(`/job/${encodeURIComponent(id)}`),
  cancelJob: (id: string) => req<Job>(`/job/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  listFindings: (params: { status?: string; limit?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.status) q.set('status', params.status)
    if (params.limit) q.set('limit', String(params.limit))
    const qs = q.toString() ? `?${q}` : ''
    return req<Finding[]>(`/finding${qs}`)
  },
  resolveFinding: (id: string) =>
    req<Finding>(`/finding/${encodeURIComponent(id)}/resolve`, { method: 'POST' }),
  // ── Knowledge Graph (H2-1 Memory v2 read + H3-E mutations) ────
  getKnowledgeGraph: (limit = 100) => req<KnowledgeGraph>(`/knowledge/graph?limit=${limit}`),
  getLearningGraph: (limit = 100) => req<KnowledgeGraph>(`/learning/graph?limit=${limit}`),
  touchKnowledge: (id: string) =>
    req<GraphNode>(`/knowledge/${encodeURIComponent(id)}/touch`, { method: 'POST' }),
  seedKnowledge: (body: {
    title: string
    content: string
    tier?: string
    tags?: string[]
    sessionID?: string
  }) => req<GraphNode>('/knowledge', { method: 'POST', body: JSON.stringify(body) }),
  promoteFinding: (id: string, tier?: string) =>
    req<{ finding: Finding; entry: GraphNode }>(`/finding/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify(tier ? { tier } : {}),
    }),
  deleteKnowledge: (id: string) =>
    req<{ ok: boolean; id: string }>(`/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getConfig: (cwd?: string) =>
    req<MiraConfig>(cwd ? `/config?cwd=${encodeURIComponent(cwd)}` : '/config'),
  patchConfig: (patch: Partial<MiraConfig>, cwd?: string) =>
    req<MiraConfig>(cwd ? `/config?cwd=${encodeURIComponent(cwd)}` : '/config', {
      method: 'PATCH',
      body: JSON.stringify({ patch }),
    }),
  getConfigSchema: () => req<{ properties?: Record<string, { type: string }> }>('/config/schema'),
  listProviders: () => req<ProviderEntry[]>('/providers'),
  testProvider: (id: string) =>
    req<{ ok: boolean; latencyMs?: number; error?: string }>(
      `/providers/${encodeURIComponent(id)}/test`,
      { method: 'POST' },
    ),
  removeProvider: (id: string) =>
    req<{ ok: boolean }>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listMcp: () => req<MCPServerEntry[]>('/mcp'),
  listMcpMarketplace: (q: string, limit = 5) =>
    req<{ query: string; count: number; servers: MarketplaceServer[] }>(
      `/mcp/marketplace?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
  addMcpFromMarketplace: (name: string) =>
    req<MCPServerEntry>(`/mcp/marketplace/${encodeURIComponent(name)}`, { method: 'POST' }),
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
  listAgents: () => req<AgentEntry[]>('/agents'),
  listSkills: () => req<string[] | Array<{ name: string; description: string }>>('/skills'),
  listCommands: () => req<string[] | Array<{ name: string; description: string }>>('/commands'),
  getWorkspaceTree: (cwd?: string, projectId?: string) => {
    const params = new URLSearchParams()
    if (cwd) params.set('cwd', cwd)
    if (projectId) params.set('projectId', projectId)
    const qs = params.toString()
    return req<{
      files: Array<{ path: string; isDir: boolean; size: number; mtime: number }> | string[]
    }>(qs ? `/workspace/tree?${qs}` : '/workspace/tree').then((r) => {
      const files = (r as { files: unknown }).files as Array<string | { path: string }>
      if (!Array.isArray(files)) return []
      return files.map((f) => (typeof f === 'string' ? f : f.path))
    })
  },
  getPermission: (cwd?: string) =>
    req<Record<string, JsonValue>>(
      cwd ? `/permission?cwd=${encodeURIComponent(cwd)}` : '/permission',
    ),
  getTerminalStatus: () => req<{ enabled: boolean; sandbox: boolean; ws: string }>('/terminal'),

  // ── Mira Score GA (H2-2) — per-session score + trace (port from web/src/api/client.ts:736-818) ──
  getScore: (sessionID: string) =>
    req<ScoreData>(`/learning/score?sessionID=${encodeURIComponent(sessionID)}`),
  getScoreBadgeUrl: (sessionID: string) =>
    `${baseUrl()}/learning/score?sessionID=${encodeURIComponent(sessionID)}&format=badge`,
  getScoreMarkdown: async (sessionID: string): Promise<string> => {
    const res = await fetch(
      `${baseUrl()}/learning/score?sessionID=${encodeURIComponent(sessionID)}&format=markdown`,
      {
        headers: authHeaders(),
      },
    )
    if (res.status === 401) throw new ApiError(401, 'unauthorized')
    if (!res.ok) throw new ApiError(res.status, `score markdown ${res.status}`)
    return res.text()
  },
  getTrace: (sessionID: string) =>
    req<TraceData>(`/learning/trace?sessionID=${encodeURIComponent(sessionID)}`),
  listTelemetryTraces: (sessionID?: string, limit = 25) => {
    const q = new URLSearchParams()
    if (sessionID) q.set('sessionID', sessionID)
    q.set('limit', String(limit))
    return req<{ traces: GenAITraceSummary[]; count: number }>(`/telemetry/traces?${q.toString()}`)
  },
  replayTrace: (traceId: string, overrideModel?: string) =>
    req<TraceReplayReport>(`/telemetry/traces/${encodeURIComponent(traceId)}/replay`, {
      method: 'POST',
      body: JSON.stringify(overrideModel ? { overrideModel } : {}),
    }),
  getWorkspaceImpact: (file: string, cwd?: string) => {
    const q = new URLSearchParams({ file })
    if (cwd) q.set('cwd', cwd)
    return req<BlastRadiusResponse>(`/workspace/impact?${q.toString()}`)
  },
  getRepoMap: (cwd?: string, maxTokens = 1800) => {
    const q = new URLSearchParams({ maxTokens: String(maxTokens) })
    if (cwd) q.set('cwd', cwd)
    return req<{ cwd: string; totalFiles: number; includedFiles: number; rendered: string }>(
      `/workspace/repo-map?${q.toString()}`,
    )
  },

  // ── Eval Badge (P1-4) — per-model eval (GET /eval/model/:model) ──
  getModelEval: (model: string): Promise<ModelEval> =>
    req<{
      model?: string
      successRate?: number | null
      sessions?: number
      lastEvalAt?: string
    }>(`/eval/model/${encodeURIComponent(model)}`).then((d) => ({
      model: d.model ?? model,
      score: d.successRate != null ? Math.round(d.successRate * 100) : 0,
      successRate: d.successRate ?? undefined,
      sessions: d.sessions ?? 0,
      lastEvalAt: d.lastEvalAt ?? undefined,
    })),

  // ── Autopilot (P1-5) — scheduler status, eval delta, pending patches ──
  getLearningSchedulerStatus: (): Promise<SchedulerStatus> =>
    req<{ scheduler?: SchedulerStatus } & SchedulerStatus>('/learning/status')
      .then((r) => {
        const s = (r as { scheduler?: SchedulerStatus }).scheduler
        const src = s && typeof s === 'object' ? s : r
        const paused = Boolean(r.paused ?? src.paused)
        const status =
          typeof r.status === 'string'
            ? r.status
            : src.running && src.running.length > 0
              ? 'running'
              : paused
                ? 'paused'
                : src.started
                  ? 'idle'
                  : 'stopped'
        const lastTimestamps = Object.values(src.lastRun ?? {}).filter(
          (v): v is number => typeof v === 'number' && v > 0,
        )
        const lastMs = lastTimestamps.length ? Math.max(...lastTimestamps) : null
        const patchLast =
          src.lastRun?.patching ?? src.lastRun?.improvement ?? src.lastRun?.online ?? null
        const patchInterval =
          src.intervals?.patchingMs ??
          src.intervals?.improvementMs ??
          src.intervals?.onlineMs ??
          null
        const nextMs = patchLast && patchInterval ? patchLast + patchInterval : null
        const cycleHistory = Array.isArray(r.cycleHistory)
          ? r.cycleHistory
          : Array.isArray(src.cycleHistory)
            ? src.cycleHistory
            : undefined
        return {
          ...src,
          status,
          paused,
          lastRunAt: r.lastRunAt ?? src.lastRunAt ?? (lastMs ? new Date(lastMs).toISOString() : null),
          nextRunAt: r.nextRunAt ?? src.nextRunAt ?? (nextMs ? new Date(nextMs).toISOString() : null),
          assignedWorkspaceId: r.assignedWorkspaceId ?? src.assignedWorkspaceId ?? null,
          assignedWorkspaceValid: r.assignedWorkspaceValid ?? src.assignedWorkspaceValid,
          assignedWorkspaceReason: r.assignedWorkspaceReason ?? src.assignedWorkspaceReason ?? null,
          assignedWorkspaceBaseBranch:
            r.assignedWorkspaceBaseBranch ?? src.assignedWorkspaceBaseBranch ?? null,
          ...(cycleHistory ? { cycleHistory } : {}),
        } as SchedulerStatus
      })
      .catch(() => ({ status: 'idle' })),

  triggerLearning: (kind: 'online' | 'consolidation' | 'maintenance' | 'patching' = 'patching') =>
    req<{ ok?: boolean; trigger?: string; result?: unknown; status?: SchedulerStatus; error?: string }>(
      '/learning/trigger',
      { method: 'POST', body: JSON.stringify({ kind }) },
    ),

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

  getLearningLastEvalDelta: (): Promise<EvalDelta> =>
    req<EvalDelta & { score?: number; previousScore?: number; delta?: number }>('/learning/score')
      .then((r) => ({
        delta: typeof r.delta === 'number' ? r.delta : 0,
        sessionID: (r as { sessionID?: string }).sessionID ?? '',
        previousScore:
          typeof (r as { previousScore?: number }).previousScore === 'number'
            ? (r as { previousScore?: number }).previousScore
            : undefined,
        currentScore:
          typeof (r as { score?: number }).score === 'number'
            ? (r as { score?: number }).score
            : undefined,
      }))
      .catch(() => ({ delta: 0, sessionID: '' })),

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
          risk?: string
          riskScore?: number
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
          heldOutScore?: number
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
          score: g.heldOutScore,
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
          severity: p.risk,
          score: p.riskScore,
        })
      }
    }
    return out
  },

  approvePatch: async (
    id: string,
    opts?: { expectedHash?: string | null; source?: 'approval' | 'generation' },
  ): Promise<{ ok: boolean }> => {
    const isGen = opts?.source === 'generation' || id.startsWith('gen_')
    const body = JSON.stringify(opts?.expectedHash ? { expectedHash: opts.expectedHash } : {})
    if (isGen) {
      const res = await req<{ ok: boolean; error?: string }>(
        `/evolution/generations/${encodeURIComponent(id)}/promote`,
        { method: 'POST', body },
      )
      if (!res.ok) throw new Error(res.error ?? `Failed to promote generation ${id}`)
      return { ok: true }
    }
    const res = await req<{ ok?: boolean; approved?: boolean; reason?: string }>(
      `/evolution/approve/${encodeURIComponent(id)}`,
      { method: 'POST', body },
    )
    if (res.approved === false) {
      throw new Error(res.reason ?? `Approval rejected for ${id}`)
    }
    return { ok: true }
  },

  denyPatch: async (
    id: string,
    opts?: { reason?: string; source?: 'approval' | 'generation' },
  ): Promise<{ ok: boolean }> => {
    const isGen = opts?.source === 'generation' || id.startsWith('gen_')
    const reason = opts?.reason?.trim() || 'Denied by human operator in TUI'
    if (isGen) {
      const res = await req<{ ok?: boolean; error?: string }>(
        `/evolution/generations/${encodeURIComponent(id)}/reject`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      )
      if (!res.ok) throw new Error(res.error ?? `Failed to reject generation ${id}`)
      return { ok: true }
    }
    const res = await req<{ ok?: boolean; denied?: boolean; reason?: string; error?: string }>(
      `/evolution/deny/${encodeURIComponent(id)}`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    )
    if (res.denied === false) {
      throw new Error(res.reason ?? res.error ?? `Denial rejected for ${id}`)
    }
    return { ok: true }
  },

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
      }>
    }>('/evolution/drift'),

  replayEvolutionDrift: (opts?: { force?: boolean }) =>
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

  exportDpoDataset: async (limit = 500): Promise<{ exported: number; content: string }> => {
    const res = await fetch(
      `${getBaseUrl()}/admin/training/dpo?limit=${encodeURIComponent(String(limit))}`,
      { headers: authHeaders() },
    )
    if (res.status === 401) throw new Error('unauthorized')
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    const exported = Number(res.headers.get('X-Exported') ?? '0') || 0
    const content = await res.text()
    return { exported, content }
  },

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
      { method: 'POST', body: JSON.stringify(ttlMs !== undefined ? { ttlMs } : {}) },
    ),

  revokeL5Lease: async (
    workspaceOrLeaseId: string,
    reason = 'Revoked by operator in TUI',
  ): Promise<{ ok: boolean; revoked: boolean }> =>
    req<{ ok: boolean; revoked: boolean }>(
      `/workspaces/mira-dev/${encodeURIComponent(workspaceOrLeaseId)}/revoke`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    ),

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
    const res = await req<AutopilotWorkspaceState & { ok?: boolean; error?: string }>(
      '/autopilot/workspace',
      {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          ...(opts?.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
        }),
      },
    )
    return {
      workspaceId: res.workspaceId ?? null,
      baseBranch: res.baseBranch ?? null,
      valid: true,
      workspace: res.workspace ?? null,
    }
  },

  listWorkspaces: async (): Promise<Array<{ id: string; path: string; name?: string }>> => {
    const res = await req<{ workspaces?: Array<{ id: string; path: string; name?: string }> }>(
      '/workspaces',
    )
    return Array.isArray(res.workspaces) ? res.workspaces : []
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

  listEngines: async (): Promise<EngineInfo[]> => {
    const res = await req<{ engines?: EngineInfo[] }>('/engines')
    return Array.isArray(res.engines) ? res.engines : []
  },

  getEnginesHealth: () =>
    req<{ ok: boolean; count: number; health: Record<string, EngineHealthReport>; timestamp?: number }>(
      '/engines/health',
    ),

  getEngineHealth: (id: string) =>
    req<{ ok: boolean; id: string; health: EngineHealthReport }>(
      `/engines/${encodeURIComponent(id)}/health`,
    ),

  benchmarkEngine: (id: string) =>
    req<{ ok: boolean; id: string; benchmark: EngineBenchmarkReport }>(
      `/engines/${encodeURIComponent(id)}/benchmark`,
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
  }) =>
    req<{ ok: boolean; canaryId: string; candidateId: string; traffic: number }>(
      '/canary/start',
      { method: 'POST', body: JSON.stringify(input) },
    ),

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

  listPlaybooks: async (): Promise<PlaybookSummary[]> => {
    const res = await req<{ playbooks?: PlaybookSummary[] }>('/playbooks')
    return res.playbooks ?? []
  },

  listPendingPlaybookApprovals: async (): Promise<PlaybookPendingApproval[]> => {
    const res = await req<
      | { pending?: PlaybookPendingApproval[]; approvals?: PlaybookPendingApproval[] }
      | PlaybookPendingApproval[]
    >('/playbooks/approvals/pending')
    if (Array.isArray(res)) return res
    return res.pending ?? res.approvals ?? []
  },

  decidePlaybookRevision: async (
    id: string,
    version: string,
    action: 'approve' | 'reject' | 'suspend' | 'restore' | 'request_changes',
    rationale: string,
  ): Promise<{ ok: boolean }> =>
    req<{ ok: boolean }>(
      `/playbooks/${encodeURIComponent(id)}/revisions/${encodeURIComponent(version)}/decision`,
      { method: 'POST', body: JSON.stringify({ action, rationale }) },
    ),

  listMissions: async (): Promise<MissionSummary[]> => {
    const res = await req<MissionSummary[] | { missions?: MissionSummary[] }>('/missions')
    if (Array.isArray(res)) return res
    return res.missions ?? []
  },

  getMissionProof: async (sessionId: string): Promise<MissionProof> =>
    req<MissionProof>(`/missions/${encodeURIComponent(sessionId)}/proof`),

  exportProposalMarkdown: async (id: string): Promise<string> => {
    const res = await fetch(
      `${getBaseUrl()}/evolution/proposals/${encodeURIComponent(id)}/github-markdown`,
      { headers: authHeaders() },
    )
    if (res.status === 401) throw new Error('unauthorized')
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    return await res.text()
  },

  checkGuardrails: (body: { tool: string; args?: Record<string, JsonValue>; sessionID?: string }) =>
    req<{ decision: 'allow' | 'deny' | 'warn'; reason?: string; tool: string; sessionID: string }>(
      '/guardrails/check',
      { method: 'POST', body: JSON.stringify(body) },
    ),

  getStreamStatus: (id: string, opts: { streamId?: string; idempotencyKey?: string } = {}) => {
    const q = new URLSearchParams()
    if (opts.streamId) q.set('streamId', opts.streamId)
    if (opts.idempotencyKey) q.set('idempotencyKey', opts.idempotencyKey)
    const qs = q.toString() ? `?${q.toString()}` : ''
    return req<StreamStatusSnapshot>(`/session/${encodeURIComponent(id)}/stream/status${qs}`)
  },

  streamPrompt: async (
    id: string,
    prompt: string,
    opts: {
      model?: string
      idempotencyKey?: string
      onEvent: (event: string, data: JsonValue) => void
      onStreamId?: (streamId: string) => void
      onEventId?: (eventId: string, streamId?: string) => void
      signal?: AbortSignal
    },
  ) => {
    const idempotencyKey = opts.idempotencyKey || createTuiIdempotencyKey()
    const sendPromptPost = async () => {
      const res = await fetch(`${getBaseUrl()}/session/${encodeURIComponent(id)}/prompt`, {
        method: 'POST',
        headers: {
          ...authHeaders({
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'Idempotency-Key': idempotencyKey,
          }),
        },
        body: JSON.stringify({ prompt, model: opts.model, idempotencyKey }),
        signal: opts.signal,
      })
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        let code: string | undefined
        let msg = `prompt failed ${res.status}: ${t}`
        try {
          const parsed = JSON.parse(t) as { code?: string; error?: string; message?: string }
          if (typeof parsed.code === 'string') code = parsed.code
          if (typeof parsed.error === 'string' && parsed.error)
            msg = `${res.status} ${parsed.error}`
          else if (typeof parsed.message === 'string' && parsed.message)
            msg = `${res.status} ${parsed.message}`
        } catch {}
        throw new ApiError(res.status, msg, t, code)
      }
      return res
    }

    const progress: TuiStreamProgress = {
      lastEventId: undefined,
      streamId: undefined,
      sawTerminal: false,
      lastAppliedSeqByStream: new Map(),
    }
    let initialErr: unknown = null

    const runInitial = async () => {
      const res = await sendPromptPost()
      if (!res.body) {
        const t = await res.text()
        opts.onEvent('text_delta', t as JsonValue)
        progress.sawTerminal = true
        return
      }
      await consumeTuiSseResponse(res, opts, progress)
    }

    try {
      await runInitial()
    } catch (err) {
      if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') throw err
      if (err instanceof ApiError) throw err
      initialErr = err
      if (!progress.lastEventId) {
        const statusCheck = await rpc.getStreamStatus(id, { idempotencyKey }).catch(() => null)
        if (statusCheck?.activeStream) {
          progress.streamId = statusCheck.activeStream.streamId
          opts.onStreamId?.(statusCheck.activeStream.streamId)
          if (TUI_TERMINAL_STREAM_STATUSES.has(statusCheck.activeStream.status)) {
            opts.onEvent('stream_resync_required', {
              stream_id: statusCheck.activeStream.streamId,
              message_id: statusCheck.activeStream.messageId,
              reason:
                statusCheck.activeStream.status === 'interrupted'
                  ? 'server_restarted'
                  : 'idempotent_replay',
              current_status: statusCheck.activeStream.status,
              last_sequence: statusCheck.activeStream.currentSequence,
            })
            opts.onEvent('stream_status', {
              stream_id: statusCheck.activeStream.streamId,
              message_id: statusCheck.activeStream.messageId,
              status: statusCheck.activeStream.status,
            })
            progress.sawTerminal = true
            return
          }
          progress.lastEventId = `${statusCheck.activeStream.streamId}:0`
          initialErr = null
        } else {
          await new Promise((r) => setTimeout(r, 300))
          if (opts.signal?.aborted) throw err
          try {
            await runInitial()
            initialErr = null
          } catch (retryErr) {
            if (opts.signal?.aborted || (retryErr as Error)?.name === 'AbortError') throw retryErr
            if (retryErr instanceof ApiError) throw retryErr
            initialErr = retryErr
          }
        }
      }
    }

    let attempt = 0
    while (
      !progress.sawTerminal &&
      !opts.signal?.aborted &&
      (progress.lastEventId || progress.streamId) &&
      attempt < 3
    ) {
      attempt++
      await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1)))
      if (opts.signal?.aborted) break
      const cursor = progress.lastEventId ?? `${progress.streamId}:0`
      try {
        const resumed = await rpc.resumeStream(id, cursor, {
          streamId: progress.streamId,
          onEvent: opts.onEvent,
          onStreamId: opts.onStreamId,
          onEventId: opts.onEventId,
          signal: opts.signal,
          progress,
        })
        initialErr = null
        if (resumed.notFound) break
      } catch (err) {
        if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') break
        initialErr = err
        if (
          err instanceof ApiError &&
          (err.status === 400 || err.status === 404 || err.status === 409)
        ) {
          break
        }
      }
    }
    if (!progress.sawTerminal && !opts.signal?.aborted) {
      const statusCheck = await rpc
        .getStreamStatus(id, { streamId: progress.streamId, idempotencyKey })
        .catch(() => null)
      const active = statusCheck?.activeStream
      if (active && TUI_TERMINAL_STREAM_STATUSES.has(active.status)) {
        opts.onEvent('stream_resync_required', {
          stream_id: active.streamId,
          message_id: active.messageId,
          reason: active.status === 'interrupted' ? 'server_restarted' : 'stream_terminal',
          current_status: active.status,
          last_sequence: active.currentSequence,
        })
        opts.onEvent('stream_status', {
          stream_id: active.streamId,
          message_id: active.messageId,
          status: active.status,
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

  resumeStream: async (
    id: string,
    lastEventId: string,
    opts: {
      streamId?: string
      onEvent: (event: string, data: JsonValue) => void
      onStreamId?: (streamId: string) => void
      onEventId?: (eventId: string, streamId?: string) => void
      signal?: AbortSignal
      progress?: TuiStreamProgress
    },
  ): Promise<TuiStreamProgress & { notFound?: boolean }> => {
    const progress: TuiStreamProgress = opts.progress ?? {
      lastEventId,
      streamId: opts.streamId,
      sawTerminal: false,
      lastAppliedSeqByStream: new Map(),
    }
    const q = new URLSearchParams()
    if (lastEventId) q.set('lastEventId', lastEventId)
    if (opts.streamId) q.set('streamId', opts.streamId)
    const res = await fetch(
      `${getBaseUrl()}/session/${encodeURIComponent(id)}/stream?${q.toString()}`,
      {
        method: 'GET',
        headers: {
          ...authHeaders({
            Accept: 'text/event-stream',
            ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
          }),
        },
        signal: opts.signal,
      },
    )
    if (res.status === 404) {
      return { ...progress, notFound: true }
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      let code: string | undefined
      try {
        const parsed = JSON.parse(t) as { code?: string }
        if (typeof parsed.code === 'string') code = parsed.code
      } catch {}
      throw new ApiError(res.status, `resume failed ${res.status}: ${t}`, t, code)
    }
    if (!res.body) return progress
    await consumeTuiSseResponse(res, opts, progress)
    return progress
  },

  attachStream: async (
    id: string,
    opts: {
      streamId: string
      lastEventId?: string
      onEvent: (event: string, data: JsonValue) => void
      onStreamId?: (streamId: string) => void
      onEventId?: (eventId: string, streamId?: string) => void
      signal?: AbortSignal
    },
  ): Promise<void> => {
    const progress: TuiStreamProgress = {
      lastEventId: opts.lastEventId || `${opts.streamId}:0`,
      streamId: opts.streamId,
      sawTerminal: false,
      lastAppliedSeqByStream: new Map(),
    }
    let lastErr: unknown = null
    for (
      let attempt = 0;
      attempt < 4 && !progress.sawTerminal && !opts.signal?.aborted;
      attempt++
    ) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1)))
        if (opts.signal?.aborted) break
      }
      const cursor = progress.lastEventId ?? `${opts.streamId}:0`
      try {
        const res = await rpc.resumeStream(id, cursor, {
          streamId: opts.streamId,
          onEvent: opts.onEvent,
          onStreamId: opts.onStreamId,
          onEventId: opts.onEventId,
          signal: opts.signal,
          progress,
        })
        lastErr = null
        if (res.notFound) break
      } catch (err) {
        if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') throw err
        lastErr = err
        if (
          err instanceof ApiError &&
          (err.status === 400 || err.status === 404 || err.status === 409)
        ) {
          break
        }
      }
    }
    if (!progress.sawTerminal && !opts.signal?.aborted) {
      const statusCheck = await rpc
        .getStreamStatus(id, { streamId: opts.streamId })
        .catch(() => null)
      const active = statusCheck?.activeStream
      if (active && TUI_TERMINAL_STREAM_STATUSES.has(active.status)) {
        opts.onEvent('stream_resync_required', {
          stream_id: active.streamId,
          message_id: active.messageId,
          reason: active.status === 'interrupted' ? 'server_restarted' : 'stream_terminal',
          current_status: active.status,
          last_sequence: active.currentSequence,
        })
        opts.onEvent('stream_status', {
          stream_id: active.streamId,
          message_id: active.messageId,
          status: active.status,
        })
        progress.sawTerminal = true
        return
      }
      const msg = lastErr instanceof Error ? lastErr.message : 'Unable to reattach to active stream'
      throw new ApiError(503, msg, '', 'STREAM_RECOVERY_EXHAUSTED')
    }
  },
}

// ── WebSocket — GlobalBus → TUI (no polling) ─────────────────────

export type WSGapInfo = {
  expected: number
  received: number
  reset: boolean
}

export { WS_CLOSE_UNAUTHORIZED }
export const MAX_WS_EVENT_BYTES = 256 * 1024

export type WSEvents = {
  open: () => void
  event: (e: BusEvent) => void
  gap: (info: WSGapInfo) => void
  close: () => void
  unauthorized: (info: { code: number; reason: string }) => void
  error: (err: Event) => void
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  return text.length
}

export function validateBusEvent(raw: string): BusEvent | null {
  const res = safeParseWsServerEvent(raw, MAX_WS_EVENT_BYTES)
  if (!res.ok) return null
  const record = res.data
  const sessionID = typeof record.sessionID === 'string' ? record.sessionID : undefined
  const sequence = typeof record.sequence === 'number' ? record.sequence : undefined
  const timestamp = typeof record.timestamp === 'number' ? record.timestamp : Date.now()
  return {
    type: record.type as BusEventType,
    ...(sessionID !== undefined ? { sessionID } : {}),
    payload: (record.payload ?? null) as JsonValue,
    ...(sequence !== undefined ? { sequence } : {}),
    timestamp,
  }
}

function wsUrl(path: string): string {
  const base = getBaseUrl()
  const suffix = path.startsWith('/') ? path : `/${path}`
  if (!base) {
    const proto =
      typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const host =
      typeof window !== 'undefined' ? window.location.host : new URL(defaultApiUrl()).host
    return `${proto}//${host}${suffix}`
  }
  try {
    const u = new URL(base)
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${u.host}${suffix}`
  } catch {
    const u = new URL(defaultApiUrl())
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${u.host}${suffix}`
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

  function detachAndClose(target: WebSocket | null) {
    if (!target) return
    target.onopen = null
    target.onmessage = null
    target.onclose = null
    target.onerror = null
    try {
      target.close()
    } catch {}
  }

  function doConnect(): WebSocket {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return ws
    }
    detachAndClose(ws)
    const sock = new WebSocket(wsUrl('/'))
    ws = sock
    sock.onopen = () => {
      if (ws !== sock) return
      const t = getToken()
      if (t) sock.send(JSON.stringify({ type: 'auth', token: t }))
      handlers.open?.()
    }
    sock.onmessage = (ev) => {
      if (ws !== sock) return
      const raw = (ev as MessageEvent).data
      if (typeof raw !== 'string') return
      const data = validateBusEvent(raw)
      if (!data) return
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
    sock.onclose = (ev) => {
      if (ws !== sock) return
      ws = null
      const code = typeof (ev as CloseEvent)?.code === 'number' ? (ev as CloseEvent).code : 1000
      const reason =
        typeof (ev as CloseEvent)?.reason === 'string' ? (ev as CloseEvent).reason : ''
      if (code === WS_CLOSE_UNAUTHORIZED) {
        clearTokenOn401()
        handlers.unauthorized?.({ code, reason: reason || 'unauthorized' })
      }
      handlers.close?.()
    }
    sock.onerror = (e) => {
      if (ws !== sock) return
      handlers.error?.(e as Event)
    }
    return sock
  }

  let listenersAttached = false
  const onTokenChange = () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      const t = getToken()
      try {
        if (t) ws.send(JSON.stringify({ type: 'auth', token: t }))
        else detachAndClose(ws)
      } catch {}
    }
  }
  function attachTokenListeners() {
    if (listenersAttached || typeof window === 'undefined') return
    window.addEventListener('mira:auth-invalid', onTokenChange)
    window.addEventListener('mira:token-change', onTokenChange)
    listenersAttached = true
  }
  function detachTokenListeners() {
    if (!listenersAttached || typeof window === 'undefined') return
    window.removeEventListener('mira:auth-invalid', onTokenChange)
    window.removeEventListener('mira:token-change', onTokenChange)
    listenersAttached = false
  }

  return {
    get ws() {
      return ws
    },
    connect() {
      attachTokenListeners()
      return doConnect()
    },
    disconnect() {
      detachTokenListeners()
      const target = ws
      ws = null
      detachAndClose(target)
    },
    reconnect() {
      attachTokenListeners()
      const target = ws
      ws = null
      detachAndClose(target)
      return doConnect()
    },
    send(msg: JsonValue) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    },
  }
}

export function createTerminalSocket(handlers: {
  onConnected?: (payload: JsonValue) => void
  onOutput?: (stream: string, data: string) => void
  onExit?: (code: number) => void
  onClose?: (info?: { code: number; reason: string; unauthorized: boolean }) => void
  onUnauthorized?: (reason: string) => void
  onError?: (err: Event) => void
}): {
  connect: () => WebSocket
  sendInput: (data: string) => void
  sendResize: (cols: number, rows: number) => void
  disconnect: () => void
  get ws(): WebSocket | null
} {
  let ws: WebSocket | null = null
  return {
    get ws() {
      return ws
    },
    connect() {
      if (ws) {
        ws.onopen = null
        ws.onmessage = null
        ws.onclose = null
        ws.onerror = null
        try {
          ws.close()
        } catch {}
      }
      const sock = new WebSocket(wsUrl('/terminal'))
      ws = sock
      sock.onopen = () => {
        if (ws !== sock) return
        const t = getToken()
        if (t) sock.send(JSON.stringify({ type: 'auth', token: t }))
      }
      sock.onmessage = (ev) => {
        if (ws !== sock) return
        const raw = (ev as MessageEvent).data
        if (typeof raw !== 'string' || byteLength(raw) > MAX_WS_EVENT_BYTES) return
        try {
          const m = JSON.parse(raw) as {
            type?: unknown
            payload?: Record<string, JsonValue>
          }
          if (!m || typeof m !== 'object' || typeof m.type !== 'string') return
          if (m.type === 'terminal.connected') handlers.onConnected?.(m.payload as JsonValue)
          else if (m.type === 'terminal.output')
            handlers.onOutput?.(
              String(m.payload?.stream ?? 'stdout'),
              String(m.payload?.data ?? ''),
            )
          else if (m.type === 'terminal.exit') handlers.onExit?.(Number(m.payload?.code ?? 0))
        } catch {}
      }
      sock.onclose = (ev) => {
        if (ws !== sock) return
        ws = null
        const code = typeof (ev as CloseEvent)?.code === 'number' ? (ev as CloseEvent).code : 1000
        const reason =
          typeof (ev as CloseEvent)?.reason === 'string' ? (ev as CloseEvent).reason : ''
        const unauthorized = code === WS_CLOSE_UNAUTHORIZED
        if (unauthorized) {
          clearTokenOn401()
          handlers.onUnauthorized?.(reason || 'unauthorized')
        }
        handlers.onClose?.({ code, reason, unauthorized })
      }
      sock.onerror = (e) => {
        if (ws !== sock) return
        handlers.onError?.(e as Event)
      }
      return sock
    },
    sendInput(data: string) {
      if (ws?.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'terminal.input', data }))
    },
    sendResize(cols: number, rows: number) {
      if (ws?.readyState === WebSocket.OPEN && cols > 0 && rows > 0)
        ws.send(JSON.stringify({ type: 'terminal.resize', cols, rows }))
    },
    disconnect() {
      const target = ws
      ws = null
      if (target) {
        target.onopen = null
        target.onmessage = null
        target.onclose = null
        target.onerror = null
        try {
          target.close()
        } catch {}
      }
    },
  }
}

/** Add or update a permission rule for a tool pattern */
export async function addPermissionRule(
  tool: string,
  pattern: string,
  action: 'allow' | 'deny' | 'ask',
): Promise<MiraConfig> {
  return rpc.patchConfig({ permission: { [tool]: { [pattern]: action } } })
}

export function createMiraClient() {
  return {
    rpc,
    createSocket,
    createTerminalSocket,
    getToken,
    setToken,
    getApiUrl,
    setApiUrl,
    clearApiUrl,
    validateToken,
    clearTokenOn401,
    baseUrl,
    ApiError,
    addPermissionRule,
  }
}

export default rpc
