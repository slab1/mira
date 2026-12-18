/**
 * Mira Skills Loader v3
 *
 * Loads SKILL.md packs from packages/server/data/skills/ and project `.mira/skills/`
 * with YAML frontmatter, explicit provenance & server-derived trust tiers,
 * SHA-256 content hashing, semver/dependency/conflict validation, static OWASP
 * ASI security scanning, and deterministic word-boundary + BM25 routing.
 *
 * IMPORTANT: A skill's `trustTier` or metadata (`recommendedTools`, etc.) NEVER
 * grants tool permissions. The server's PermissionManager, WorkspaceContext,
 * and ExecutionBoundary remain authoritative.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { SEEDED_SKILLS } from './seeded-skills.js'
import { activeSkillOverride } from './skill-evolution-runtime.js'
import {
  computeSkillContentHash,
  escapeYamlScalar,
  isValidSemver,
  isValidSkillSlug,
  scanSkillContent,
  type OwaspAsiRiskId,
  type SkillScanFinding,
  type SkillScanReport,
  type SkillTrustTier,
} from './scanner.js'

/** Content directory: resolves packages/server/data/skills/ across both TS source and bundled dist */
function resolveSkillsDir(): string {
  const candidates = [
    fileURLToPath(new URL('../../data/skills/', import.meta.url)),
    fileURLToPath(new URL('../data/skills/', import.meta.url)),
    fileURLToPath(new URL('./data/skills/', import.meta.url)),
  ]
  return candidates.find((d) => existsSync(d)) ?? candidates[0]
}

export const SKILLS_DIR = resolveSkillsDir()

/** Auto-seeds built-in skills to disk if directory is missing or incomplete (e.g. fresh git clone or clean runner) */
export function ensureSkillsSeeded(dir = SKILLS_DIR): void {
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    for (const [name, content] of Object.entries(SEEDED_SKILLS)) {
      const packDir = join(dir, name)
      const filePath = join(packDir, 'SKILL.md')
      if (!existsSync(filePath)) {
        mkdirSync(packDir, { recursive: true })
        writeFileSync(filePath, content, 'utf-8')
      }
    }
  } catch {}
}

ensureSkillsSeeded()

export type SkillSourceKind =
  'packaged' | 'seeded-fallback' | 'local-project' | 'community-installed'

export interface SkillProvenance {
  sourceKind: SkillSourceKind
  sourcePath: string
  origin: 'builtin' | 'workspace' | 'community'
  author?: string
  installedAt?: string
}

export interface SkillPack {
  /** unique pack id (frontmatter `name`, falls back to directory/file name) */
  name: string
  description: string
  /** keywords matched against user input by recommendSkills() */
  triggers: string[]
  /** negative keywords that suppress activation when present in user input */
  negativeTriggers: string[]
  /** semver string (defaults to '1.0.0' when omitted) */
  version: string
  author?: string
  /** other skill pack IDs this skill relies on */
  dependsOn: string[]
  /** skill pack IDs incompatible with this skill */
  conflictsWith: string[]
  /** advisory tool hints only — NEVER grants tool permissions */
  recommendedTools?: string[]
  /** deterministic SHA-256 content hash */
  contentHash: string
  /** server-derived trust tier (never self-assigned by untrusted packs) */
  trustTier: SkillTrustTier
  /** origin & integrity provenance */
  provenance: SkillProvenance
  /** static OWASP ASI scan outcome */
  scanReport: SkillScanReport
  /** markdown body (instructions), frontmatter stripped */
  instructions: string
}

export interface SkillIndexEntry {
  name: string
  description: string
}

export interface SkillLoadWarning {
  skillName: string
  sourcePath: string
  code:
    | 'read-error'
    | 'invalid-slug'
    | 'invalid-version'
    | 'quarantined'
    | 'security-finding'
    | 'missing-dependency'
    | 'dependency-cycle'
    | 'active-conflict'
    | 'trust-spoof'
  asi?: OwaspAsiRiskId
  severity: 'critical' | 'high' | 'medium' | 'low'
  message: string
}

export interface QuarantinedSkillEntry {
  name: string
  sourcePath: string
  reasons: string[]
  scanReport: SkillScanReport
}

export interface SkillLoadDiagnostics {
  skills: Record<string, SkillPack>
  quarantined: QuarantinedSkillEntry[]
  warnings: SkillLoadWarning[]
  loadedAt: number
}

// ── Frontmatter parsing & safe YAML serialization ────────────────────

