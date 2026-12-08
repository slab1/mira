/**
 * Mira MemoryController — Hierarchical Cognitive Memory (HCM)
 *
 * Taxonomy (Aether-aligned, HCM 4-tier):
 *   L1 Working    — live context: active messages, tool traces, working set (ephemeral, per-turn)
 *   L2 Episodic   — events/traces: what happened (trajectory log, session outcomes, online fetches)
 *   L3 Semantic   — facts/insights: what is true (triples S/P/O, distilled learnings, knowledge graph)
 *   L4 Procedural — skills/how-to: how to do it (verified skills, prompt improvements, capability registry)
 *
 * Ports ~/.config/opencode/shared/memory_controller.py:
 *   L1 generate_cognitive_packet() -> {episodic, semantic, procedural, timestamp}
 *   L2 store_experience / retrieve_similar_experiences (JSONL fsync + TF-IDF cosine)
 *   L3 store_fact / query_semantic (semantic_memory.json triples store S/P/O)
 *   L4 get_relevant_skills() via oc-recommend-skills
 *
 * Storage:
 *   Episodic: <memoryDir>/episodic_memory.jsonl  (append-only, fsync per write — anti-data-loss)
 *   Semantic: <memoryDir>/semantic_memory.json   ({entities, relations})
 *   Resolves memoryDir as: MIRA_MEMORY_DIR > <cwd>/data/memory/aether > ~/.config/opencode/memory/aether
 */

import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { spawnSync } from 'node:child_process'
import type { MemoryEntry, ProvenanceLevel } from '../learning/knowledge.js'
import {
  normalizeProvenance,
  cautionFlag,
  effectiveConfidence,
  verifyUserQuoteOrigin,
  type EvidenceRef,
  type SourceKind,
} from './provenance.js'

// ── Types ────────────────────────────────────────────────────────────

export interface MemoryProvenanceInput {
  provenance?: ProvenanceLevel
  confidence?: number
  sourceKind?: SourceKind
  sourceRef?: string | null
  createdBy?: string
  evidence?: EvidenceRef[]
  userQuote?: string
  userUtterances?: string[]
  requireQuoteOrigin?: boolean
}

export interface EpisodicEntry {
  id?: string
  timestamp: number
  task: string
  action: string
  outcome: string
  metadata?: Record<string, unknown>
  score?: number
  // Trust & Provenance (docs/PROVENANCE_DESIGN.md §6.4) — optional on read
  // (legacy jsonl rows have none), always written by store_experience().
  provenance?: ProvenanceLevel
  confidence?: number
  sourceKind?: SourceKind
  sourceRef?: string | null
  createdBy?: string
  evidence?: EvidenceRef[]
  lastVerifiedAt?: number
  updatedAt?: number
  tombstone?: boolean
  quarantinedAt?: number | null
}

export interface SemanticRelation {
  id?: string
  s: string
  p: string
  o: string
  timestamp: number
  score?: number
  // Trust & Provenance (§6.4) — optional on read, written by store_fact().
  provenance?: ProvenanceLevel
  confidence?: number
  sourceKind?: SourceKind
  sourceRef?: string | null
  createdBy?: string
  evidence?: EvidenceRef[]
  lastVerifiedAt?: number
  updatedAt?: number
  tombstone?: boolean
  quarantinedAt?: number | null
}

export interface SemanticStore {
  entities: Record<string, { mentions: number }>
  relations: SemanticRelation[]
}

export interface CognitivePacket {
  episodic: EpisodicEntry[]
  semantic: SemanticRelation[]
  procedural: string[]
  timestamp: number
}

// ── Helpers ──────────────────────────────────────────────────────────

export function resolveMemoryDir(explicit?: string): string {
  if (explicit) return explicit
  if (process.env.MIRA_MEMORY_DIR) return process.env.MIRA_MEMORY_DIR
  // Prefer project-local data dir when it exists or can be created
  const local = path.join(process.cwd(), 'data', 'memory', 'aether')
  try {
    // Use local if we're inside mira repo (has package.json)
    if (fs.existsSync(path.join(process.cwd(), 'package.json'))) return local
  } catch {}
  return path.join(os.homedir(), '.config', 'opencode', 'memory', 'aether')
}

export interface MemoryStorageProbe {
  memoryDir: string
  episodicPath: string
  semanticPath: string
  dirExists: boolean
  dirValid: boolean
  hasEpisodic: boolean
  hasSemantic: boolean
  errors: string[]
}

