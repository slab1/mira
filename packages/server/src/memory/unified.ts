/**
 * Unified Memory Contract (M-02)
 *
 * Bridges Mira's SQLite/graph KnowledgeBase (`learning/knowledge.ts`) and
 * file-based HCM MemoryController (`memory/memory_controller.ts`) under one
 * consistent read/write/update/delete/restore/migration contract with shared
 * provenance, staleness, quote-origin, and retention semantics.
 */
import type { JsonValue } from '../types/index.js'
import type { KnowledgeBase, MemoryEntry, MemoryTier, ProvenanceLevel } from '../learning/knowledge.js'
import type { MemoryController, EpisodicEntry, SemanticRelation } from './memory_controller.js'
import {
  effectiveConfidence,
  cautionFlag,
  provenanceDimensions,
  type EvidenceRef,
  type ProvenanceDimensions,
  type SourceKind,
} from './provenance.js'

export interface UnifiedMemoryRecord {
  id: string
  tier: Exclude<MemoryTier, 'procedural'> | 'procedural'
  title: string
  content: string
  provenance: ProvenanceLevel
  confidence: number
  effectiveConfidence: number
  caution: boolean
  dimensions: ProvenanceDimensions
  sourceKind: SourceKind
  sourceRef: string | null
  createdBy: string
  evidence: EvidenceRef[]
  createdAt: number
  updatedAt: number
  score?: number
}

export interface UnifiedWriteInput {
  tier: 'episodic' | 'semantic' | 'procedural'
  title: string
  content: string
  tags?: string[]
  /** Optional S/P/O triple for semantic store parity. */
  triple?: { s: string; p: string; o: string }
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

export interface UnifiedMemoryContract {
  write(input: UnifiedWriteInput): Promise<UnifiedMemoryRecord>
  retrieve(
    query: string,
    opts?: { tier?: MemoryTier; limit?: number; minConfidence?: number },
  ): Promise<UnifiedMemoryRecord[]>
  update(id: string, patch: { title?: string; content?: string; tags?: string[] }): Promise<boolean>
  delete(id: string): Promise<{ ok: boolean; undoToken?: string }>
  restore(idOrUndoToken: string): Promise<boolean>
}

function toUnifiedFromKB(entry: MemoryEntry, now = Date.now()): UnifiedMemoryRecord {
  return {
    id: entry.id,
    tier: entry.tier,
    title: entry.title,
    content: entry.content,
    provenance: entry.provenance,
    confidence: entry.confidence,
    effectiveConfidence: effectiveConfidence(entry, now),
    caution: cautionFlag(entry, now),
    dimensions: provenanceDimensions(entry, now),
    sourceKind: entry.sourceKind,
    sourceRef: entry.sourceRef,
    createdBy: entry.createdBy,
    evidence: entry.evidence,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    score: entry.score,
  }
}

function toUnifiedFromEpisodic(e: EpisodicEntry, now = Date.now()): UnifiedMemoryRecord {
  const createdAt = Math.round((e.timestamp ?? now / 1000) * 1000)
  const provenance: ProvenanceLevel = e.provenance ?? 'unverified'
  const confidence = e.confidence ?? 0.5
  const probe = {
    provenance,
    sourceKind: e.sourceKind ?? 'unknown',
    confidence,
    evidence: e.evidence ?? [],
    lastVerifiedAt: e.lastVerifiedAt,
    createdAt,
  }
  return {
    id: e.id ?? `ep_${createdAt}`,
    tier: 'episodic',
    title: e.task,
    content: `${e.task} -> ${e.action} (${e.outcome})`,
    provenance,
    confidence,
    effectiveConfidence: effectiveConfidence(probe, now),
    caution: cautionFlag(probe, now),
    dimensions: provenanceDimensions(probe, now),
    sourceKind: probe.sourceKind,
    sourceRef: e.sourceRef ?? null,
    createdBy: e.createdBy ?? 'legacy',
    evidence: probe.evidence,
    createdAt,
    updatedAt: e.updatedAt ?? createdAt,
    score: e.score,
  }
}

function toUnifiedFromSemantic(r: SemanticRelation, now = Date.now()): UnifiedMemoryRecord {
  const createdAt = Math.round((r.timestamp ?? now / 1000) * 1000)
  const provenance: ProvenanceLevel = r.provenance ?? 'unverified'
  const confidence = r.confidence ?? 0.5
  const probe = {
    provenance,
    sourceKind: r.sourceKind ?? 'unknown',
    confidence,
    evidence: r.evidence ?? [],
    lastVerifiedAt: r.lastVerifiedAt,
    createdAt,
  }
  return {
    id: r.id ?? `sem_${createdAt}`,
    tier: 'semantic',
    title: `${r.s} ${r.p}`,
    content: `${r.s} ${r.p} ${r.o}`,
    provenance,
    confidence,
    effectiveConfidence: effectiveConfidence(probe, now),
    caution: cautionFlag(probe, now),
    dimensions: provenanceDimensions(probe, now),
    sourceKind: probe.sourceKind,
    sourceRef: r.sourceRef ?? null,
    createdBy: r.createdBy ?? 'legacy',
    evidence: probe.evidence,
    createdAt,
    updatedAt: r.updatedAt ?? createdAt,
    score: r.score,
  }
}

/** Wraps KnowledgeBase under UnifiedMemoryContract. */
export class KnowledgeUnifiedAdapter implements UnifiedMemoryContract {
  constructor(private readonly kb: KnowledgeBase) {}