export interface ParsedDoc {
  data: Record<string, string | string[]>
  body: string
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

function unquote(value: string): string {
  const t = value.trim()
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      const parsed = JSON.parse(t)
      if (typeof parsed === 'string') return parsed
    } catch {
      // fall through to manual unescape
    }
    return t
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

/** Minimal YAML subset: `key: scalar` and `key:` followed by `- item` lists. */
export function parseFrontmatter(raw: string): ParsedDoc {
  const match = FRONTMATTER_RE.exec(raw)
  if (!match) return { data: {}, body: raw }

  const data: Record<string, string | string[]> = {}
  let currentKey: string | null = null

  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue

    const listItem = /^\s+-\s?(.*)$/.exec(line)
    if (listItem && currentKey) {
      const arr = data[currentKey]
      if (Array.isArray(arr)) arr.push(unquote(listItem[1]))
      continue
    }

    const kv = /^([\w][\w-]*):\s?(.*)$/.exec(line)
    if (kv) {
      currentKey = kv[1]
      if (kv[2] === '') {
        data[currentKey] = []
      } else {
        data[currentKey] = unquote(kv[2])
        currentKey = null // inline scalar — following "- item" lines belong to no one
      }
    }
  }
  return { data, body: raw.slice(match[0].length) }
}

function toStringArray(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter((v) => v !== '')
  if (typeof value === 'string' && value.trim() !== '') return [value.trim()]
  return []
}

function toOptionalString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    const t = value.trim()
    return t || undefined
  }
  return undefined
}

export interface ComposeSkillMarkdownOptions {
  name: string
  description: string
  body: string
  triggers?: readonly string[]
  negativeTriggers?: readonly string[]
  version?: string
  author?: string
  dependsOn?: readonly string[]
  conflictsWith?: readonly string[]
  origin?: 'builtin' | 'workspace' | 'community'
  installedAt?: string
  includeContentHash?: boolean
}

/**
 * Serialize a canonical SKILL.md document with safely escaped YAML scalars,
 * preserving existing frontmatter triggers/metadata when composing from raw text.
 */
export function composeSkillMarkdown(opts: ComposeSkillMarkdownOptions): string {
  const parsed = parseFrontmatter(opts.body)
  const cleanBody = parsed.body.trim()
  const rawTriggers = opts.triggers?.length
    ? [...opts.triggers]
    : toStringArray(parsed.data.triggers)
  const triggers = rawTriggers.length > 0 ? rawTriggers : [opts.name]
  const negativeTriggers = opts.negativeTriggers?.length
    ? [...opts.negativeTriggers]
    : toStringArray(parsed.data.negativeTriggers ?? parsed.data['negative-triggers'])
  const dependsOn = opts.dependsOn?.length
    ? [...opts.dependsOn]
    : toStringArray(parsed.data.dependsOn ?? parsed.data['depends-on'])
  const conflictsWith = opts.conflictsWith?.length
    ? [...opts.conflictsWith]
    : toStringArray(parsed.data.conflictsWith ?? parsed.data['conflicts-with'])
  const version = (opts.version ?? toOptionalString(parsed.data.version) ?? '1.0.0').trim()
  const author = opts.author?.trim() ?? toOptionalString(parsed.data.author)
  const oneLineDesc = opts.description.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()

  const lines: string[] = [
    '---',
    `name: ${escapeYamlScalar(opts.name)}`,
    `description: ${escapeYamlScalar(oneLineDesc)}`,
    `version: ${escapeYamlScalar(version)}`,
  ]
  if (author) lines.push(`author: ${escapeYamlScalar(author)}`)
  if (opts.origin) lines.push(`origin: ${escapeYamlScalar(opts.origin)}`)
  if (opts.installedAt) lines.push(`installedAt: ${escapeYamlScalar(opts.installedAt)}`)

  const pushList = (key: string, items: readonly string[]) => {
    if (items.length === 0) return
    lines.push(`${key}:`)
    for (const item of items) {
      lines.push(`  - ${escapeYamlScalar(item)}`)
    }
  }

  pushList('triggers', triggers)
  pushList('negativeTriggers', negativeTriggers)
  pushList('dependsOn', dependsOn)
  pushList('conflictsWith', conflictsWith)

  if (opts.includeContentHash) {
    const hash = computeSkillContentHash({
      name: opts.name,
      description: oneLineDesc,
      version,
      triggers,
      negativeTriggers,
      dependsOn,
      conflictsWith,
      instructions: cleanBody,
    })
    lines.push(`contentHash: ${escapeYamlScalar(hash)}`)
  }

  lines.push('---', '', cleanBody, '')
  return lines.join('\n')
}

