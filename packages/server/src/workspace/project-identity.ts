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

export interface CanonicalProjectIdentity {
  projectId: string
  projectName: string
  canonicalPath: string
  isMiraCore: boolean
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

export function resolveCanonicalProjectIdentity(input: {
  projectId?: string
  projectName?: string
  repositoryPath: string
}): CanonicalProjectIdentity {
  const canonicalPath = canonicalizeExistingOrNormalized(input.repositoryPath)
  const isMiraCore = isMiraCoreRepository(canonicalPath)
  return {
    projectId: input.projectId?.trim() || deriveCanonicalProjectId(canonicalPath),
    projectName: input.projectName?.trim() || path.basename(canonicalPath) || 'workspace',
    canonicalPath,
    isMiraCore,
  }
}
