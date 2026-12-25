/**
 * Workspace Domain Errors & Low-Level Host/Sensitive Path Predicates
 * Separated into a leaf module so permissions, integrity-monitor,
 * credential-broker, and mount-manager maintain a strictly acyclic DAG.
 */

import { parse, resolve } from 'node:path'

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
  '/var/lib',
  '/var/log',
  '/var/spool',
]

/** Credential directories that must never be a workspace root or sit inside one. */
const BLOCKED_CREDENTIAL_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.config/gcloud',
]

export function isBlockedWorkspaceRoot(absPath: string): boolean {
  const norm = resolve(absPath)
  // Filesystem root — POSIX '/' or a Windows drive root like 'C:\' — is never
  // a valid workspace. parse().root === norm covers both platforms.
  if (parse(norm).root === norm) return true
  const lower = norm.toLowerCase().replace(/\\/g, '/')
  if (lower.includes('/.ssh') || lower.includes('/.aws')) return true
  const withSlash = lower + '/'
  if (BLOCKED_CREDENTIAL_DIRS.some((d) => withSlash.includes('/' + d + '/'))) return true
  // Check the POSIX-normalized resolved path, plus the raw POSIX form (on
  // Windows resolve('/etc') becomes 'C:\etc', but /etc is still blocked).
  const candidates = [lower]
  const raw = absPath.replace(/\\/g, '/').toLowerCase()
  if (raw.startsWith('/')) candidates.push(raw)
  return candidates.some((c) => {
    const clean = c.replace(/\/+$/, '') || '/'
    if (clean === '/') return true
    return BLOCKED_WORKSPACE_PREFIXES.some((p) => clean === p || clean.startsWith(p + '/'))
  })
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
