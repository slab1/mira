/**
 * Mira Knowledge Base — Hierarchical Memory (Episodic, Semantic, Procedural)
 *
 * Taxonomy (O'Reilly 2026 3-tier):
 *   L1 Episodic   — events/traces: what happened (session logs, tool traces, online fetches)
 *   L2 Semantic   — facts/insights: what is true (distilled learnings, patterns)
 *   L3 Procedural — skills/how-to: how to do it (verified patches, prompt improvements)
 *
 * Retrieval: hybrid (vector + graph + rerank + assembly) — mocked vector
 * via in-memory cosine on keyword embeddings so the system works without
 * pgvector; swaps to real pgvector when DATABASE_URL is set.
 *
 * H2-1 Memory v2: temporal decay + entity graph + rerank
 *   - Temporal: lastAccessedAt + accessCount, decay by age (half-life 30d)
 *   - Entity graph: file → symbol → decision edges via extracted entities
 *   - Rerank: cosine + tag + decay + graph bonus + access bonus
 *
 * Cross-session: all learnings persist to SQLite (and optionally Postgres
 * + pgvector in prod). In-memory index is rebuilt on startup from DB.
 *
 * Integration:
 *   - OnlineLearner & UsageLearner call `knowledge.store()` after each cycle
 *   - Scheduler & ImprovementEngine call `knowledge.retrieve()` to ground patches
 *   - SessionPrompt can call `retrieve()` to inject relevant memory into context
 */

import type { Bus } from '../bus/index.js'
import type { Insight } from './online.js'
import type { UsageAnalysis } from './usage.js'
import type { MiraDB } from '../storage/db.js'
import {
  canReadMemory,
  validateMemoryVisibility,
  type MemoryScope,
  type MemoryVisibility,
} from '../memory/scope.js'
import type { JsonValue } from '../types/index.js'
import {
  backfillEvidence,
  cautionFlag,
  corroborate,
  effectiveConfidence,
  normalizeProvenance,
  provenanceDimensions,
  verifyUserQuoteOrigin,
  type EvidenceRef,
  type SourceKind,
} from '../memory/provenance.js'
import { getSharedMemoryController } from '../memory/memory_controller.js'

// ── Types ────────────────────────────────────────────────────────────

export type MemoryTier = 'episodic' | 'semantic' | 'procedural'
export type MemorySource = 'online' | 'usage' | 'improvement' | 'user' | 'system'

/** Trust & Provenance: how strongly a memory can be relied on. */
export type ProvenanceLevel =
  | 'human-verified' // human explicitly confirmed
  | 'user-stated' // user stated (authentic origin, unverified factual truth)
  | 'ci-verified' // CI / automated test suite verified
  | 'benchmark-verified' // verified via benchmark run
  | 'agent-generated' // agent produced, not externally verified
  | 'unverified' // no evidence of correctness

/** Confidence score ranges by provenance. */
export const PROVENANCE_CONFIDENCE: Record<ProvenanceLevel, number> = {
  'human-verified': 1.0,
  'user-stated': 0.75,
  'ci-verified': 0.9,
  'benchmark-verified': 0.85,
  'agent-generated': 0.5,
  unverified: 0.2,
}

export interface MemoryEntry {
  id: string
  tier: MemoryTier
  source: MemorySource
  title: string
  content: string // main text (summary + pattern)
  tags: string[]
  graphLinks: string[] // ids of related entries (knowledge graph edges)
  embedding?: number[] // optional vector (keyword hash or real embedding)
  metadata: Record<string, JsonValue>
  score?: number // retrieval score (filled on search)
  provenance: ProvenanceLevel // trust tier of this memory
  confidence: number // 0..1 reliability score (derived from provenance unless overridden)
  // Trust & Provenance additions (docs/PROVENANCE_DESIGN.md §2.1/§2.3)
  sourceKind: SourceKind // origin class of the memory
  sourceRef: string | null // primary origin pointer (session:<id>, msg:<id>, finding:<id>, URL)
  createdBy: string // actor: agent:<name>, user, scheduler:online, system, legacy
  evidence: EvidenceRef[] // links backing the claim (§4, cap 8)
  derivedFrom: string[] // parent memory ids for synthesized memories (cap 5)
  lastVerifiedAt: number // createdAt unless corroborated/verified later (staleness input)
  createdAt: number
  updatedAt: number
  // H2-1: temporal decay
  lastAccessedAt: number
  accessCount: number
  // H2-1: entity graph — file → symbol → decision edges
  entities: string[] // extracted entities (file paths, symbols, decisions)
}

export interface StoreInput {
  tier: MemoryTier
  source: MemorySource
  title: string
  content: string
  tags?: string[]
  metadata?: Record<string, JsonValue>
  links?: string[] // graph edges to existing entry ids
  entities?: string[] // explicit entities (auto-extracted if omitted)
  provenance?: ProvenanceLevel // default 'agent-generated'
  confidence?: number // default derived from provenance
  // Provenance additions — ALL OPTIONAL so `store(x as never)` cast sites
  // (session/prompt.ts) keep compiling; defaulted at the store() chokepoint.
  sourceKind?: SourceKind
  sourceRef?: string | null
  createdBy?: string
  evidence?: EvidenceRef[]
  derivedFrom?: string[]
  lastVerifiedAt?: number
  /** Mika-aligned origin quote for user-stated claims. */
  userQuote?: string
  /** Recorded user utterances to validate userQuote against. */
  userUtterances?: string[]
  /** Fail-closed quote origin validation for personal/user-stated facts. */
  requireQuoteOrigin?: boolean
  scope?: MemoryScope
  visibility?: string
}

export interface RetrieveOptions {
  query: string
  tier?: MemoryTier // filter by tier
  limit?: number // default 8
  minScore?: number // default 0.15
  hybrid?: boolean // default true (vector + graph expansion)
  /** provenance gate (§4): drop results whose effective confidence is below
   *  this. P0 ships it unset (= off) — retrieval flags, never hides by default. */
  minConfidence?: number
  /** When true (operational playbook execution), allow only verified or corroborated claims. */
  verifiedOnly?: boolean
  scope?: MemoryScope
}

export interface KnowledgeBaseDeps {
  bus?: Bus
  db?: MiraDB
  /** Optional embedding function (overrides capability-slot resolution and keyword hash). */
  embedFn?: (text: string) => Promise<number[]> | number[]
  /** Optional lazy capability-slot embedder resolver (e.g. tools/embed-relevance.resolveEmbedder). */
  resolveEmbedder?: () => Promise<{ fn: (text: string) => Promise<number[]>; id?: string } | null>
  /** When true, resolves the `embed` capability slot automatically when no embedFn is injected. */
  useCapabilityEmbedder?: boolean
}

/** Raw knowledge_entries row as returned by bun:sqlite (snake_case columns) */
interface KnowledgeRow {
  id: string
  tier?: string | null
  source?: string | null
  title?: string | null
  content: string
  tags?: string | null
  graph_links?: string | null
  embedding?: string | null
  metadata?: string | null
  created_at: number
  updated_at?: number | null
  last_accessed_at?: number | null
  access_count?: number | null
  entities?: string | null
  provenance?: string | null
  confidence?: number | null
  source_kind?: string | null
  source_ref?: string | null
  created_by?: string | null
  evidence?: string | null
  derived_from?: string | null
  last_verified_at?: number | null
  // legacy
  kind?: string | null
  session_id?: string | null
}

// Graph types for GET /knowledge/graph
export interface GraphNode {
  id: string
  label: string
  tier: string
  source: string
  tags: string[]
  entities: string[]
  createdAt: number
  updatedAt: number
  lastAccessedAt: number
  accessCount: number
  kind: 'knowledge' | 'finding'
  severity?: string
  status?: string
}