// ── Loading & Diagnostics ──────────────────────────────────────────

let lastDiagnostics: SkillLoadDiagnostics = {
  skills: {},
  quarantined: [],
  warnings: [],
  loadedAt: 0,
}

export function getLastSkillLoadDiagnostics(): SkillLoadDiagnostics {
  return lastDiagnostics
}

function findingToWarning(
  skillName: string,
  sourcePath: string,
  f: SkillScanFinding,
): SkillLoadWarning {
  const code =
    f.ruleId === 'asi04-trust-tier-spoof'
      ? 'trust-spoof'
      : f.severity === 'critical'
        ? 'quarantined'
        : 'security-finding'
  return {
    skillName,
    sourcePath,
    code,
    asi: f.asi,
    severity: f.severity,
    message: f.message,
  }
}

function buildPack(
  id: string,
  raw: string,
  sourceKind: SkillSourceKind,
  sourcePath: string,
): { pack?: SkillPack; warnings: SkillLoadWarning[]; quarantined?: QuarantinedSkillEntry } {
  const warnings: SkillLoadWarning[] = []
  const { data, body } = parseFrontmatter(raw)

  const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : id
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  const triggers = toStringArray(data.triggers)
  const negativeTriggers = toStringArray(data.negativeTriggers ?? data['negative-triggers'])
  const dependsOn = toStringArray(data.dependsOn ?? data['depends-on'])
  const conflictsWith = toStringArray(data.conflictsWith ?? data['conflicts-with'])
  const recommendedTools = toStringArray(
    data.recommendedTools ?? data['recommended-tools'] ?? data.allowedTools,
  )
  const versionRaw = toOptionalString(data.version)
  const version = versionRaw ?? '1.0.0'
  const author = toOptionalString(data.author)
  const installedAt = toOptionalString(data.installedAt)
  const declaredOrigin = toOptionalString(data.origin)
  const declaredTrustTier = toOptionalString(data.trustTier ?? data['trust-tier'])
  const expectedHash = toOptionalString(data.contentHash ?? data.sha256)
  const instructions = body.trim()

  if (!isValidSkillSlug(name)) {
    warnings.push({
      skillName: name || id,
      sourcePath,
      code: 'invalid-slug',
      asi: 'ASI04',
      severity: 'high',
      message: `Skill "${name || id}" has invalid pack slug`,
    })
  }

  if (versionRaw !== undefined && !isValidSemver(versionRaw)) {
    warnings.push({
      skillName: name,
      sourcePath,
      code: 'invalid-version',
      asi: 'ASI04',
      severity: 'medium',
      message: `Skill "${name}" has non-semver version "${versionRaw}"`,
    })
  }

  const contentHash = computeSkillContentHash({
    name,
    description,
    version,
    triggers,
    negativeTriggers,
    dependsOn,
    conflictsWith,
    instructions,
  })

  const effectiveSourceKind: SkillSourceKind =
    sourceKind === 'local-project' && declaredOrigin === 'community'
      ? 'community-installed'
      : sourceKind

  const scanReport = scanSkillContent({
    name,
    description,
    triggers,
    instructions,
    rawFrontmatter: data,
    sourceKind: effectiveSourceKind,
    declaredTrustTier,
    expectedHash,
    computedHash: contentHash,
  })

  for (const f of scanReport.findings) {
    warnings.push(findingToWarning(name, sourcePath, f))
  }

  if (!isValidSkillSlug(name) || scanReport.quarantined) {
    const reasons = [
      ...(!isValidSkillSlug(name) ? [`invalid slug "${name}"`] : []),
      ...scanReport.findings
        .filter((f) => f.severity === 'critical')
        .map((f) => `[${f.asi}] ${f.message}`),
    ]
    return {
      warnings,
      quarantined: {
        name: name || id,
        sourcePath,
        reasons,
        scanReport,
      },
    }
  }

  // Server-authoritative trust tier assignment — frontmatter CANNOT self-elevate.
  let trustTier: SkillTrustTier
  if (effectiveSourceKind === 'packaged' || effectiveSourceKind === 'seeded-fallback') {
    trustTier = 'packaged-core'
  } else if (
    effectiveSourceKind === 'local-project' &&
    expectedHash &&
    expectedHash === contentHash &&
    scanReport.passed
  ) {
    trustTier = 'project-verified'
  } else {
    trustTier = 'community-installed'
  }

  const origin: SkillProvenance['origin'] =
    effectiveSourceKind === 'packaged' || effectiveSourceKind === 'seeded-fallback'
      ? 'builtin'
      : effectiveSourceKind === 'community-installed'
        ? 'community'
        : 'workspace'

  const pack: SkillPack = {
    name,
    description,
    triggers,
    negativeTriggers,
    version,
    ...(author ? { author } : {}),
    dependsOn,
    conflictsWith,
    ...(recommendedTools.length > 0 ? { recommendedTools } : {}),
    contentHash,
    trustTier,
    provenance: {
      sourceKind: effectiveSourceKind,
      sourcePath,
      origin,
      ...(author ? { author } : {}),
      ...(installedAt ? { installedAt } : {}),
    },
    scanReport,
    instructions,
  }

  return { pack, warnings }
}

