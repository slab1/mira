/**
 * PITBE — Credential Broker & Revocable L5 Maintainer Leases
 *
 * Strips all host, server, git, SSH, cloud, and model secrets from agent
 * execution environments and issues isolated temporary HOME directories.
 * Manages explicit opt-in, authenticated, time-bound, revocable L5 leases
 * for Mira self-improvement workspaces.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordIsolationAudit } from './isolation-audit.js'
import { WorkspaceAuthorizationError } from './errors.js'
import type { MiraDB } from '../storage/db.js'

export const AGENT_ENV_ALLOWLIST = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'TZ',
  'NODE_ENV',
  'SHELL',
  'USER',
  'LOGNAME',
  'TMP',
  'TEMP',
] as const

const AGENT_ENV_ALLOWLIST_SET = new Set<string>(AGENT_ENV_ALLOWLIST)

const BLOCKED_EXTRA_ENV_PATTERNS = [
  /^(MIRA_TOKEN|MIRA_ADMIN_TOKEN|MIRA_MAINTAINER_TOKEN|MIRA_APPROVAL_SIGNING_KEY)$/i,
  /(API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|DATABASE_URL|DSN|CONNECTION_STRING|SERVICE_ROLE)/i,
  /^(AWS_|GCP_|GOOGLE_APPLICATION_CREDENTIALS|AZURE_|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN)/i,
  /^(SSH_AUTH_SOCK|SSH_AGENT_PID|GIT_ASKPASS|GIT_CREDENTIALS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)/i,
]

export function buildAgentExecutionEnv(opts: {
  workspaceId?: string
  extraAllowlist?: Record<string, string>
}): { env: Record<string, string>; agentHome: string } {
  const safeId = (opts.workspaceId ?? 'ephemeral').replace(/[^a-zA-Z0-9_-]/g, '_')
  const agentHome = join(tmpdir(), 'mira-agent-homes', safeId)
  try {
    mkdirSync(agentHome, { recursive: true })
  } catch {}

  const env: Record<string, string> = {}
  for (const key of AGENT_ENV_ALLOWLIST) {
    const val = process.env[key]
    if (val !== undefined) {
      env[key] = val
    }
  }

  // Always isolate HOME and disable interactive git credential prompts
  env.HOME = agentHome
  env.TMPDIR = agentHome
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.MIRA_AGENT_ISOLATED = '1'

  if (opts.extraAllowlist) {
    for (const [k, v] of Object.entries(opts.extraAllowlist)) {
      if (
        (AGENT_ENV_ALLOWLIST_SET.has(k) || k.startsWith('MIRA_SANDBOX_') || k.startsWith('MIRA_WORKSPACE_')) &&
        !BLOCKED_EXTRA_ENV_PATTERNS.some((rx) => rx.test(k))
      ) {
        env[k] = v
      }
    }
  }

  return { env, agentHome }
}

// ── Revocable L5 Maintainer Lease Management ─────────────────────────────────

export interface L5MaintainerLease {
  leaseId: string
  actorId: string
  grantingAuthority?: string
  branch: string
  sessionId?: string | null
  capabilities?: string[]
  optInConfirmed: boolean
  issuedAt: number
  expiresAt: number
  revoked: boolean
  revokedAt?: number
  revokedBy?: string
  revokedReason?: string
}

export interface L5LeaseAuditEntry {
  id: number
  leaseId: string
  eventType: 'issued' | 'verified' | 'renewed' | 'expired' | 'revoked' | 'denied'
  actorId: string
  branch: string | null
  sessionId: string | null
  reason: string | null
  metadata: Record<string, unknown>
  createdAt: number
}

interface SqliteLike {
  exec(sql: string): unknown
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
}

interface L5LeaseRow {
  lease_id: string
  actor_id: string
  granting_authority: string
  branch: string
  session_id: string | null
  capabilities_json: string
  opt_in_confirmed: number
  issued_at: number
  expires_at: number
  revoked: number
  revoked_at: number | null
  revoked_by: string | null
  revoked_reason: string | null
}

const DEFAULT_L5_LEASE_TTL_MS = 60 * 60 * 1000 // 1 hour max default
const DEFAULT_L5_CAPABILITIES = ['mira-core-dev', 'worktree-write', 'sandbox-exec'] as const
const l5Leases = new Map<string, L5MaintainerLease>()
let attachedLeaseSqlite: SqliteLike | null = null

function rowToLease(row: L5LeaseRow): L5MaintainerLease {
  let capabilities: string[] = []
  try {
    const parsed = JSON.parse(row.capabilities_json)
    if (Array.isArray(parsed)) {
      capabilities = parsed.filter((c): c is string => typeof c === 'string')
    }
  } catch {
    throw new WorkspaceAuthorizationError(
      `Corrupted L5 maintainer lease record for ${row.lease_id} (fail closed)`,
    )
  }
  return {
    leaseId: row.lease_id,
    actorId: row.actor_id,
    grantingAuthority: row.granting_authority,
    branch: row.branch,
    sessionId: row.session_id ?? null,
    capabilities,
    optInConfirmed: row.opt_in_confirmed === 1,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revoked: row.revoked === 1,
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
    ...(row.revoked_by !== null ? { revokedBy: row.revoked_by } : {}),
    ...(row.revoked_reason !== null ? { revokedReason: row.revoked_reason } : {}),
  }
}

function ensureL5LeaseSchema(sqlite: SqliteLike): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS l5_maintainer_leases (
      lease_id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      granting_authority TEXT NOT NULL,
      branch TEXT NOT NULL,
      session_id TEXT,
      capabilities_json TEXT NOT NULL,
      opt_in_confirmed INTEGER NOT NULL CHECK(opt_in_confirmed = 1),
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1)),
      revoked_at INTEGER,
      revoked_by TEXT,
      revoked_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_l5_leases_branch ON l5_maintainer_leases(branch);
    CREATE INDEX IF NOT EXISTS idx_l5_leases_session ON l5_maintainer_leases(session_id);
    CREATE TABLE IF NOT EXISTS l5_lease_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      branch TEXT,
      session_id TEXT,
      reason TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_l5_lease_audit_lease ON l5_lease_audit(lease_id);
  `)
}

function recordLeaseAuditRow(
  sqlite: SqliteLike,
  entry: {
    leaseId: string
    eventType: L5LeaseAuditEntry['eventType']
    actorId: string
    branch?: string | null
    sessionId?: string | null
    reason?: string | null
    metadata?: Record<string, unknown>
    createdAt?: number
  },
): void {
  sqlite
    .prepare(
      `INSERT INTO l5_lease_audit
        (lease_id, event_type, actor_id, branch, session_id, reason, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.leaseId,
      entry.eventType,
      entry.actorId,
      entry.branch ?? null,
      entry.sessionId ?? null,
      entry.reason ?? null,
      JSON.stringify(entry.metadata ?? {}),
      entry.createdAt ?? Date.now(),
    )
}

function withImmediateTx<T>(sqlite: SqliteLike, fn: () => T): T {
  sqlite.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    sqlite.exec('COMMIT')
    return out
  } catch (err) {
    try {
      sqlite.exec('ROLLBACK')
    } catch {}
    throw err
  }
}

/**
 * Attach a durable SQLite database for L5 maintainer leases and audit logs.
 * Once attached, all L5 lease operations fail closed if the DB is unavailable
 * or inconsistent (never falling back to in-memory state).
 */
