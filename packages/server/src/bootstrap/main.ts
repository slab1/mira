/**
 * Mira Server — Main Entry
 *
 * Architecture (Better-than-Mira):
 *   Clients (TUI/Web/VSCode) ──RPC/WebSocket──► Server
 *     ├─ SessionPrompt.loop  — LLM.stream → tool-call → execute → finish-step → doom-loop → compaction
 *     ├─ Tool Registry (22+ tools, Zod schemas)
 *     ├─ Permission (5 layers + BashArity)
 *     ├─ GlobalBus → Worker → RPC → TUI  (event-driven, no polling)
 *     ├─ Storage: SQLite + Drizzle (WAL mode, sessions/messages/parts/todos)
 *     ├─ Model Gateway: Vercel AI SDK v5 → OpenRouter → 25+ providers
 *     └─ MCP: StreamableHTTP / SSE / Stdio
 *
 * Runtime: Bun (native SQLite, fast startup, ~3x Node for this workload)
 * Monorepo: Turborepo — packages/server, packages/tui, packages/web, packages/shared
 *
 * Usage:
 *   bun src/index.ts              # start server on :4096
 *   bun src/index.ts --port 3000  # custom port
 */

import { Hono, type Context } from 'hono'
import { randomBytes, createHash } from 'node:crypto'
import { hashKey } from './auth-helpers.js'
import { isProduction } from '../auth/dev-mode.js'
import { createCredentialResolver } from './credential-resolver.js'
import { createOriginPolicy } from './origin-policy.js'
import { terminalEnabled, terminalSandboxed, terminalTimeoutMs } from './terminal-policy.js'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  appendFileSync,
} from 'node:fs'
import { parseKeyPair, isRole, type Role } from '../auth/roles.js'
import {
  DEFAULT_SANDBOX_ALLOWED_COMMANDS,
  parseSandboxedCommand,
  resolveSandboxCwd,
  resolveTerminalWorkspaceRoot,
  terminalExecutionAllowed,
  terminalRoleAllowed,
} from '../terminal-security.js'
import type { WorkspaceActor } from '../workspace/permissions.js'
import { ENV_OVERRIDES_FILE_WARNING, resolveTokenPrecedence } from '../token-provisioning.js'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate } from '../storage/db.js'
import { SubgatewayRegistry } from '../gateway/registry.js'
import { GatewayRouter, createRoutingGateway } from '../gateway/router.js'
import { ToolRegistry } from '../tools/registry.js'
import { PermissionManager } from '../permission/index.js'
import { SessionPrompt } from '../session/prompt.js'
import { MCPManager } from '../mcp/index.js'
import { loadConfig, getConfig } from '../config/index.js'
import type { JsonValue } from '../types/index.js'
import { createLearningSystem, mountLearningRoutes } from '../learning/index.js'
import { createRepoGraph } from '../repo/graph.js'
import { createSemanticGraph } from '../repo/semantic.js'
import { codeGraphFor } from '../codegraph/index.js'
import type { Database } from 'bun:sqlite'
import { createSandbox } from '../sandbox/isolation.js'
import { canaryAttribution } from '../patching/governance/attribution.js'
import { LatencyTracker } from '../patching/latency.js'
import { evictStaleMemories } from '../memory/eviction.js'
import { startSnapshotGcScheduler } from '../storage/snapshot-gc.js'
import { setSharedKnowledge } from '../learning/knowledge.js'
import {
  GuardrailsManager,
  parseEnforceEnv,
  isProductionEnvironment,
  warnIfEnforcementOffInProduction,
} from '../guardrails/index.js'
import type { BusEvent, MiraConfig } from '../types/index.js'
import { mountHealthRoutes } from '../routes/health.js'
import { mountSessionRoutes } from '../routes/session.js'
import { mountConfigRoutes } from '../routes/config.js'
import { mountMcpRoutes } from '../routes/mcp.js'

// Module-level sandbox — available for tool execution when MIRA_SANDBOX=1
export const sandbox = createSandbox()
import { mountAdminRoutes } from '../routes/admin.js'
import { mountFindingRoutes } from '../routes/finding.js'
import { mountWebhookRoutes } from '../routes/webhooks.js'
import { mountMeRoutes } from '../routes/me.js'
import { mountSessionExtrasRoutes } from '../routes/session-extras.js'
import { mountCommunityRoutes } from '../routes/community.js'
import { mountOrgRoutes, type OrgMembership } from '../routes/orgs.js'
import { sessionVisibleTo } from '../auth/session-access.js'
import {
  WS_AUTH_TIMEOUT_MS,
  WS_CLOSE_UNAUTHORIZED,
  authenticateUpgrade,
  bearerOf,
  enforceActiveSocketAuth,
  ownerFromAuthMessage,
  shouldActivateOnOpen,
  type WSAuthContext,
} from '../ws-auth.js'
import { deliveryModeFor, referencedSessionIds } from '../ws-events.js'
import { mountToolsRoutes } from '../routes/tools-routes.js'
import { authorizeClientReply } from '../auth/approval-auth.js'
import { getPendingQuestion } from '../tools/question.js'
import { mountVoiceRoutes } from '../routes/voice.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'
import { WorkspaceManager } from '../workspace/manager.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { mountWorkspacesRoutes } from '../routes/workspaces.js'
import { mountSymbolRoutes } from '../routes/symbol.js'
import { mountTelemetryRoutes } from '../routes/telemetry.js'
import { mountDashboardRoutes } from '../routes/dashboard.js'
import { mountStaticRoutes } from '../routes/static.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import { mountPlaybookRoutes } from '../routes/playbooks-routes.js'
import { ImprovementLedger } from '../evolution/ledger.js'
import { createLlmCandidateSynthesizer } from '../evolution/synthesizer.js'
import { EvolutionObserver } from '../evolution/observer.js'
import { mountShadowRoutes } from '../routes/shadow.js'
import { mountCoordinationRoutes } from '../routes/coordination.js'
import { CoordinationHub, createSqliteCoordinationStore } from '../agents/coordination.js'
import { ShadowMira } from '../shadow/shadow.js'
import { mountEngineRoutes } from '../routes/engines.js'
import { createGovernanceArtifactVerifier } from '../engines/governance-verifier.js'
import { createSqliteEngineStateStore } from '../engines/state-store.js'
import { isEnforceEnabled } from '../guardrails/index.js'
import { CanaryManager } from '../canary/canary.js'
import { mountCanaryRoutes } from '../routes/canary.js'
import { OnlineResearchService } from '../research/online-research.js'
import { mountResearchRoutes } from '../routes/research.js'
import { mountReviewRoutes } from '../routes/review.js'
import { mountBranchRoutes } from '../routes/branches.js'
import { mountCheckpointRoutes } from '../routes/checkpoints.js'
import { expandApiKey, expandEnv as expandProviderEnv } from '../providers/auth.js'
import { isLocalProviderId, isLocalBaseUrl } from '../gateway/models.js'
import { getVariantRouter } from '../patching/governance/traffic.js'
import { getVariantScope } from '../patching/governance/variant-scope.js'
/** Auto-canary hook: set inside main() when MIRA_CANARY_AUTO_START=1 (Phase 5 automation) */
let canaryStartAfterPromote: ((affectedEngine: string) => { canaryId: string } | null) | null = null
/** Late-bound ShadowMira: constructed in the Phase 4 block, after mountEvolutionRoutes
 *  — the observe route resolves it per-request so POST /evolution/observe gains
 *  full isolated benchmarking once shadow is ready. */
let shadowMiraForEvolution: ShadowMira | null = null
/** Late-bound canary attribution tracker: constructed with the attribution
 *  middleware, consumed by the governance gate's measurement source (learning)
 *  so benchmark evidence comes from real routed traffic when it exists. */
let canaryAttributionTrackerRef: LatencyTracker | null = null
import { EngineRegistry } from '../engines/registry.js'
import { AgentEngine } from '../engines/agent.js'
import { MemoryEngine } from '../engines/memory.js'
import { RetrievalEngine } from '../engines/retrieval.js'
import { PlanningEngine } from '../engines/planning.js'
import { EvaluationEngine } from '../engines/evaluation.js'
import { LearningEngine } from '../engines/learning.js'
import { ToolEngine } from '../engines/tool.js'
import { SecurityEngine } from '../engines/security.js'
import { ModelEngine } from '../engines/model.js'
import { EvolutionEngine } from '../engines/evolution.js'
import { ShadowEngine } from '../engines/shadow.js'
import { LedgerEngine } from '../engines/ledger.js'
import { ResearchEngine } from '../engines/research.js'
import { PatchEngine } from '../engines/patch.js'
import { SelfHealingEngine } from '../engines/self-healing.js'
import { mountMemoryEvolutionRoutes } from '../routes/memory-evolution.js'
import { EvolutionMemory } from '../memory-evolution/evolution-memory.js'
import { mountMiddleware } from '../middleware/index.js'
import {
  boundSend,
  ReactiveBackpressureController,
  WS_CLOSE_TOO_SLOW,
} from '../ws-backpressure.js'
import { autoImportSessions, exportAllSessions } from '../session/cross-device.js'
import { ensureMemoryStorage } from '../memory/memory_controller.js'
import { log, warn, error } from '../util/logger.js'

export type PartialMiraConfig = Partial<MiraConfig>

// ── Bootstrap ──────────────────────────────────────────────────────
const PORT_RAW =
  Bun.argv.find((a) => a.startsWith('--port='))?.split('=')[1] ??
  process.env.MIRA_PORT ??
  process.env.MIRA_SERVER_PORT ??
  (process.env.PORT && process.env.PORT !== '8080' && process.env.PORT !== '3000'
    ? process.env.PORT
    : '4096')
const PORT = (() => {
  const n = Number(PORT_RAW)
  if (!Number.isFinite(n) || n <= 0 || n > 65535) {
    error(`invalid PORT=${PORT_RAW}, falling back to 4096`)
    return 4096
  }
  return Math.floor(n)
})()
const STARTED_AT = new Date().toISOString()
let GIT_SHA: string = process.env.MIRA_GIT_SHA ?? ''
if (!GIT_SHA) {
  try {
    const proc = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], {
      cwd: import.meta.dir ? `${import.meta.dir}/../../..` : undefined,
      stdout: 'pipe',
    })
    const out = proc.stdout ? new TextDecoder().decode(proc.stdout).trim() : ''
    if (out && /^[0-9a-f]{4,40}$/.test(out)) GIT_SHA = out
  } catch {}
  if (!GIT_SHA) GIT_SHA = 'unknown'
}