/**
 * Check active packs for missing dependencies, dependency cycles, and active conflicts.
 */
function validateDependencyGraph(
  skills: Record<string, SkillPack>,
  warnings: SkillLoadWarning[],
): void {
  const packs = Object.values(skills)

  for (const pack of packs) {
    for (const dep of pack.dependsOn) {
      if (!skills[dep]) {
        warnings.push({
          skillName: pack.name,
          sourcePath: pack.provenance.sourcePath,
          code: 'missing-dependency',
          asi: 'ASI08',
          severity: 'high',
          message: `Skill "${pack.name}" depends on missing or inactive skill "${dep}"`,
        })
      }
    }
    for (const conflict of pack.conflictsWith) {
      if (conflict !== pack.name && skills[conflict]) {
        warnings.push({
          skillName: pack.name,
          sourcePath: pack.provenance.sourcePath,
          code: 'active-conflict',
          asi: 'ASI08',
          severity: 'medium',
          message: `Skill "${pack.name}" conflicts with active skill "${conflict}"`,
        })
      }
    }
  }

  // Cycle detection via 3-color DFS
  const state = new Map<string, 'visiting' | 'visited'>()
  const reportedCycles = new Set<string>()

  const dfs = (name: string, trail: string[]) => {
    state.set(name, 'visiting')
    const pack = skills[name]
    if (pack) {
      for (const dep of pack.dependsOn) {
        if (!skills[dep]) continue
        const depState = state.get(dep)
        if (depState === 'visiting') {
          const cycleStart = trail.indexOf(dep)
          const cyclePath = [...trail.slice(Math.max(0, cycleStart)), dep].join(' -> ')
          if (!reportedCycles.has(cyclePath)) {
            reportedCycles.add(cyclePath)
            warnings.push({
              skillName: name,
              sourcePath: pack.provenance.sourcePath,
              code: 'dependency-cycle',
              asi: 'ASI08',
              severity: 'high',
              message: `Circular skill dependency detected: ${cyclePath}`,
            })
          }
        } else if (!depState) {
          dfs(dep, [...trail, dep])
        }
      }
    }
    state.set(name, 'visited')
  }

  for (const name of Object.keys(skills).sort()) {
    if (!state.get(name)) dfs(name, [name])
  }
}

/**
 * Skill sources scanned, in increasing precedence (later wins on name conflict):
 *   1. packaged:   packages/server/data/skills/   (shipped with mira)
 *   2. local:      .mira/skills/                 (project-local)
 *   3. parent fallbacks: ../.mira/skills, ../../.mira/skills (when running from packages/server in dev)
 */
export function skillDirs(cwd = process.cwd()): string[] {
  return [SKILLS_DIR, `${cwd}/.mira/skills`, `${cwd}/../.mira/skills`, `${cwd}/../../.mira/skills`]
}

/**
 * Load all active skill packs along with structured warnings and quarantined packs.
 */
