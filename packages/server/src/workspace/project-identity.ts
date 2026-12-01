/**
 * PITBE — Canonical Project Identity & Core Boundary Detection
 *
 * Ensures every repository has a stable canonical project identity and
 * cleanly distinguishes user projects from Mira's protected core codebase.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { getGitRemote } from './isolation.js'

export type RepositoryProvenanceKind =
  | 'mira-core'
  | 'external-remote'
  | 'verified-local'
  | 'unverified'

export interface CanonicalProjectIdentity {
  projectId: string
  projectName: string
  canonicalPath: string
  isMiraCore: boolean
  provenance: RepositoryProvenanceKind
  gitRemote: string | null
}

function canonicalizeExistingOrNormalized(targetPath: string): string {
  const abs = path.resolve(targetPath)
  try {
    return fs.realpathSync(abs)
  } catch {
    return abs
  }
}

export function deriveCanonicalProjectId(canonicalRepoPath: string): string {
  const norm = canonicalizeExistingOrNormalized(canonicalRepoPath)
  const digest = createHash('sha256').update(norm).digest('hex').slice(0, 12)
  const base = path
    .basename(norm)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'project'
  return `proj_${base}_${digest}`
}

/**
 * True if `candidatePath` is inside or an ancestor overlapping Mira's own
 * source repository root (`miraRepoRoot`). Used to prevent user-project agents
 * from mounting or targeting Mira's core files directly.
 */
export function isMiraCoreRepository(candidatePath: string): boolean {
  const coreRoot = canonicalizeExistingOrNormalized(resolveMiraRepoRoot())
  const cand = canonicalizeExistingOrNormalized(candidatePath)
  const coreWithSep = coreRoot.endsWith(path.sep) ? coreRoot : coreRoot + path.sep
  const candWithSep = cand.endsWith(path.sep) ? cand : cand + path.sep
  return (
    cand === coreRoot ||
    cand.startsWith(coreWithSep) ||
    coreRoot.startsWith(candWithSep)
  )
}

export function isExternalGitRemote(remoteUrl?: string | null): boolean {
  if (!remoteUrl) return false
  const trimmed = remoteUrl.trim()
  if (!trimmed) return false
  const trustedRemotes = (process.env.MIRA_TRUSTED_REPO_REMOTES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (trustedRemotes.some((prefix) => trimmed.startsWith(prefix))) {
    return false
  }
  if (/^file:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
    return false
  }
  return /^(https?:\/\/|ssh:\/\/|git:\/\/|[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:)/i.test(trimmed)
}

export function inspectRepositoryProvenance(input: {
  repositoryPath: string
  gitRemote?: string | null
  source?: 'user' | 'env' | 'system'
  trustedOrigin?: boolean
  registered?: boolean
}): {
  canonicalPath: string
  isMiraCore: boolean
  gitRemote: string | null
  provenance: RepositoryProvenanceKind
  isExternal: boolean
} {
  const canonicalPath = canonicalizeExistingOrNormalized(input.repositoryPath)
  const isMiraCore = isMiraCoreRepository(canonicalPath)
  const gitRemote = input.gitRemote !== undefined ? input.gitRemote : getGitRemote(canonicalPath)

  if (isMiraCore) {
    return {
      canonicalPath,
      isMiraCore: true,
      gitRemote,
      provenance: 'mira-core',
      isExternal: false,
    }
  }

  const externalRemote = isExternalGitRemote(gitRemote)
  if (externalRemote && !input.trustedOrigin) {
    return {
      canonicalPath,
      isMiraCore: false,
      gitRemote,
      provenance: 'external-remote',
      isExternal: true,
    }
  }

  if (
    input.trustedOrigin ||
    (input.registered && input.source === 'env')
  ) {
    return {
      canonicalPath,
      isMiraCore: false,
      gitRemote,
      provenance: 'verified-local',
      isExternal: false,
    }
  }

  return {
    canonicalPath,
    isMiraCore: false,
    gitRemote,
    provenance: 'unverified',
    isExternal: false,
  }
}

export function resolveCanonicalProjectIdentity(input: {
  projectId?: string
  projectName?: string
  repositoryPath: string
  gitRemote?: string | null
  source?: 'user' | 'env' | 'system'
  trustedOrigin?: boolean
  registered?: boolean
}): CanonicalProjectIdentity {
  const info = inspectRepositoryProvenance({
    repositoryPath: input.repositoryPath,
    gitRemote: input.gitRemote,
    source: input.source,
    trustedOrigin: input.trustedOrigin,
    registered: input.registered,
  })
  return {
    projectId: input.projectId?.trim() || deriveCanonicalProjectId(info.canonicalPath),
    projectName: input.projectName?.trim() || path.basename(info.canonicalPath) || 'workspace',
    canonicalPath: info.canonicalPath,
    isMiraCore: info.isMiraCore,
    provenance: info.provenance,
    gitRemote: info.gitRemote,
  }
}
