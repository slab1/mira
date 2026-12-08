/**
 * Write-time guard for autonomous (self-improvement) file writes.
 *
 * The control-plane registry (control-plane.ts) was previously consulted only by
 * the validators that callers *may* run before applying a patch. This guard is
 * meant to be called at the point of the write itself, and checks BOTH the
 * requested path and its canonical (symlink-resolved) path, so a symlink such as
 * `foo -> packages/server/src/auth` cannot smuggle a write into a protected area.
 */
import { existsSync, realpathSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { isProtectedControlPlanePath } from './control-plane.js'

function canonicalPath(abs: string): string {
  // Resolve the closest existing ancestor, then re-append the missing tail.
  let ancestor = resolve(abs)
  const tail: string[] = []
  while (!existsSync(ancestor)) {
    const parent = resolve(ancestor, '..')
    if (parent === ancestor) return resolve(abs)
    tail.unshift(ancestor.slice(parent.length + 1))
    ancestor = parent
  }
  return resolve(realpathSync(ancestor), ...tail)
}

function toRepoRelative(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/')
}

/**
 * Returns a human-readable reason when `absTarget` is (or resolves into) a
 * protected control-plane path under `rootDir`; otherwise null.
 */
export function protectedWriteReason(absTarget: string, rootDir: string): string | null {
  const rootAbs = resolve(rootDir)
  const candidates = new Set<string>([toRepoRelative(rootAbs, resolve(absTarget))])
  try {
    candidates.add(toRepoRelative(realpathSync(rootAbs), canonicalPath(absTarget)))
  } catch {
    /* root not resolvable — the lexical check above still applies */
  }
  for (const rel of candidates) {
    if (isProtectedControlPlanePath(rel)) {
      return `protected control-plane path "${rel}" cannot be modified autonomously`
    }
  }
  return null
}