export async function loadSkillsWithDiagnostics(
  cwd = process.cwd(),
): Promise<SkillLoadDiagnostics> {
  ensureSkillsSeeded()
  const skills: Record<string, SkillPack> = {}
  const quarantined: QuarantinedSkillEntry[] = []
  const warnings: SkillLoadWarning[] = []
  const packagedResolved = resolve(SKILLS_DIR)

  const seenDirs = new Set<string>()
  for (const rawDir of skillDirs(cwd)) {
    const dir = rawDir.replace(/\/+$/, '')
    const absDir = resolve(dir)
    if (seenDirs.has(absDir)) continue
    seenDirs.add(absDir)

    const sourceKind: SkillSourceKind = absDir === packagedResolved ? 'packaged' : 'local-project'

    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      continue
    }

    await Promise.all(
      entries.map(async (entry) => {
        const isSingle = entry.endsWith('.md')
        const candidatePath = isSingle ? `${dir}/${entry}` : `${dir}/${entry}/SKILL.md`
        const fallbackId = isSingle ? entry.replace(/\.md$/, '') : entry
        let raw: string
        try {
          raw = await readFile(candidatePath, 'utf-8')
        } catch (err) {
          // Ignore non-skill subdirectories without SKILL.md quietly unless it's an .md file
          if (isSingle) {
            warnings.push({
              skillName: fallbackId,
              sourcePath: candidatePath,
              code: 'read-error',
              severity: 'low',
              message: `Failed to read skill file: ${String(err)}`,
            })
          }
          return
        }

        // Opt-in (MIRA_SKILL_EVOLUTION=1): serve the registry-approved version if one is active.
        raw = activeSkillOverride(fallbackId) ?? raw
        const result = buildPack(fallbackId, raw, sourceKind, candidatePath)
        warnings.push(...result.warnings)
        if (result.quarantined) {
          quarantined.push(result.quarantined)
          return
        }
        if (result.pack) {
          skills[result.pack.name] = result.pack
        }
      }),
    )
  }

  if (Object.keys(skills).length === 0) {
    for (const [name, raw] of Object.entries(SEEDED_SKILLS)) {
      const result = buildPack(name, raw, 'seeded-fallback', `seeded://${name}/SKILL.md`)
      warnings.push(...result.warnings)
      if (result.pack) skills[name] = result.pack
    }
  }

  validateDependencyGraph(skills, warnings)

  const diagnostics: SkillLoadDiagnostics = {
    skills,
    quarantined,
    warnings,
    loadedAt: Date.now(),
  }
  lastDiagnostics = diagnostics
  return diagnostics
}

/**
 * Load all valid active skill packs, keyed by pack name.
 */
export async function loadSkills(cwd = process.cwd()): Promise<Record<string, SkillPack>> {
  const { skills } = await loadSkillsWithDiagnostics(cwd)
  return skills
}

// ── Recommendation (Deterministic Word-Boundary + BM25 + Optional Semantic) ──

export interface SkillSemanticScorer {
  readonly name: string
  score(
    query: string,
    packs: readonly SkillPack[],
  ): Promise<Record<string, number>> | Record<string, number>
}

export interface RecommendSkillsOptions {
  cwd?: string
  skills?: Record<string, SkillPack>
  minScore?: number
  maxResults?: number
  semanticScorer?: SkillSemanticScorer
  semanticWeight?: number
}

export interface RecommendedSkill extends SkillPack {
  score: number
  matchedTriggers: string[]
  scoreBreakdown: {
    triggerScore: number
    bm25Score: number
    semanticScore: number
  }
}

const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'change',
  'check',
  'code',
  'do',
  'file',
  'files',
  'for',
  'from',
  'help',
  'how',
  'in',
  'into',
  'is',
  'it',
  'make',
  'my',
  'of',
  'on',
  'or',
  'our',
  'please',
  'project',
  'run',
  'should',
  'system',
  'that',
  'the',
  'this',
  'to',
  'update',
  'use',
  'using',
  'we',
  'what',
  'with',
  'work',
  'write',
  'your',
])

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Word/phrase boundary matcher: prevents substring traps such as
 * "ci" matching "special" or "rest" matching "restore".
 */
function matchesPhraseBoundary(haystackLower: string, phrase: string): boolean {
  const norm = phrase.trim().toLowerCase()
  if (!norm) return false
  const pattern = escapeRegExp(norm).replace(/\\-|\\\s+/g, '[\\s-]+')
  const re = new RegExp(`(?:^|[^a-z0-9_])${pattern}(?:$|[^a-z0-9_])`, 'i')
  return re.test(haystackLower)
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2)
}

function meaningfulTokens(text: string): string[] {
  return tokenizeWords(text).filter((t) => !STOPWORDS.has(t))
}