// ── First-run: auto-provision ~/.mira/mira.env ──────────────────────
// A first-time user has no token file and no env token. Create the file
// with a generated secret so web/CLI/TUI auth works out of the box.
// Production without auth still refuses below; this never overwrites an
// existing file and never fails startup (opt out: MIRA_NO_AUTOPROVISION=1).
function findRepoRoot(): string | null {
  try {
    const dir = import.meta.dir
    if (dir) {
      const cands = [resolve(dir, '../../../..'), resolve(dir, '../../..')]
      for (const cand of cands) {
        if (existsSync(join(cand, 'packages', 'server', 'package.json'))) return cand
      }
    }
  } catch {}
  return null
}
function miraEnvCandidates(): string[] {
  const override = process.env.MIRA_DIR?.trim()
  if (override) return [join(override, 'mira.env')]
  const repoRoot = findRepoRoot()
  const raw = [
    repoRoot ? join(repoRoot, '.mira', 'mira.env') : null,
    join(process.cwd(), '.mira', 'mira.env'),
    process.env.XDG_CONFIG_HOME?.trim()
      ? join(process.env.XDG_CONFIG_HOME.trim(), 'mira', 'mira.env')
      : null,
    join(homedir(), '.mira', 'mira.env'),
  ].filter(Boolean) as string[]
  return [...new Set(raw)]
}
function miraEnvFile(): string {
  const override = process.env.MIRA_DIR?.trim()
  if (override) return join(override, 'mira.env')
  const existing = miraEnvCandidates().find((p) => existsSync(p))
  if (existing) return existing
  return join(homedir(), '.mira', 'mira.env')
}
function readMiraEnvFile(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    const cands = miraEnvCandidates()
    for (const p of cands) {
      try {
        if (!existsSync(p)) continue
        for (const line of readFileSync(p, 'utf-8').split('\n')) {
          const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
          const k = m?.[1]
          if (k && !(k in out)) out[k] = (m?.[2] ?? '').replace(/^(['"])(.*)\1$/, '$2').trim()
        }
        if (Object.keys(out).length) break
      } catch {}
    }
  } catch {}
  for (const [k, v] of Object.entries(out)) {
    if (v && !process.env[k]) {
      process.env[k] = v
    }
  }
  return out
}
function provisionFirstRunToken(): void {
  if (process.env.MIRA_NO_AUTOPROVISION === '1') return
  if (isProduction()) return // fail-closed refusal below stays authoritative
  try {
    const file = miraEnvFile()
    if (existsSync(file)) {
      // The file is a *fallback* for direct runs (serve-local.sh sources it too).
      // An explicitly-set process env always wins — see token-provisioning.ts.
      const vars = readMiraEnvFile()
      // Populate process.env with all key-value pairs from mira.env (unless already set)
      for (const [k, v] of Object.entries(vars)) {
        if (v && !process.env[k]) {
          process.env[k] = v
        }
      }
      const resolved = resolveTokenPrecedence({
        envToken: process.env.MIRA_TOKEN,
        envApiKeys: process.env.MIRA_API_KEYS,
        fileToken: vars.MIRA_TOKEN,
        fileApiKeys: vars.MIRA_API_KEYS,
      })
      if (resolved.token) process.env.MIRA_TOKEN = resolved.token
      if (resolved.apiKeys) process.env.MIRA_API_KEYS = resolved.apiKeys
      if (resolved.conflicted) warn(ENV_OVERRIDES_FILE_WARNING)
      if (vars.MIRA_APPROVAL_SIGNING_KEY && !process.env.MIRA_APPROVAL_SIGNING_KEY) {
        process.env.MIRA_APPROVAL_SIGNING_KEY = vars.MIRA_APPROVAL_SIGNING_KEY
      }
      if (!process.env.MIRA_APPROVAL_SIGNING_KEY) {
        const signingKey = randomBytes(32).toString('hex')
        process.env.MIRA_APPROVAL_SIGNING_KEY = signingKey
        try {
          const existing = readFileSync(file, 'utf-8')
          if (!existing.includes('MIRA_APPROVAL_SIGNING_KEY')) {
            appendFileSync(file, `MIRA_APPROVAL_SIGNING_KEY=${signingKey}\n`)
          }
        } catch {}
      }
      return
    }
    if (process.env.MIRA_TOKEN || process.env.MIRA_API_KEYS) {
      if (process.env.MIRA_TOKEN && !readMiraEnvFile().MIRA_TOKEN)
        warn('[mira] MIRA_TOKEN from env — using it')
      if (!process.env.MIRA_APPROVAL_SIGNING_KEY) {
        process.env.MIRA_APPROVAL_SIGNING_KEY = randomBytes(32).toString('hex')
      }
      return
    }
    const token = randomBytes(32).toString('hex') // 64-hex, like scripts/gen-mira-token.sh
    const signingKey = randomBytes(32).toString('hex')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      `# Mira env — auto-created on first run. Keep private.\nMIRA_TOKEN=${token}\nMIRA_APPROVAL_SIGNING_KEY=${signingKey}\n`,
      { mode: 0o600 },
    )
    if (process.platform !== 'win32') {
      try {
        chmodSync(file, 0o600)
      } catch {}
    }
    process.env.MIRA_TOKEN = token
    process.env.MIRA_APPROVAL_SIGNING_KEY = signingKey
    log(`🔑 first run: generated MIRA_TOKEN and MIRA_APPROVAL_SIGNING_KEY in ${file}`)
  } catch (e) {
    warn('first-run token provisioning failed (continuing open):', String(e))
  }
}
provisionFirstRunToken()

// ── Security config ────────────────────────────────────────────────
//
// Auth is REQUIRED by default. The only ways to run without auth:
//   1. MIRA_NO_AUTH=1  — explicit, intentional opt-in (dev/local only)
//   2. MIRA_STRICT_AUTH=0  — relaxes enforcement but still requires a token
//
// A placeholder MIRA_TOKEN never disables auth. MIRA_STRICT_AUTH=0 never
// removes the token requirement entirely.
//
const REQUIRED_TOKEN = process.env.MIRA_TOKEN ?? ''
const NO_AUTH = process.env.MIRA_NO_AUTH === '1'

if (REQUIRED_TOKEN === 'change-me-to-a-long-random-secret') {
  error(
    '❌ MIRA_TOKEN is placeholder — refusing to start with guessable token. Set a real secret via MIRA_TOKEN, ~/.mira/mira.env, or MIRA_API_KEYS.',
  )
  process.exit(1)
}

const API_KEY_OWNERS = new Map<string, string>()
// Per-credential roles (keyed by credential hash) — fixes the issue where
// multiple credentials for the same owner would share a single role.
const API_KEY_CREDENTIAL_ROLES = new Map<string, Role>()
// Per-credential expiry (keyed by credential hash) — for credential lifecycle
const API_KEY_EXPIRES_AT = new Map<string, number | null>()
// Per-credential revocation (keyed by credential hash) — for credential lifecycle
const API_KEY_REVOKED_AT = new Map<string, number | null>()

// Legacy env-based API keys (MIRA_API_KEYS) — role is per-owner (legacy behavior)
const LEGACY_API_KEY_ROLES = new Map<string, Role>()
for (const pair of (process.env.MIRA_API_KEYS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)) {
  const { key, owner, role } = parseKeyPair(pair)
  API_KEY_OWNERS.set(hashKey(key), owner)
  if (role) LEGACY_API_KEY_ROLES.set(owner, role)
}

// Require at least one credential unless MIRA_NO_AUTH is explicitly set.
if (!NO_AUTH && !REQUIRED_TOKEN && API_KEY_OWNERS.size === 0) {
  error(
    '❌ No authentication configured. Set MIRA_TOKEN or MIRA_API_KEYS, or opt out explicitly with MIRA_NO_AUTH=1 (dev/local only).',
  )
  process.exit(1)
}

// MIRA_STRICT_AUTH=0 relaxes enforcement but does not remove the token requirement.
const STRICT_AUTH = process.env.MIRA_STRICT_AUTH !== '0'

if (!NO_AUTH && STRICT_AUTH && isProduction() && !REQUIRED_TOKEN && API_KEY_OWNERS.size === 0) {
  error('❌ MIRA_TOKEN or MIRA_API_KEYS required in production — refusing to start without auth')
  process.exit(1)
}

if (NO_AUTH) {
  warn('⚠️  MIRA_NO_AUTH=1 — authentication is DISABLED. Use only for local development.')
}

export const OWNERSHIP_ENABLED = API_KEY_OWNERS.size > 0
export const NO_AUTH_MODE = NO_AUTH
// Org tenancy (P3.3) — live access-control maps, loaded from db at boot and
// mutated by routes/orgs.ts. ORG_MEMBERS: owner → single membership.
const ORG_NAMES = new Map<string, string>()
const ORG_MEMBERS = new Map<string, OrgMembership>()
/** Org of an owner from the live membership map — undefined when orgless. */
function orgOfOwner(owner: string | null | undefined): string | undefined {
  if (!owner) return undefined
  return ORG_MEMBERS.get(owner)?.org
}
const { resolveOwner, resolveRole } = createCredentialResolver({
  requiredToken: () => REQUIRED_TOKEN,
  owners: API_KEY_OWNERS,
  credentialRoles: API_KEY_CREDENTIAL_ROLES,
  expiresAt: API_KEY_EXPIRES_AT,
  revokedAt: API_KEY_REVOKED_AT,
  legacyRoles: LEGACY_API_KEY_ROLES,
})
let HOST: string = process.env.HOST ?? '127.0.0.1'
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '0.0.0.0', '::1'])
if (!ALLOWED_HOSTS.has(HOST)) {
  warn(`⚠️  HOST=${HOST} not in allowed list, clamping to 127.0.0.1`)
  HOST = '127.0.0.1'
}
// MIRA_WORKSPACE_ROOTS — comma-separated allowedRoots override (per-project isolation, env wins)
const WORKSPACE_ROOTS = (process.env.MIRA_WORKSPACE_ROOTS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (WORKSPACE_ROOTS.length) {
  log(`workspace roots (MIRA_WORKSPACE_ROOTS): ${WORKSPACE_ROOTS.join(', ')}`)
}
const CORS_ORIGIN_LIST = (process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (isProduction() && HOST === '0.0.0.0' && CORS_ORIGIN_LIST.length === 0) {
  error(
    '❌ CORS_ORIGINS must be set when HOST=0.0.0.0 in production — refusing to start with open CORS',
  )
  if (process.env.MIRA_STRICT_CORS !== '0') process.exit(1)
}
// Admin on a public bind (HOST=0.0.0.0 / LAN IP): browsers only reach admin
// with the master MIRA_TOKEN bearer + a matching CORS_ORIGINS entry. Log the
// exact recipe so "Invalid token / cannot reach" on remote admin is actionable.
if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
  if (!REQUIRED_TOKEN && API_KEY_OWNERS.size === 0) {
    warn(
      `[mira] HOST=${HOST} with no MIRA_TOKEN/MIRA_API_KEYS — admin endpoints will 401 on this bind (open admin is loopback-only). Set MIRA_TOKEN to enable remote admin.`,
    )
  } else {
    log(
      `[mira] public bind HOST=${HOST} — remote admin needs Authorization: Bearer <MIRA_TOKEN> + CORS_ORIGINS including the browser origin (current: ${CORS_ORIGIN_LIST.join(', ') || '(empty — localhost origins only)'})`,
    )
  }
}
const { isOriginAllowed } = createOriginPolicy(CORS_ORIGIN_LIST)

// ── Terminal WS config ─────────────────────────────────────────────
export function expandEnv(value: string): string {
  if (!value) return value
  return value.replace(/\{env:([^}]+)\}/g, (_, name: string) => process.env[name] ?? '')
}

// Security: never hand the full process.env to the interactive bash pty —
// a user typing `env`/`printenv` would leak MIRA_TOKEN and any
// *_API_KEY / *_TOKEN / *_SECRET / *_PASSWORD / *_CREDENTIAL. Strip
// secret-shaped keys; keep PATH/HOME/TERM/SHELL/LANG/GIT_*/BUN_* so
// git/bun still work in the terminal.
const SECRET_ENV_RE = /(API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/i
function terminalEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (k === 'MIRA_TOKEN' || SECRET_ENV_RE.test(k)) continue
    env[k] = v
  }
  env.TERM = 'xterm-256color'
  return env
}

async function initOtel() {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (!endpoint) return
  try {
    const { NodeSDK } = await import('@opentelemetry/sdk-node')
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http')
    const { getNodeAutoInstrumentations } =
      // @ts-expect-error — dynamically imported only when OTEL_EXPORTER_OTLP_ENDPOINT is set
      await import('@opentelemetry/auto-instrumentations-node')
    const sdk = new NodeSDK({
      traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      instrumentations: [getNodeAutoInstrumentations()],
    })
    sdk.start()
    log(`OTel tracing → ${endpoint}`)
  } catch (e) {
    warn('OTel init failed:', String(e))
  }
}

// ── Owner helpers ──────────────────────────────────────────────────
const sessionOwnerCache = new Map<
  string,
  { owner: string | null; org: string | null; ts: number }
