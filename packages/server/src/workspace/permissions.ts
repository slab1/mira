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

const BLOCKED_WORKSPACE_PREFIXES = [
  '/etc',
  '/root',
  '/sys',
  '/proc',
  '/dev',
  '/bin',
  '/sbin',
  '/boot',
  '/lib',
  '/lib64',
  '/usr',
  '/var/run',
]

export function isBlockedWorkspaceRoot(absPath: string): boolean {
  const norm = resolve(absPath)
  if (norm === '/' || norm === sep) return true
  const lower = norm.toLowerCase()
  if (lower.includes('/.ssh') || lower.includes('/.aws')) return true
  return BLOCKED_WORKSPACE_PREFIXES.some(
    (prefix) => norm === prefix || norm.startsWith(prefix + sep),
  )
}

export class WorkspaceAuthorizationError extends Error {
  readonly status = 403
  readonly code = 'WORKSPACE_FORBIDDEN'
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceAuthorizationError'
  }
}

export class WorkspaceConfinementError extends Error {
  readonly status = 403
  readonly code = 'WORKSPACE_CONFINEMENT_VIOLATION'
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceConfinementError'
  }
}

export class WorkspaceLifecycleError extends Error {
  readonly status: number
  readonly code = 'WORKSPACE_LIFECYCLE_ERROR'
  constructor(message: string, status = 409) {
    super(message)
    this.name = 'WorkspaceLifecycleError'
    this.status = status
  }
}

const BLOCKED_SEGMENTS = new Set(['.git', '.mira', '.ssh', '.aws', 'node_modules'])
const ALLOWED_ENV_NAMES = new Set(['.env.example', '.env.sample', '.env.template'])
const BLOCKED_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.db', '.sqlite', '.sqlite3']

export function isSensitiveRelativePath(relPath: string): string | null {
  const normalized = relPath.split('\\').join('/')
  const parts = normalized.split('/').filter(Boolean)
  for (const seg of parts) {
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) {
      return `access to ${seg} is blocked`
    }
  }
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  if ((base === '.env' || base.startsWith('.env.')) && !ALLOWED_ENV_NAMES.has(base)) {
    return 'access to .env secret files is blocked'
  }
  for (const ext of BLOCKED_EXTENSIONS) {
    if (base.endsWith(ext)) {
      return `access to ${ext} files is blocked`
    }
  }
  return null
}

export function resolveEffectiveAllowedRoots(cwd: string): string[] {
  const envRoots = parseWorkspaceRoots()
  if (envRoots) return envRoots
  try {
    const cfg = getConfig(cwd)
    if (cfg.guardrails?.allowedRoots !== undefined) {
      return cfg.guardrails.allowedRoots
    }
  } catch {
    // Fall through to enforce default
  }
  return isEnforceEnabled() ? [resolve(cwd)] : []
}

export function resolveWorkspaceCwd(
  cwdQuery?: string,
  projectId?: string,
):
  | { ok: true; cwd: string; cwdReal: string; isExplicitCwd: boolean; allowedRoots: string[] }
  | { ok: false; status: number; error: string } {
  let cwd = process.cwd()
  if (cwdQuery) cwd = cwdQuery
  else if (projectId) cwd = projectId

  const sanitizedCwd = sanitizePath(cwd)
  if (!sanitizedCwd.ok) {
    const reason = sanitizedCwd.reason ?? ''
    if (reason.includes('traversal') || reason.includes('null byte') || reason.includes('encoded')) {
      return { ok: false, status: 400, error: `invalid cwd: ${reason}` }
    }
  } else {
    cwd = sanitizedCwd.sanitized ?? cwd
  }
  if (!isAbsolute(cwd)) {
    cwd = join(process.cwd(), cwd)
  }
  cwd = cwd.replace(/\/+/g, '/').replace(/\/$/, '') || '/'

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

  if (isBlockedWorkspaceRoot(cwd) || isBlockedWorkspaceRoot(cwdReal)) {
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
): { ok: true; relPath: string; resolvedPath: string } | { ok: false; status: number; error: string } {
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
    return { ok: false, status: 400, error: sanitized.reason ?? 'invalid path' }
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

  if (mode === 'write') {
    if (ws.rolePolicy === 'readonly' || ws.rolePolicy === 'review-snapshot') {
      throw new WorkspaceConfinementError(
        `Workspace ${ws.workspaceId} has rolePolicy "${ws.rolePolicy}"; write operations are forbidden`,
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

  const candidate = isAbsolute(rawPath)
    ? resolve(rawPath)
    : resolve(rootReal, rawPath)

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

  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate)
    if (realTarget !== rootReal && !realTarget.startsWith(rootWithSep)) {
      throw new WorkspaceConfinementError(
        `Symlink "${rawPath}" escapes workspace workingDirectory "${ws.workingDirectory}"`,
      )
    }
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
  }

  return { resolvedPath: candidate, relPath }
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