export interface GraphEdge {
  from: string
  to: string
  kind: 'related' | 'entity' | 'finding'
  label?: string
}

export interface KnowledgeGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

// ── KnowledgeBase ────────────────────────────────────────────────────

const SCOPE_KEY = '__scope'
const VISIBILITIES = new Set(['session', 'workspace', 'project', 'owner', 'org', 'system'])

/**
 * Entries written with a scope carry it in metadata. Entries without a stamp
 * are legacy/global (written before scoping or by system jobs) and stay
 * readable by everyone, so enabling scoping never hides existing memory.
 */
function stampOf(e: { metadata: Record<string, JsonValue> }): {
  scope: MemoryScope
  visibility: MemoryVisibility
} | null {
  const s = e.metadata?.[SCOPE_KEY] as
    { scope?: MemoryScope; visibility?: MemoryVisibility } | undefined
  return s?.scope && s.visibility ? { scope: s.scope, visibility: s.visibility } : null
}

/** True when `reader` may see `e`. No reader means an unscoped (global) caller. */
export function entryReadableBy(
  e: { metadata: Record<string, JsonValue> },
  reader: MemoryScope | undefined,
): boolean {
  if (!reader) return true
  const st = stampOf(e)
  if (!st) return true
  return canReadMemory({ ...st.scope, visibility: st.visibility }, reader)
}

function stampScope(input: StoreInput, scope?: MemoryScope): Record<string, JsonValue> {
  const meta = { ...(input.metadata ?? {}) }
  delete meta[SCOPE_KEY] // callers cannot forge a stamp through metadata
  const owner = input.scope ?? scope
  if (!owner) return meta
  const visibility = (input.visibility ?? 'owner') as MemoryVisibility
  if (!VISIBILITIES.has(visibility)) throw new Error(`invalid memory visibility: ${visibility}`)
  validateMemoryVisibility(owner, visibility)
  meta[SCOPE_KEY] = { scope: owner, visibility } as unknown as JsonValue
  return meta
}

export interface KBToMemoryController {
  /** Called after every SQLite store. Receives a normalized MemoryEntry. */
  onStoreToMemoryController?: (entry: {
    id: string
    tier: 'episodic' | 'semantic' | 'procedural'
    title: string
    content: string
    tags: string[]
    provenance: string
    confidence: number
    sourceKind: string
    sourceRef: string | null
    createdBy: string
    evidence: Array<{ kind: string; ref: string; at: number }>
    createdAt: number
    updatedAt: number
  }) => void | Promise<void>
}

export class KnowledgeBase {
  /** in-memory index (always available; DB is durability) */
  private entries = new Map<string, MemoryEntry>()
  /** keyword → entry ids (graph-like inverted index) */
  private tagIndex = new Map<string, Set<string>>()
  /** entity → entry ids (entity graph index) */
  private entityIndex = new Map<string, Set<string>>()
  private loaded = false
  /** G-35: optional callback to also write to file-based MemoryController */
  onStoreToMemoryController?: KBToMemoryController['onStoreToMemoryController']

  constructor(private deps: KnowledgeBaseDeps = {}) {}