  async write(input: UnifiedWriteInput): Promise<UnifiedMemoryRecord> {
    const entry = await this.kb.store({
      tier: input.tier,
      source: input.sourceKind === 'user-stated' ? 'user' : 'system',
      title: input.title,
      content: input.content,
      tags: input.tags,
      provenance: input.provenance,
      confidence: input.confidence,
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef,
      createdBy: input.createdBy,
      evidence: input.evidence,
      userQuote: input.userQuote,
      userUtterances: input.userUtterances,
      requireQuoteOrigin: input.requireQuoteOrigin,
    })
    return toUnifiedFromKB(entry)
  }

  async retrieve(
    query: string,
    opts?: { tier?: MemoryTier; limit?: number; minConfidence?: number },
  ): Promise<UnifiedMemoryRecord[]> {
    const docs = await this.kb.retrieve({
      query,
      tier: opts?.tier,
      limit: opts?.limit ?? 8,
      minScore: 0.05,
      minConfidence: opts?.minConfidence,
    })
    const now = Date.now()
    return docs.map((d) => toUnifiedFromKB(d, now))
  }

  async update(
    id: string,
    patch: { title?: string; content?: string; tags?: string[] },
  ): Promise<boolean> {
    const updated = await this.kb.update(id, patch)
    return updated !== null
  }

  async delete(id: string): Promise<{ ok: boolean; undoToken?: string }> {
    const ok = this.kb.remove(id)
    return ok ? { ok: true, undoToken: id } : { ok: false }
  }

  async restore(idOrUndoToken: string): Promise<boolean> {
    const restored = await this.kb.restore(idOrUndoToken)
    return restored !== null
  }
}

/** Wraps file-backed MemoryController under UnifiedMemoryContract. */
export class FileMemoryUnifiedAdapter implements UnifiedMemoryContract {
  constructor(private readonly mc: MemoryController) {}

  async write(input: UnifiedWriteInput): Promise<UnifiedMemoryRecord> {
    if (input.tier === 'semantic') {
      const triple = input.triple ?? {
        s: input.title || input.content.slice(0, 60),
        p: 'states',
        o: input.content,
      }
      const rel = await this.mc.store_fact(triple.s, triple.p, triple.o, {
        provenance: input.provenance,
        confidence: input.confidence,
        sourceKind: input.sourceKind,
        sourceRef: input.sourceRef,
        createdBy: input.createdBy,
        evidence: input.evidence,
        userQuote: input.userQuote,
        userUtterances: input.userUtterances,
        requireQuoteOrigin: input.requireQuoteOrigin,
      })
      return toUnifiedFromSemantic(rel)
    }
    const ep = await this.mc.store_experience(
      input.title,
      input.tier,
      input.content,
      { tags: (input.tags ?? []) as JsonValue },
      {
        provenance: input.provenance,
        confidence: input.confidence,
        sourceKind: input.sourceKind,
        sourceRef: input.sourceRef,
        createdBy: input.createdBy,
        evidence: input.evidence,
        userQuote: input.userQuote,
        userUtterances: input.userUtterances,
        requireQuoteOrigin: input.requireQuoteOrigin,
      },
    )
    return toUnifiedFromEpisodic(ep)
  }