function inspectStorePath(
  targetPath: string,
  expectedKind: 'dir' | 'file',
): { exists: boolean; valid: boolean; error?: string } {
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(targetPath)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return { exists: false, valid: false }
    }
    return { exists: true, valid: false, error: `${targetPath}: ${code ?? String(e)}` }
  }

  let stat = lstat
  if (lstat.isSymbolicLink()) {
    try {
      stat = fs.statSync(targetPath)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      return {
        exists: true,
        valid: false,
        error: `${targetPath}: broken symlink (${code ?? String(e)})`,
      }
    }
  }

  if (expectedKind === 'dir' && !stat.isDirectory()) {
    return { exists: true, valid: false, error: `${targetPath} is not a directory` }
  }
  if (expectedKind === 'file' && !stat.isFile()) {
    return { exists: true, valid: false, error: `${targetPath} is not a regular file` }
  }

  try {
    fs.accessSync(targetPath, fs.constants.R_OK)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return { exists: true, valid: false, error: `${targetPath} is not readable (${code ?? String(e)})` }
  }

  if ((stat.mode & 0o444) === 0) {
    return { exists: true, valid: false, error: `${targetPath} is not readable (mode 000)` }
  }

  return { exists: true, valid: true }
}

export function probeMemoryStorage(explicit?: string): MemoryStorageProbe {
  const memoryDir = resolveMemoryDir(explicit)
  const episodicPath = path.join(memoryDir, 'episodic_memory.jsonl')
  const semanticPath = path.join(memoryDir, 'semantic_memory.json')
  const errors: string[] = []

  const dirProbe = inspectStorePath(memoryDir, 'dir')
  if (dirProbe.error) errors.push(dirProbe.error)

  if (!dirProbe.valid) {
    return {
      memoryDir,
      episodicPath,
      semanticPath,
      dirExists: dirProbe.exists,
      dirValid: false,
      hasEpisodic: false,
      hasSemantic: false,
      errors,
    }
  }

  const episodicProbe = inspectStorePath(episodicPath, 'file')
  if (episodicProbe.error) errors.push(episodicProbe.error)

  const semanticProbe = inspectStorePath(semanticPath, 'file')
  if (semanticProbe.error) errors.push(semanticProbe.error)

  return {
    memoryDir,
    episodicPath,
    semanticPath,
    dirExists: dirProbe.exists,
    dirValid: dirProbe.valid,
    hasEpisodic: episodicProbe.valid,
    hasSemantic: semanticProbe.valid,
    errors,
  }
}

function tokenize(text: string): string[] {
  const m = text.toLowerCase().match(/[a-z0-9]+/g)
  return m ?? []
}

// ── MemoryController ─────────────────────────────────────────────────

export class MemoryController {
  readonly memoryDir: string
  readonly episodicPath: string
  readonly semanticPath: string

  constructor(opts?: { memoryDir?: string; readOnly?: boolean }) {
    this.memoryDir = resolveMemoryDir(opts?.memoryDir)
    this.episodicPath = path.join(this.memoryDir, 'episodic_memory.jsonl')
    this.semanticPath = path.join(this.memoryDir, 'semantic_memory.json')
    if (!opts?.readOnly) {
      this._initStorage()
      // P0-2: ensure data/memory_bank/active_work.md exists on boot (idempotent)
      try {
        ensureMemoryBank()
      } catch {}
    }
  }

  private _initStorage(): void {
    try {
      fs.mkdirSync(this.memoryDir, { recursive: true })
    } catch {}
    try {
      if (!fs.existsSync(this.episodicPath)) fs.writeFileSync(this.episodicPath, '', 'utf-8')
    } catch {}
    try {
      if (!fs.existsSync(this.semanticPath)) {
        fs.writeFileSync(
          this.semanticPath,
          JSON.stringify({ entities: {}, relations: [] }, null, 2),
          'utf-8',
        )
      }
    } catch {}
  }

  // ── L2: Episodic ───────────────────────────────────────────────────

