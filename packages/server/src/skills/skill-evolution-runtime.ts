/**
 * Opt-in runtime hook: serve a registry-approved skill version instead of the on-disk file.
 *
 * OFF by default. Enabled only when MIRA_SKILL_EVOLUTION=1. Fails closed to the on-disk skill:
 * any missing store, unknown slug, baseline-only history, or content-hash mismatch returns null.
 * The override text still goes through the normal loader pipeline (buildPack + security scan),
 * so a bad override is quarantined like any other skill. This never grants permissions.
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { FileStore, SkillRegistry } from './skill-evolution.js'

export const SKILL_EVOLUTION_FLAG = 'MIRA_SKILL_EVOLUTION'
export const SKILL_EVOLUTION_STORE_ENV = 'MIRA_SKILL_EVOLUTION_STORE'

export const skillEvolutionEnabled = (env = process.env): boolean =>
  env[SKILL_EVOLUTION_FLAG] === '1'

export const registryStorePath = (env = process.env): string =>
  env[SKILL_EVOLUTION_STORE_ENV]?.trim() || join(homedir(), '.mira', 'skill-registry.json')

export function openRegistry(
  env = process.env,
  opts: { allowUnsigned?: boolean } = {},
): SkillRegistry {
  return new SkillRegistry(new FileStore(registryStorePath(env)), opts)
}

const sha = (c: string) =>
  createHash('sha256').update(c.replace(/\r\n/g, '\n').trim()).digest('hex')

/** Returns replacement SKILL.md text for `slug`, or null to keep the on-disk skill. */
export function activeSkillOverride(slug: string, env = process.env): string | null {
  if (!skillEvolutionEnabled(env)) return null
  try {
    const reg = openRegistry(env)
    const active = reg.active(slug)
    if (!active || active.parentHash === null) return null // baseline == what is on disk
    if (active.status !== 'active' || !active.approval) return null
    if (sha(active.content) !== active.versionHash) return null // tampered store
    return active.content
  } catch {
    return null
  }
}