export function attachL5LeaseStore(db: MiraDB | { sqlite?: SqliteLike } | null | undefined): void {
  const sqlite = (db as { sqlite?: SqliteLike } | null | undefined)?.sqlite
  if (!sqlite || typeof sqlite.exec !== 'function' || typeof sqlite.prepare !== 'function') {
    throw new WorkspaceAuthorizationError('Invalid SQLite handle for L5 maintainer lease store')
  }
  ensureL5LeaseSchema(sqlite)
  attachedLeaseSqlite = sqlite
}

/** Test seam: detach SQLite lease store and clear in-memory map (simulating restart). */
export function resetL5LeaseStoreForTests(opts?: { clearMemory?: boolean }): void {
  attachedLeaseSqlite = null
  if (opts?.clearMemory !== false) {
    l5Leases.clear()
  }
}

function safeTokenEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  let diff = 0
  for (let i = 0; i < ha.length; i++) diff |= ha[i]! ^ hb[i]!
  return diff === 0
}

export function assertMaintainerAuthorizedForL5Action(input: {
  maintainerToken?: string
  actorId?: string | null
  actorRole?: string | null
  action?: string
}): string {
  const configuredToken =
    process.env.MIRA_MAINTAINER_TOKEN?.trim() ||
    process.env.MIRA_ADMIN_TOKEN?.trim() ||
    process.env.MIRA_TOKEN?.trim()

  const isAdminRole = input.actorRole === 'admin' || input.actorRole === 'maintainer'
  const tokenValid =
    configuredToken && input.maintainerToken
      ? safeTokenEquals(input.maintainerToken, configuredToken)
      : false

  if (configuredToken) {
    if (!tokenValid) {
      recordIsolationAudit({
        category: 'l5-maintainer',
        action: input.action ?? 'l5_action_denied_bad_token',
        allowed: false,
        agentId: input.actorId ?? null,
        autonomyLevel: 'L5',
        reason: 'Invalid or missing maintainer authorization token for L5 action',
      })
      throw new WorkspaceAuthorizationError(
        'Valid authenticated maintainer credentials required for L5 access',
      )
    }
    return input.actorId ?? 'maintainer'
  }

  if (!isAdminRole || !input.actorId) {
    recordIsolationAudit({
      category: 'l5-maintainer',
      action: input.action ?? 'l5_action_denied_unauthenticated',
      allowed: false,
      agentId: input.actorId ?? null,
      autonomyLevel: 'L5',
      reason: 'Authenticated admin/maintainer identity required for L5 access',
    })
    throw new WorkspaceAuthorizationError(
      'Authenticated maintainer role or MIRA_MAINTAINER_TOKEN required for L5 access',
    )
  }

  return input.actorId
}