  async store_experience(
    task: string,
    action: string,
    outcome: string,
    metadata: Record<string, unknown> = {},
    opts: MemoryProvenanceInput = {},
  ): Promise<EpisodicEntry> {
    const now = Date.now()
    let extraEvidence = opts.evidence ?? []
    if (
      opts.sourceKind === 'user-stated' &&
      (opts.requireQuoteOrigin || opts.userUtterances !== undefined)
    ) {
      const check = verifyUserQuoteOrigin(opts.userQuote, opts.userUtterances ?? [])
      if (!check.verified) {
        throw new Error(`User-stated memory rejected: ${check.reason}`)
      }
      extraEvidence = [
        ...extraEvidence,
        { kind: 'message', ref: `quote:${(opts.userQuote ?? '').slice(0, 120)}`, at: now },
      ]
    }
    // §6.4 chokepoint 4: file-store writes get provenance defaults too
    const prov = normalizeProvenance(
      { ...opts, evidence: extraEvidence },
      { now },
    )
    const entry: EpisodicEntry = {
      id: `ep_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: now / 1000,
      task,
      action,
      outcome,
      metadata,
      provenance: prov.provenance,
      confidence: prov.confidence,
      sourceKind: prov.sourceKind,
      sourceRef: prov.sourceRef,
      createdBy: prov.createdBy,
      evidence: prov.evidence,
      lastVerifiedAt: prov.lastVerifiedAt,
      updatedAt: now,
    }
    try {
      await fsp.mkdir(this.memoryDir, { recursive: true })
      const line = JSON.stringify(entry) + '\n'
      // Append with fsync: open, write, fsync, close — anti-data-loss
      const fh = await fsp.open(this.episodicPath, 'a')
      try {
        await fh.writeFile(line, 'utf-8')
        try {
          await fh.sync()
        } catch {}
      } finally {
        await fh.close()
      }
    } catch {}
    return entry
  }

  /** Alias for camelCase callers */
  async storeExperience(
    task: string,
    action: string,
    outcome: string,
    metadata?: Record<string, unknown>,
    opts?: MemoryProvenanceInput,
  ): Promise<EpisodicEntry> {
    return this.store_experience(task, action, outcome, metadata ?? {}, opts)
  }

  async retrieve_similar_experiences(
    task_query: string,
    limit = 3,
    opts?: { minConfidence?: number; includeQuarantined?: boolean },
  ): Promise<EpisodicEntry[]> {
    const now = Date.now()
    const raw = await this._load_experiences()
    const experiences = raw.filter((e) => {
      if (e.tombstone) return false
      if (!opts?.includeQuarantined && e.quarantinedAt) return false
      if (opts?.minConfidence !== undefined) {
        const eff = effectiveConfidence(
          {
            confidence: e.confidence ?? 0.5,
            lastVerifiedAt: e.lastVerifiedAt,
            createdAt: e.timestamp ? e.timestamp * 1000 : now,
          },
          now,
        )
        if (eff < opts.minConfidence) return false
      }
      return true
    })
    if (!experiences.length) return []
    const queryTokens = tokenize(task_query)
    if (!queryTokens.length) return []
    // TF-IDF cosine (port of python numpy path, pure JS)
    return this._tfidfRank(queryTokens, experiences, limit)
  }

  /** Alias */
  async retrieveSimilarExperiences(
    query: string,
    limit = 3,
    opts?: { minConfidence?: number; includeQuarantined?: boolean },
  ): Promise<EpisodicEntry[]> {
    return this.retrieve_similar_experiences(query, limit, opts)
  }

  async list_experiences(opts?: { includeTombstoned?: boolean; includeQuarantined?: boolean }): Promise<EpisodicEntry[]> {
    const all = await this._load_experiences()
    return all.filter((e) => {
      if (!opts?.includeTombstoned && e.tombstone) return false
      if (!opts?.includeQuarantined && e.quarantinedAt) return false
      return true
    })
  }

  private async _load_experiences(): Promise<EpisodicEntry[]> {
    try {
      if (!fs.existsSync(this.episodicPath)) return []
      const raw = await fsp.readFile(this.episodicPath, 'utf-8')
      const out: EpisodicEntry[] = []
      for (const line of raw.split('\n')) {
        const t = line.trim()
        if (!t) continue
        try {
          out.push(JSON.parse(t) as EpisodicEntry)
        } catch {
          continue
        }
      }
      return out
    } catch {
      return []
    }
  }

  private async _rewrite_experiences(entries: EpisodicEntry[]): Promise<void> {
    await fsp.mkdir(this.memoryDir, { recursive: true })
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '')
    const tmpPath = `${this.episodicPath}.tmp.${process.pid}`
    await fsp.writeFile(tmpPath, body, 'utf-8')
    await fsp.rename(tmpPath, this.episodicPath)
  }

  private _tfidfRank(
    queryTokens: string[],
    experiences: EpisodicEntry[],
    limit: number,
  ): EpisodicEntry[] {
    const corpus: string[][] = experiences.map((e) =>
      tokenize([String(e.task ?? ''), String(e.action ?? ''), String(e.outcome ?? '')].join(' ')),
    )
    // Vocabulary
    const vocab = new Map<string, number>()
    for (const doc of corpus) for (const tok of doc) if (!vocab.has(tok)) vocab.set(tok, vocab.size)
    if (!vocab.size) return []
    const V = vocab.size
    // Document frequency
    const df = new Array(V).fill(0)
    for (const doc of corpus) {
      const seen = new Set<number>()
      for (const tok of doc) {
        const id = vocab.get(tok)!
        if (!seen.has(id)) {
          seen.add(id)
          df[id]++
        }
      }
    }
    const N = corpus.length
    const idf = df.map((d) => Math.log((1 + N) / (1 + d)) + 1)

    const tfidfVector = (tokens: string[]): number[] => {
      const vec = new Array(V).fill(0)
      const counts = new Map<string, number>()
      for (const t of tokens) if (vocab.has(t)) counts.set(t, (counts.get(t) ?? 0) + 1)
      const len = tokens.length || 1
      for (const [tok, c] of counts) {
        const idx = vocab.get(tok)!
        vec[idx] = (c / len) * idf[idx]
      }
      return vec
    }

    const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0))
    const dot = (a: number[], b: number[]) => {
      let s = 0
      for (let i = 0; i < a.length; i++) s += a[i] * b[i]
      return s
    }

    const qVec = tfidfVector(queryTokens)
    const qNorm = norm(qVec)
    if (qNorm === 0) return this._keyword_match(queryTokens.join(' '), experiences, limit)

    const scored: EpisodicEntry[] = []
    for (let i = 0; i < experiences.length; i++) {
      const dVec = tfidfVector(corpus[i])
      const dNorm = norm(dVec)
      const score = dNorm > 0 ? dot(qVec, dVec) / (qNorm * dNorm) : 0
      scored.push({ ...experiences[i], score: Math.round(score * 1e4) / 1e4 })
    }
    scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    // If all zero, fallback to keyword match
    if (scored.every((s) => (s.score ?? 0) === 0))
      return this._keyword_match(queryTokens.join(' '), experiences, limit)
    return scored.slice(0, limit)
  }

  private _keyword_match(
    query: string,
    experiences: EpisodicEntry[],
    limit: number,
  ): EpisodicEntry[] {
    const qWords = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (!qWords.length) return []
    const matches: EpisodicEntry[] = []
    for (const exp of experiences) {
      const text = [String(exp.task ?? ''), String(exp.action ?? ''), String(exp.outcome ?? '')]
        .join(' ')
        .toLowerCase()
      const overlap = qWords.filter((w) => text.includes(w)).length
      if (overlap > 0)
        matches.push({ ...exp, score: Math.round((overlap / qWords.length) * 1e4) / 1e4 })
    }
    matches.sort(
      (a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.timestamp ?? 0) - (a.timestamp ?? 0),
    )
    return matches.slice(0, limit)
  }

  // ── L3: Semantic ───────────────────────────────────────────────────

  async store_fact(
    subject: string,
    predicate: string,
    object_: string,
    opts: MemoryProvenanceInput = {},
  ): Promise<SemanticRelation> {
    const now = Date.now()
    let extraEvidence = opts.evidence ?? []
    if (
      opts.sourceKind === 'user-stated' &&
      (opts.requireQuoteOrigin || opts.userUtterances !== undefined)
    ) {
      const check = verifyUserQuoteOrigin(opts.userQuote, opts.userUtterances ?? [])
      if (!check.verified) {
        throw new Error(`User-stated memory rejected: ${check.reason}`)
      }
      extraEvidence = [
        ...extraEvidence,
        { kind: 'message', ref: `quote:${(opts.userQuote ?? '').slice(0, 120)}`, at: now },
      ]
    }
    const data = await this._load_semantic()
    // §6.4 chokepoint 4: semantic triples carry the same provenance defaults
    const prov = normalizeProvenance(
      { ...opts, evidence: extraEvidence },
      { now },
    )
    const relation: SemanticRelation = {
      id: `sem_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      s: subject,
      p: predicate,
      o: object_,
      timestamp: now / 1000,
      provenance: prov.provenance,
      confidence: prov.confidence,
      sourceKind: prov.sourceKind,
      sourceRef: prov.sourceRef,
      createdBy: prov.createdBy,
      evidence: prov.evidence,
      lastVerifiedAt: prov.lastVerifiedAt,
      updatedAt: now,
    }
    data.relations.push(relation)
    for (const entity of [subject, object_]) {
      if (!data.entities[entity]) data.entities[entity] = { mentions: 0 }
      data.entities[entity].mentions++
    }
    await this._save_semantic(data)
    return relation
  }