  async retrieve(
    query: string,
    opts?: { tier?: MemoryTier; limit?: number; minConfidence?: number },
  ): Promise<UnifiedMemoryRecord[]> {
    const now = Date.now()
    const limit = opts?.limit ?? 8
    const out: UnifiedMemoryRecord[] = []
    if (!opts?.tier || opts.tier === 'episodic' || opts.tier === 'procedural') {
      const eps = await this.mc.retrieve_similar_experiences(query, limit, {
        minConfidence: opts?.minConfidence,
      })
      out.push(...eps.map((e) => toUnifiedFromEpisodic(e, now)))
    }
    if (!opts?.tier || opts.tier === 'semantic') {
      const rels = await this.mc.query_semantic(query, {
        minConfidence: opts?.minConfidence,
      })
      out.push(...rels.slice(0, limit).map((r) => toUnifiedFromSemantic(r, now)))
    }
    return out.slice(0, limit)
  }

  async update(
    id: string,
    patch: { title?: string; content?: string; tags?: string[] },
  ): Promise<boolean> {
    if (id.startsWith('sem_')) {
      const updated = await this.mc.update_fact(id, {
        ...(patch.title !== undefined ? { s: patch.title } : {}),
        ...(patch.content !== undefined ? { o: patch.content } : {}),
      })
      return updated !== null
    }
    const updated = await this.mc.update_experience(id, {
      ...(patch.title !== undefined ? { task: patch.title } : {}),
      ...(patch.content !== undefined ? { outcome: patch.content } : {}),
    })
    return updated !== null
  }

  async delete(id: string): Promise<{ ok: boolean; undoToken?: string }> {
    return this.mc.forget(id)
  }

  async restore(idOrUndoToken: string): Promise<boolean> {
    return this.mc.restore(idOrUndoToken)
  }
}

export interface MigrationReport {
  episodicMigrated: number
  semanticMigrated: number
  skippedTombstoned: number
  migratedIds: string[]
}

/**
 * Migrate active file-store memories (episodic JSONL + semantic JSON) into
 * KnowledgeBase preserving provenance, sourceKind, confidence, and evidence.
 */
export async function migrateLegacyMemoryToKnowledge(
  mc: MemoryController,
  kb: KnowledgeBase,
): Promise<MigrationReport> {
  let episodicMigrated = 0
  let semanticMigrated = 0
  let skippedTombstoned = 0
  const migratedIds: string[] = []

  const allEpisodic = await mc.list_experiences({ includeTombstoned: true })
  for (const e of allEpisodic) {
    if (e.tombstone || e.quarantinedAt) {
      skippedTombstoned++
      continue
    }
    const stored = await kb.store({
      tier: 'episodic',
      source: 'system',
      title: e.task.slice(0, 120),
      content: `${e.task} -> ${e.action} (${e.outcome})`,
      metadata: {
        ...(e.metadata as Record<string, JsonValue> | undefined),
        migratedFrom: 'memory_controller:episodic',
        legacyId: e.id ?? null,
      },
      provenance: e.provenance ?? 'unverified',
      confidence: e.confidence,
      sourceKind: e.sourceKind ?? 'unknown',
      sourceRef: e.sourceRef ?? null,
      createdBy: e.createdBy ?? 'legacy',
      evidence: e.evidence,
      lastVerifiedAt: e.lastVerifiedAt ?? (e.timestamp ? Math.round(e.timestamp * 1000) : undefined),
    })
    migratedIds.push(stored.id)
    episodicMigrated++
  }

  const allSemantic = await mc.list_facts({ includeTombstoned: true })
  for (const r of allSemantic) {
    if (r.tombstone || r.quarantinedAt) {
      skippedTombstoned++
      continue
    }
    const stored = await kb.store({
      tier: 'semantic',
      source: r.sourceKind === 'user-stated' ? 'user' : 'system',
      title: `${r.s} ${r.p}`,
      content: `${r.s} ${r.p} ${r.o}`,
      metadata: {
        migratedFrom: 'memory_controller:semantic',
        legacyId: r.id ?? null,
      },
      provenance: r.provenance ?? 'unverified',
      confidence: r.confidence,
      sourceKind: r.sourceKind ?? 'unknown',
      sourceRef: r.sourceRef ?? null,
      createdBy: r.createdBy ?? 'legacy',
      evidence: r.evidence,
      lastVerifiedAt: r.lastVerifiedAt ?? (r.timestamp ? Math.round(r.timestamp * 1000) : undefined),
    })
    migratedIds.push(stored.id)
    semanticMigrated++
  }

  return { episodicMigrated, semanticMigrated, skippedTombstoned, migratedIds }
}