  private async computeEmbedding(text: string): Promise<{ vec: number[]; real: boolean }> {
    if (this.deps.embedFn) {
      try {
        const vec = await this.deps.embedFn(text)
        if (Array.isArray(vec) && vec.length > 0) return { vec, real: true }
      } catch {
        // Fall back to deterministic keyword embedding
      }
    }
    if (this.deps.resolveEmbedder || this.deps.useCapabilityEmbedder) {
      try {
        const resolver =
          this.deps.resolveEmbedder ?? (await import('../tools/embed-relevance.js')).resolveEmbedder
        const embedder = await resolver()
        if (embedder) {
          const vec = await embedder.fn(text)
          if (Array.isArray(vec) && vec.length > 0) return { vec, real: true }
        }
      } catch {
        // Fall back to deterministic keyword embedding
      }
    }
    return { vec: embedKeyword(text), real: false }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  /** Load persisted entries from SQLite into memory (idempotent) */
  async load(): Promise<number> {
    if (this.loaded) return this.entries.size
    this.loaded = true
    if (!this.deps.db?.sqlite) return 0
    try {
      const sqlite = this.deps.db.sqlite
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_entries (
          id TEXT PRIMARY KEY,
          tier TEXT,
          source TEXT,
          title TEXT,
          content TEXT NOT NULL,
          tags TEXT,
          graph_links TEXT,
          embedding TEXT,
          metadata TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER,
          last_accessed_at INTEGER,
          access_count INTEGER,
          entities TEXT,
          provenance TEXT,
          confidence REAL,
          source_kind TEXT NOT NULL DEFAULT 'unknown',
          source_ref TEXT,
          created_by TEXT NOT NULL DEFAULT 'legacy',
          evidence TEXT NOT NULL DEFAULT '[]',
          derived_from TEXT NOT NULL DEFAULT '[]',
          last_verified_at INTEGER,
          session_id TEXT,
          kind TEXT
        );
        CREATE INDEX IF NOT EXISTS knowledge_tier_idx ON knowledge_entries(tier);
        CREATE INDEX IF NOT EXISTS knowledge_source_idx ON knowledge_entries(source);
      `)
      // Migrate existing DBs: add missing columns (idempotent)
      const addCol = (col: string, type: string) => {
        try {
          sqlite.exec(`ALTER TABLE knowledge_entries ADD COLUMN ${col} ${type}`)
        } catch (e) {
          if (!String(e).includes('duplicate column name'))
            console.warn(`[knowledge] addColumn ${col} failed:`, String(e))
        }
      }
      addCol('tier', 'TEXT')
      addCol('source', 'TEXT')
      addCol('title', 'TEXT')
      addCol('tags', 'TEXT')
      addCol('graph_links', 'TEXT')
      addCol('embedding', 'TEXT')
      addCol('metadata', 'TEXT')
      addCol('updated_at', 'INTEGER')
      addCol('last_accessed_at', 'INTEGER')
      addCol('access_count', 'INTEGER')
      addCol('entities', 'TEXT')
      addCol('provenance', 'TEXT')
      addCol('confidence', 'REAL')
      // Trust & Provenance (§2.2) — guarded: duplicate column name is ignored,
      // so DBs where db.ts migrate() already added these are left alone.
      addCol('source_kind', "TEXT NOT NULL DEFAULT 'unknown'")
      addCol('source_ref', 'TEXT')
      addCol('created_by', "TEXT NOT NULL DEFAULT 'legacy'")
      addCol('evidence', "TEXT NOT NULL DEFAULT '[]'")
      addCol('derived_from', "TEXT NOT NULL DEFAULT '[]'")
      addCol('last_verified_at', 'INTEGER')

      const rows = sqlite
        .prepare(
          `SELECT * FROM knowledge_entries ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 2000`,
        )
        .all() as KnowledgeRow[]
      for (const r of rows) {
        // Skip legacy rows that have no tier/source/title (old kind-based schema) — still load as episodic
        const tier = (r.tier as MemoryTier | null) ?? (r.kind as MemoryTier | null) ?? 'episodic'
        const source = (r.source as MemorySource | null) ?? 'system'
        const title = r.title ?? r.content.slice(0, 80)
        const e: MemoryEntry = backfillEvidence({
          id: r.id,
          tier,
          source,
          title,
          content: r.content,
          tags: safeJsonParse<string[]>(r.tags, []),
          graphLinks: safeJsonParse<string[]>(r.graph_links, []),
          embedding: r.embedding
            ? (safeJsonParse<number[] | null>(r.embedding, null) ?? undefined)
            : undefined,
          metadata: safeJsonParse<Record<string, JsonValue>>(r.metadata, {}),
          provenance: (r.provenance as ProvenanceLevel | null) ?? 'unverified',
          confidence:
            r.confidence ??
            PROVENANCE_CONFIDENCE[(r.provenance as ProvenanceLevel | null) ?? 'unverified'],
          sourceKind: (r.source_kind as SourceKind | null) ?? 'unknown',
          sourceRef: r.source_ref ?? null,
          createdBy: r.created_by ?? 'legacy',
          evidence: safeJsonParse<EvidenceRef[]>(r.evidence, []),
          derivedFrom: safeJsonParse<string[]>(r.derived_from, []),
          lastVerifiedAt: r.last_verified_at ?? r.created_at,
          createdAt: r.created_at,
          updatedAt: r.updated_at ?? r.created_at,
          lastAccessedAt: r.last_accessed_at ?? r.updated_at ?? r.created_at,
          accessCount: r.access_count ?? 0,
          entities: safeJsonParse<string[]>(r.entities, []),
        })
        // Backfill entities if empty (extract from title+content+tags)
        if (!e.entities.length) {
          e.entities = extractEntities(e.title + ' ' + e.content, e.tags)
        }
        this.entries.set(e.id, e)
        this.indexEntry(e)
      }
    } catch (err) {
      console.error('[knowledge] load failed:', err)
    }
    return this.entries.size
  }

  // ── Write ──────────────────────────────────────────────────────────

  async store(input: StoreInput, scope?: MemoryScope): Promise<MemoryEntry> {
    await this.load()
    const now = Date.now()
    let extraEvidence = input.evidence ?? []
    if (
      input.sourceKind === 'user-stated' &&
      (input.requireQuoteOrigin || input.userUtterances !== undefined)
    ) {
      const check = verifyUserQuoteOrigin(input.userQuote, input.userUtterances ?? [])
      if (!check.verified) {
        throw new Error(`User-stated memory rejected: ${check.reason}`)
      }
      extraEvidence = [
        ...extraEvidence,
        { kind: 'message', ref: `quote:${(input.userQuote ?? '').slice(0, 120)}`, at: now },
      ]
    }
    const entities = (
      input.entities ?? extractEntities(input.title + ' ' + input.content, input.tags ?? [])
    ).slice(0, 12)
    // §5 chokepoint 1: THE normalization point — provenance + the 6 origin
    // fields are never undefined. Lane defaults (agent-generated / derived
    // from provenance) remain the fallback inside normalizeProvenance.
    const provenance = normalizeProvenance(
      { ...input, evidence: extraEvidence },
      {
        now,
        parents: (input.derivedFrom ?? [])
          .map((id) => this.entries.get(id))
          .filter((e): e is MemoryEntry => !!e)
          .map((e) => ({ provenance: e.provenance, confidence: e.confidence })),
      },
    )
    const embResult = await this.computeEmbedding(input.title + ' ' + input.content)
    const entry: MemoryEntry = {
      id: `mem_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      tier: input.tier,
      source: input.source,
      title: input.title.slice(0, 200),
      content: input.content.slice(0, 4000),
      tags: (input.tags ?? []).slice(0, 8),
      graphLinks: (input.links ?? []).slice(0, 12),
      embedding: embResult.vec,
      metadata: stampScope(input, scope),
      ...provenance,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      accessCount: 0,
      entities,
    }
    this.entries.set(entry.id, entry)
    this.indexEntry(entry)
    await this.persist(entry).catch(() => {})

    // Auto-link: connect to top-2 similar existing entries + entity overlap (graph growth)
    const neighbors = this.findNeighbors(entry, 2)
    const entityNeighbors = this.findEntityNeighbors(entry, 2)
    const allNeighbors = [
      ...new Map([...neighbors, ...entityNeighbors].map((n) => [n.id, n])).values(),
    ].slice(0, 3)
    if (allNeighbors.length) {
      entry.graphLinks = [...new Set([...entry.graphLinks, ...allNeighbors.map((n) => n.id)])]
      // Also add reverse edges (best-effort)
      for (const n of allNeighbors) {
        if (!n.graphLinks.includes(entry.id)) {
          n.graphLinks.push(entry.id)
          // persist reverse edge best-effort
          this.persist(n).catch(() => {})
        }
      }
      // re-persist with updated links
      await this.persist(entry).catch(() => {})
    }
    // G-35: Also write to MemoryController (file-based) if wired
    if (this.onStoreToMemoryController) {
      try {
        await this.onStoreToMemoryController({
          id: entry.id,
          tier: entry.tier,
          title: entry.title,
          content: entry.content,
          tags: entry.tags,
          provenance: entry.provenance,
          confidence: entry.confidence,
          sourceKind: entry.sourceKind,
          sourceRef: entry.sourceRef,
          createdBy: entry.createdBy,
          evidence: entry.evidence,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        })
      } catch {}
    }
    return entry
  }

  /** Stamp a memory with elevated provenance (human-verified, ci-verified, etc). */
  async stampProvenance(memoryId: string, level: ProvenanceLevel): Promise<MemoryEntry | null> {
    const entry = this.entries.get(memoryId)
    if (!entry) return null
    entry.provenance = level
    entry.confidence = PROVENANCE_CONFIDENCE[level]
    entry.updatedAt = Date.now()
    await this.persist(entry).catch(() => {})
    return entry
  }

  /** Store an Online insight as semantic memory.
   *  Deterministic id derivation (`mem_<insightId>`) so repeat cycles bump an
   *  existing row instead of piling duplicates; utility score preserved.
   *  Merge counters (Phase 3): `verifiers` = distinct source URLs backing the
   *  same pattern, `hitCount` = every store, `lastSeen` = latest store time
   *  (feeds the 60-day expiry sweep). */
  async storeInsight(insight: Insight): Promise<MemoryEntry> {
    const memId = `mem_${insight.id}`
    const now = Date.now()
    const existing = this.entries.get(memId)
    if (existing) {
      // Re-hydrate with fresh content, bump access count as "still surfaced" signal
      existing.title = insight.summary.slice(0, 180)
      existing.content = `Pattern: ${insight.pattern}\nSource: ${insight.source} — ${insight.sourceTitle}\nExcerpt: ${insight.rawExcerpt}\nRelevance: ${insight.relevance}`
      existing.tags = insight.tags
      existing.updatedAt = now
      existing.accessCount = (existing.accessCount ?? 0) + 1
      // Merge counters: verifiers counts *distinct* sources (increment only
      // when the incoming url isn't already backing this pattern)
      const sources = Array.isArray(existing.metadata.sourceUrls)
        ? [...(existing.metadata.sourceUrls as string[])]
        : typeof existing.metadata.url === 'string'
          ? [existing.metadata.url]
          : []
      if (insight.source && !sources.includes(insight.source)) sources.push(insight.source)
      existing.metadata = {
        ...existing.metadata,
        url: insight.source,
        sourceUrls: sources,
        verifiers: sources.length,
        hitCount: ((existing.metadata.hitCount as number) || 1) + 1,
        lastSeen: now,
      }
      await this.persist(existing).catch(() => {})
      return existing
    }
    return this.store({
      tier: 'semantic',
      source: 'online',
      title: insight.summary.slice(0, 180),
      content: `Pattern: ${insight.pattern}\nSource: ${insight.source} — ${insight.sourceTitle}\nExcerpt: ${insight.rawExcerpt}\nRelevance: ${insight.relevance}`,
      tags: insight.tags,
      metadata: {
        insightId: insight.id,
        category: insight.category,
        relevance: insight.relevance,
        url: insight.source,
        sourceUrls: [insight.source],
        verifiers: 1, // one distinct source so far
        hitCount: 1, // first store
        lastSeen: now, // Phase 3 expiry sweep input
        utility: 0, // starts neutral; prompt feedback adjusts up/down
      },
      // Force deterministic id so dedupe works across cycles
      entities: extractEntities(insight.summary + ' ' + insight.pattern, insight.tags),
    }).then(async (e) => {
      // Patch the generated id to the deterministic mem_<insightId>
      const withNewId: MemoryEntry = { ...e, id: memId }
      this.entries.delete(e.id)
      this.entries.set(memId, withNewId)
      await this.persist(withNewId).catch(() => {})
      return withNewId
    })
  }

  /** Adjust a memory's utility score — called by SessionPrompt after each turn
   *  with success/failure at the session level. bounds clamped to [-20, +20]
   *  so a single rogue session can't dominate ranking permanently.
   */
  bumpUtility(id: string, delta: number): void {
    const e = this.entries.get(id)
    if (!e) return // no-op on unknown ids (e.g. already expired)
    const curr = (e.metadata.utility as number) ?? 0
    const nxt = Math.max(-20, Math.min(20, curr + delta))
    e.metadata = { ...e.metadata, utility: nxt }
    e.updatedAt = Date.now()
    this.persist(e).catch(() => {})
  }

  /** Corroborate an entry with independent execution proof evidence. */
  corroborateEntry(id: string, ref: EvidenceRef): void {
    const e = this.entries.get(id)
    if (!e || e.metadata.tombstone === 1) return
    const updated = corroborate(e, ref)
    this.entries.set(id, updated)
    this.persist(updated).catch(() => {})
  }

  /** Deprecate a memory entry when independent execution proof fails or refutes it. */
  deprecateEntry(id: string, reason?: string): void {
    const e = this.entries.get(id)
    if (!e) return
    e.confidence = Math.max(0.1, (e.confidence ?? 0.5) - 0.15)
    e.metadata = {
      ...e.metadata,
      deprecatedByProof: true,
      ...(reason ? { deprecationReason: reason.slice(0, 240) } : {}),
    }
    e.updatedAt = Date.now()
    this.persist(e).catch(() => {})
  }

  /**
   * Phase 3 lifecycle — 60-day expiry sweep: entries whose `lastSeen` (or, for
   * legacy rows without one, `updatedAt`) is older than `maxAgeMs` get
   * `metadata.tombstone = 1` and drop out of the retrieval/list paths.
   * Wired into the scheduler's improvement cycle. Returns tombstone count.
   */
  sweepExpired(now = Date.now(), maxAgeMs = KNOWLEDGE_EXPIRY_MS): number {
    let swept = 0
    for (const e of this.entries.values()) {
      if (e.metadata.tombstone === 1) continue // already tombstoned
      const lastSeen =
        (typeof e.metadata.lastSeen === 'number' ? e.metadata.lastSeen : 0) ||
        e.updatedAt ||
        e.lastAccessedAt ||
        e.createdAt
      if (now - lastSeen <= maxAgeMs) continue
      e.metadata = { ...e.metadata, tombstone: 1 }
      this.persist(e).catch(() => {})
      swept++
    }
    return swept
  }

  /** Store a usage analysis as episodic + semantic memories */
  async storeUsageAnalysis(analysis: UsageAnalysis): Promise<MemoryEntry[]> {
    const out: MemoryEntry[] = []
    // Episodic: the raw analysis
    out.push(
      await this.store({
        tier: 'episodic',
        source: 'usage',
        title: `Usage analysis: ${analysis.window.sessions} sessions @ ${new Date(analysis.generatedAt).toISOString().slice(0, 10)}`,
        content: `Window: ${analysis.window.sessions} sessions. Failures: ${analysis.failurePatterns.map((f) => `${f.key}(${Math.round(f.errorRate * 100)}%)`).join(', ') || 'none'}. Success: ${analysis.successPatterns.map((s) => s.key).join('; ') || 'none'}.`,
        tags: ['usage', 'analysis'],
        metadata: { kind: 'usage_analysis', window: analysis.window },
      }),
    )
    // Semantic: each failure pattern as a fact
    for (const f of analysis.failurePatterns) {
      out.push(
        await this.store({
          tier: 'semantic',
          source: 'usage',
          title: `Failure pattern: ${f.key} — ${Math.round(f.errorRate * 100)}% over ${f.count} occurrences`,
          content: f.suggestion,
          tags: ['failure-pattern', f.kind],
          metadata: { kind: 'failure_pattern', pattern: f as JsonValue },
        }),
      )
    }
    return out
  }

  // ── Read ───────────────────────────────────────────────────────────

  /**
   * Hybrid retrieval: vector (cosine on keyword embeddings) + graph expansion
   * + tier filter + rerank with temporal decay + graph bonus. Works offline;
   * upgrades to real embeddings when an embedder is injected.
   */
  async retrieve(opts: RetrieveOptions, scope?: MemoryScope): Promise<MemoryEntry[]> {
    await this.load()
    const qResult = await this.computeEmbedding(opts.query)
    const qEmb = qResult.vec
    const qKwFallback = qResult.real ? embedKeyword(opts.query) : qEmb
    const limit = opts.limit ?? 8
    const minScore = opts.minScore ?? 0.15
    const now = Date.now()
    const effectiveScope = opts.scope ?? scope

    // 1. Vector score (cosine) + tag overlap + temporal decay + access bonus
    const scored: Array<MemoryEntry & { _score: number; _rawScore: number }> = []
    for (const e of this.entries.values()) {
      if (opts.tier && e.tier !== opts.tier) continue
      if (e.metadata.tombstone === 1) continue // expired — hidden from retrieval
      if (!entryReadableBy(e, effectiveScope)) continue
      // §4 optional provenance gate — unset by default (flag, don't hide)
      if (opts.minConfidence !== undefined && effectiveConfidence(e, now) < opts.minConfidence)
        continue
      if (opts.verifiedOnly) {
        const cv = provenanceDimensions(e, now).claimVerification
        if (cv !== 'verified' && cv !== 'corroborated') continue
      }
      const emb = e.embedding ?? embedKeyword(e.title + ' ' + e.content)
      const s =
        emb.length === qEmb.length
          ? cosine(qEmb, emb)
          : cosine(qKwFallback, embedKeyword(e.title + ' ' + e.content))
      // Tag overlap bonus
      const qTags = new Set(opts.query.toLowerCase().split(/\W+/).filter(Boolean))
      const overlap = e.tags.filter((t) => qTags.has(t.toLowerCase())).length
      let score = s + overlap * 0.08

      // Entity overlap bonus (file → symbol → decision)
      const qEntities = new Set(extractEntities(opts.query, []))
      const entityOverlap = e.entities.filter((en) => qEntities.has(en.toLowerCase())).length
      score += entityOverlap * 0.06

      // Temporal decay: older entries desaturate (half-life 30 days)
      const decay = temporalDecay(e.lastAccessedAt ?? e.updatedAt, now)
      score *= decay

      // Access count bonus: frequently accessed entries get slight boost (log scale)
      const accessBonus = Math.log1p(e.accessCount) * 0.02
      score += accessBonus

      // Graph centrality bonus: well-connected entries are more important
      const graphBonus = Math.min(e.graphLinks.length * 0.015, 0.08)
      score += graphBonus

      // Phase 4: utility bonus — sessions that used this memory succeeded push it up (+0.4/win),
      // losses (-1) demote. Bounded at ±20 so a single rancid streak can't poison forever.
      // Fades gently as the memory ages (1%/day) so stale wins don't cap the ranking forever.
      const rawUtility = (e.metadata.utility as number) ?? 0
      const utilityAgeDays = (now - e.updatedAt) / (24 * 60 * 60 * 1000)
      const utilityDecay = Math.pow(0.99, utilityAgeDays) // 1%/day decay on utility
      score += Math.max(-20, Math.min(20, rawUtility)) * utilityDecay * 0.04

      // Provenance confidence weighting: boost verified memories, penalize unverified
      // human-verified (1.0) → 1.0x, ci-verified (0.9) → 0.95x, agent-generated (0.5) → 0.75x, unverified (0.2) → 0.6x
      const confidence = e.confidence ?? 0.5
      score *= 0.5 + confidence * 0.5

      if (score >= minScore) scored.push({ ...e, _score: score, _rawScore: s, score })
    }
    scored.sort((a, b) => b._score - a._score)
    let top = scored.slice(0, limit)

    // 2. Graph expansion (hybrid): pull 1-hop neighbors of top results
    if (opts.hybrid !== false && top.length) {
      const seen = new Set(top.map((t) => t.id))
      const expanded: typeof scored = [...top]
      for (const t of top.slice(0, 3)) {
        for (const linkId of (t.graphLinks ?? []).slice(0, 3)) {
          if (seen.has(linkId)) continue
          const n = this.entries.get(linkId)
          if (n && n.metadata.tombstone !== 1 && entryReadableBy(n, effectiveScope)) {
            if (
              opts.minConfidence !== undefined &&
              effectiveConfidence(n, now) < opts.minConfidence
            )
              continue
            if (opts.verifiedOnly) {
              const cv = provenanceDimensions(n, now).claimVerification
              if (cv !== 'verified' && cv !== 'corroborated') continue
            }
            seen.add(linkId)
            const nEmb = n.embedding ?? embedKeyword(n.title + ' ' + n.content)
            const raw = cosine(qEmb, nEmb) * 0.7
            const decay = temporalDecay(n.lastAccessedAt ?? n.updatedAt, now)
            const accessBonus = Math.log1p(n.accessCount) * 0.02
            const graphBonus = Math.min(n.graphLinks.length * 0.015, 0.08)
            const score = raw * decay + accessBonus + graphBonus
            if (score >= minScore * 0.5) {
              expanded.push({ ...n, _score: score, _rawScore: raw, score })
            }
          }
        }
        // Also expand via entity overlap (1-hop entity neighbors)
        for (const ent of (t.entities ?? []).slice(0, 3)) {
          const ids = this.entityIndex.get(ent.toLowerCase())
          if (!ids) continue
          for (const eid of ids) {
            if (seen.has(eid)) continue
            const n = this.entries.get(eid)
            if (!n || n.metadata.tombstone === 1 || !entryReadableBy(n, effectiveScope)) continue
            if (
              opts.minConfidence !== undefined &&
              effectiveConfidence(n, now) < opts.minConfidence
            )
              continue
            if (opts.verifiedOnly) {
              const cv = provenanceDimensions(n, now).claimVerification
              if (cv !== 'verified' && cv !== 'corroborated') continue
            }
            seen.add(eid)
            const nEmb = n.embedding ?? embedKeyword(n.title + ' ' + n.content)
            const raw = cosine(qEmb, nEmb) * 0.6
            const decay = temporalDecay(n.lastAccessedAt ?? n.updatedAt, now)
            const score = raw * decay + 0.04 // entity bonus
            if (score >= minScore * 0.5) {
              expanded.push({ ...n, _score: score, _rawScore: raw, score })
            }
            if (expanded.length >= limit + 6) break
          }
        }
      }
      expanded.sort((a, b) => b._score - a._score)
      top = expanded.slice(0, limit)
    }

    // G-35: Also search file-based MemoryController directly (never via
    // memoryController.kb.onRetrieveFromKnowledgeBase, which bridges back into
    // knowledge.retrieve() and would cause infinite async recursion).
    const memoryController = getSharedMemoryController()
    if (memoryController && effectiveScope) {
      try {
        const tierFilter = opts.tier
        const mergedFileEntries: Array<MemoryEntry & { _score: number; _rawScore: number }> = []
        if (!tierFilter || tierFilter === 'episodic') {
          const episodes = await memoryController.retrieve_similar_experiences(
            opts.query,
            effectiveScope,
            limit,
          )
          for (const ep of episodes) {
            const ts = ep.timestamp ? ep.timestamp * 1000 : now
            const rawScore = ep.score ?? 0
            mergedFileEntries.push({
              id: ep.id ?? `mc_ep_${ts}_${mergedFileEntries.length}`,
              tier: 'episodic',
              source: 'system',
              title: ep.task,
              content: ep.outcome || ep.action,
              tags: [],
              graphLinks: [],
              metadata: (ep.metadata ?? {}) as Record<string, JsonValue>,
              provenance: (ep.provenance ?? 'unverified') as ProvenanceLevel,
              confidence: ep.confidence ?? 0.5,
              sourceKind: (ep.sourceKind ?? 'unknown') as MemoryEntry['sourceKind'],
              sourceRef: ep.sourceRef ?? null,
              createdBy: ep.createdBy ?? 'legacy',
              evidence: ep.evidence ?? [],
              derivedFrom: [],
              lastVerifiedAt: ep.lastVerifiedAt ?? ts,
              createdAt: ts,
              updatedAt: ep.updatedAt ?? ts,
              lastAccessedAt: ts,
              accessCount: 0,
              entities: [],
              score: rawScore,
              _score: rawScore * 0.9,
              _rawScore: rawScore,
            })
          }
        }
        if (!tierFilter || tierFilter === 'semantic') {
          const facts = await memoryController.query_semantic(opts.query, effectiveScope)
          for (const fact of facts.slice(0, limit)) {
            const ts = fact.timestamp ? fact.timestamp * 1000 : now
            const rawScore = fact.score ?? 0.5
            mergedFileEntries.push({
              id: fact.id ?? `mc_sem_${fact.s}_${fact.p}_${fact.o}`.slice(0, 120),
              tier: 'semantic',
              source: 'system',
              title: fact.s,
              content: `${fact.s} ${fact.p} ${fact.o}`,
              tags: [],
              graphLinks: [],
              metadata: {},
              provenance: (fact.provenance ?? 'unverified') as ProvenanceLevel,
              confidence: fact.confidence ?? 0.5,
              sourceKind: (fact.sourceKind ?? 'unknown') as MemoryEntry['sourceKind'],
              sourceRef: fact.sourceRef ?? null,
              createdBy: fact.createdBy ?? 'legacy',
              evidence: fact.evidence ?? [],
              derivedFrom: [],
              lastVerifiedAt: fact.lastVerifiedAt ?? ts,
              createdAt: ts,
              updatedAt: fact.updatedAt ?? ts,
              lastAccessedAt: ts,
              accessCount: 0,
              entities: [fact.s],
              score: rawScore,
              _score: rawScore * 0.9,
              _rawScore: rawScore,
            })
          }
        }
        if (mergedFileEntries.length) {
          for (const entry of mergedFileEntries) {
            if (!entryReadableBy(entry, effectiveScope)) continue
            if (top.some((t) => t.id === entry.id)) continue
            top.push(entry)
          }
          top.sort((a, b) => (b._score ?? 0) - (a._score ?? 0))
          top = top.slice(0, limit)
        }
      } catch {}
    }

    // 3. Touch: update lastAccessedAt + accessCount for returned entries (temporal tracking)
    for (const t of top) {
      const e = this.entries.get(t.id)
      if (e) {
        e.lastAccessedAt = now
        e.accessCount = (e.accessCount ?? 0) + 1
        // persist async (best-effort, don't block retrieval)
        this.persist(e).catch(() => {})
      }
    }

    // 4. Assembly: return ranked entries (strip internal _score)
    return top.map((item) => {
      const copy = { ...item } as Record<string, unknown>
      delete copy._score
      delete copy._rawScore
      return copy as never
    })
  }

  /** Direct lookup by id (also touches for temporal tracking) */
  /**
   * Remove an entry for real: tombstone (persisted, so it stays gone across
   * restarts — retrieval/list paths skip tombstoned rows) and drop from the
   * live index. Returns false when the id is unknown.
   */
  remove(id: string, scope?: MemoryScope): boolean {
    const e = this.entries.get(id)
    if (!e) return false
    if (!entryReadableBy(e, scope)) return false
    e.metadata = { ...e.metadata, tombstone: 1 }
    e.updatedAt = Date.now()
    this.persist(e).catch(() => {})
    this.entries.delete(id)
    return true
  }

  /** Update an active entry's title, content, tags, or metadata while preserving provenance. */
  async update(
    id: string,
    patch: {
      title?: string
      content?: string
      tags?: string[]
      metadata?: Record<string, JsonValue>
    },
    scope?: MemoryScope,
  ): Promise<MemoryEntry | null> {
    await this.load()
    const e = this.entries.get(id)
    if (!e || e.metadata.tombstone === 1) return null
    if (!entryReadableBy(e, scope)) return null
    if (patch.title !== undefined) e.title = patch.title.slice(0, 200)
    if (patch.content !== undefined) {
      e.content = patch.content.slice(0, 4000)
      e.embedding = (await this.computeEmbedding(e.title + ' ' + e.content)).vec
    }
    if (patch.tags !== undefined) e.tags = patch.tags.slice(0, 8)
    if (patch.metadata !== undefined) e.metadata = { ...e.metadata, ...patch.metadata }
    e.entities = extractEntities(e.title + ' ' + e.content, e.tags).slice(0, 12)
    e.updatedAt = Date.now()
    this.indexEntry(e)
    await this.persist(e).catch(() => {})
    return e
  }

  /** Restore a tombstoned entry (e.g. from SQLite or undo token). */
  async restore(id: string, scope?: MemoryScope): Promise<MemoryEntry | null> {
    await this.load()
    const sqlite = this.deps.db?.sqlite
    if (!this.entries.has(id) && sqlite) {
      try {
        const r = sqlite.prepare('SELECT * FROM knowledge_entries WHERE id = ?').get(id) as
          KnowledgeRow | undefined
        if (r) {
          const restoredMeta = safeJsonParse<Record<string, JsonValue>>(r.metadata, {})
          delete restoredMeta.tombstone
          const entry: MemoryEntry = {
            id: r.id,
            tier: (r.tier as MemoryTier | null) ?? (r.kind as MemoryTier | null) ?? 'episodic',
            source: (r.source as MemorySource | null) ?? 'system',
            title: r.title ?? r.content.slice(0, 80),
            content: r.content,
            tags: safeJsonParse<string[]>(r.tags, []),
            graphLinks: safeJsonParse<string[]>(r.graph_links, []),
            embedding: r.embedding
              ? (safeJsonParse<number[] | null>(r.embedding, null) ?? undefined)
              : undefined,
            metadata: restoredMeta,
            provenance: (r.provenance as ProvenanceLevel | null) ?? 'unverified',
            confidence:
              r.confidence ??
              PROVENANCE_CONFIDENCE[(r.provenance as ProvenanceLevel | null) ?? 'unverified'],
            sourceKind: (r.source_kind as SourceKind | null) ?? 'unknown',
            sourceRef: r.source_ref ?? null,
            createdBy: r.created_by ?? 'legacy',
            evidence: safeJsonParse<EvidenceRef[]>(r.evidence, []),
            derivedFrom: safeJsonParse<string[]>(r.derived_from, []),
            lastVerifiedAt: r.last_verified_at ?? r.created_at,
            createdAt: r.created_at,
            updatedAt: Date.now(),
            lastAccessedAt: r.last_accessed_at ?? r.updated_at ?? r.created_at,
            accessCount: r.access_count ?? 0,
            entities: safeJsonParse<string[]>(r.entities, []),
          }
          if (!entryReadableBy(entry, scope)) return null
          this.entries.set(entry.id, entry)
          this.indexEntry(entry)
          await this.persist(entry).catch(() => {})
          return entry
        }
      } catch {}
    }
    const existing = this.entries.get(id)
    if (!existing) return null
    if (!entryReadableBy(existing, scope)) return null
    if (existing.metadata.tombstone === 1) {
      const nextMeta = { ...existing.metadata }
      delete nextMeta.tombstone
      existing.metadata = nextMeta
      existing.updatedAt = Date.now()
      await this.persist(existing).catch(() => {})
    }
    return existing
  }

  get(id: string, scope?: MemoryScope): MemoryEntry | undefined {
    const e = this.entries.get(id)
    if (e && !entryReadableBy(e, scope)) return undefined
    if (e) {
      e.lastAccessedAt = Date.now()
      e.accessCount = (e.accessCount ?? 0) + 1
      this.persist(e).catch(() => {})
    }
    return e
  }

  /** List by tier/source (for debugging / TUI) — tombstoned entries excluded */
  list(
    filter?: { tier?: MemoryTier; source?: MemorySource; limit?: number },
    scope?: MemoryScope,
  ): MemoryEntry[] {
    let arr = [...this.entries.values()]
    arr = arr.filter((e) => e.metadata.tombstone !== 1 && entryReadableBy(e, scope))
    if (filter?.tier) arr = arr.filter((e) => e.tier === filter.tier)
    if (filter?.source) arr = arr.filter((e) => e.source === filter.source)
    arr.sort((a, b) => b.updatedAt - a.updatedAt)
    return arr.slice(0, filter?.limit ?? 50)
  }

  /** Number of entries (for health checks) */
  size(): number {
    return this.entries.size
  }

  /** Build a cognitive packet for prompt injection (HCM-style) */
  async buildCognitivePacket(query: string, limit = 6, scope?: MemoryScope): Promise<string> {
    const memories = await this.retrieve({ query, limit }, scope)
    if (!memories.length) return ''
    const now = Date.now()
    // §4: provenance becomes visible — level + effective confidence + ⚠ caution
    const lines = memories.map((m) => {
      const eff = effectiveConfidence(m, now)
      const caution = cautionFlag(m, now)
      return `- [${m.tier}/${m.source} · ${m.provenance} ${eff.toFixed(2)}${caution ? ' ⚠' : ''}] ${m.title}: ${m.content.slice(0, 220)}`
    })
    return `## Relevant Memory (KnowledgeBase)\n${lines.join('\n')}`
  }

  /**
   * Build graph for MemoryGraph canvas: nodes + edges
   * Read-only, from existing knowledge_entries + findings (if db available)
   */
  async getGraph(limit = 100, scope?: MemoryScope): Promise<KnowledgeGraph> {
    await this.load()
    const nodes: GraphNode[] = []
    const edges: GraphEdge[] = []
    const seenEdge = new Set<string>()

    // Knowledge nodes (most recent first, capped)
    const entries = [...this.entries.values()]
      .filter((e) => entryReadableBy(e, scope))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)

    const entryIds = new Set(entries.map((e) => e.id))

    for (const e of entries) {
      nodes.push({
        id: e.id,
        label: e.title.slice(0, 60),
        tier: e.tier,
        source: e.source,
        tags: e.tags,
        entities: e.entities,
        createdAt: e.createdAt,
        updatedAt: e.updatedAt,
        lastAccessedAt: e.lastAccessedAt,
        accessCount: e.accessCount,
        kind: 'knowledge',
      })
      // Edges from graphLinks (only to nodes in current slice)
      for (const target of e.graphLinks) {
        if (!entryIds.has(target)) continue
        const key = [e.id, target].sort().join('::')
        if (seenEdge.has(key)) continue
        seenEdge.add(key)
        edges.push({ from: e.id, to: target, kind: 'related' })
      }
    }

    // Entity-overlap edges (file → symbol → decision)
    // For each entity, connect entries sharing it (clique → star to avoid explosion)
    const entityGroups = new Map<string, string[]>()
    for (const e of entries) {
      for (const ent of e.entities) {
        const k = ent.toLowerCase()
        if (!entityGroups.has(k)) entityGroups.set(k, [])
        entityGroups.get(k)!.push(e.id)
      }
    }
    for (const [entity, ids] of entityGroups) {
      if (ids.length < 2 || ids.length > 8) continue // skip trivial or too dense
      // star: connect first to rest
      const hub = ids[0]!
      for (let i = 1; i < ids.length; i++) {
        const key = [hub, ids[i]!].sort().join('::entity::' + entity)
        if (seenEdge.has(key)) continue
        seenEdge.add(key)
        edges.push({ from: hub, to: ids[i]!, kind: 'entity', label: entity })
      }
    }

    // Findings as nodes + edges (if db available)
    if (this.deps.db?.sqlite) {
      try {
        const sqlite = this.deps.db.sqlite
        const findings = sqlite
          .prepare(
            `SELECT id, title, severity, status, created_at, updated_at FROM findings ORDER BY updated_at DESC LIMIT 50`,
          )
          .all() as Array<{
          id: string
          title: string
          severity: string
          status: string
          created_at: number
          updated_at: number
        }>
        for (const f of findings) {
          nodes.push({
            id: f.id,
            label: f.title.slice(0, 60),
            tier: 'episodic',
            source: 'system',
            tags: [f.severity, f.status],
            entities: extractEntities(f.title, []),
            createdAt: f.created_at,
            updatedAt: f.updated_at,
            lastAccessedAt: f.updated_at,
            accessCount: 0,
            kind: 'finding',
            severity: f.severity,
            status: f.status,
          })
        }
        // Link findings to knowledge entries via entity overlap (best-effort)
        for (const f of findings) {
          const fEntities = new Set(extractEntities(f.title, []).map((s) => s.toLowerCase()))
          for (const e of entries.slice(0, 30)) {
            const overlap = e.entities.filter((en) => fEntities.has(en.toLowerCase()))
            if (overlap.length) {
              const key = [f.id, e.id].sort().join('::finding')
              if (seenEdge.has(key)) continue
              seenEdge.add(key)
              edges.push({ from: f.id, to: e.id, kind: 'finding', label: overlap[0] })
            }
          }
        }
      } catch (err) {
        console.warn('[knowledge] getGraph findings query failed:', err)
      }
    }

    return { nodes, edges }
  }

