/**
 * Workspace Permissions, Path Confinement, and Authorization
 * Single canonical security boundary shared across browser routes, tool calls,
 * and workspace lifecycle operations.
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { getConfig } from '../config/store.js'
import {
  isEnforceEnabled,
  isPathAllowed,
  parseWorkspaceRoots,
  sanitizePath,
} from '../guardrails/index.js'
import { isWorkspaceWritableStatus, type WorkspaceContext } from './context.js'

import {
  isBlockedWorkspaceRoot,
  isSensitiveRelativePath,
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from './errors.js'
import {
  assertNoPrivilegeEscalation,
  canMutateAtAutonomy,
  type AutonomyLevel,
} from './agent-capabilities.js'
import { verifyL5LeaseActive } from './credential-broker.js'
import { assertCoreProtectedForWorkspace } from './integrity-monitor.js'
import { recordIsolationAudit } from './isolation-audit.js'

export {
  isBlockedWorkspaceRoot,
  isSensitiveRelativePath,
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
}

/**
 * Allowed roots come only from server-controlled sources: env override, then
 * the server's own config (read from the server process cwd). The requested
 * `cwd` is untrusted input, so its own config must never widen the boundary.
 * With nothing configured, enforced mode accepts the requested project dir
 * (still subject to the blocked-roots list); set MIRA_WORKSPACE_ROOTS to pin.
 */
export function resolveEffectiveAllowedRoots(requestedCwd: string): string[] {
  const envRoots = parseWorkspaceRoots()
  if (envRoots) return envRoots
  try {
    const cfg = getConfig(resolve(process.cwd()))
    if (cfg.guardrails?.allowedRoots !== undefined && cfg.guardrails.allowedRoots.length > 0) {
      return cfg.guardrails.allowedRoots
    }
  } catch {
    // Fall through to enforce default
  }
  return isEnforceEnabled() ? [resolve(requestedCwd)] : []
}

export function resolveWorkspaceCwd(
  cwdQuery?: string,
  projectId?: string,
  opts?: {
    workspaceManager?: { getProject(idOrPath: string): { canonicalPath: string } | undefined }
    projectLookup?: (id: string) => string | undefined
  },
):
  | { ok: true; cwd: string; cwdReal: string; isExplicitCwd: boolean; allowedRoots: string[] }
  | { ok: false; status: number; error: string } {
  let cwd: string | undefined
  if (cwdQuery) {
    cwd = cwdQuery
  } else if (projectId) {
    const resolvedByLookup =
      opts?.projectLookup?.(projectId) ??
      opts?.workspaceManager?.getProject(projectId)?.canonicalPath
    if (resolvedByLookup) {
      cwd = resolvedByLookup
    } else if (opts?.workspaceManager || opts?.projectLookup) {
      return { ok: false, status: 404, error: `project not found: ${projectId}` }
    } else if (isAbsolute(projectId) && existsSync(projectId)) {
      cwd = projectId
    } else {
      return { ok: false, status: 404, error: `project not found: ${projectId}` }
    }
  } else {
    return { ok: false, status: 400, error: 'cwd or projectId is required' }
  }

  const sanitizedCwd = sanitizePath(cwd)
  if (!sanitizedCwd.ok) {
    const reason = sanitizedCwd.reason ?? ''
    if (
      reason.includes('traversal') ||
      reason.includes('null byte') ||
      reason.includes('encoded')
    ) {
      return { ok: false, status: 400, error: `invalid cwd: ${reason}` }
    }
  } else {
    cwd = sanitizedCwd.sanitized ?? cwd
  }
  if (!isAbsolute(cwd)) {
    cwd = join(process.cwd(), cwd)
  }
  cwd = cwd.replace(/\/+/g, '/').replace(/\/$/, '') || '/'

  // Reject blocked roots (filesystem roots, /etc, credential dirs) before any
  // stat: always 403, even if the path does not exist on this host.
  if (isBlockedWorkspaceRoot(cwd)) {
    return { ok: false, status: 403, error: `cwd not allowed: ${cwd}` }
  }

  try {
    if (!existsSync(cwd)) {
      return { ok: false, status: 404, error: `cwd not found: ${cwd}` }
    }
    const st = statSync(cwd)
    if (!st.isDirectory()) {
      return { ok: false, status: 400, error: `cwd not a directory: ${cwd}` }
    }
  } catch (e) {
    return { ok: false, status: 400, error: `invalid cwd: ${String(e)}` }
  }

  let cwdReal = cwd
  try {
    cwdReal = realpathSync(cwd)
  } catch {}

  if (isBlockedWorkspaceRoot(cwdReal)) {
    return { ok: false, status: 403, error: `cwd not allowed: ${cwd}` }
  }

  const isExplicitCwd = !!cwdQuery || !!projectId
  const allowedRoots = resolveEffectiveAllowedRoots(cwd)

  if (isExplicitCwd && allowedRoots.length > 0 && !isPathAllowed(cwd, allowedRoots, cwd)) {
    return { ok: false, status: 403, error: `cwd not allowed: ${cwd}` }
  }

  return { ok: true, cwd, cwdReal, isExplicitCwd, allowedRoots }
}