>()
const pendingOwnerLookups = new Map<string, Promise<string | null>>()
let dbRef: ReturnType<typeof createDatabase> | null = null
function ownerOfSession(sessionID: string): Promise<string | null> {
  const cached = sessionOwnerCache.get(sessionID)
  if (cached && Date.now() - cached.ts < 5 * 60_000) return Promise.resolve(cached.owner)
  let p = pendingOwnerLookups.get(sessionID) as Promise<string | null> | undefined
  if (!p) {
    const lookup: Promise<string | null> = dbRef!.query.sessions
      .findFirst({ where: (s, { eq }) => eq(s.id, sessionID) })
      .then((s) => {
        const o = (s?.ownerID ?? null) as string | null
        const g = ((s as { orgID?: string | null } | undefined)?.orgID ?? null) as string | null
        sessionOwnerCache.set(sessionID, { owner: o, org: g, ts: Date.now() })
        pendingOwnerLookups.delete(sessionID)
        return o
      })
      .catch(() => {
        pendingOwnerLookups.delete(sessionID)
        return null
      })
    p = lookup
    pendingOwnerLookups.set(sessionID, lookup)
  }
  return p
}

/** Org a session was created under (P3.3) — null on legacy/personal sessions. */
function orgOfSession(sessionID: string): Promise<string | null> {
  const cached = sessionOwnerCache.get(sessionID)
  if (cached && Date.now() - cached.ts < 5 * 60_000) return Promise.resolve(cached.org)
  // Fill the cache via the shared lookup, then read the org off it.
  return ownerOfSession(sessionID).then(() => sessionOwnerCache.get(sessionID)?.org ?? null)
}