  /** Alias camelCase */
  async storeFact(
    subject: string,
    predicate: string,
    object_: string,
    opts?: MemoryProvenanceInput,
  ): Promise<SemanticRelation> {
    return this.store_fact(subject, predicate, object_, opts)
  }

  async query_semantic(
    entity: string,
    opts?: { minConfidence?: number; includeQuarantined?: boolean },
  ): Promise<SemanticRelation[]> {
    const now = Date.now()
    const data = await this._load_semantic()
    const active = data.relations.filter((r) => {
      if (r.tombstone) return false
      if (!opts?.includeQuarantined && r.quarantinedAt) return false
      if (opts?.minConfidence !== undefined) {
        const eff = effectiveConfidence(
          {
            confidence: r.confidence ?? 0.5,
            lastVerifiedAt: r.lastVerifiedAt,
            createdAt: r.timestamp ? r.timestamp * 1000 : now,
          },
          now,
        )
        if (eff < opts.minConfidence) return false
      }
      return true
    })
    const hits = active.filter((r) => r.s === entity || r.o === entity)
    if (hits.length) return hits
    const tokens = entity
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 3)
    if (!tokens.length) return []
    const scored: SemanticRelation[] = []
    for (const r of active) {
      const text = `${r.s} ${r.o}`.toLowerCase()
      const overlap = tokens.filter((t) => text.includes(t)).length
      if (overlap) scored.push({ ...r, score: Math.round((overlap / tokens.length) * 1e4) / 1e4 })
    }
    scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    return scored
  }

  async querySemantic(
    entity: string,
    opts?: { minConfidence?: number; includeQuarantined?: boolean },
  ): Promise<SemanticRelation[]> {
    return this.query_semantic(entity, opts)
  }

  async list_facts(opts?: { includeTombstoned?: boolean; includeQuarantined?: boolean }): Promise<SemanticRelation[]> {
    const data = await this._load_semantic()
    return data.relations.filter((r) => {
      if (!opts?.includeTombstoned && r.tombstone) return false
      if (!opts?.includeQuarantined && r.quarantinedAt) return false
      return true
    })
  }

  async update_fact(
    id: string,
    patch: { s?: string; p?: string; o?: string },
  ): Promise<SemanticRelation | null> {
    const data = await this._load_semantic()
    const target = data.relations.find((r) => r.id === id && !r.tombstone)
    if (!target) return null
    if (patch.s !== undefined) target.s = patch.s
    if (patch.p !== undefined) target.p = patch.p
    if (patch.o !== undefined) target.o = patch.o
    target.updatedAt = Date.now()
    await this._save_semantic(data)
    return target
  }

  async update_experience(
    id: string,
    patch: { task?: string; action?: string; outcome?: string; metadata?: Record<string, unknown> },
  ): Promise<EpisodicEntry | null> {
    const entries = await this._load_experiences()
    const target = entries.find((e) => e.id === id && !e.tombstone)
    if (!target) return null
    if (patch.task !== undefined) target.task = patch.task
    if (patch.action !== undefined) target.action = patch.action
    if (patch.outcome !== undefined) target.outcome = patch.outcome
    if (patch.metadata !== undefined) target.metadata = { ...(target.metadata ?? {}), ...patch.metadata }
    target.updatedAt = Date.now()
    await this._rewrite_experiences(entries)
    return target
  }

  async forget(id: string): Promise<{ ok: boolean; undoToken?: string }> {
    const entries = await this._load_experiences()
    const ep = entries.find((e) => e.id === id && !e.tombstone)
    if (ep) {
      ep.tombstone = true
      ep.updatedAt = Date.now()
      await this._rewrite_experiences(entries)
      return { ok: true, undoToken: `undo:ep:${id}` }
    }
    const data = await this._load_semantic()
    const rel = data.relations.find((r) => r.id === id && !r.tombstone)
    if (rel) {
      rel.tombstone = true
      rel.updatedAt = Date.now()
      await this._save_semantic(data)
      return { ok: true, undoToken: `undo:sem:${id}` }
    }
    return { ok: false }
  }

  async restore(idOrUndoToken: string): Promise<boolean> {
    const cleanId = idOrUndoToken.replace(/^undo:(?:ep|sem):/, '')
    const entries = await this._load_experiences()
    const ep = entries.find((e) => e.id === cleanId)
    if (ep && (ep.tombstone || ep.quarantinedAt)) {
      ep.tombstone = false
      ep.quarantinedAt = null
      ep.updatedAt = Date.now()
      await this._rewrite_experiences(entries)
      return true
    }
    const data = await this._load_semantic()
    const rel = data.relations.find((r) => r.id === cleanId)
    if (rel && (rel.tombstone || rel.quarantinedAt)) {
      rel.tombstone = false
      rel.quarantinedAt = null
      rel.updatedAt = Date.now()
      await this._save_semantic(data)
      return true
    }
    return false
  }

  private async _load_semantic(): Promise<SemanticStore> {
    try {
      if (!fs.existsSync(this.semanticPath)) return { entities: {}, relations: [] }
      return JSON.parse(await fsp.readFile(this.semanticPath, 'utf-8')) as SemanticStore
    } catch {
      return { entities: {}, relations: [] }
    }
  }

  private async _save_semantic(data: SemanticStore): Promise<void> {
    await fsp.mkdir(this.memoryDir, { recursive: true })
    const tmpPath = `${this.semanticPath}.tmp.${process.pid}`
    await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf-8')
    await fsp.rename(tmpPath, this.semanticPath)
  }

  // ── L4: Procedural ─────────────────────────────────────────────────

  get_relevant_skills(task_query: string): string[] {
    try {
      const candidates = [
        path.join(os.homedir(), '.config', 'opencode', 'scripts', 'oc-recommend-skills.py'),
        path.join(os.tmpdir(), 'slab1-opencode', 'scripts', 'oc-recommend-skills.py'),
        path.join(process.cwd(), 'scripts', 'oc-recommend-skills.py'),
      ]
      let script: string | null = null
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          script = c
          break
        }
      }
      if (script) {
        const res = spawnSync('python3', [script, task_query, '--json'], {
          encoding: 'utf-8',
          timeout: 15_000,
        })
        if (res.stdout) {
          try {
            const data = JSON.parse(res.stdout) as {
              recommendations?: Array<{ skills?: string[] }>
            }
            const skills: string[] = []
            if (data.recommendations)
              for (const rec of data.recommendations) if (rec.skills) skills.push(...rec.skills)
            if (skills.length) return [...new Set(skills)]
          } catch {}
        }
        // also try python on Windows
        if (!res.stdout && process.platform === 'win32') {
          const res2 = spawnSync('python', [script, task_query, '--json'], {
            encoding: 'utf-8',
            timeout: 15_000,
          })
          if (res2.stdout) {
            try {
              const data = JSON.parse(res2.stdout) as {
                recommendations?: Array<{ skills?: string[] }>
              }
              const skills: string[] = []
              if (data.recommendations)
                for (const rec of data.recommendations) if (rec.skills) skills.push(...rec.skills)
              if (skills.length) return [...new Set(skills)]
            } catch {}
          }
        }
      }
    } catch (e) {
      // fall through to heuristic fallback
      void e
    }
    // Fallback: domain-based skill heuristics aligned with packaged skills
    const q = task_query.toLowerCase()
    const domainSkills: Array<[string[], string[]]> = [
      [
        ['error', 'bug', 'fix', 'fail', 'crash', 'compile', 'e0', 'e1'],
        ['systematic-debugging', 'error-handling'],
      ],
      [
        ['refactor', 'rename', 'migrat', 'simplif', 'clean'],
        ['refactor-safe'],
      ],
      [
        ['test', 'spec', 'assert', 'coverage'],
        ['tdd-workflow', 'testing-strategy'],
      ],
      [
        ['security', 'vuln', 'audit', 'threat', 'secret'],
        ['security-audit', 'security-threat-model'],
      ],
      [
        ['search', 'find', 'explore', 'locate'],
        ['codebase-exploration'],
      ],
      [
        ['document', 'doc', 'readme', 'changelog'],
        ['documentation-skeleton', 'documentation-writing'],
      ],
      [
        ['review', 'pull request', 'pr'],
        ['code-review'],
      ],
    ]
    for (const [keywords, skills] of domainSkills)
      if (keywords.some((k) => q.includes(k))) return skills
    return []
  }

  /** Alias */
  getRelevantSkills(query: string): string[] {
    return this.get_relevant_skills(query)
  }

  // ── L1: Working — Cognitive Packet ─────────────────────────────────

  async generate_cognitive_packet(task_query: string): Promise<CognitivePacket> {
    return {
      episodic: await this.retrieve_similar_experiences(task_query),
      semantic: await this.query_semantic(task_query),
      procedural: this.get_relevant_skills(task_query),
      timestamp: Date.now() / 1000,
    }
  }

  /** Alias camelCase */
  async generateCognitivePacket(query: string): Promise<CognitivePacket> {
    return this.generate_cognitive_packet(query)
  }

  /** Build the COGNITIVE CONTEXT block injected into subagent prompts (port spawner.py packet_summary) */
  formatCognitivePacket(packet: CognitivePacket): string {
    const now = Date.now()
    // §4 (docs/PROVENANCE_DESIGN.md): provenance visible — level + effective
    // confidence + ⚠ caution; legacy rows without provenance render unchanged.
    const tag = (e: {
      provenance?: ProvenanceLevel
      confidence?: number
      lastVerifiedAt?: number
      createdAt?: number
    }): string =>
      e.provenance
        ? `[${e.provenance} ${effectiveConfidence(e, now).toFixed(2)}${cautionFlag(e, now) ? ' ⚠' : ''}] `
        : ''
    const parts: string[] = []
    if (packet.episodic.length) {
      parts.push(
        'PAST EXPERIENCES: ' +
          packet.episodic
            .slice(0, 3)
            .map((e) => `${tag(e)}[${e.outcome}] ${e.task} -> ${e.action}`)
            .join('; '),
      )
    }
    if (packet.semantic.length) {
      parts.push(
        'KNOWN FACTS: ' +
          packet.semantic
            .slice(0, 3)
            .map((f) => `${tag(f)}${f.s} ${f.p} ${f.o}`)
            .join('; '),
      )
    }
    if (packet.procedural.length) {
      parts.push('RELEVANT SKILLS: ' + packet.procedural.join(', '))
    }
    return parts.join('\n')
  }
}