function buildWeightedBag(pack: SkillPack): Map<string, number> {
  const bag = new Map<string, number>()
  const add = (tokens: string[], weight: number) => {
    for (const tok of tokens) {
      bag.set(tok, (bag.get(tok) ?? 0) + weight)
    }
  }
  add(meaningfulTokens(pack.name.replace(/-/g, ' ')), 2.5)
  add(meaningfulTokens(pack.triggers.join(' ')), 3.0)
  add(meaningfulTokens(pack.description), 1.0)
  return bag
}

/**
 * Rank skill packs deterministically using word-boundary trigger matching
 * and BM25-style weighted lexical scoring, with optional measurable semantic
 * scoring behind `SkillSemanticScorer`.
 */
export async function recommendSkills(
  text: string,
  options: RecommendSkillsOptions = {},
): Promise<RecommendedSkill[]> {
  const query = text.trim()
  if (!query) return []

  const skillsMap = options.skills ?? (await loadSkills(options.cwd))
  const packs = Object.values(skillsMap)
  if (packs.length === 0) return []

  const minScore = options.minScore ?? 1.5
  const maxResults = options.maxResults ?? 10
  const semanticWeight = Math.max(0, Math.min(1, options.semanticWeight ?? 0.35))

  const haystackLower = query.toLowerCase()
  const queryTerms = Array.from(new Set(meaningfulTokens(query)))

  // Precompute corpus document frequencies & lengths for BM25
  const bags = packs.map((pack) => {
    const bag = buildWeightedBag(pack)
    let len = 0
    for (const w of bag.values()) len += w
    return { pack, bag, len }
  })
  const avgdl = bags.reduce((sum, b) => sum + b.len, 0) / Math.max(1, bags.length)
  const docFreq = new Map<string, number>()
  for (const term of queryTerms) {
    let df = 0
    for (const { bag } of bags) {
      if ((bag.get(term) ?? 0) > 0) df++
    }
    docFreq.set(term, df)
  }

  let semanticMap: Record<string, number> = {}
  if (options.semanticScorer) {
    try {
      semanticMap = (await options.semanticScorer.score(query, packs)) ?? {}
    } catch {
      semanticMap = {}
    }
  }

  const k1 = 1.2
  const b = 0.75
  const N = bags.length
  const scored: RecommendedSkill[] = []

  for (const { pack, bag, len } of bags) {
    // Negative triggers always suppress activation
    if (pack.negativeTriggers.some((neg) => matchesPhraseBoundary(haystackLower, neg))) {
      continue
    }

    const matchedTriggers: string[] = []
    let triggerScore = 0
    for (const trigger of pack.triggers) {
      if (trigger && matchesPhraseBoundary(haystackLower, trigger)) {
        matchedTriggers.push(trigger)
        const isMultiWord = /[\s-]/.test(trigger.trim())
        triggerScore += isMultiWord ? 3.0 : 2.2
      }
    }

    let bm25Score = 0
    let matchedTermCount = 0
    for (const term of queryTerms) {
      const tf = bag.get(term) ?? 0
      if (tf <= 0) continue
      matchedTermCount++
      const df = docFreq.get(term) ?? 0
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const denom = tf + k1 * (1 - b + b * (len / Math.max(1, avgdl)))
      bm25Score += idf * ((tf * (k1 + 1)) / denom)
    }

    // Require either an explicit word-boundary trigger hit OR >= 2 meaningful
    // lexical term overlaps so single generic terms do not false-activate.
    const deterministicScore =
      matchedTriggers.length > 0 || matchedTermCount >= 2 ? triggerScore + bm25Score : 0

    const rawSem = semanticMap[pack.name]
    const semNormalized =
      typeof rawSem === 'number' && Number.isFinite(rawSem) && rawSem >= 0.25
        ? Math.min(1, Math.max(0, rawSem))
        : 0
    const semanticContribution = semNormalized * semanticWeight * 5.0

    const total = Number((deterministicScore + semanticContribution).toFixed(4))
    if (total >= minScore) {
      scored.push({
        ...pack,
        score: total,
        matchedTriggers,
        scoreBreakdown: {
          triggerScore: Number(triggerScore.toFixed(4)),
          bm25Score: Number(bm25Score.toFixed(4)),
          semanticScore: Number(semanticContribution.toFixed(4)),
        },
      })
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxResults)
}

// ── Index ──────────────────────────────────────────────────────────

/** Lightweight listing ({name, description}) without loading bodies into context. */
export async function listSkillIndex(cwd = process.cwd()): Promise<SkillIndexEntry[]> {
  const packs = Object.values(await loadSkills(cwd))
  return packs
    .map(({ name, description }) => ({ name, description }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