export function isL5OptInEnabled(explicitOptIn?: boolean): boolean {
  if (explicitOptIn === true) return true
  const env = process.env.MIRA_L5_DEV_ENABLED?.trim().toLowerCase()
  return env === '1' || env === 'true'
}

export function authorizeAndIssueL5Lease(input: {
  maintainerToken?: string
  actorId?: string | null
  actorRole?: string | null
  branch?: string
  sessionId?: string | null
  capabilities?: string[]
  optIn?: boolean
  ttlMs?: number
}): L5MaintainerLease {
  if (!isL5OptInEnabled(input.optIn)) {
    recordIsolationAudit({
      category: 'l5-maintainer',
      action: 'l5_lease_denied_no_opt_in',
      allowed: false,
      agentId: input.actorId ?? null,
      autonomyLevel: 'L5',
      reason: 'L5 Mira development requires explicit opt-in (MIRA_L5_DEV_ENABLED=1 or explicit optIn)',
    })
    throw new WorkspaceAuthorizationError(
      'L5 Mira development mode requires explicit maintainer opt-in',
    )
  }

  const configuredToken =
    process.env.MIRA_MAINTAINER_TOKEN?.trim() ||
    process.env.MIRA_ADMIN_TOKEN?.trim() ||
    process.env.MIRA_TOKEN?.trim()

  const isAdminRole = input.actorRole === 'admin' || input.actorRole === 'maintainer'
  const tokenValid =
    configuredToken && input.maintainerToken
      ? safeTokenEquals(input.maintainerToken, configuredToken)
      : false

  let grantingAuthority = 'token'
  if (configuredToken) {
    if (!tokenValid) {
      recordIsolationAudit({
        category: 'l5-maintainer',
        action: 'l5_lease_denied_bad_token',
        allowed: false,
        agentId: input.actorId ?? null,
        autonomyLevel: 'L5',
        reason: 'Invalid or missing maintainer authorization token for L5 lease',
      })
      throw new WorkspaceAuthorizationError('Valid authenticated maintainer credentials required for L5 access')
    }
    grantingAuthority = 'maintainer-token'
  } else if (!isAdminRole || !input.actorId) {
    recordIsolationAudit({
      category: 'l5-maintainer',
      action: 'l5_lease_denied_unauthenticated',
      allowed: false,
      agentId: input.actorId ?? null,
      autonomyLevel: 'L5',
      reason: 'Authenticated admin/maintainer identity required for L5 access',
    })
    throw new WorkspaceAuthorizationError(
      'Authenticated maintainer role or MIRA_MAINTAINER_TOKEN required for L5 access',
    )
  } else {
    grantingAuthority = `role:${input.actorRole}`
  }

  const branch = input.branch?.trim() || `mira/dev-${Date.now().toString(36)}`
  if (branch === 'main' || branch === 'master' || !branch.startsWith('mira/dev-')) {
    throw new WorkspaceAuthorizationError(
      `L5 workspaces must use a dedicated feature branch matching "mira/dev-*" (got "${branch}")`,
    )
  }

  const now = Date.now()
  const capabilities =
    input.capabilities && input.capabilities.length > 0
      ? [...new Set(input.capabilities)]
      : [...DEFAULT_L5_CAPABILITIES]
  const lease: L5MaintainerLease = {
    leaseId: `l5_${randomUUID()}`,
    actorId: input.actorId ?? 'maintainer',
    grantingAuthority,
    branch,
    sessionId: input.sessionId ?? null,
    capabilities,
    optInConfirmed: true,
    issuedAt: now,
    expiresAt: now + Math.max(1000, Math.min(input.ttlMs ?? DEFAULT_L5_LEASE_TTL_MS, 24 * 60 * 60 * 1000)),
    revoked: false,
  }

  if (attachedLeaseSqlite) {
    try {
      withImmediateTx(attachedLeaseSqlite, () => {
        attachedLeaseSqlite!
          .prepare(
            `INSERT INTO l5_maintainer_leases
              (lease_id, actor_id, granting_authority, branch, session_id, capabilities_json,
               opt_in_confirmed, issued_at, expires_at, revoked, revoked_at, revoked_by, revoked_reason)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, NULL, NULL, NULL)`,
          )
          .run(
            lease.leaseId,
            lease.actorId,
            grantingAuthority,
            lease.branch,
            lease.sessionId ?? null,
            JSON.stringify(capabilities),
            lease.issuedAt,
            lease.expiresAt,
          )
        recordLeaseAuditRow(attachedLeaseSqlite!, {
          leaseId: lease.leaseId,
          eventType: 'issued',
          actorId: lease.actorId,
          branch: lease.branch,
          sessionId: lease.sessionId ?? null,
          metadata: { grantingAuthority, capabilities, expiresAt: lease.expiresAt },
          createdAt: now,
        })
      })
    } catch (err) {
      if (err instanceof WorkspaceAuthorizationError) throw err
      throw new WorkspaceAuthorizationError(
        `Failed to persist L5 maintainer lease (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  } else {
    l5Leases.set(lease.leaseId, lease)
  }

  recordIsolationAudit({
    category: 'l5-maintainer',
    action: 'l5_lease_issued',
    allowed: true,
    agentId: lease.actorId,
    autonomyLevel: 'L5',
    metadata: {
      leaseId: lease.leaseId,
      branch: lease.branch,
      sessionId: lease.sessionId ?? null,
      grantingAuthority,
      capabilities,
      expiresAt: lease.expiresAt,
    },
  })

  return lease
}

export function verifyL5LeaseActive(
  leaseId?: string | null,
  scope?: { branch?: string | null; sessionId?: string | null },
): L5MaintainerLease {
  if (!leaseId) {
    throw new WorkspaceAuthorizationError('Missing L5 maintainer authorization lease')
  }

  let lease: L5MaintainerLease | undefined
  if (attachedLeaseSqlite) {
    try {
      lease = withImmediateTx(attachedLeaseSqlite, () => {
        const row = attachedLeaseSqlite!
          .prepare(`SELECT * FROM l5_maintainer_leases WHERE lease_id = ?`)
          .get(leaseId) as L5LeaseRow | undefined
        if (!row) return undefined
        const parsed = rowToLease(row)
        if (!parsed.revoked && Date.now() > parsed.expiresAt) {
          const now = Date.now()
          attachedLeaseSqlite!
            .prepare(
              `UPDATE l5_maintainer_leases
               SET revoked = 1, revoked_at = ?, revoked_by = ?, revoked_reason = ?
               WHERE lease_id = ? AND revoked = 0`,
            )
            .run(now, 'system:expiry', 'lease expired', leaseId)
          recordLeaseAuditRow(attachedLeaseSqlite!, {
            leaseId,
            eventType: 'expired',
            actorId: parsed.actorId,
            branch: parsed.branch,
            sessionId: parsed.sessionId ?? null,
            reason: 'lease expired',
            createdAt: now,
          })
          parsed.revoked = true
          parsed.revokedAt = now
          parsed.revokedBy = 'system:expiry'
          parsed.revokedReason = 'lease expired'
        }
        return parsed
      })
    } catch (err) {
      if (err instanceof WorkspaceAuthorizationError) throw err
      throw new WorkspaceAuthorizationError(
        `L5 maintainer lease store unavailable (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  } else {
    lease = l5Leases.get(leaseId)
    if (lease && !lease.revoked && Date.now() > lease.expiresAt) {
      lease.revoked = true
      lease.revokedAt = Date.now()
      lease.revokedBy = 'system:expiry'
      lease.revokedReason = 'lease expired'
    }
  }

  if (!lease) {
    throw new WorkspaceAuthorizationError(`L5 maintainer lease not found: ${leaseId}`)
  }
  if (lease.revoked) {
    const isExpiry = lease.revokedReason === 'lease expired'
    if (isExpiry) {
      recordIsolationAudit({
        category: 'l5-maintainer',
        action: 'l5_lease_expired',
        allowed: false,
        agentId: lease.actorId,
        autonomyLevel: 'L5',
        reason: 'L5 lease expired; privileged actions halted',
        metadata: { leaseId },
      })
      throw new WorkspaceAuthorizationError(`L5 maintainer lease ${leaseId} has expired`)
    }
    throw new WorkspaceAuthorizationError(
      `L5 maintainer lease ${leaseId} was revoked: ${lease.revokedReason ?? 'operator revoked'}`,
    )
  }

  // Enforce scope bindings fail-closed to prevent replaying a lease against a different
  // branch or session, or omitting scope on a scoped lease.
  if (lease.branch && scope?.branch !== lease.branch) {
    throw new WorkspaceAuthorizationError(
      `L5 maintainer lease ${leaseId} branch mismatch (bound to "${lease.branch}", got "${scope?.branch ?? 'unset'}")`,
    )
  }
  if (lease.sessionId && scope?.sessionId !== lease.sessionId) {
    throw new WorkspaceAuthorizationError(
      `L5 maintainer lease ${leaseId} session mismatch (bound to "${lease.sessionId}", got "${scope?.sessionId ?? 'unset'}")`,
    )
  }

  return lease
}

export function revokeL5Lease(
  leaseId: string,
  reason = 'revoked by maintainer',
  revokedBy = 'maintainer',
): boolean {
  const now = Date.now()
  let lease: L5MaintainerLease | undefined
  if (attachedLeaseSqlite) {
    try {
      lease = withImmediateTx(attachedLeaseSqlite, () => {
        const row = attachedLeaseSqlite!
          .prepare(`SELECT * FROM l5_maintainer_leases WHERE lease_id = ?`)
          .get(leaseId) as L5LeaseRow | undefined
        if (!row) return undefined
        const parsed = rowToLease(row)
        if (!parsed.revoked) {
          attachedLeaseSqlite!
            .prepare(
              `UPDATE l5_maintainer_leases
               SET revoked = 1, revoked_at = ?, revoked_by = ?, revoked_reason = ?
               WHERE lease_id = ?`,
            )
            .run(now, revokedBy, reason, leaseId)
          recordLeaseAuditRow(attachedLeaseSqlite!, {
            leaseId,
            eventType: 'revoked',
            actorId: revokedBy,
            branch: parsed.branch,
            sessionId: parsed.sessionId ?? null,
            reason,
            createdAt: now,
          })
          parsed.revoked = true
          parsed.revokedAt = now
          parsed.revokedBy = revokedBy
          parsed.revokedReason = reason
        }
        return parsed
      })
    } catch (err) {
      if (err instanceof WorkspaceAuthorizationError) throw err
      throw new WorkspaceAuthorizationError(
        `Failed to revoke L5 maintainer lease in durable store (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  } else {
    lease = l5Leases.get(leaseId)
    if (!lease) return false
    lease.revoked = true
    lease.revokedAt = now
    lease.revokedBy = revokedBy
    lease.revokedReason = reason
  }

  if (!lease) return false
  recordIsolationAudit({
    category: 'l5-maintainer',
    action: 'l5_lease_revoked',
    allowed: false,
    agentId: revokedBy,
    autonomyLevel: 'L5',
    reason,
    metadata: { leaseId, leaseActorId: lease.actorId },
  })
  return true
}

export function renewL5Lease(
  leaseId: string,
  opts?: { ttlMs?: number; renewedBy?: string | null },
): L5MaintainerLease {
  if (!leaseId || !leaseId.trim()) {
    throw new WorkspaceAuthorizationError('Missing L5 maintainer lease id')
  }
  const now = Date.now()
  const ttlRaw = opts?.ttlMs ?? DEFAULT_L5_LEASE_TTL_MS
  const clampedTtl = Math.max(60_000, Math.min(ttlRaw, 24 * 60 * 60 * 1000))
  const maxAllowedExpiry = now + 24 * 60 * 60 * 1000
  const actorId = opts?.renewedBy?.trim() || 'maintainer'

  let renewed: L5MaintainerLease | undefined
  if (attachedLeaseSqlite) {
    try {
      renewed = withImmediateTx(attachedLeaseSqlite, () => {
        const row = attachedLeaseSqlite!
          .prepare(`SELECT * FROM l5_maintainer_leases WHERE lease_id = ?`)
          .get(leaseId) as L5LeaseRow | undefined
        if (!row) {
          throw new WorkspaceAuthorizationError(`L5 maintainer lease not found: ${leaseId}`)
        }
        const parsed = rowToLease(row)
        if (parsed.revoked) {
          throw new WorkspaceAuthorizationError(
            `Cannot renew revoked L5 maintainer lease ${leaseId}: ${parsed.revokedReason ?? 'revoked'}`,
          )
        }
        if (now > parsed.expiresAt) {
          attachedLeaseSqlite!
            .prepare(
              `UPDATE l5_maintainer_leases
               SET revoked = 1, revoked_at = ?, revoked_by = ?, revoked_reason = ?
               WHERE lease_id = ? AND revoked = 0`,
            )
            .run(now, 'system:expiry', 'lease expired', leaseId)
          recordLeaseAuditRow(attachedLeaseSqlite!, {
            leaseId,
            eventType: 'expired',
            actorId: parsed.actorId,
            branch: parsed.branch,
            sessionId: parsed.sessionId ?? null,
            reason: 'lease expired before renewal',
            createdAt: now,
          })
          throw new WorkspaceAuthorizationError(`L5 maintainer lease ${leaseId} has expired`)
        }
        const nextExpiresAt = Math.min(maxAllowedExpiry, Math.max(parsed.expiresAt, now) + clampedTtl)
        attachedLeaseSqlite!
          .prepare(`UPDATE l5_maintainer_leases SET expires_at = ? WHERE lease_id = ?`)
          .run(nextExpiresAt, leaseId)
        recordLeaseAuditRow(attachedLeaseSqlite!, {
          leaseId,
          eventType: 'renewed',
          actorId,
          branch: parsed.branch,
          sessionId: parsed.sessionId ?? null,
          reason: `extended ttl by ${clampedTtl}ms`,
          metadata: { previousExpiresAt: parsed.expiresAt, nextExpiresAt },
          createdAt: now,
        })
        return { ...parsed, expiresAt: nextExpiresAt }
      })
    } catch (err) {
      if (err instanceof WorkspaceAuthorizationError) throw err
      throw new WorkspaceAuthorizationError(
        `Failed to renew L5 maintainer lease (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  } else {
    const existing = l5Leases.get(leaseId)
    if (!existing) {
      throw new WorkspaceAuthorizationError(`L5 maintainer lease not found: ${leaseId}`)
    }
    if (existing.revoked) {
      throw new WorkspaceAuthorizationError(
        `Cannot renew revoked L5 maintainer lease ${leaseId}: ${existing.revokedReason ?? 'revoked'}`,
      )
    }
    if (now > existing.expiresAt) {
      existing.revoked = true
      existing.revokedAt = now
      existing.revokedBy = 'system:expiry'
      existing.revokedReason = 'lease expired'
      throw new WorkspaceAuthorizationError(`L5 maintainer lease ${leaseId} has expired`)
    }
    const nextExpiresAt = Math.min(maxAllowedExpiry, Math.max(existing.expiresAt, now) + clampedTtl)
    existing.expiresAt = nextExpiresAt
    renewed = { ...existing }
  }

  recordIsolationAudit({
    category: 'l5-maintainer',
    action: 'l5_lease_renewed',
    allowed: true,
    agentId: actorId,
    autonomyLevel: 'L5',
    metadata: {
      leaseId: renewed.leaseId,
      branch: renewed.branch,
      expiresAt: renewed.expiresAt,
    },
  })
  return renewed
}

export function getL5Lease(leaseId: string): L5MaintainerLease | undefined {
  if (attachedLeaseSqlite) {
    try {
      const row = attachedLeaseSqlite
        .prepare(`SELECT * FROM l5_maintainer_leases WHERE lease_id = ?`)
        .get(leaseId) as L5LeaseRow | undefined
      return row ? rowToLease(row) : undefined
    } catch (err) {
      if (err instanceof WorkspaceAuthorizationError) throw err
      throw new WorkspaceAuthorizationError(
        `Failed to read L5 maintainer lease store (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return l5Leases.get(leaseId)
}

export function listL5Leases(opts?: { includeRevoked?: boolean }): L5MaintainerLease[] {
  const includeRevoked = Boolean(opts?.includeRevoked)
  if (attachedLeaseSqlite) {
    try {
      const sql = includeRevoked
        ? `SELECT * FROM l5_maintainer_leases ORDER BY issued_at DESC`
        : `SELECT * FROM l5_maintainer_leases WHERE revoked = 0 ORDER BY issued_at DESC`
      const rows = attachedLeaseSqlite.prepare(sql).all() as L5LeaseRow[]
      return rows.map(rowToLease)
    } catch (err) {
      if (err instanceof WorkspaceAuthorizationError) throw err
      throw new WorkspaceAuthorizationError(
        `Failed to list L5 maintainer leases (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return Array.from(l5Leases.values())
    .filter((l) => includeRevoked || !l.revoked)
    .sort((a, b) => b.issuedAt - a.issuedAt)
}

export function listL5LeaseAudit(leaseId?: string): L5LeaseAuditEntry[] {
  if (!attachedLeaseSqlite) return []
  try {
    const rows = (
      leaseId
        ? attachedLeaseSqlite
            .prepare(`SELECT * FROM l5_lease_audit WHERE lease_id = ? ORDER BY id ASC`)
            .all(leaseId)
        : attachedLeaseSqlite.prepare(`SELECT * FROM l5_lease_audit ORDER BY id ASC`).all()
    ) as Array<{
      id: number
      lease_id: string
      event_type: L5LeaseAuditEntry['eventType']
      actor_id: string
      branch: string | null
      session_id: string | null
      reason: string | null
      metadata_json: string
      created_at: number
    }>
    return rows.map((r) => ({
      id: r.id,
      leaseId: r.lease_id,
      eventType: r.event_type,
      actorId: r.actor_id,
      branch: r.branch,
      sessionId: r.session_id,
      reason: r.reason,
      metadata: (() => {
        try {
          return JSON.parse(r.metadata_json) as Record<string, unknown>
        } catch {
          return {}
        }
      })(),
      createdAt: r.created_at,
    }))
  } catch (err) {
    throw new WorkspaceAuthorizationError(
      `Failed to read L5 lease audit trail (fail closed): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}