// Singleton helper
let _shared: MemoryController | undefined
export function getMemoryController(opts?: { memoryDir?: string }): MemoryController {
  if (!_shared || opts?.memoryDir)
    return opts?.memoryDir ? new MemoryController(opts) : (_shared ??= new MemoryController())
  return _shared
}
export function sharedMemoryController(): MemoryController {
  return getMemoryController()
}

export default MemoryController

// ── HCM gap 1: standalone wrapper assembling from knowledge.ts (3 hits per tier) ──
// Minimal: memory_controller.ts exports generate_cognitive_packet assembling from knowledge.ts.
// Port of shared/memory_controller.py:270 + spawner.py packet_summary
export async function generate_cognitive_packet(
  query: string,
): Promise<{ episodic: unknown[]; semantic: unknown[]; procedural: unknown[]; timestamp: number }> {
  try {
    const { sharedKnowledge } = await import('../learning/knowledge.js')
    const kb = sharedKnowledge()
    const [episodic, semantic, procedural] = await Promise.all([
      kb.retrieve({ query, tier: 'episodic', limit: 3 }).catch((): MemoryEntry[] => []),
      kb.retrieve({ query, tier: 'semantic', limit: 3 }).catch((): MemoryEntry[] => []),
      kb.retrieve({ query, tier: 'procedural', limit: 3 }).catch((): MemoryEntry[] => []),
    ])
    return { episodic, semantic, procedural, timestamp: Date.now() / 1000 }
  } catch {
    const mc = getMemoryController()
    const pkt = await mc.generate_cognitive_packet(query)
    return pkt
  }
}
export const generateCognitivePacketExport = generate_cognitive_packet