async function main() {
  await initOtel()
  log(`starting server on :${PORT} — Bun ${Bun.version}`)

  const config = await loadConfig()
  log(`model=${config.model}`)

  const db = createDatabase(process.env.MIRA_DB ?? './data/mira.db')
  await migrate(db)
  dbRef = db
  log(`storage ready`)

  // Migrate sessions with retired models to safe fallback
  try {
    const cfg = getConfig() as unknown as Record<string, unknown>
    const routing = cfg.routing as Record<string, unknown> | undefined
    const retired = new Set<string>(
      ((routing?.retiredModels as string[] | undefined) ?? []).map((s: string) => s.toLowerCase()),
    )
    if (retired.size > 0) {
      const rows = db.sqlite.prepare('SELECT id, model FROM sessions').all() as {
        id: string
        model: string
      }[]
      const cfgModel = typeof cfg.model === 'string' ? cfg.model : ''
      const cfgModelRetired =
        !cfgModel || [...retired].some((r) => cfgModel.toLowerCase().includes(r))
      const fallbackModel = !cfgModelRetired
        ? cfgModel
        : 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b'
      let migrated = 0
      for (const r of rows) {
        const m = (r.model ?? '').toLowerCase()
        for (const rtd of retired) {
          if (m.includes(rtd)) {
            db.sqlite
              .prepare('UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?')
              .run(fallbackModel, Date.now(), r.id)
            migrated++
            break
          }
        }
      }
      if (migrated)
        log(
          `model migration: updated ${migrated} session(s) with retired models to ${fallbackModel}`,
        )
    }
  } catch (e) {
    warn('model migration failed:', String(e))
  }

  // Memory Bank init
  try {
    const dbPath = process.env.MIRA_DB ?? './data/mira.db'
    const slash = dbPath.lastIndexOf('/')
    const bankDir = slash >= 0 ? `${dbPath.slice(0, slash)}/memory_bank` : './data/memory_bank'
    const { mkdir, readdir } = await import('node:fs/promises')
    await mkdir(bankDir, { recursive: true })
    const existing = await readdir(bankDir).catch(() => [] as string[])
    if (existing.length === 0) {
      const starters: Record<string, string> = {
        'decisions.md': '# Decisions\n\nArchitectural decisions and rationale.\n',
        'conventions.md': '# Conventions\n\nCode style, naming, repo patterns.\n',
        'tech_debt.md': '# Tech Debt\n\nKnown shortcuts, TODOs, and fragility.\n',
        'active_work.md': '# Active Work\n\nIn-progress branches, mid-migration notes.\n',
        'file_paths.md': '# File Paths\n\nFrequently referenced files and their roles.\n',
      }
      for (const [name, content] of Object.entries(starters)) {
        try {
          await Bun.write(`${bankDir}/${name}`, content)
        } catch {}
      }
      log(`memory_bank initialized at ${bankDir} (5 files)`)
    }
  } catch (e) {
    warn('memory_bank init failed:', String(e))
  }

  // HCM Memory Controller init (episodic_memory.jsonl + semantic_memory.json)
  // Ensures MemoryEngine and RetrievalEngine probes report healthy on fresh boots.
  try {
    const probe = ensureMemoryStorage()
    if (probe.errors.length > 0) {
      warn(`memory store init degraded (${probe.memoryDir}): ${probe.errors.join('; ')}`)
    } else {
      log(`memory store ready at ${probe.memoryDir}`)
    }
  } catch (e) {
    warn('memory store init failed:', String(e))
  }

  // Cross-device resume: import any sessions from ~/.mira/exports/ not already in DB
  // Disabled by default per user request
  if (process.env.MIRA_AUTO_IMPORT === '1') {
    try {
      const imported = await autoImportSessions(db)
      if (imported) log(`cross-device: imported ${imported} session(s) on startup`)
    } catch (e) {
      warn('cross-device import failed:', String(e))
    }
  }

  // Load runtime-issued API keys from db — hash-keyed (Option 1 safe, back-compat)
  try {
    const rows = db.sqlite
      .prepare('SELECT key, key_hash, owner, role, expires_at, revoked_at FROM api_keys')
      .all() as {
      key: string
      key_hash: string | null
      owner: string
      role: string | null
      expires_at: number | null
      revoked_at: number | null
    }[]
    for (const r of rows) {
      const hash = r.key_hash ?? (r.key ? createHash('sha256').update(r.key).digest('hex') : null)
      if (hash) {
        API_KEY_OWNERS.set(hash, r.owner)
        // Per-credential role (fixes P0: roles now per-credential, not per-owner)
        if (r.role && isRole(r.role)) API_KEY_CREDENTIAL_ROLES.set(hash, r.role)
        // Credential lifecycle: expiry and revocation
        API_KEY_EXPIRES_AT.set(hash, r.expires_at ?? null)
        API_KEY_REVOKED_AT.set(hash, r.revoked_at ?? null)
      } else if (r.key) {
        API_KEY_OWNERS.set(r.key, r.owner)
      }
    }
    if (rows.length) log(`loaded ${rows.length} issued API key(s) from db`)
  } catch (e) {
    // Fail loudly: swallowing this means the server comes up with an EMPTY
    // credential store, so every issued API key 401s while the process looks healthy.
    // Usually an un-migrated schema — `migrate()` must add the column being selected.
    error(
      'failed to load issued API keys — ALL issued API keys will be rejected (401). ' +
        'Check that the api_keys schema is migrated (drizzle-kit migrate / storage migrate()). ' +
        `Cause: ${String(e)}`,
    )
  }

  // Org tenancy (P3.3) — load orgs + memberships into the live access maps.
  // ORG_MEMBERS is the access-control source for session stamping/filters.
  try {
    const orgRows = db.sqlite.prepare('SELECT id, name FROM orgs').all() as Array<{
      id: string
      name: string
    }>
    for (const o of orgRows) ORG_NAMES.set(o.id, o.name)
    const memberRows = db.sqlite
      .prepare('SELECT org_id, owner, role FROM org_members')
      .all() as Array<{ org_id: string; owner: string; role: string }>
    for (const m of memberRows)
      ORG_MEMBERS.set(m.owner, { org: m.org_id, role: m.role === 'admin' ? 'admin' : 'member' })
    if (memberRows.length) log(`loaded ${memberRows.length} org member(s) from db`)
  } catch (e) {
    warn('failed to load orgs:', String(e))
  }

  const bus = new Bus()
  bus.subscribe('server.heartbeat', () => {})

  const permissions = new PermissionManager(config.permission, config.autoAllowReadOnly ?? false)
  log(
    `permissions: ${Object.keys(config.permission).length} rules${
      config.autoAllowReadOnly ? ', autoAllowReadOnly=true' : ''
    }`,
  )

  const guardrails = new GuardrailsManager(undefined, config, db)
  // Prod-default-on: enforcement defaults ON in production; explicit opt-out
  // via MIRA_GUARDRAILS_ENFORCE=0 or config guardrails.enforce=false still wins.
  // Dev (non-production, no explicit choice) stays fail-open with warn.
  const enforceEnabled =
    parseEnforceEnv() ?? config.guardrails?.enforce ?? isProductionEnvironment()
  warnIfEnforcementOffInProduction(enforceEnabled)
  const rootsInfo = WORKSPACE_ROOTS.length
    ? WORKSPACE_ROOTS.join(',')
    : (config.guardrails?.allowedRoots?.join(',') ??
      (enforceEnabled ? '(session-cwd)' : '(per-project)'))
  log(
    `guardrails: enforce=${enforceEnabled ? 'enabled' : 'disabled'} roots=${rootsInfo} (DB mirror: audit_entries)`,
  )

  const registry = new SubgatewayRegistry(config)
  const router = new GatewayRouter(registry, config)
  const gateway = createRoutingGateway(registry, router)
  log(
    `gateway ready — providers: ${Object.keys(config.provider).join(', ')} lanes: ${registry.lanes().join(', ')}`,
  )

  // Hot-reload subgateways and permissions when config changes (PATCH /config)
  bus.subscribe('config.updated', (event) => {
    try {
      const newConfig = (event.payload as { config?: MiraConfig })?.config ?? getConfig()
      registry.syncFromConfig(newConfig)
      router.syncConfig(newConfig)
      permissions.setRules(newConfig.permission ?? {})
      log(`subgateways and permissions reloaded from config.updated`)
    } catch (e) {
      warn('failed to reload subgateways:', String(e))
    }
  })

  // Warm / install managed llama-server runtime slots in background without delaying HTTP listen
  void Promise.all([
    import('../gateway/local-model-registry.js'),
    import('../gateway/runtime-bootstrap.js'),
  ])
    .then(([{ defaultLocalModelRegistry }, { bootstrapLocalLlamaServers }]) => {
      defaultLocalModelRegistry.attachDatabase(db)
      return bootstrapLocalLlamaServers({ config, cwd: process.cwd() })
    })
    .catch((e) => {
      warn('local runtime bootstrap failed:', String(e))
    })

  const miraRepoRoot = resolveMiraRepoRoot()
  const workspaceManager = new WorkspaceManager({ db, sandbox })
  try {
    workspaceManager.recoverOnStartup()
  } catch (err) {
    warn('workspace startup recovery failed:', String(err))
  }
  try {
    const { detectIsolationProviders } = await import('../workspace/execution-boundary.js')
    const { defaultSandboxSessionManager } = await import('../sandbox/session-manager.js')
    const { TERMINAL_WORKSPACE_STATUSES } = await import('../workspace/context.js')
    const avail = detectIsolationProviders()
    if (avail.containerRuntime) {
      const activeWorkspaceIds = new Set(
        workspaceManager
          .listWorkspaces({ includeArchived: false })
          .filter((ws) => !TERMINAL_WORKSPACE_STATUSES.has(ws.status))
          .map((ws) => ws.workspaceId),
      )
      const reaped = defaultSandboxSessionManager.reapOrphans(avail.containerRuntime, {
        activeWorkspaceIds,
      })
      if (reaped > 0) log(`reaped ${reaped} orphaned sandbox container(s)`)
    }
  } catch {}

  const learning = createLearningSystem({
    db,
    bus,
    gateway,
    rootDir: miraRepoRoot,
    workspaceManager,
    measurementTracker: () => canaryAttributionTrackerRef ?? undefined,
  })
  await learning.knowledge.load()
  setSharedKnowledge(learning.knowledge)
  learning.scheduler.start()
  log(
    `learning ready — knowledge=${learning.knowledge.size()} scheduler=${learning.scheduler.status().running ? 'running' : 'idle'}`,
  )

  // Repo knowledge graph + semantic graphs + code graph — created here. The
  // heavy builds are deferred until after the server is listening (see the
  // deferred graph-build block near the end of main) so the CPU-bound
  // code-graph AST parse does not starve tool registration and slow boot.
  const repoGraph = createRepoGraph({ db, rootDir: miraRepoRoot })
  const semanticGraph = createSemanticGraph({ db, rootDir: miraRepoRoot })
  const codeGraph = codeGraphFor(db)

  // Memory eviction — opt-in via MIRA_EVICT_ON_STARTUP=1
  if (process.env.MIRA_EVICT_ON_STARTUP === '1') {
    try {
      const report = evictStaleMemories(db.sqlite as unknown as Database, {
        dryRun: process.env.MIRA_EVICT_DRY_RUN === '1',
      })
      log(
        `memory eviction: scanned=${report.scanned}, evicted=${report.evicted}, kept=${report.kept}${report.dryRun ? ' (dry-run)' : ''}`,
      )
    } catch (e) {
      warn('memory eviction failed:', String(e))
    }
  }

  // Automated Snapshot Retention & LRU Garbage Collection (Gap 9)
  // Runs on startup and weekly (unref'd timers) while sparing active sessions & pinned snapshots.
  if (process.env.MIRA_SNAPSHOT_GC_DISABLE !== '1') {
    startSnapshotGcScheduler(db, {
      onReport: (report) => {
        if (report.totalDeleted > 0) {
          log(
            `snapshot gc: deleted=${report.totalDeleted} (age=${report.deletedByAge}, cap=${report.deletedBySessionCap}, lru=${report.deletedByLruBudget}), reclaimed=${report.reclaimedBytes}B, skippedPinned=${report.skippedPinned}, skippedActive=${report.skippedActive}${report.dryRun ? ' (dry-run)' : ''}`,
          )
        }
      },
    })
  }

  const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
  await tools.registerAll()
  const mcp = new MCPManager({ bus, tools, config: config.mcp, guardrails })
  await mcp.connectAll()
  mcp.startHealthCheck(30_000)
  log(`tools: ${tools.count()} registered (${mcp.count()} from MCP)`)

  const prompt = new SessionPrompt({
    db,
    bus,
    gateway,
    registry,
    router,
    tools,
    permissions,
    workspaceManager,
    knowledge: learning.knowledge,
    usage: learning.usage as any,
  })
  tools.setSubagentRunner((opts) =>
    prompt.runSubagent({
      prompt: opts.prompt,
      parentID: opts.parentID,
      agent: opts.agent,
      model: opts.model,
      title: opts.title,
      cwd: opts.cwd,
      projectId: opts.projectId,
      projectName: opts.projectName,
      targetFolder: opts.targetFolder,
      workspaceId: opts.workspaceId,
      signal: opts.signal,
      onSessionCreated: opts.onSessionCreated,
    }),
  )
  tools.setDefaultCtx({
    db,
    bus,
    workspaceManager,
    forkRunner: (opts) => prompt.forkSession(opts),
  })

  const recoveredFollowUps = prompt.startFollowUpWorker({
    pollIntervalMs: 5_000,
    maxConcurrency: 2,
  })
  if (recoveredFollowUps.requeued > 0 || recoveredFollowUps.deadLettered > 0) {
    log(
      `follow-up queue: recovered ${recoveredFollowUps.requeued} stale item(s), dead-lettered ${recoveredFollowUps.deadLettered}`,
    )
  }

  // ── HTTP + WebSocket RPC (Hono) ─────────────────────────────────
  const app = new Hono<{ Variables: { requestId: string } }>()

  let bunServer: ReturnType<typeof Bun.serve> | null = null

  // Mount middleware (CORS, request ID, OTel, auth, body-size, rate limiting, metrics)
  const { metrics, rateLimitCleanup } = mountMiddleware(app, {
    CORS_ORIGIN_LIST,
    REQUIRED_TOKEN,
    API_KEY_OWNERS,
    resolveOwner,
    resolveRole,
    bearerOf,
    getBunServer: () => bunServer,
  })

  // Canary attribution middleware — opt-in, fail-safe: with no router targets
  // registered it is a no-op, and it never throws into the request path.
  // Dedicated tracker (self-pruning, 2k samples) holds candidate-lane latency
  // samples for governance measurement stats(windowMs, proposalId).
  const canaryAttributionTracker = new LatencyTracker()
  canaryAttributionTrackerRef = canaryAttributionTracker
  app.use(
    '*',
    canaryAttribution({
      proposalId: undefined,
      paths: undefined,
      tracker: canaryAttributionTracker,
      // Stickiness key: the requestId set by middleware — sessionID is never
      // set on the context, and an undefined key would throw inside
      // bucketOf(), silently disabling attribution.
      keyOf: (c: Context) => c.get('requestId' as never) ?? c.req.header('x-request-id') ?? 'anon',
    }),
  )

  // Mount route modules
  // (static/SPA fallback mounted LAST below — see mountStaticRoutes call
  // before Bun.serve. Registering it early made GET /* swallow every API
  // route mounted after it that wasn't in API_ROUTE_PREFIXES.)
  mountHealthRoutes(app, {
    GIT_SHA,
    STARTED_AT,
    tools,
    mcp,
    config,
    bus,
    learning,
    gateway,
    metrics,
    TERMINAL_ENABLED: terminalEnabled(),
    TERMINAL_SANDBOX: terminalSandboxed(),
    REQUIRED_TOKEN,
    API_KEY_OWNERS,
    CORS_ORIGIN_LIST,
    getBunServer: () => bunServer,
  })

  // Shared per-session access gate (P3.3 org-aware) — one predicate for REST
  // gates and list filters: ownerless (legacy) → shared; owner match; else
  // same-org members. 404s stay the caller's concern; this resolves visibility.
  const authorizedSession = async (
    id: string,
    c: { req: { header: (n: string) => string | undefined } },
  ) => {
    const s = await prompt.getSession(id)
    if (!s) return null
    if (API_KEY_OWNERS.size === 0) return s
    const caller = resolveOwner(bearerOf(c.req.header('Authorization')))
    const row = {
      ownerID: (s as { ownerID?: string | null }).ownerID ?? null,
      orgID: ((s as { orgID?: string | null }).orgID ?? (await orgOfSession(id))) as string | null,
    }
    return sessionVisibleTo(row, caller, orgOfOwner) ? s : null
  }

  const onlineResearch = new OnlineResearchService({
    db,
    bus,
    knowledge: learning.knowledge,
    gateway,
  })

  // Mounted before mountSessionRoutes so /session/compare resolves ahead of /session/:id
  mountBranchRoutes(app, {
    db,
    bus,
    prompt,
    research: onlineResearch,
    knowledge: learning.knowledge,
    authorizedSession,
    resolveOwner,
    resolveRole,
    bearerOf,
    sessionOwnerCache,
  })
  mountCheckpointRoutes(app, {
    db,
    bus,
    prompt,
    authorizedSession,
    resolveRole,
    bearerOf,
    sessionOwnerCache,
  })
  mountResearchRoutes(app, {
    service: onlineResearch,
    resolveOwner,
    bearerOf,
    orgOfOwner,
    resolveRole,
    requireAuth: isProduction() && process.env.MIRA_STRICT_AUTH !== '0',
  })
  mountReviewRoutes(app, {
    db,
    authorizedSession,
  })

  mountSessionRoutes(app, {
    db,
    bus,
    prompt,
    authorizedSession,
    ownerOfSession,
    orgOfOwner,
    orgOfSession,
    resolveOwner,
    resolveRole,
    bearerOf,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
    sessionOwnerCache,
    workspaceManager,
  })

  mountAdminRoutes(app, {
    db,
    REQUIRED_TOKEN,
    NO_AUTH_MODE,
    API_KEY_OWNERS,
    API_KEY_CREDENTIAL_ROLES,
    API_KEY_EXPIRES_AT,
    API_KEY_REVOKED_AT,
    LEGACY_API_KEY_ROLES,
    resolveOwner,
    resolveRole,
    bearerOf,
    sessionOwnerCache,
    // P3.5: per-org compliance reporting resolves a row's session → org
    orgOfSession,
  })

  // P3.3 tenancy: findings are scoped through their session's owner/org
  mountFindingRoutes(app, {
    db,
    bus,
    ownerOfSession,
    orgOfSession,
    orgOfOwner,
    resolveOwner,
    bearerOf,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
  })
  mountWebhookRoutes(app, { bus })

  mountMeRoutes(app, { db, bus, resolveOwner, resolveRole, bearerOf, ORG_NAMES, ORG_MEMBERS })

  mountSessionExtrasRoutes(app, {
    db,
    bus,
    prompt,
    authorizedSession,
    ownerOfSession,
    orgOfOwner,
    orgOfSession,
    resolveOwner,
    resolveRole,
    bearerOf,
    API_KEY_OWNERS,
    sessionOwnerCache,
  })

  // Org tenancy (P3.3) — org CRUD + membership, live-mirrored into ORG_*
  mountOrgRoutes(app, {
    db,
    ORG_NAMES,
    ORG_MEMBERS,
    resolveOwner,
    resolveRole,
    bearerOf,
  })

  mountMcpRoutes(app, mcp, {
    db,
    bus,
    prompt,
    authorizedSession,
    resolveOwner,
    resolveRole,
    bearerOf,
    orgOfOwner,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
    workspaceManager,
  })
  mountConfigRoutes(app, { db, bus, gateway, resolveOwner, resolveRole, bearerOf })
  mountToolsRoutes(app, {
    tools,
    permissions,
    guardrails,
    gateway,
    bus,
    workspaceManager,
    authorizedSession,
    resolveOwner,
    orgOfOwner,
    resolveRole,
    bearerOf,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
  })
  mountVoiceRoutes(app)
  mountLearningRoutes(app, learning, {
    resolveOwner,
    resolveRole,
    orgOfOwner,
    requireAuth: isProduction() && process.env.MIRA_STRICT_AUTH !== '0',
  })
  // Community distribution (P3.4) — install skills/agents/knowledge modules
  mountCommunityRoutes(app, {
    knowledge: learning.knowledge,
    resolveOwner,
    resolveRole,
    bearerOf,
  })
  mountWorkspaceRoutes(app, {
    db,
    workspaceManager,
    resolveOwner,
    orgOfOwner,
    resolveRole,
    bearerOf,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
  })
  mountWorkspacesRoutes(app, {
    db,
    bus,
    // P3.3 tenancy: file snapshots are scoped to the caller's sessions
    resolveOwner,
    resolveRole,
    bearerOf,
    ownerOfSession,
    orgOfSession,
    orgOfOwner,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
  })
  mountSymbolRoutes(app, {
    workspaceManager,
    resolveOwner,
    orgOfOwner,
    resolveRole,
    bearerOf,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
  })
  mountTelemetryRoutes(app, {
    db: db as unknown as import('../storage/db.js').MiraDB,
    bus,
    resolveOwner,
    resolveRole,
    bearerOf,
    orgOfOwner,
    OWNERSHIP_ENABLED: () => API_KEY_OWNERS.size > 0,
  })
  mountDashboardRoutes(app, {
    db,
    bus,
    governance: learning.governance,
    agentMetrics: learning.agentMetrics,
    memoryQuality: learning.memoryQuality,
    workspace: learning.workspace,
    repoGraph,
  })
  let evolutionLedgerInstance: ImprovementLedger | null = null
  let evolutionCoordinator: ReturnType<typeof mountEvolutionRoutes>['coordinator'] | undefined
  // Phase 1 Evolution Core — read-only, no auto-promote, no canary/shadow (MIRA_WEAKNESSES_AND_OBSTACLES.md:23)
  try {
    const evolutionLedger = new ImprovementLedger(
      db as unknown as import('../storage/db.js').MiraDB,
      bus,
    )
    evolutionLedgerInstance = evolutionLedger
    const evolutionObserver = new EvolutionObserver({
      bus,
      registry: registry as unknown as { hasKey: (k: string) => boolean },
    })
    try {
      evolutionObserver.watchBus()
    } catch {}
    const evolutionMount = mountEvolutionRoutes(app, {
      db: db as unknown as import('../storage/db.js').MiraDB,
      bus,
      ledger: evolutionLedger,
      observer: evolutionObserver,
      repoRoot: miraRepoRoot,
      workspaceManager,
      gateway,
      governance: learning.governance,
      // Approval identity is resolved from the caller's credentials, so a body
      // field cannot claim to be an approver (section 5). resolveRole establishes
      // the approval capability itself — a viewer key must not be able to approve.
      resolveOwner,
      resolveRole,
      requireAuth: isProduction() && process.env.MIRA_STRICT_AUTH !== '0',
      canaryStart: (affectedEngine: string) => canaryStartAfterPromote?.(affectedEngine) ?? null,
      // ShadowMira binds late (Phase 4 block below) — getter defers to request time.
      get shadowMira() {
        return shadowMiraForEvolution ?? undefined
      },
      // §20 complexity counters over live systems — resolved lazily at
      // snapshot time; engine registry binds late via its globalThis ref.
      complexityProviders: {
        engines: () => {
          try {
            return (
              (
                globalThis as unknown as { __miraEngineRegistry?: { count?: () => number } }
              ).__miraEngineRegistry?.count?.() ?? 0
            )
          } catch {
            return 0
          }
        },
        tools: () => {
          try {
            return tools.count()
          } catch {
            return 0
          }
        },
        dependencies: () => {
          try {
            const pkg = JSON.parse(
              readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'),
            ) as { dependencies?: Record<string, string> }
            return Object.keys(pkg.dependencies ?? {}).length
          } catch {
            return 0
          }
        },
      },
      // §6 system rollback collectors — component versions from the (late-bound)
      // engine registry, dependency versions + config hashes from disk.
      systemRollbackCollectors: {
        componentVersions: () => {
          try {
            const reg = (
              globalThis as unknown as {
                __miraEngineRegistry?: { list?: () => Array<{ id: string; version: string }> }
              }
            ).__miraEngineRegistry
            return Object.fromEntries((reg?.list?.() ?? []).map((e) => [e.id, e.version]))
          } catch {
            return {}
          }
        },
        dependencyVersions: () => {
          try {
            const pkg = JSON.parse(
              readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'),
            ) as { dependencies?: Record<string, string> }
            return pkg.dependencies ?? {}
          } catch {
            return {}
          }
        },
        configPaths: ['mira.json'],
        // §6 Migration State: schema shape fingerprint — table names + count
        // from sqlite_master give a stable migration marker without a
        // migrations-version table (DDL here is idempotent).
        migrationState: (): Record<string, string> => {
          try {
            const tables = (
              db.sqlite
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all() as Array<{ name: string }>
            ).map((t) => t.name)
            const schemaHash = createHash('sha256')
              .update(tables.join(','))
              .digest('hex')
              .slice(0, 16)
            return { tables: String(tables.length), schema: schemaHash }
          } catch {
            return {}
          }
        },
      },
    })
    // The scheduler's governance gate and improvement engine were built before
    // the coordinator existed; bind both now so proposals and transitions reach it.
    learning.governance.setCollaborators({ coordinator: evolutionMount.coordinator })
    learning.improvement.setCoordinator(evolutionMount.coordinator)
    // Let the coordinator and bandit search draft candidate diffs unless explicitly disabled.
    // Output is validated (suspected files only, no control-plane paths, size cap)
    // and still passes every gate, shadow verification and governance below.
    if (process.env.MIRA_EVOLUTION_SYNTHESIZE !== '0') {
      const synth = createLlmCandidateSynthesizer({
        gateway,
        model: process.env.MIRA_EVOLUTION_MODEL?.trim() || 'auto',
      })
      evolutionMount.coordinator.setCandidateSynthesizer(synth)
      evolutionMount.banditSearch?.setCandidateSynthesizer(synth)
      log('evolution candidate synthesizer enabled (MIRA_EVOLUTION_SYNTHESIZE!=0)')
    }

    evolutionCoordinator = evolutionMount.coordinator
    log(
      `evolution ready — observer watching Bus, ledger=evolution_ledger, routes /evolution/* (Phase 1 read-only)`,
    )
  } catch (e) {
    warn('evolution init failed:', String(e))
  }

  mountPlaybookRoutes(app, {
    db: db as unknown as import('../storage/db.js').MiraDB,
    bus,
    coordinator: evolutionCoordinator,
    resolveOwner,
    resolveRole,
    requireAuth: isProduction() && process.env.MIRA_STRICT_AUTH !== '0',
  })

  // Phase 3 Engine Registry — 15 modular engines
  try {
    const engineRegistry = new EngineRegistry()
    try {
      engineRegistry.setStateStore(
        createSqliteEngineStateStore(db as unknown as import('../storage/db.js').MiraDB),
      )
    } catch {}
    engineRegistry.setEventSink((ev) => {
      try {
        bus.publish({
          type: ev.type,
          payload: ev.payload,
          timestamp: Date.now(),
        })
      } catch {}
    })
    const countTable = (sql: string): number => {
      try {
        const row = (db as unknown as import('../storage/db.js').MiraDB).sqlite
          .prepare(sql)
          .get() as { c?: number } | undefined
        return typeof row?.c === 'number' ? row.c : 0
      } catch {
        return 0
      }
    }
    const hasKeyCheck = (k: string): boolean => {
      try {
        const providerMap = (
          getConfig() as unknown as {
            provider?: Record<
              string,
              { options?: { apiKey?: string | string[]; baseURL?: string } }
            >
          }
        ).provider
        const cfg = providerMap?.[k]
        if (expandApiKey(cfg?.options?.apiKey, k).length > 0) return true
        if (k !== 'colibri') {
          if (isLocalProviderId(k)) return true
          const baseURL = expandProviderEnv(cfg?.options?.baseURL ?? '')
          if (baseURL && isLocalBaseUrl(baseURL)) return true
        }
        return false
      } catch {
        return false
      }
    }
    const resolvePrimaryProvider = (): string => {
      try {
        const c = getConfig() as unknown as {
          model?: string
          routing?: { defaultProvider?: string }
          provider?: Record<string, unknown>
        }
        const configured = c.routing?.defaultProvider?.trim()
        if (configured && hasKeyCheck(configured)) return configured
        const fromModel = c.model?.split('/')[0]?.trim()
        if (fromModel && hasKeyCheck(fromModel)) return fromModel
        for (const cand of ['nvidia', 'openrouter', 'anthropic', 'openai', 'google', 'deepseek']) {
          if (hasKeyCheck(cand)) return cand
        }
        for (const k of Object.keys(c.provider ?? {})) {
          if (k !== 'colibri' && hasKeyCheck(k)) return k
        }
        return configured || fromModel || 'openrouter'
      } catch {
        return (
          (config as unknown as { routing?: { defaultProvider?: string } }).routing
            ?.defaultProvider || 'openrouter'
        )
      }
    }
    const resolveColibriBaseURL = (): string => {
      const fallback = process.env.COLI_BASE_URL?.trim() || 'http://127.0.0.1:8088/v1'
      try {
        const raw = (
          getConfig() as unknown as { provider?: { colibri?: { options?: { baseURL?: string } } } }
        ).provider?.colibri?.options?.baseURL
        return process.env.COLI_BASE_URL?.trim() || raw?.trim() || fallback
      } catch {
        return fallback
      }
    }
    engineRegistry.register(new AgentEngine())
    engineRegistry.register(new MemoryEngine())
    engineRegistry.register(new RetrievalEngine())
    engineRegistry.register(new PlanningEngine())
    engineRegistry.register(new EvaluationEngine())
    engineRegistry.register(
      new LearningEngine({
        schedulerStatus: () => {
          try {
            return learning.scheduler.status()
          } catch {
            return null
          }
        },
      }),
    )
    engineRegistry.register(
      new ToolEngine({
        count: () => {
          try {
            return tools.count()
          } catch {
            return 0
          }
        },
        hasKey: hasKeyCheck,
      }),
    )
    engineRegistry.register(new SecurityEngine({ isEnforceEnabled }))
    engineRegistry.register(
      new ModelEngine({
        providerKeys: () => {
          try {
            return Object.keys(
              (getConfig() as unknown as { provider?: Record<string, unknown> }).provider ?? {},
            )
          } catch {
            return Object.keys(config.provider)
          }
        },
        hasKey: hasKeyCheck,
        healthSnapshot: () => {
          try {
            return (
              registry as unknown as {
                healthSnapshot: () => {
                  lanes: Record<string, unknown>
                  providers: Record<string, unknown>
                }
              }
            ).healthSnapshot()
          } catch {
            return { lanes: {}, providers: {} }
          }
        },
        primary: resolvePrimaryProvider,
        fallback: 'colibri',
        colibriBaseURL: resolveColibriBaseURL,
      }),
    )
    engineRegistry.register(
      new EvolutionEngine({
        proposalCount: async () => {
          try {
            return (await learning.governance?.list())?.length ?? 0
          } catch {
            return 0
          }
        },
        verifyLedgerIntegrity: () => {
          if (!evolutionLedgerInstance) return false
          try {
            return evolutionLedgerInstance.verifyIntegrity().valid
          } catch {
            return false
          }
        },
      }),
    )
    let shadowRef: ShadowMira | null = null
    engineRegistry.register(
      new ShadowEngine({
        activeRuns: () => shadowRef?.count() ?? 0,
        checkIsolation: () => Boolean(shadowRef?.health().isolated),
        getMeasurements: () => {
          if (!shadowRef) return []
          return shadowRef
            .list()
            .filter((rec) => rec.benchmark?.aggregated && rec.measurementProvenance === 'measured')
            .map((rec) => ({
              baseline: {
                ...rec.benchmark!.aggregated.production,
                securityPassed: true,
              },
              candidate: {
                ...rec.benchmark!.aggregated.candidate,
                securityPassed: rec.benchmark!.verifier?.security.passed ?? true,
              },
              latencyMs: rec.benchmark!.aggregated.candidate.latencyMs,
              costDelta:
                rec.benchmark!.aggregated.candidate.costPerTask -
                rec.benchmark!.aggregated.production.costPerTask,
            }))
        },
      }),
    )
    engineRegistry.register(
      new LedgerEngine({
        entryCount: async () => {
          try {
            return (await evolutionLedgerInstance?.list(100))?.length ?? 0
          } catch {
            return 0
          }
        },
        integrityOk: () => {
          if (!evolutionLedgerInstance) return false
          return evolutionLedgerInstance.verifyIntegrity().valid
        },
      }),
    )
    engineRegistry.register(
      new ResearchEngine({
        validatedCount: () => countTable('SELECT COUNT(*) as c FROM knowledge_entries'),
      }),
    )
    engineRegistry.register(
      new PatchEngine({
        snapshotCount: () => countTable('SELECT COUNT(*) as c FROM file_snapshots'),
      }),
    )
    engineRegistry.register(
      new SelfHealingEngine({
        healedCount: () =>
          countTable(`SELECT COUNT(*) as c FROM evolution_ledger WHERE verdict = 'verified'`),
        activeAnomalies: () => 0,
      }),
    )

    if (learning.governance) {
      // Engine upgrades are only accepted for artifacts the governance gate actually promoted.
      engineRegistry.setArtifactVerifier(createGovernanceArtifactVerifier(learning.governance))
    }
    mountEngineRoutes(app, {
      registry: engineRegistry,
      bus,
      resolveOwner,
      resolveRole,
      requireAuth: isProduction() && process.env.MIRA_STRICT_AUTH !== '0',
      getRoutingInfo: () => ({
        primary: resolvePrimaryProvider(),
        fallback: 'colibri',
      }),
    })
    // expose for tests/routes that may import it dynamically (optional)
    ;(globalThis as unknown as Record<string, unknown>).__miraEngineRegistry = engineRegistry
    log(`engines ready — 15 registered (including 7 flagship engineering initiatives)`)

    // Phase 4 Shadow Mira — isolated Candidate vs Production per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 4 + MIRA_SYSTEM_DOCUMENTATION.md:11
    try {
      const shadowMira = new ShadowMira({
        registry: engineRegistry,
        bus,
        metrics,
        gatewayRegistry: registry as unknown as { healthSnapshot: () => unknown },
      })
      shadowRef = shadowMira
      // Late-bind into evolution observe pipeline (see shadowMiraForEvolution above)
      shadowMiraForEvolution = shadowMira
      mountShadowRoutes(app, {
        shadow: shadowMira,
        repoRoot: miraRepoRoot,
        workspaceManager,
        resolveOwner,
        resolveRole,
        bearerOf,
      })
      // §12 Multi-Agent Coordination — task ownership, TTL file locks,
      // conflict detection, version-aware patches, transaction boundaries.
      // Durable store: claims/locks/writes survive a server restart so two
      // agents cannot both believe they hold a lock after a bounce. Fail-soft.
      let coordinationHub: CoordinationHub
      try {
        coordinationHub = new CoordinationHub({
          store: createSqliteCoordinationStore(db),
          strictPersistence: true,
        })
      } catch (coordErr) {
        if (isProduction()) throw coordErr
        coordinationHub = new CoordinationHub()
      }
      mountCoordinationRoutes(app, {
        hub: coordinationHub,
        resolveOwner,
        resolveRole,
        workspaceManager,
        orgOfOwner,
        requireAuth: isProduction() && process.env.MIRA_STRICT_AUTH !== '0',
      })
      ;(globalThis as unknown as Record<string, unknown>).__miraShadow = shadowMira
      log(
        `shadow ready — isolated shadow env (shadow.db or :memory:), Bus isolated, telemetry ingesting`,
      )

      // Phase 5 Canary — 5% traffic via SubgatewayRegistry lane canary vs default per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 5 + MIRA_SYSTEM_DOCUMENTATION.md:10 Reversibility
      try {
        const canaryLedger = new ImprovementLedger(
          db as unknown as import('../storage/db.js').MiraDB,
          bus,
        )
        const canaryManager = new CanaryManager({
          registry: engineRegistry,
          bus,
          ledger: canaryLedger,
          metrics,
          db: db as unknown as import('../storage/db.js').MiraDB,
          gatewayRegistry: registry as unknown as never,
          shadow: shadowMira,
          variantRouter: getVariantRouter(),
          variantScope: getVariantScope(),
        })
        await canaryManager.recoverOnStartup().catch((e) => {
          warn('canary startup recovery failed:', String(e))
        })
        mountCanaryRoutes(app, {
          manager: canaryManager,
          resolveOwner,
          resolveRole,
          bearerOf,
          governance: learning.governance,
          repoRoot: miraRepoRoot,
          workspaceManager,
        })
        ;(globalThis as unknown as Record<string, unknown>).__miraCanary = canaryManager
        // Auto-canary (opt-in, MIRA_CANARY_AUTO_START=1): a successful promote
        // starts a canary for the patched engine — with auto:true so the
        // expiry itself promotes/rolls back per the §16 gates.
        if (process.env.MIRA_CANARY_AUTO_START === '1') {
          canaryStartAfterPromote = (affectedEngine: string) => {
            try {
              const out = canaryManager.startCanary(
                affectedEngine,
                Number(process.env.MIRA_CANARY_TRAFFIC ?? '5'),
                Number(process.env.MIRA_CANARY_DURATION_MS ?? 24 * 60 * 60 * 1000),
                { auto: true },
              )
              log(`auto-canary started for ${affectedEngine}: ${out.canaryId}`)
              return { canaryId: out.canaryId }
            } catch (e) {
              warn('auto-canary start failed:', String(e))
              return null
            }
          }
        }
        log(
          `canary ready — 5% traffic lane canary vs default, monitor 1m, gates +20%/-0.5pp, promote/rollback via EngineRegistry+ledger`,
        )
      } catch (e) {
        warn('canary init failed:', String(e))
      }
    } catch (e) {
      warn('shadow init failed:', String(e))
    }
  } catch (e) {
    warn('engine registry init failed:', String(e))
  }

  // Phase 6 Memory Evolution — per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_SYSTEM_DOCUMENTATION.md:6 + MIRA_EVOLUTION_SPEC.md Phase 6 (Failure Memory)
  try {
    const evolutionMemory = new EvolutionMemory(
      db as unknown as import('../storage/db.js').MiraDB,
      bus,
    )
    mountMemoryEvolutionRoutes(app, {
      db: db as unknown as import('../storage/db.js').MiraDB,
      bus,
      memory: evolutionMemory,
      resolveOwner,
      resolveRole,
      bearerOf,
    })
    ;(globalThis as unknown as Record<string, unknown>).__miraEvolutionMemory = evolutionMemory
    log(`memory-evolution ready — failure memory active`)
  } catch (e) {
    warn('memory-evolution init failed:', String(e))
  }

  // Terminal — HTTP status + browser client hint
  app.get('/terminal', (c) => {
    if (!terminalEnabled())
      return c.json(
        {
          enabled: false,
          error: 'terminal disabled (MIRA_TERMINAL_ENABLED=0 or tools.terminal.enabled=false)',
        },
        403,
      )
    const host = c.req.header('host') ?? `localhost:${PORT}`
    const proto = c.req.header('x-forwarded-proto') ?? (host.includes('localhost') ? 'ws' : 'wss')
    return c.json({
      enabled: true,
      sandbox: terminalSandboxed(),
      ws: `${proto}://${host}/terminal`,
      auth: 'Bearer token or {type:"auth",token} first message',
    })
  })

  // ── WebSocket ────────────────────────────────────────────────────
  interface MiraWSData {
    authenticated?: boolean
    owner?: string
    isTerminal?: boolean
    /** Bearer credential this socket authenticated with — kept for revocation revalidation. */
    token?: string
    cwd?: string
    projectId?: string
  }
  interface MiraWS {
    data?: MiraWSData
    __active: boolean
    __authTimer?: ReturnType<typeof setTimeout>
    __unsub?: () => void
    __owner?: string | null
    /** Credential the socket activated with; undefined when auth is disabled. */
    __token?: string
    __proc?: ReturnType<typeof Bun.spawn>
    __ac?: AbortController
    __idleTimer?: ReturnType<typeof setTimeout>
    __armIdle?: () => void
    __write?: (data: string) => void
    __resize?: (cols: number, rows: number) => void
    __signal?: (signal: string) => void
    __isPty?: boolean
    __sandbox?: boolean
    send(data: string): void
    close(code: number, reason?: string): void
    getBufferedAmount?(): number
  }

  /** Live auth context shared by every WS auth decision (mirrors the HTTP gate). */
  const wsAuthCtx = (): WSAuthContext => ({
    requiredToken: REQUIRED_TOKEN,
    apiKeyCount: API_KEY_OWNERS.size,
    resolveOwner,
  })

  const wsBackpressure = new WeakMap<MiraWS, ReactiveBackpressureController>()
  function backpressureFor(ws: MiraWS): ReactiveBackpressureController {
    let ctrl = wsBackpressure.get(ws)
    if (!ctrl) {
      ctrl = new ReactiveBackpressureController(ws)
      wsBackpressure.set(ws, ctrl)
    }
    return ctrl
  }
  function evictSlowSocket(ws: MiraWS, reason = 'client too slow') {
    wsBackpressure.delete(ws)
    try {
      ws.__unsub?.()
    } catch {}
    try {
      ws.__active = false
    } catch {}
    try {
      ws.__proc?.kill()
    } catch {}
    try {
      ws.close(WS_CLOSE_TOO_SLOW, reason)
    } catch {}
  }
  function sendToSocket(ws: MiraWS, data: string, eventType?: string) {
    let inferredType = eventType
    if (!inferredType && data.length < 4096 && data.startsWith('{')) {
      const m = /"type"\s*:\s*"([^"]+)"/.exec(data)
      if (m) inferredType = m[1]
    }
    const decision = backpressureFor(ws).publish(data, { eventType: inferredType })
    if (decision.action === 'evict') {
      evictSlowSocket(ws)
    }
  }

  function revalidateSocketOrClose(ws: MiraWS): boolean {
    const isTerminal = (ws.data as MiraWSData | undefined)?.isTerminal === true
    const roleDenied =
      isTerminal && ws.__token !== undefined && !terminalRoleAllowed(resolveRole(ws.__token))
    return enforceActiveSocketAuth(ws, wsAuthCtx(), { extraInvalid: roleDenied })
  }

  async function publishAuthorizedClientReply(ws: MiraWS, event: BusEvent): Promise<void> {
    if (!ws.__active || !revalidateSocketOrClose(ws)) return
    const tenancyEnabled = API_KEY_OWNERS.size > 0
    const res = await authorizeClientReply(event, {
      getPendingPermission: (toolCallID) => bus.getPendingPermission(toolCallID),
      getPendingQuestion: (questionID) => getPendingQuestion(questionID),
      canAccessSession: async (sessionID) => {
        const s = await prompt.getSession(sessionID)
        if (!s || !ws.__active) return false
        if (!tenancyEnabled) return true
        const row = {
          ownerID: (s as { ownerID?: string | null }).ownerID ?? null,
          orgID: ((s as { orgID?: string | null }).orgID ?? (await orgOfSession(sessionID))) as
            string | null,
        }
        return sessionVisibleTo(row, ws.__owner, orgOfOwner)
      },
    })
    if (!ws.__active) return
    if (!res.ok) {
      if (res.code === 'forbidden') {
        sendToSocket(
          ws,
          JSON.stringify({
            type: 'server.error',
            payload: { error: res.message, source: 'ws_reply_auth' },
            timestamp: Date.now(),
          }),
        )
      }
      return
    }
    bus.publish(res.event)
  }

  function activateSocket(ws: MiraWS, owner?: string, token?: string) {
    if (ws.__active) return
    ws.__active = true
    ws.__owner = owner ?? null
    ws.__token = token
    clearTimeout(ws.__authTimer)
    const tenancyEnabled = API_KEY_OWNERS.size > 0
    ws.__unsub = bus.subscribeAll((event) => {
      try {
        if (!ws.__active || !revalidateSocketOrClose(ws)) return
        const mode = deliveryModeFor(
          { type: event.type, sessionID: event.sessionID, payload: event.payload },
          tenancyEnabled,
        )
        if (mode === 'drop') return
        if (mode === 'broadcast') {
          sendToSocket(ws, JSON.stringify(event))
          return
        }
        // Scoped: deliver only if at least one referenced session is visible to
        // this socket's owner (own sessions, or same-org via P3.3 tenancy).
        const ids = referencedSessionIds({
          type: event.type,
          sessionID: event.sessionID,
          payload: event.payload,
        })
        void Promise.all(
          ids.map(async (sid) => {
            const o = await ownerOfSession(sid)
            if (!ws.__active) return false
            if (o === null || o === ws.__owner) return true
            const g = await orgOfSession(sid)
            return sessionVisibleTo({ ownerID: o, orgID: g }, ws.__owner, orgOfOwner)
          }),
        ).then((results) => {
          if (!ws.__active || !revalidateSocketOrClose(ws)) return
          if (results.some(Boolean)) sendToSocket(ws, JSON.stringify(event))
        })
      } catch {}
    })
    const seq = bus.currentSequence()
    ws.send(
      JSON.stringify({
        type: 'server.heartbeat',
        payload: { connected: true, sequence: seq },
        sequence: seq,
        timestamp: Date.now(),
      }),
    )
  }

  function activateTerminalSocket(
    ws: MiraWS,
    owner?: string,
    token?: string,
    targetCwd?: string,
    projectId?: string,
  ) {
    if (ws.__active) return
    clearTimeout(ws.__authTimer)

    const tenancyEnabled = API_KEY_OWNERS.size > 0
    const actor: WorkspaceActor | undefined =
      tenancyEnabled || owner || token
        ? {
            ownerId: owner ?? null,
            orgId: owner ? (orgOfOwner(owner) ?? null) : null,
            role: token ? resolveRole(token) : null,
            ownershipEnabled: tenancyEnabled,
          }
        : undefined
    const resolvedRoot = resolveTerminalWorkspaceRoot({
      targetCwd,
      projectId,
      tenancyEnabled,
      actor,
      workspaceManager,
    })
    if (!resolvedRoot.ok) {
      try {
        ws.send(
          JSON.stringify({
            type: 'terminal.output',
            payload: {
              stream: 'stderr',
              data: `\r\n[terminal denied: ${resolvedRoot.error}]\r\n`,
            },
            timestamp: Date.now(),
          }),
        )
      } catch {}
      try {
        ws.close(WS_CLOSE_UNAUTHORIZED, resolvedRoot.error.slice(0, 120))
      } catch {}
      return
    }
    const workspaceRoot = resolvedRoot.cwd

    ws.__active = true
    ws.__owner = owner ?? null
    ws.__token = token
    let sandboxCwd = workspaceRoot
    const decoder = new TextDecoder()
    const sendChunk = (streamName: string, text: string) => {
      if (!text || !ws.__active || !revalidateSocketOrClose(ws)) return
      const frame = JSON.stringify({
        type: 'terminal.output',
        payload: { stream: streamName, data: text },
        timestamp: Date.now(),
      })
      const decision = backpressureFor(ws).publish(frame, { eventType: 'terminal.output' })
      if (decision.action === 'evict') {
        evictSlowSocket(ws, 'terminal client too slow')
      }
    }

    const armIdle = () => {
      if (ws.__idleTimer) clearTimeout(ws.__idleTimer)
      const ms = terminalTimeoutMs()
      if (!ms) return
      ws.__idleTimer = setTimeout(() => {
        try {
          ws.send(
            JSON.stringify({
              type: 'terminal.output',
              payload: {
                stream: 'stderr',
                data: `\n[idle timeout after ${ms}ms — terminal closed]\n`,
              },
              timestamp: Date.now(),
            }),
          )
        } catch {}
        try {
          ws.__ac?.abort()
        } catch {}
        try {
          ws.__proc?.terminal?.close()
        } catch {}
        try {
          ws.__proc?.kill()
        } catch {}
        try {
          ws.close(1000, 'terminal idle timeout')
        } catch {}
      }, ms)
    }
    ws.__armIdle = armIdle

    // Sandboxed mode: persistent interactive shells are disallowed (`terminalExecutionAllowed(true) === false`).
    // Execute each command directly via Bun.spawn([cmd, ...args]) with no shell interpreter,
    // strictly gated by the command allowlist and workspace-root directory containment.
    if (!terminalExecutionAllowed(terminalSandboxed())) {
      ws.__sandbox = true
      ws.__isPty = false
      let activeChild: ReturnType<typeof Bun.spawn> | null = null
      let lineBuf = ''
      let running = false

      const configuredAllowed = (): readonly string[] | undefined => {
        try {
          const cfg = getConfig() as MiraConfig
          const t = (cfg.tools as Record<string, JsonValue> | undefined)?.terminal as
            Record<string, JsonValue> | undefined
          const list = t?.allowedCommands as string[] | undefined
          return Array.isArray(list) ? list : undefined
        } catch {
          return undefined
        }
      }

      const runSandboxedLine = async (rawLine: string) => {
        const parsed = parseSandboxedCommand(rawLine, configuredAllowed())
        if (!parsed.ok) {
          sendChunk('stderr', `${parsed.error}\n`)
          return
        }
        if (parsed.kind === 'noop') return
        if (parsed.kind === 'builtin') {
          if (parsed.cmd === 'pwd') {
            sendChunk('stdout', `${sandboxCwd}\n`)
          } else if (parsed.cmd === 'cd') {
            const next = resolveSandboxCwd(workspaceRoot, sandboxCwd, parsed.args[0])
            if (!next.ok) {
              sendChunk('stderr', `${next.error}\n`)
            } else {
              sandboxCwd = next.cwd
              sendChunk('stdout', `${sandboxCwd}\n`)
            }
          } else if (parsed.cmd === 'help') {
            const list = configuredAllowed() ?? DEFAULT_SANDBOX_ALLOWED_COMMANDS
            sendChunk(
              'stdout',
              `Sandboxed commands (no shell): ${list.join(', ')}, cd, pwd, clear, help, exit\n`,
            )
          } else if (parsed.cmd === 'exit') {
            try {
              ws.send(
                JSON.stringify({
                  type: 'terminal.exit',
                  payload: { code: 0 },
                  timestamp: Date.now(),
                }),
              )
            } catch {}
            try {
              ws.close(1000, 'terminal exit')
            } catch {}
          }
          return
        }

        running = true
        const ac = new AbortController()
        ws.__ac = ac
        try {
          const child = Bun.spawn([parsed.cmd, ...parsed.args], {
            cwd: sandboxCwd,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            env: terminalEnv(),
          })
          activeChild = child
          ws.__proc = child
          const pumpPipe = async (stream: ReadableStream<Uint8Array> | null, name: string) => {
            if (!stream) return
            const reader = stream.getReader()
            const dec = new TextDecoder()
            try {
              while (!ac.signal.aborted && ws.__active) {
                const { done, value } = await reader.read()
                if (done) break
                if (value?.length) sendChunk(name, dec.decode(value, { stream: true }))
              }
            } catch {}
          }
          await Promise.all([
            pumpPipe(child.stdout as ReadableStream<Uint8Array>, 'stdout'),
            pumpPipe(child.stderr as ReadableStream<Uint8Array>, 'stderr'),
            child.exited,
          ])
        } catch (e) {
          sendChunk(
            'stderr',
            `sandbox: failed to execute "${parsed.cmd}": ${e instanceof Error ? e.message : String(e)}\n`,
          )
        } finally {
          running = false
          activeChild = null
          ws.__proc = undefined
          ws.__ac = undefined
        }
      }

      ws.__write = (data: string) => {
        if (!ws.__active) return
        if (data === '\x03') {
          ws.__signal?.('SIGINT')
          return
        }
        lineBuf += data
        const parts = lineBuf.split(/\r?\n/)
        lineBuf = parts.pop() ?? ''
        for (const part of parts) {
          if (running) {
            sendChunk('stderr', 'sandbox: command already running (press Ctrl+C to interrupt)\n')
            continue
          }
          void runSandboxedLine(part)
        }
      }
      ws.__resize = () => {}
      ws.__signal = () => {
        if (activeChild) {
          try {
            activeChild.kill()
          } catch {}
          sendChunk('stderr', '^C\n')
        }
      }

      ws.send(
        JSON.stringify({
          type: 'terminal.connected',
          payload: {
            connected: true,
            owner: ws.__owner,
            sandbox: true,
            cwd: workspaceRoot,
            pty: false,
            platform: process.platform,
          },
          timestamp: Date.now(),
        }),
      )
      const allowedBanner = (configuredAllowed() ?? DEFAULT_SANDBOX_ALLOWED_COMMANDS).join(', ')
      sendChunk(
        'stdout',
        `[sandbox] Non-shell allowlisted terminal ready (${workspaceRoot})\n[sandbox] Allowed: ${allowedBanner}, cd, pwd, clear, help, exit\n`,
      )
      armIdle()
      return
    }

    const shell = process.platform === 'win32' ? 'cmd.exe' : 'bash'
    const cwd = workspaceRoot

    let proc: ReturnType<typeof Bun.spawn>
    let isPty = false
    if (process.platform !== 'win32') {
      try {
        proc = Bun.spawn([shell, '-i'], {
          cwd,
          env: { ...terminalEnv(), TERM: 'xterm-256color', PS1: '\\w \\$ ' },
          terminal: {
            cols: 100,
            rows: 30,
            name: 'xterm-256color',
            data(_term, data) {
              const text = decoder.decode(data, { stream: true })
              sendChunk('stdout', text)
            },
          },
        })
        isPty = true
      } catch {
        proc = Bun.spawn([shell], {
          cwd,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          env: terminalEnv(),
        })
      }
    } else {
      proc = Bun.spawn([shell], {
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: terminalEnv(),
      })
    }

    const ac = new AbortController()
    ws.__proc = proc
    ws.__ac = ac
    ws.__isPty = isPty

    if (!isPty) {
      const pump = async (stream: unknown, name: string) => {
        if (!stream || typeof (stream as any).getReader !== 'function') return
        try {
          const reader = (stream as ReadableStream<Uint8Array>).getReader()
          while (ws.__active) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
              const text = decoder.decode(value, { stream: true })
              sendChunk(name, text)
            }
          }
        } catch {}
      }
      pump(proc.stdout, 'stdout')
      pump(proc.stderr, 'stderr')
    }

    proc.exited.then((code) => {
      if (!ws.__active) return
      try {
        ws.send(
          JSON.stringify({
            type: 'terminal.exit',
            payload: { code },
            timestamp: Date.now(),
          }),
        )
      } catch {}
    })

    ws.__write = (data: string) => {
      try {
        if (isPty && proc.terminal) {
          proc.terminal.write(data)
          return
        }
        const stdin = proc.stdin
        if (
          stdin &&
          typeof stdin !== 'number' &&
          typeof (stdin as Bun.FileSink).write === 'function'
        ) {
          ;(stdin as Bun.FileSink).write(data)
          ;(stdin as Bun.FileSink).flush?.()
        }
      } catch {}
    }
    ws.__resize = (cols: number, rows: number) => {
      try {
        if (
          isPty &&
          proc.terminal &&
          Number.isFinite(cols) &&
          Number.isFinite(rows) &&
          cols > 0 &&
          rows > 0
        ) {
          proc.terminal.resize(Math.floor(cols), Math.floor(rows))
        }
      } catch {}
    }

    ws.send(
      JSON.stringify({
        type: 'terminal.connected',
        payload: {
          connected: true,
          owner: ws.__owner,
          sandbox: terminalSandboxed(),
          cwd,
          pty: isPty,
          platform: process.platform,
        },
        timestamp: Date.now(),
      }),
    )

    ws.__armIdle = () => {
      if (ws.__idleTimer) clearTimeout(ws.__idleTimer)
      const ms = terminalTimeoutMs()
      if (!ms) return
      ws.__idleTimer = setTimeout(() => {
        try {
          ws.send(
            JSON.stringify({
              type: 'terminal.output',
              payload: {
                stream: 'stderr',
                data: `\n[idle timeout after ${ms}ms — terminal closed]\n`,
              },
              timestamp: Date.now(),
            }),
          )
        } catch {}
        try {
          ac.abort()
        } catch {}
        try {
          proc.terminal?.close()
        } catch {}
        try {
          proc.kill()
        } catch {}
        try {
          ws.close(1000, 'terminal idle timeout')
        } catch {}
      }, ms)
    }
    ws.__armIdle()

    if (!isPty) {
      const streamOutput = async (stream: ReadableStream<Uint8Array> | null, name: string) => {
        if (!stream) return
        const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>
        const streamDecoder = new TextDecoder()
        try {
          while (true) {
            if (ac.signal.aborted || !ws.__active) break
            const { value, done } = await reader.read()
            if (done) break
            if (!value?.length) continue
            const text = streamDecoder.decode(value, { stream: true })
            sendChunk(name, text)
          }
        } catch {}
      }
      void streamOutput(proc.stdout as ReadableStream<Uint8Array>, 'stdout')
      void streamOutput(proc.stderr as ReadableStream<Uint8Array>, 'stderr')
    }

    void (proc as { exited: Promise<number> }).exited.then((code: number) => {
      if (ws.__idleTimer) clearTimeout(ws.__idleTimer)
      try {
        proc.terminal?.close()
      } catch {}
      try {
        ws.send(JSON.stringify({ type: 'terminal.exit', payload: { code }, timestamp: Date.now() }))
      } catch {}
      try {
        ws.close(1000, 'terminal exit')
      } catch {}
    })
  }

  // Mount static routes (landing page + SPA) — MUST be the last mount so
  // GET /* never shadows API routes registered above (fix: /evolution,
  // /engines, /shadow, /canary, /memory, /gateway, /me, /webhooks, /v1).
  mountStaticRoutes(app, { tools })

  // ── Bun.serve with port rotation (4096 → 4145 if in use on normal ports) ─────────
  let server: ReturnType<typeof Bun.serve> | null = null
  let actualPort = PORT
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      server = Bun.serve<MiraWSData>({
        port: actualPort,
        hostname: HOST,
        idleTimeout: 180,
        fetch(req, srv) {
          bunServer = srv
          if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
            if (!isOriginAllowed(req.headers.get('origin'), req.headers.get('host'))) {
              return new Response(JSON.stringify({ error: 'forbidden origin' }), {
                status: 403,
                headers: { 'content-type': 'application/json' },
              })
            }
            const url = new URL(req.url)
            const isTerminal = url.pathname === '/terminal'
            if (isTerminal && !terminalEnabled()) {
              return new Response(JSON.stringify({ error: 'terminal disabled' }), {
                status: 403,
                headers: { 'content-type': 'application/json' },
              })
            }
            const allowQueryToken = process.env.MIRA_ALLOW_WS_QUERY_TOKEN === '1'
            const queryToken = allowQueryToken
              ? (url.searchParams.get('token') ?? undefined)
              : undefined
            const cwdQuery = url.searchParams.get('cwd') ?? undefined
            const projectIdQuery = url.searchParams.get('projectId') ?? undefined
            const authHeader =
              req.headers.get('authorization') ?? (queryToken ? `Bearer ${queryToken}` : undefined)
            const { authenticated, owner } = authenticateUpgrade(wsAuthCtx(), authHeader)
            const token = authenticated ? bearerOf(authHeader) : (queryToken ?? undefined)
            if (isTerminal && authenticated && token && !terminalRoleAllowed(resolveRole(token))) {
              return new Response(
                JSON.stringify({ error: 'terminal requires operator or admin role' }),
                {
                  status: 403,
                  headers: { 'content-type': 'application/json' },
                },
              )
            }
            let upgraded = false
            try {
              upgraded = srv.upgrade(req, {
                data: {
                  authenticated,
                  owner,
                  isTerminal,
                  token,
                  cwd: cwdQuery,
                  projectId: projectIdQuery,
                },
              })
            } catch (e) {
              const msg = String((e as Error)?.message ?? e)
              if (msg.includes('writeAfterFIN') || msg.includes('FIN')) {
                // HMR reconnect during bun --watch restart — socket already closed, ignore gracefully
                return undefined
              }
              throw e
            }
            if (!upgraded) {
              // During bun --watch restart HMR may race; don't log writeAfterFIN as error
              return new Response('WebSocket upgrade failed', { status: 500 })
            }
            return undefined
          }
          return app.fetch(req)
        },
        websocket: {
          open(ws) {
            const w = ws as object as MiraWS
            w.__active = false
            const data = w.data as MiraWSData | undefined
            const isTerminal = data?.isTerminal === true
            if (shouldActivateOnOpen(wsAuthCtx(), data?.authenticated === true)) {
              if (isTerminal)
                activateTerminalSocket(w, data?.owner, data?.token, data?.cwd, data?.projectId)
              else activateSocket(w, data?.owner, data?.token)
            } else {
              w.__authTimer = setTimeout(() => {
                if (!w.__active) {
                  try {
                    w.close(
                      WS_CLOSE_UNAUTHORIZED,
                      'unauthorized: auth message not received within timeout',
                    )
                  } catch {}
                }
              }, WS_AUTH_TIMEOUT_MS)
            }
          },
          message(ws, msg) {
            const w = ws as object as MiraWS
            const raw = String(msg)
            if (raw.length > 1_000_000) {
              try {
                w.close(1009, 'message too large')
              } catch {}
              return
            }
            let event: {
              type?: string
              token?: string
              sessionID?: string
              data?: string
              cols?: number
              rows?: number
              cwd?: string
              projectId?: string
            } | null = null
            try {
              event = JSON.parse(raw)
            } catch {}
            if (!w.__active) {
              const owner = ownerFromAuthMessage(wsAuthCtx(), event)
              if (owner !== undefined) {
                const isTerminal = (w.data as MiraWSData | undefined)?.isTerminal === true
                const token = (event as { token?: string } | null)?.token
                const cwd =
                  (event as { cwd?: string } | null)?.cwd ?? (w.data as MiraWSData | undefined)?.cwd
                const projectId =
                  (event as { projectId?: string } | null)?.projectId ??
                  (w.data as MiraWSData | undefined)?.projectId
                if (isTerminal && token && !terminalRoleAllowed(resolveRole(token))) {
                  try {
                    w.close(WS_CLOSE_UNAUTHORIZED, 'terminal requires operator or admin role')
                  } catch {}
                  return
                }
                if (isTerminal) activateTerminalSocket(w, owner, token, cwd, projectId)
                else activateSocket(w, owner, token)
              }
              return
            }
            // Revocation revalidation: an activated socket whose credential has
            // since been revoked or expired must be closed, not left streaming.
            if (!revalidateSocketOrClose(w)) {
              return
            }
            if ((w.data as MiraWSData | undefined)?.isTerminal) {
              if (event?.type === 'terminal.resize') {
                w.__armIdle?.()
                const cols = Number(event.cols)
                const rows = Number(event.rows)
                w.__resize?.(cols, rows)
                return
              }
              if (event?.type === 'terminal.signal') {
                w.__armIdle?.()
                if (w.__signal) w.__signal('SIGINT')
                else w.__write?.('\x03')
                return
              }
              if (event?.type === 'terminal.input' && typeof event.data === 'string') {
                w.__armIdle?.()
                w.__write?.(event.data)
              }
              if (event?.type === 'permission.reply' || event?.type === 'question.reply') {
                void publishAuthorizedClientReply(w, event as BusEvent)
              }
              return
            }
            if (event?.type === 'ping') {
              const seq = bus.currentSequence()
              sendToSocket(
                w,
                JSON.stringify({
                  type: 'server.heartbeat',
                  payload: { pong: true, sequence: seq },
                  sequence: seq,
                  timestamp: Date.now(),
                }),
              )
              return
            }
            if (event?.type === 'sync') {
              const rawSeq = (event as { sinceSequence?: unknown }).sinceSequence
              const sinceSeq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : 0
              const headSeq = bus.currentSequence()
              if (sinceSeq > headSeq) {
                sendToSocket(
                  w,
                  JSON.stringify({
                    type: 'server.sync',
                    payload: { reset: true, currentSequence: headSeq, replayed: 0 },
                    sequence: headSeq,
                    timestamp: Date.now(),
                  }),
                )
                return
              }
              const missed = bus.recent(200, undefined, sinceSeq)
              const tenancyEnabled = API_KEY_OWNERS.size > 0
              void (async () => {
                let replayed = 0
                for (const ev of missed) {
                  if (!w.__active) return
                  const mode = deliveryModeFor(
                    { type: ev.type, sessionID: ev.sessionID, payload: ev.payload },
                    tenancyEnabled,
                  )
                  if (mode === 'drop') continue
                  if (mode === 'broadcast') {
                    sendToSocket(w, JSON.stringify(ev))
                    replayed++
                    continue
                  }
                  const ids = referencedSessionIds({
                    type: ev.type,
                    sessionID: ev.sessionID,
                    payload: ev.payload,
                  })
                  const results = await Promise.all(
                    ids.map(async (sid) => {
                      const o = await ownerOfSession(sid)
                      if (!w.__active) return false
                      if (o === null || o === w.__owner) return true
                      const g = await orgOfSession(sid)
                      return sessionVisibleTo({ ownerID: o, orgID: g }, w.__owner, orgOfOwner)
                    }),
                  )
                  if (w.__active && results.some(Boolean)) {
                    sendToSocket(w, JSON.stringify(ev))
                    replayed++
                  }
                }
                if (w.__active) {
                  sendToSocket(
                    w,
                    JSON.stringify({
                      type: 'server.sync',
                      payload: { reset: false, currentSequence: headSeq, replayed },
                      sequence: headSeq,
                      timestamp: Date.now(),
                    }),
                  )
                }
              })()
              return
            }
            if (event?.type !== 'permission.reply' && event?.type !== 'question.reply') return
            void publishAuthorizedClientReply(w, event as BusEvent)
          },
          close(ws) {
            const w = ws as object as MiraWS
            clearTimeout(w.__authTimer)
            clearTimeout(w.__idleTimer)
            try {
              w.__unsub?.()
            } catch {}
            try {
              w.__ac?.abort()
            } catch {}
            try {
              w.__proc?.terminal?.close()
            } catch {}
            try {
              w.__proc?.kill()
            } catch {}
          },
        },
      })
      break
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      if (
        msg.includes('EADDRINUSE') ||
        msg.includes('address already in use') ||
        msg.includes('Failed to start server') ||
        msg.includes('in use') ||
        msg.includes('port')
      ) {
        if (attempt < 49) {
          warn(`port ${actualPort} in use — trying ${actualPort + 1}`)
          actualPort++
          continue
        }
      }
      throw e
    }
  }
  if (!server) throw new Error(`failed to bind after 50 attempts from ${PORT}`)
  // Export actual port so child processes and clients can discover rotation
  try {
    process.env.PORT = String(server.port)
  } catch {}
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    // Write .mira/port relative to cwd (repo root in normal runs) and also to
    // repo root resolved from file location — handles `bun --cwd packages/server`.
    const candidates = new Set<string>(['.mira/port'])
    try {
      const repoRoot = join(import.meta.dir, '../../..')
      candidates.add(join(repoRoot, '.mira/port'))
    } catch {}
    for (const p of candidates) {
      try {
        const slash = p.lastIndexOf('/')
        const dir = slash >= 0 ? p.slice(0, slash) : '.'
        // node:fs mkdirSync handles both relative and absolute
        mkdirSync(dir, { recursive: true })
        writeFileSync(p, String(server.port), 'utf-8')
      } catch {}
    }
  } catch {}
  log(`✓ listening on http://${server.hostname}:${server.port}`)
  log(`  liveness: GET /healthz (no auth) · detail: GET /health`)
  log(`  prompt:  POST /session/:id/prompt  (SSE)`)
  log(
    `  ws:      WS   /  (BusEvent stream)${terminalEnabled() ? ' · WS /terminal (pty)' : ' · terminal disabled'}`,
  )
  log(`  terminal: GET /terminal → {enabled:${terminalEnabled()}, sandbox:${terminalSandboxed()}}`)

  // Deferred graph builds — run AFTER the server is listening so the CPU-bound
  // code-graph AST parse (662 files) no longer blocks boot. Fire-and-forget: a
  // query arriving before a build finishes simply sees an empty graph, exactly
  // as it could during the old startup-time build window.
  void repoGraph
    .build()
    .then((r) => log(`repo graph built — ${r.nodes} nodes, ${r.edges} edges`))
    .catch((e) => warn('repo graph build failed:', String(e)))
  void semanticGraph
    .build()
    .then((r) =>
      log(
        `semantic graph built — ${r.services} services, ${r.dependencyEdges} deps, ${r.callEdges} calls`,
      ),
    )
    .catch((e) => warn('semantic graph build failed:', String(e)))
  void codeGraph
    .buildGraph()
    .then((r) =>
      log(
        `code graph built — ${r.files} files, ${r.symbols} symbols, ${r.imports} imports, ${r.calls} calls`,
      ),
    )
    .catch((e) => warn('code graph build failed:', String(e)))

  // Graceful shutdown
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log(`\n${signal} — draining…`)
    clearInterval(rateLimitCleanup)
    try {
      server.stop(true)
    } catch {}
    try {
      await mcp.disconnectAll()
    } catch {}
    try {
      const { shutdownAllServers } = await import('../lsp/client.js')
      await shutdownAllServers().catch(() => {})
    } catch {}
    try {
      const { defaultSandboxSessionManager } = await import('../sandbox/session-manager.js')
      const { defaultEgressProxyRegistry } = await import('../workspace/egress-proxy.js')
      const { defaultDualLocalModelRunner } = await import('../gateway/local-runner.js')
      await Promise.all([
        defaultSandboxSessionManager.disposeAll().catch(() => {}),
        defaultEgressProxyRegistry.disposeAll().catch(() => {}),
        defaultDualLocalModelRunner.stop().catch(() => {}),
      ])
    } catch {}
    try {
      await prompt.stopFollowUpWorker()
    } catch {}
    try {
      await exportAllSessions(db)
    } catch {}
    try {
      db.sqlite?.close?.()
    } catch {}
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('beforeExit', () => {
    try {
      void mcp.disconnectAll()
    } catch {}
  })
}

if (import.meta.main) {
  main().catch((err) => {
    error('fatal:', err)
    process.exit(1)
  })
}

export { main }
export * from '../session/prompt.js'
export * from '../tools/registry.js'
export * from '../bus/index.js'
export * from '../storage/db.js'
export * from '../gateway/index.js'
export * from '../permission/index.js'