export function resolveConfinedFile(
  cwdReal: string,
  rawPath: string,
  allowNonExistent: boolean,
):
  | { ok: true; relPath: string; resolvedPath: string }
  | { ok: false; status: number; error: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, status: 400, error: 'path is required' }
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    return { ok: false, status: 400, error: 'invalid path characters' }
  }
  const cleanRel = rawPath.trim().replace(/^\/+/, '').replace(/^\.\//, '')
  if (!cleanRel || cleanRel === '.' || cleanRel.split('/').includes('..')) {
    return { ok: false, status: 400, error: 'path traversal is not allowed' }
  }
  const sanitized = sanitizePath(cleanRel)
  if (!sanitized.ok) {
    const isSensitive =
      sanitized.reason?.includes('sensitive') || sanitized.reason?.includes('blocked')
    return { ok: false, status: isSensitive ? 403 : 400, error: sanitized.reason ?? 'invalid path' }
  }
  const sensitiveReason = isSensitiveRelativePath(cleanRel)
  if (sensitiveReason) {
    return { ok: false, status: 403, error: sensitiveReason }
  }

  const rootWithSep = cwdReal.endsWith(sep) ? cwdReal : cwdReal + sep
  const resolved = resolve(cwdReal, cleanRel)
  if (resolved !== cwdReal && !resolved.startsWith(rootWithSep)) {
    return { ok: false, status: 403, error: 'path escapes workspace root' }
  }

  if (existsSync(resolved)) {
    try {
      const realTarget = realpathSync(resolved)
      if (realTarget !== cwdReal && !realTarget.startsWith(rootWithSep)) {
        return { ok: false, status: 403, error: 'symlink escapes workspace root' }
      }
      return { ok: true, relPath: cleanRel, resolvedPath: realTarget }
    } catch {
      return { ok: false, status: 403, error: 'unable to verify target path' }
    }
  }

  if (!allowNonExistent) {
    return { ok: false, status: 404, error: `file not found: ${cleanRel}` }
  }

  let ancestor = dirname(resolved)
  while (ancestor && ancestor !== cwdReal && !existsSync(ancestor)) {
    const next = dirname(ancestor)
    if (next === ancestor) break
    ancestor = next
  }
  try {
    const realAncestor = realpathSync(ancestor)
    if (realAncestor !== cwdReal && !realAncestor.startsWith(rootWithSep)) {
      return { ok: false, status: 403, error: 'parent directory escapes workspace root' }
    }
  } catch {
    return { ok: false, status: 403, error: 'invalid parent directory' }
  }

  return { ok: true, relPath: cleanRel, resolvedPath: resolved }
}

/**
 * Confine a tool path (absolute or relative) to an assigned WorkspaceContext,
 * enforcing rolePolicy (readonly/review-snapshot), lifecycle status, TTL expiration,
 * sensitive-file protection, and symlink realpath containment.
 */