// ── P0-2: active_work.md auto-append (exp-1 remainder) ─────────────────
// Appends concise outcome after successful write/edit/finding_write.
// Non-blocking: never throws, warns on failure. Idempotent mkdir + create.
export async function appendActiveWork(opts: {
  tool: string
  path?: string
  summary: string
  cwd?: string
}): Promise<void> {
  try {
    const cwd = opts.cwd ?? process.cwd()
    const dbPath = process.env.MIRA_DB
    let bankDir: string
    if (dbPath) {
      const slash = dbPath.lastIndexOf('/')
      bankDir = slash >= 0 ? `${dbPath.slice(0, slash)}/memory_bank` : `${cwd}/data/memory_bank`
      // Handle relative dbPath without slash
      if (!path.isAbsolute(bankDir) && !bankDir.startsWith(cwd)) {
        bankDir = path.join(cwd, bankDir)
      }
    } else {
      bankDir = path.join(cwd, 'data', 'memory_bank')
    }
    await fsp.mkdir(bankDir, { recursive: true })
    const file = path.join(bankDir, 'active_work.md')
    if (!fs.existsSync(file)) {
      await fsp.writeFile(
        file,
        '# Active Work\n\nIn-progress branches, mid-migration notes, what the next session should resume.\n\n',
        'utf-8',
      )
    }
    const timestamp = new Date().toISOString()
    const cleanSummary = opts.summary.slice(0, 200).replace(/\r?\n/g, ' ').trim()
    const pathPart = opts.path ? ` ${opts.path}` : ''
    const line = `- ${timestamp} [${opts.tool}]${pathPart} — ${cleanSummary}\n`
    await fsp.appendFile(file, line, 'utf-8')
  } catch (e) {
    console.warn('[memory] appendActiveWork failed:', String(e))
  }
}

