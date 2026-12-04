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
  branch: string
  optInConfirmed: boolean
  issuedAt: number
  expiresAt: number
  revoked: boolean
  revokedAt?: number
  revokedReason?: string
}

const DEFAULT_L5_LEASE_TTL_MS = 60 * 60 * 1000 // 1 hour max default
const l5Leases = new Map<string, L5MaintainerLease>()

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
  }

  const branch = input.branch?.trim() || `mira/dev-${Date.now().toString(36)}`
  if (branch === 'main' || branch === 'master' || !branch.startsWith('mira/dev-')) {
    throw new WorkspaceAuthorizationError(
      `L5 workspaces must use a dedicated feature branch matching "mira/dev-*" (got "${branch}")`,
    )
  }

  const now = Date.now()
  const lease: L5MaintainerLease = {
    leaseId: `l5_${randomUUID()}`,
    actorId: input.actorId ?? 'maintainer',
    branch,
    optInConfirmed: true,
    issuedAt: now,
    expiresAt: now + Math.max(1000, Math.min(input.ttlMs ?? DEFAULT_L5_LEASE_TTL_MS, 24 * 60 * 60 * 1000)),
    revoked: false,
  }
  l5Leases.set(lease.leaseId, lease)

  recordIsolationAudit({
    category: 'l5-maintainer',
    action: 'l5_lease_issued',
    allowed: true,
    agentId: lease.actorId,
    autonomyLevel: 'L5',
    metadata: { leaseId: lease.leaseId, branch: lease.branch, expiresAt: lease.expiresAt },
  })

  return lease
}

export function verifyL5LeaseActive(leaseId?: string | null): L5MaintainerLease {
  if (!leaseId) {
    throw new WorkspaceAuthorizationError('Missing L5 maintainer authorization lease')
  }
  const lease = l5Leases.get(leaseId)
  if (!lease) {
    throw new WorkspaceAuthorizationError(`L5 maintainer lease not found: ${leaseId}`)
  }
  if (lease.revoked) {
    throw new WorkspaceAuthorizationError(
      `L5 maintainer lease ${leaseId} was revoked: ${lease.revokedReason ?? 'operator revoked'}`,
    )
  }
  if (Date.now() > lease.expiresAt) {
    lease.revoked = true
    lease.revokedAt = Date.now()
    lease.revokedReason = 'lease expired'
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
  return lease
}

export function revokeL5Lease(leaseId: string, reason = 'revoked by maintainer'): boolean {
  const lease = l5Leases.get(leaseId)
  if (!lease) return false
  lease.revoked = true
  lease.revokedAt = Date.now()
  lease.revokedReason = reason
  recordIsolationAudit({
    category: 'l5-maintainer',
    action: 'l5_lease_revoked',
    allowed: false,
    agentId: lease.actorId,
    autonomyLevel: 'L5',
    reason,
    metadata: { leaseId },
  })
  return true
}

export function getL5Lease(leaseId: string): L5MaintainerLease | undefined {
  return l5Leases.get(leaseId)
}
