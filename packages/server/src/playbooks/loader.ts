import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { PlaybookDefSchema, computePlaybookHash, type PlaybookDef } from './types.js'
import { isValidSemver, scanSkillContent, type SkillScanReport } from '../skills/scanner.js'
import type { MiraDB } from '../storage/db.js'
import { seedPlaybookRevisionIfMissing } from './store.js'

export const SEEDED_PLAYBOOKS: Record<string, string> = {
  'repository-audit.yaml': readFileSync(
    resolve(fileURLToPath(new URL('../../data/playbooks/repository-audit.yaml', import.meta.url))),
    'utf-8',
  ),
  'debugging.yaml': readFileSync(
    resolve(fileURLToPath(new URL('../../data/playbooks/debugging.yaml', import.meta.url))),
    'utf-8',
  ),
  'security-review.yaml': readFileSync(
    resolve(fileURLToPath(new URL('../../data/playbooks/security-review.yaml', import.meta.url))),
    'utf-8',
  ),
  'test-verification.yaml': readFileSync(
    resolve(fileURLToPath(new URL('../../data/playbooks/test-verification.yaml', import.meta.url))),
    'utf-8',
  ),
  'feature-implementation.yaml': readFileSync(
    resolve(fileURLToPath(new URL('../../data/playbooks/feature-implementation.yaml', import.meta.url))),
    'utf-8',
  ),
  'debugging-fix.yaml': readFileSync(
    resolve(fileURLToPath(new URL('../../data/playbooks/debugging-fix.yaml', import.meta.url))),
    'utf-8',
  ),
}

function resolvePlaybooksDir(): string {
  const candidates = [
    fileURLToPath(new URL('../../data/playbooks/', import.meta.url)),
    fileURLToPath(new URL('../data/playbooks/', import.meta.url)),
    fileURLToPath(new URL('./data/playbooks/', import.meta.url)),
  ]
  return candidates.find((d) => existsSync(d)) ?? candidates[0]
}

export const PLAYBOOKS_DIR = resolvePlaybooksDir()

export function ensurePlaybooksSeeded(dir = PLAYBOOKS_DIR): void {
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    for (const [filename, content] of Object.entries(SEEDED_PLAYBOOKS)) {
      const filePath = join(dir, filename)
      if (!existsSync(filePath)) {
        writeFileSync(filePath, content, 'utf-8')
      }
    }
  } catch {}
}

ensurePlaybooksSeeded()

export { computePlaybookHash }

export interface LoadedPlaybookEntry {
  def: PlaybookDef
  content: string
  hash: string
  path: string
  scanReport: SkillScanReport
}

export function validatePlaybookYaml(
  raw: string,
  nameHint = 'playbook',
): { ok: true; def: PlaybookDef; hash: string; scanReport: SkillScanReport } | { ok: false; error: string } {
  try {
    const parsed = yaml.load(raw) as unknown
    const def = PlaybookDefSchema.parse(parsed)
    if (!isValidSemver(def.version)) {
      return { ok: false, error: `Invalid semver version "${def.version}" for playbook "${def.id}"` }
    }
    const scanReport = scanSkillContent({
      name: def.id || nameHint,
      description: def.title,
      triggers: def.metadata.triggers,
      instructions: `${def.instructions}\n${def.steps.map((s) => s.instructions).join('\n')}\n${raw}`,
    })
    if (scanReport.quarantined) {
      const reasons = scanReport.findings.map((f) => f.message).join('; ')
      return { ok: false, error: `Playbook "${def.id}" failed security scan: ${reasons}` }
    }
    const hash = computePlaybookHash(raw)
    return { ok: true, def, hash, scanReport }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function loadPlaybooks(
  dir = PLAYBOOKS_DIR,
  db?: MiraDB,
): Promise<Map<string, LoadedPlaybookEntry>> {
  ensurePlaybooksSeeded(dir)
  const map = new Map<string, LoadedPlaybookEntry>()
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) continue
      const filePath = join(dir, entry.name)
      try {
        const raw = await readFile(filePath, 'utf-8')
        const validation = validatePlaybookYaml(raw, entry.name)
        if (!validation.ok) {
          console.warn(`[playbooks] Rejected ${filePath}: ${validation.error}`)
          continue
        }
        let effectiveDef = validation.def
        if (db) {
          const rev = seedPlaybookRevisionIfMissing(db, {
            playbookId: effectiveDef.id,
            version: effectiveDef.version,
            state: effectiveDef.state,
            yamlContent: raw,
            artifactHash: validation.hash,
          })
          if (rev) {
            effectiveDef = { ...effectiveDef, state: rev.state }
          }
        }
        map.set(effectiveDef.id, {
          def: effectiveDef,
          content: raw,
          hash: validation.hash,
          path: filePath,
          scanReport: validation.scanReport,
        })
      } catch (err) {
        console.warn(`[playbooks] Failed to load playbook from ${filePath}:`, err)
      }
    }
  } catch (err) {
    console.warn(`[playbooks] Failed to read playbooks directory ${dir}:`, err)
  }
  return map
}