// ── P2-3: team memory writers (decisions / conventions / tech_debt) ───
// These memory_bank files are created by ensureMemoryBank and injected into
// every prompt, but previously had NO writers — agents read empty templates.
// appendTeamMemory is the deliberate write path; appendActiveWork is the model.

export type TeamMemoryFile = 'decisions' | 'conventions' | 'tech_debt'

const TEAM_MEMORY_HEADERS: Record<TeamMemoryFile, string> = {
  decisions: '# Decisions\n\nArchitectural decisions and rationale.\n\n',
  conventions: '# Conventions\n\nCode style, naming, repo patterns.\n\n',
  tech_debt: '# Tech Debt\n\nKnown shortcuts, TODOs, and fragility.\n\n',
}

function resolveBankDir(cwd?: string): string {
  // Test-hermeticity override: callers that pass an explicit cwd are trusted;
  // incidental writers (decision-log mirror etc. without a cwd) redirect to
  // the preload's temp dir so tests never pollute the repo's memory bank.
  // Precedence + rationale: docs/TEST_HERMETICITY.md (§2)
  const override = process.env.MIRA_MEMORY_BANK_DIR?.trim()
  if (!cwd && override) return override
  const eff = cwd ?? process.cwd()
  const dbPath = process.env.MIRA_DB
  if (dbPath) {
    const slash = dbPath.lastIndexOf('/')
    let bankDir: string =
      slash >= 0 ? `${dbPath.slice(0, slash)}/memory_bank` : `${eff}/data/memory_bank`
    if (!path.isAbsolute(bankDir) && !bankDir.startsWith(eff)) {
      bankDir = path.join(eff, bankDir)
    }
    return bankDir
  }
  return path.join(eff, 'data', 'memory_bank')
}

