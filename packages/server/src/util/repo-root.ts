/**
 * Canonical Mira monorepo root resolution.
 *
 * Separates Mira's own source tree (`miraRepoRoot`) from user session
 * working directories (`WorkspaceContext.workingDirectory` / `session.cwd`),
 * so self-improvement, patching, and evolution never break when the process is
 * started from a different directory or inside a package subdirectory.
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function isMiraRepoRoot(dir: string): boolean {
  return (
    existsSync(join(dir, 'packages', 'server', 'src')) &&
    (existsSync(join(dir, 'AGENTS.md')) || existsSync(join(dir, 'package.json')))
  )
}

/**
 * Resolve Mira's own monorepo root.
 * Precedence: explicit override > MIRA_REPO_ROOT env > walk up from import.meta.dirname > process.cwd().
 */
export function resolveMiraRepoRoot(override?: string): string {
  if (override?.trim()) {
    return resolve(override.trim())
  }

  const envRoot = process.env.MIRA_REPO_ROOT?.trim()
  if (envRoot) {
    return resolve(envRoot)
  }

  let cur = resolve(import.meta.dirname)
  for (let i = 0; i < 6; i++) {
    if (isMiraRepoRoot(cur)) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  // Fallback for bundled / relocated execution
  const cwd = resolve(process.cwd())
  if (isMiraRepoRoot(cwd)) return cwd
  const parentCwd = resolve(cwd, '..', '..')
  if (isMiraRepoRoot(parentCwd)) return parentCwd
  return cwd
}

/**
 * Resolve a target file relative to `rootDir`, preferring the monorepo path
 * (`packages/server/src/...`) while remaining compatible with standalone test
 * fixtures that use `src/...`.
 */
export function resolveRepoTargetFile(
  rootDir: string,
  monorepoPath: string,
  legacyFallback?: string,
): string {
  if (existsSync(join(rootDir, monorepoPath))) return monorepoPath
  if (legacyFallback && existsSync(join(rootDir, legacyFallback))) return legacyFallback
  return monorepoPath
}