  // ── Internals ──────────────────────────────────────────────────────

  private indexEntry(e: MemoryEntry): void {
    for (const tag of e.tags) {
      const k = tag.toLowerCase()
      if (!this.tagIndex.has(k)) this.tagIndex.set(k, new Set())
      this.tagIndex.get(k)!.add(e.id)
    }
    for (const ent of e.entities) {
      const k = ent.toLowerCase()
      if (!this.entityIndex.has(k)) this.entityIndex.set(k, new Set())
      this.entityIndex.get(k)!.add(e.id)
    }
  }

  private findNeighbors(entry: MemoryEntry, k: number): MemoryEntry[] {
    const qEmb = entry.embedding!
    const scored: Array<{ e: MemoryEntry; s: number }> = []
    for (const other of this.entries.values()) {
      if (other.id === entry.id) continue
      const otherEmb = other.embedding ?? embedKeyword(other.title + ' ' + other.content)
      const s =
        otherEmb.length === qEmb.length
          ? cosine(qEmb, otherEmb)
          : cosine(
              embedKeyword(entry.title + ' ' + entry.content),
              embedKeyword(other.title + ' ' + other.content),
            )
      scored.push({ e: other, s })
    }
    scored.sort((a, b) => b.s - a.s)
    return scored.slice(0, k).map((x) => x.e)
  }