/** Append one entry to a team memory file (decisions/conventions/tech_debt). */
export async function appendTeamMemory(opts: {
  file: TeamMemoryFile
  /** one-line summary (required) */
  summary: string
  /** optional indented detail line (evidence, rationale, alternatives) */
  detail?: string
  /** who/what produced this entry, e.g. "governance", "agent:coder" */
  source?: string
  cwd?: string
}): Promise<void> {
  try {
    const bankDir = resolveBankDir(opts.cwd)
    await fsp.mkdir(bankDir, { recursive: true })
    const file = path.join(bankDir, `${opts.file}.md`)
    if (!fs.existsSync(file)) {
      await fsp.writeFile(file, TEAM_MEMORY_HEADERS[opts.file], 'utf-8')
    }
    const timestamp = new Date().toISOString()
    const clean = opts.summary.slice(0, 300).replace(/\r?\n/g, ' ').trim()
    const srcPart = opts.source ? ` [${opts.source}]` : ''
    let entry = `- ${timestamp}${srcPart} ${clean}\n`
    if (opts.detail) {
      const cleanDetail = opts.detail.slice(0, 500).replace(/\r?\n/g, ' ').trim()
      entry += `  ${cleanDetail}\n`
    }
    await fsp.appendFile(file, entry, 'utf-8')
  } catch (e) {
    console.warn(`[memory] appendTeamMemory(${opts.file}) failed:`, String(e))
  }
}

// Ensure data/memory_bank/active_work.md exists on boot (idempotent)
export async function ensureMemoryBank(cwd?: string): Promise<void> {
  try {
    const cwdEff = cwd ?? process.cwd()
    const dbPath = process.env.MIRA_DB
    let bankDir: string
    if (dbPath) {
      const slash = dbPath.lastIndexOf('/')
      bankDir = slash >= 0 ? `${dbPath.slice(0, slash)}/memory_bank` : `${cwdEff}/data/memory_bank`
      if (!path.isAbsolute(bankDir) && !bankDir.startsWith(cwdEff))
        bankDir = path.join(cwdEff, bankDir)
    } else {
      bankDir = path.join(cwdEff, 'data', 'memory_bank')
    }
    await fsp.mkdir(bankDir, { recursive: true })
    const files: Record<string, string> = {
      'active_work.md':
        '# Active Work\n\nIn-progress branches, mid-migration notes, what the next session should resume.\n\n',
      'decisions.md': '# Decisions\n\nArchitectural decisions and rationale.\n\n',
      'conventions.md': '# Conventions\n\nCode style, naming, repo patterns.\n\n',
      'tech_debt.md': '# Tech Debt\n\nKnown shortcuts, TODOs, and fragility.\n\n',
      'file_paths.md': '# File Paths\n\nFrequently referenced files and their roles.\n\n',
    }
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(bankDir, name)
      if (!fs.existsSync(file)) {
        await fsp.writeFile(file, content, 'utf-8')
      }
    }
  } catch (e) {
    console.warn('[memory] ensureMemoryBank failed:', String(e))
  }
}