export function confineToolPath(
  ws: WorkspaceContext,
  rawPath: string,
  mode: 'read' | 'write',
  baseCwd?: string,
): { resolvedPath: string; relPath: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new WorkspaceConfinementError('path must be a non-empty string')
  }
  if (rawPath.includes('\0')) {
    throw new WorkspaceConfinementError('null byte in path is forbidden')
  }
  if (ws.expiresAt && Date.now() > ws.expiresAt) {
    throw new WorkspaceLifecycleError(
      `Workspace ${ws.workspaceId} has expired and cannot be accessed`,
    )
  }

  if (ws.isMiraCoreDev || ws.autonomyLevel === 'L5') {
    verifyL5LeaseActive(ws.l5LeaseId, {
      branch: ws.branch,
      sessionId: ws.sessionId,
    })
  }

  if (mode === 'write') {
    if (ws.rolePolicy === 'readonly' || ws.rolePolicy === 'review-snapshot') {
      throw new WorkspaceConfinementError(
        `Workspace ${ws.workspaceId} has rolePolicy "${ws.rolePolicy}"; write operations are forbidden`,
      )
    }
    if (ws.autonomyLevel && !canMutateAtAutonomy(ws.autonomyLevel)) {
      throw new WorkspaceConfinementError(
        `Workspace ${ws.workspaceId} has autonomyLevel "${ws.autonomyLevel}"; write operations are forbidden`,
      )
    }
    if (!isWorkspaceWritableStatus(ws.status)) {
      throw new WorkspaceLifecycleError(
        `Workspace ${ws.workspaceId} is in status "${ws.status}"; writes are not allowed`,
      )
    }
  }

  const sanitized = sanitizePath(rawPath)
  if (!sanitized.ok) {
    throw new WorkspaceConfinementError(sanitized.reason ?? 'invalid path')
  }

  const rootReal = existsSync(ws.workingDirectory)
    ? realpathSync(ws.workingDirectory)
    : resolve(ws.workingDirectory)
  const rootWithSep = rootReal.endsWith(sep) ? rootReal : rootReal + sep

  let relativeAnchor = rootReal
  if (!isAbsolute(rawPath) && baseCwd) {
    const baseReal = existsSync(baseCwd) ? realpathSync(baseCwd) : resolve(baseCwd)
    if (baseReal === rootReal || baseReal.startsWith(rootWithSep)) {
      relativeAnchor = baseReal
    }
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(relativeAnchor, rawPath)

  if (candidate !== rootReal && !candidate.startsWith(rootWithSep)) {
    throw new WorkspaceConfinementError(
      `Path "${rawPath}" escapes workspace workingDirectory "${ws.workingDirectory}"`,
    )
  }

  const relPath = relative(rootReal, candidate).split(sep).join('/')
  const sensitiveReason = isSensitiveRelativePath(relPath)
  if (sensitiveReason) {
    throw new WorkspaceConfinementError(sensitiveReason)
  }

  // Enforce Mira Core protection & L5 policy-file immutability
  assertCoreProtectedForWorkspace(ws, candidate, mode, ws.workingDirectory)

  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate)
    if (realTarget !== rootReal && !realTarget.startsWith(rootWithSep)) {
      throw new WorkspaceConfinementError(
        `Symlink "${rawPath}" escapes workspace workingDirectory "${ws.workingDirectory}"`,
      )
    }
    assertCoreProtectedForWorkspace(ws, realTarget, mode, ws.workingDirectory)
    return { resolvedPath: realTarget, relPath }
  }

  // Verify nearest existing ancestor for new-file creation stays inside workspace root
  let ancestor = dirname(candidate)
  while (ancestor && ancestor !== rootReal && !existsSync(ancestor)) {
    const next = dirname(ancestor)
    if (next === ancestor) break
    ancestor = next
  }
  if (existsSync(ancestor)) {
    const realAncestor = realpathSync(ancestor)
    if (realAncestor !== rootReal && !realAncestor.startsWith(rootWithSep)) {
      throw new WorkspaceConfinementError(
        `Parent directory for "${rawPath}" escapes workspace workingDirectory`,
      )
    }
    assertCoreProtectedForWorkspace(ws, realAncestor, mode, ws.workingDirectory)
  }

  return { resolvedPath: candidate, relPath }
}

/**
 * Enforce anti-self-escalation rules before elevating a workspace's autonomy level.
 */
export function assertCanEscalateWorkspace(
  ws: WorkspaceContext,
  requestedLevel: AutonomyLevel,
  opts?: { initiatedByAgent?: boolean; l5Authorized?: boolean },
): void {
  const currentLevel: AutonomyLevel =
    ws.autonomyLevel ?? (ws.rolePolicy === 'readonly' ? 'L0' : 'L2')
  try {
    assertNoPrivilegeEscalation({
      currentLevel,
      requestedLevel,
      initiatedByAgent: opts?.initiatedByAgent,
      l5Authorized: opts?.l5Authorized,
    })
  } catch (err) {
    recordIsolationAudit({
      category: 'capability-escalation',
      action: 'escalation_denied',
      allowed: false,
      workspaceId: ws.workspaceId,
      projectId: ws.projectId,
      sessionId: ws.sessionId,
      agentId: ws.agentId,
      autonomyLevel: currentLevel,
      reason: err instanceof Error ? err.message : String(err),
      metadata: { requestedLevel },
    })
    throw new WorkspaceAuthorizationError(err instanceof Error ? err.message : String(err))
  }
}

export interface WorkspaceActor {
  ownerId?: string | null
  orgId?: string | null
  role?: string | null
  ownershipEnabled?: boolean
}

export function canAccessWorkspace(
  resource: {
    ownerId?: string | null
    ownerID?: string | null
    orgId?: string | null
    orgID?: string | null
  },
  actor?: WorkspaceActor | null,
): boolean {
  if (!actor) return true
  if (actor.role === 'admin') return true

  const resourceOwner = resource.ownerId ?? resource.ownerID ?? null
  const resourceOrg = resource.orgId ?? resource.orgID ?? null

  if (resourceOrg && actor.orgId && resourceOrg === actor.orgId) {
    return true
  }
  if (resourceOwner) {
    if (!actor.ownerId) return !actor.ownershipEnabled
    return resourceOwner === actor.ownerId
  }
  // Legacy ownerless resource
  if (actor.ownershipEnabled && !actor.ownerId) return false
  return true
}

export function assertWorkspaceAccess(
  resource: {
    ownerId?: string | null
    ownerID?: string | null
    orgId?: string | null
    orgID?: string | null
  },
  actor?: WorkspaceActor | null,
  label = 'workspace',
): void {
  if (!canAccessWorkspace(resource, actor)) {
    throw new WorkspaceAuthorizationError(`Access denied to ${label}`)
  }
}