  private findEntityNeighbors(entry: MemoryEntry, k: number): MemoryEntry[] {
    const entitySet = new Set(entry.entities.map((e) => e.toLowerCase()))
    if (!entitySet.size) return []
    const scored: Array<{ e: MemoryEntry; overlap: number }> = []
    for (const other of this.entries.values()) {
      if (other.id === entry.id) continue
      const overlap = other.entities.filter((en) => entitySet.has(en.toLowerCase())).length
      if (overlap > 0) scored.push({ e: other, overlap })
    }
    scored.sort((a, b) => b.overlap - a.overlap)
    return scored.slice(0, k).map((x) => x.e)
  }

  private async persist(entry: MemoryEntry): Promise<void> {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    // Include legacy `kind` + `session_id` for backward compat with old DBs where kind NOT NULL
    const kind = entry.tier
    const sessionId =
      ((entry.metadata as Record<string, unknown>)?.sessionID as string | null) ?? null
    try {
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO knowledge_entries
          (id, session_id, kind, tier, source, title, content, tags, graph_links, embedding, metadata, created_at, updated_at, last_accessed_at, access_count, entities, provenance, confidence, source_kind, source_ref, created_by, evidence, derived_from, last_verified_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          sessionId,
          kind,
          entry.tier,
          entry.source,
          entry.title,
          entry.content,
          JSON.stringify(entry.tags),
          JSON.stringify(entry.graphLinks),
          JSON.stringify(entry.embedding ?? null),
          JSON.stringify(entry.metadata),
          entry.createdAt,
          entry.updatedAt,
          entry.lastAccessedAt,
          entry.accessCount,
          JSON.stringify(entry.entities),
          entry.provenance,
          entry.confidence,
          entry.sourceKind,
          entry.sourceRef,
          entry.createdBy,
          JSON.stringify(entry.evidence),
          JSON.stringify(entry.derivedFrom),
          entry.lastVerifiedAt,
        )
    } catch {
      // Fallback for DBs where new columns don't exist yet (should not happen after migrate, but be safe)
      try {
        sqlite
          .prepare(
            `INSERT OR REPLACE INTO knowledge_entries
            (id, tier, source, title, content, tags, graph_links, embedding, metadata, created_at, updated_at, last_accessed_at, access_count, entities, provenance, confidence, source_kind, source_ref, created_by, evidence, derived_from, last_verified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            entry.id,
            entry.tier,
            entry.source,
            entry.title,
            entry.content,
            JSON.stringify(entry.tags),
            JSON.stringify(entry.graphLinks),
            JSON.stringify(entry.embedding ?? null),
            JSON.stringify(entry.metadata),
            entry.createdAt,
            entry.updatedAt,
            entry.lastAccessedAt,
            entry.accessCount,
            JSON.stringify(entry.entities),
            entry.provenance,
            entry.confidence,
            entry.sourceKind,
            entry.sourceRef,
            entry.createdBy,
            JSON.stringify(entry.evidence),
            JSON.stringify(entry.derivedFrom),
            entry.lastVerifiedAt,
          )
      } catch (fallbackErr) {
        console.error('[knowledge] persist fallback also failed:', fallbackErr)
      }
    }
  }
}

// ── Temporal decay ─────────────────────────────────────────────────
/** Phase 3 expiry sweep: entries unseen for 60 days are tombstoned. */
export const KNOWLEDGE_EXPIRY_MS = 60 * 24 * 60 * 60 * 1000

export function temporalDecay(lastAccessedAt: number, now = Date.now()): number {
  const ageMs = Math.max(0, now - lastAccessedAt)
  const ageDays = ageMs / (24 * 60 * 60 * 1000)
  // exponential decay with half-life
  const decay = Math.pow(0.5, ageDays / 30)
  // floor at 0.1 so very old entries don't vanish entirely
  return Math.max(0.1, decay)
}

// ── Entity extraction (file → symbol → decision) ───────────────────
export function extractEntities(text: string, tags: string[]): string[] {
  const entities = new Set<string>()
  // File paths: src/foo/bar.ts, packages/server/src/learning/knowledge.ts
  const fileRe = /\b[\w@./-]+\.(ts|js|tsx|jsx|md|json|py|rs|go)\b/g
  let m: RegExpExecArray | null
  while ((m = fileRe.exec(text)) !== null) {
    const f = m[0].slice(0, 120)
    // keep last 2 segments for dedup (e.g. learning/knowledge.ts)
    const parts = f.split('/')
    const short = parts.slice(-2).join('/')
    entities.add(short)
    if (f !== short) entities.add(f)
  }
  // Symbols: CamelCase or snake_case identifiers (heuristic)
  const symRe = /\b[A-Z][a-z]+[A-Z][a-zA-Z]+\b/g // CamelCase like KnowledgeBase, MemoryEntry
  while ((m = symRe.exec(text)) !== null) {
    entities.add(m[0])
  }
  // Decision / concept tags: already in tags, promote to entities
  for (const t of tags) {
    if (t.length >= 2 && t.length <= 40) entities.add(t)
  }
  // Also extract file-like from tags (e.g. "src/learning")
  for (const t of tags) {
    if (t.includes('/') || t.includes('.')) entities.add(t)
  }
  return [...entities].slice(0, 12)
}

// ── Helpers ────────────────────────────────────────────────────────
function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

// ── Keyword embedding (offline, deterministic, no API key) ───────────
// Hashes text into a fixed 64-dim unit vector via token hashing.
// Swap with real embeddings (OpenAI / Voyage / local) by injecting via
// `embedFn` — the cosine retrieval stays the same.

const EMBED_DIM = 64

export function embedKeyword(text: string): number[] {
  const vec = new Array(EMBED_DIM).fill(0)
  const tokens = text
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length >= 2)
  for (const tok of tokens) {
    let h = 0
    for (let i = 0; i < tok.length; i++) h = (Math.imul(31, h) + tok.charCodeAt(i)) | 0
    const idx = Math.abs(h) % EMBED_DIM
    vec[idx] += 1
  }
  // L2 normalize
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1
  return vec.map((v) => v / norm)
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) dot += a[i] * b[i]
  return dot // already normalized
}

// ── Designer des-1 docs-memory seed (additive-only) ────────────────────
// Bounded mechanical seeding: 8 entries, titles ≤80ch, content 200–800ch.
// No auto-run on import — call seedDefaultKnowledge(kb) explicitly.
// Preserves existing transports/permissions/theme behavior.

export const KNOWLEDGE_SEED_ENTRIES: StoreInput[] = [
  {
    tier: 'semantic',
    source: 'system',
    title: 'opencode agent config: opencode.json permissions',
    content:
      'opencode.json defines the agent, permissions, and MCP servers in one file. Set explicit allow/ask/deny per tool, keep destructive bash behind ask, and scope file edits with glob patterns. Pattern: declare least-privilege defaults first, then narrow allows for trusted paths. Source: opencode docs configuration guide with permission examples.',
    tags: ['opencode', 'docs', 'permissions'],
    links: [],
  },
  {
    tier: 'procedural',
    source: 'system',
    title: 'opencode custom tools via MCP setup',
    content:
      'Add custom tools to opencode by registering an MCP server in opencode.json, then expose commands as tools. Steps: add server command/URL, restart session, verify with tools list, then bind slash commands. Pattern: prefer MCP over ad-hoc scripts so tools get schemas, permissions, and auditing. Source: opencode docs custom tools and MCP setup.',
    tags: ['opencode', 'mcp', 'tools'],
    links: [],
  },
  {
    tier: 'procedural',
    source: 'system',
    title: 'opencode TUI session share workflow',
    content:
      'Share opencode sessions from the TUI by opening the session, running share, and sending the link. Keep secrets out of transcripts, fork before risky edits, and export logs for review. Pattern: share early for pair review, keep main session clean, continue in fork. Source: opencode docs TUI sessions and sharing best practices.',
    tags: ['opencode', 'tui', 'sessions'],
    links: [],
  },
  {
    tier: 'semantic',
    source: 'system',
    title: 'Mira OnlineLearner default topics rotation',
    content:
      'OnlineLearner rotates DEFAULT_TOPICS hourly and caps queries/docs per cycle to bound cost. Documentation topics route to keyless HN fallback when no search keys exist. Pattern: static pool plus failure-driven dynamic topics, dedupe by URL, then fetch and extract insights. Source: packages/server/src/learning/online.ts default query bank.',
    tags: ['mira', 'online', 'learning'],
    links: [],
  },
  {
    tier: 'semantic',
    source: 'system',
    title: 'Mira KnowledgeBase hybrid retrieval scoring',
    content:
      'KnowledgeBase.retrieve blends cosine on keyword embeddings with tag overlap, entity overlap, temporal decay, access bonus, and graph centrality. Hybrid expansion pulls 1-hop graph and entity neighbors, then touches returned entries. Pattern: rank then expand then touch, minScore 0.15 default. Source: packages/server/src/learning/knowledge.ts.',
    tags: ['mira', 'memory', 'retrieval'],
    links: [],
  },
  {
    tier: 'semantic',
    source: 'system',
    title: 'Mira scheduler online to knowledge flow',
    content:
      'LearningScheduler runs online search hourly, stores each insight via storeInsight, and throttles improvement to every 4h. Usage analysis runs bus-driven after sessions. Pattern: online stores semantic memory, usage stores episodic plus failure facts, improvement consumes both. Source: packages/server/src/learning/scheduler.ts.',
    tags: ['mira', 'scheduler', 'knowledge'],
    links: [],
  },
  {
    tier: 'semantic',
    source: 'system',
    title: 'Mira permission first-match wins order',
    content:
      'PermissionManager checks tool rules in order and returns the first match, like Mira. Explicit tool rules beat wildcard and MCP prefix rules; bash falls back to BashArity, then default ask. Preserve visuals and do not flip matching. Pattern: first match wins, unmatched asks. Source: packages/server/src/permission/index.ts.',
    tags: ['mira', 'permissions'],
    links: [],
  },
  {
    tier: 'semantic',
    source: 'system',
    title: 'Mira theme tokens preserve index.css',
    content:
      'Mira web uses packages/web/src/index.css tokens as the single source of truth, with dark default and light override via data-theme plus system fallback. Future change is system-inherit only. Preserve visuals, do not restyle in this lane. Pattern: components use var tokens, no scattered hex. Source: packages/web/src/index.css.',
    tags: ['mira', 'web', 'theme'],
    links: [],
  },
]

/** Store the 8 designer seed entries into the given KnowledgeBase. */
export async function seedDefaultKnowledge(kb: KnowledgeBase): Promise<MemoryEntry[]> {
  const out: MemoryEntry[] = []
  for (const input of KNOWLEDGE_SEED_ENTRIES) {
    out.push(await kb.store(input))
  }
  return out
}

/** Singleton for prompt injection — one KB per process, loaded once from SQLite */
let _sharedKB: KnowledgeBase | undefined
export function setSharedKnowledge(kb: KnowledgeBase): void {
  _sharedKB = kb
}
export function sharedKnowledge(deps?: KnowledgeBaseDeps): KnowledgeBase {
  if (!_sharedKB) _sharedKB = new KnowledgeBase(deps)
  return _sharedKB
}

/** Simple helper for prompt injection */
export async function searchKnowledge(query: string, limit = 3, scope?: MemoryScope) {
  return sharedKnowledge().retrieve({ query, limit }, scope)
}