export async function loadPlaybookById(
  id: string,
  dir = PLAYBOOKS_DIR,
  db?: MiraDB,
): Promise<LoadedPlaybookEntry | null> {
  const all = await loadPlaybooks(dir, db)
  return all.get(id) ?? null
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesTriggerWordBoundary(text: string, phrase: string): boolean {
  const p = phrase.trim().toLowerCase()
  if (!p) return false
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(p)}($|[^a-z0-9])`, 'i')
  return re.test(text)
}

/**
 * Intelligence Playbook Selector:
 * Discovers candidate playbooks strictly from `approved` revisions matching explicit
 * `/playbook <id>` selection or word-boundary triggers (suppressed by negativeTriggers),
 * breaking ties via historical proof pass rates when available in SQLite.
 */
export async function recommendPlaybooks(
  query: string,
  opts?: {
    dir?: string
    db?: MiraDB
    onlyApproved?: boolean
  },
): Promise<Array<LoadedPlaybookEntry & { score: number; matchedTriggers: string[] }>> {
  const text = query.trim()
  if (!text) return []
  const all = await loadPlaybooks(opts?.dir ?? PLAYBOOKS_DIR, opts?.db)
  const onlyApproved = opts?.onlyApproved !== false

  // Explicit `/playbook <id>` selection overrides keyword scoring
  const explicitMatch = /(?:^|\s)\/playbook\s+([a-z0-9-]+)\b/i.exec(text)
  if (explicitMatch) {
    const target = all.get(explicitMatch[1].toLowerCase())
    if (target && (!onlyApproved || target.def.state === 'approved')) {
      return [{ ...target, score: 100, matchedTriggers: [`/playbook ${target.def.id}`] }]
    }
    return []
  }

  const lower = text.toLowerCase()
  const ranked: Array<LoadedPlaybookEntry & { score: number; matchedTriggers: string[] }> = []

  // Query historical proof pass rates when db provided
  const passRates = new Map<string, number>()
  if (opts?.db) {
    try {
      const sqlite = (opts.db as any).sqlite ?? (opts.db as any).db ?? opts.db
      if (typeof sqlite?.prepare === 'function') {
        const rows = sqlite
          .prepare(
            `SELECT playbook_id,
                    SUM(CASE WHEN verdict = 'VERIFIED' THEN 1 ELSE 0 END) AS ok,
                    COUNT(*) AS total
             FROM mission_proof_bundles
             GROUP BY playbook_id`,
          )
          .all() as Array<{ playbook_id: string; ok: number; total: number }>
        for (const r of rows) {
          if (r.total > 0) passRates.set(r.playbook_id, r.ok / r.total)
        }
      }
    } catch {}
  }

  for (const entry of all.values()) {
    if (onlyApproved && entry.def.state !== 'approved') continue

    const negs = entry.def.metadata?.negativeTriggers ?? []
    if (negs.some((n) => matchesTriggerWordBoundary(lower, n))) {
      continue
    }

    const triggers = entry.def.metadata?.triggers ?? []
    const matchedTriggers = triggers.filter((t) => matchesTriggerWordBoundary(lower, t))
    let score = matchedTriggers.length * 10

    // Token overlap fallback against title/id/tags
    const tokens = lower.split(/[^a-z0-9]+/).filter((w) => w.length >= 3)
    const haystack = `${entry.def.id} ${entry.def.title} ${(entry.def.metadata?.tags ?? []).join(' ')}`.toLowerCase()
    for (const tok of tokens) {
      if (haystack.includes(tok)) score += 1
    }

    if (matchedTriggers.length === 0 && score < 3) continue
    const histBonus = (passRates.get(entry.def.id) ?? 0.5) * 2
    ranked.push({ ...entry, score: score + histBonus, matchedTriggers })
  }

  return ranked.sort((a, b) => b.score - a.score)
}
