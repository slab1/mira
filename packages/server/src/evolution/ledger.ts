/**
 * Evolution Ledger — ImprovementLedger SQLite table evolution_ledger
 *
 * Docs: Status Target→Implemented per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 Phase 1 (ImprovementLedger) + §24 Ledger,
 *       MIRA_EVOLUTION_SPEC.md Remember (Implemented via memory/episodic; Target ledger here),
 *       MIRA_SYSTEM_DOCUMENTATION.md:2 §6 Failure Memory + §10 Remember.
 *
 * Keeps nvidia primary + colibri opportunistic — ledger is local SQLite, no hardware.
 * Exposes GET /evolution/ledger (read-only, no auto-promote). remember() after verify.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/ledger.ts + evolution_ledger table (id, proposal, verdict, evidence, createdAt) |
 * | 2 | Public interfaces | Implemented | ImprovementLedger: remember(entry), list(limit), get(id); GET /evolution/ledger |
 * | 3 | Events | Implemented | persists evolution.observed→diagnosed→proposed→verified→evaluated chain, emits evolution.ledger on remember |
 * | 4 | Configuration | Implemented | no config; DB path via MIRA_DB, MIRA_NO_AUTOPROVISION respected |
 * | 5 | Tests | Implemented | evolution.test.ts: ledger remember+list |
 * | 6 | Security boundaries | Implemented | read-only ledger route, no auto-promote, sanitizes proposal, no secret leak |
 * | 7 | Operational procedures | Implemented | ensureTable() on startup, remember() after verify, list via GET /evolution/ledger |
 * | 8 | Migration strategy | Implemented | CREATE TABLE IF NOT EXISTS, additive columns, safe re-run |
 * | 9 | Rollback strategy | Implemented | DELETE FROM evolution_ledger WHERE id=? or git revert, no cascade |
 * | 10 | Known limitations | Implemented | Phase 1 single DB; Phase 6 adds cross-project memory evolution + provenance |
 */

import { createHash, randomUUID } from 'node:crypto'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue } from '../types/index.js'
import type { Bus } from '../bus/index.js'
import type { ImprovementProposal } from './proposal.js'

export type LedgerVerdict =
  | 'verified'
  | 'rejected'
  | 'accepted'
  | 'pending'
  | 'pending_approval'
  | 'budget_blocked'
  | 'security_blocked'
  | 'materialization_blocked'
  | 'investigation'
  | 'blocked'
  | 'gated'
  | 'rolledback'
  | 'promoted'
  | 'canary'
  | 'canary_failed'
  | 'loop_blocked'
  | 'loop_escalated'

export interface LedgerEntry {
  id: string // proposal.id
  proposal: ImprovementProposal
  verdict: LedgerVerdict
  evidence: JsonValue
  createdAt: number
  actor?: string
  artifactHash?: string
  approvalReceipt?: string
}

export interface LedgerEventRecord {
  seq: number
  eventId: string
  proposalId: string
  verdict: LedgerVerdict
  evidenceDigest: string
  actor: string | null
  artifactHash: string | null
  approvalReceipt: string | null
  previousEventHash: string
  eventHash: string
  proposal: ImprovementProposal
  evidence: JsonValue
  createdAt: number
}

export interface LedgerIntegrityReport {
  valid: boolean
  totalEvents: number
  headHash: string
  brokenAtEventId?: string
  reason?: string
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function computeEventHash(params: {
  previousEventHash: string
  proposalId: string
  verdict: string
  evidenceDigest: string
  actor: string | null
  artifactHash: string | null
  approvalReceipt: string | null
  proposalSnapshot: string
  evidenceSnapshot: string
  createdAt: number
}): string {
  return sha256(
    JSON.stringify([
      params.previousEventHash,
      params.proposalId,
      params.verdict,
      params.evidenceDigest,
      params.actor,
      params.artifactHash,
      params.approvalReceipt,
      params.proposalSnapshot,
      params.evidenceSnapshot,
      params.createdAt,
    ]),
  )
}

function parseProposalFallback(id: string, raw: string, createdAt: number): ImprovementProposal {
  try {
    return JSON.parse(raw) as ImprovementProposal
  } catch {
    return {
      id,
      title: id,
      type: 'experiment',
      risk: 'low',
      priority: 'P1',
      affectedEngine: 'unknown',
      evidence: null,
      expectedImpact: '',
      cause: '',
      confidence: 0,
      createdAt,
    } as ImprovementProposal
  }
}

function parseEvidenceFallback(raw: string | null): JsonValue {
  try {
    return raw ? (JSON.parse(raw) as JsonValue) : (null as unknown as JsonValue)
  } catch {
    return raw as unknown as JsonValue
  }
}

export class ImprovementLedger {
  private db: MiraDB
  private bus?: Bus

  constructor(db: MiraDB, bus?: Bus) {
    this.db = db
    this.bus = bus
    this.ensureTable()
  }

  ensureTable(): void {
    const sqlite = this.db.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS evolution_ledger (
        id TEXT PRIMARY KEY,
        proposal TEXT NOT NULL,
        verdict TEXT NOT NULL,
        evidence TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evolution_ledger_created_idx ON evolution_ledger(created_at);
      CREATE INDEX IF NOT EXISTS evolution_ledger_verdict_idx ON evolution_ledger(verdict);

      CREATE TABLE IF NOT EXISTS evolution_ledger_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        proposal_id TEXT NOT NULL,
        verdict TEXT NOT NULL,
        evidence_digest TEXT NOT NULL,
        actor TEXT,
        artifact_hash TEXT,
        approval_receipt TEXT,
        previous_event_hash TEXT NOT NULL,
        event_hash TEXT NOT NULL,
        proposal_snapshot TEXT NOT NULL,
        evidence_snapshot TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evolution_ledger_events_pid_idx
        ON evolution_ledger_events(proposal_id, seq);
      CREATE INDEX IF NOT EXISTS evolution_ledger_events_created_idx
        ON evolution_ledger_events(created_at);

      CREATE TRIGGER IF NOT EXISTS evolution_ledger_events_no_update
        BEFORE UPDATE ON evolution_ledger_events
        BEGIN
          SELECT RAISE(ABORT, 'evolution_ledger_events is immutable append-only');
        END;

      CREATE TRIGGER IF NOT EXISTS evolution_ledger_events_no_delete
        BEFORE DELETE ON evolution_ledger_events
        BEGIN
          SELECT RAISE(ABORT, 'evolution_ledger_events is immutable append-only');
        END;
    `)
  }

  /**
   * Append an immutable state-transition event to evolution_ledger_events
   * and update the current-state projection in evolution_ledger.
   */
  remember(entry: Omit<LedgerEntry, 'createdAt'> & { createdAt?: number }): LedgerEntry {
    this.ensureTable()
    const sqlite = this.db.sqlite
    const createdAt = entry.createdAt ?? Date.now()
    const full: LedgerEntry = { ...entry, createdAt }
    const proposalJson = JSON.stringify(full.proposal)
    const evidenceJson = JSON.stringify(full.evidence ?? null)
    const evidenceDigest = sha256(evidenceJson)

    const evObj =
      full.evidence && typeof full.evidence === 'object' && !Array.isArray(full.evidence)
        ? (full.evidence as Record<string, unknown>)
        : null
    const actor =
      full.actor ??
      (typeof evObj?.actor === 'string'
        ? evObj.actor
        : typeof evObj?.approvedBy === 'string'
          ? evObj.approvedBy
          : null)
    const artifactHash =
      full.artifactHash ??
      (typeof evObj?.artifactHash === 'string'
        ? evObj.artifactHash
        : typeof evObj?.patchHash === 'string'
          ? evObj.patchHash
          : null)
    const approvalReceipt =
      full.approvalReceipt ??
      (typeof evObj?.approvalReceipt === 'string' ? evObj.approvalReceipt : null)

    const eventId = `evt_${createdAt.toString(36)}_${randomUUID().slice(0, 8)}`

    const prevRow = sqlite
      .prepare(`SELECT event_hash FROM evolution_ledger_events ORDER BY seq DESC LIMIT 1`)
      .get() as { event_hash: string } | undefined
    const previousEventHash = prevRow?.event_hash ?? 'GENESIS'
    const eventHash = computeEventHash({
      previousEventHash,
      proposalId: full.id,
      verdict: full.verdict,
      evidenceDigest,
      actor,
      artifactHash,
      approvalReceipt,
      proposalSnapshot: proposalJson,
      evidenceSnapshot: evidenceJson,
      createdAt: full.createdAt,
    })

    sqlite
      .prepare(
        `INSERT INTO evolution_ledger_events (
          event_id, proposal_id, verdict, evidence_digest, actor, artifact_hash,
          approval_receipt, previous_event_hash, event_hash, proposal_snapshot,
          evidence_snapshot, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        full.id,
        full.verdict,
        evidenceDigest,
        actor,
        artifactHash,
        approvalReceipt,
        previousEventHash,
        eventHash,
        proposalJson,
        evidenceJson,
        full.createdAt,
      )

    sqlite
      .prepare(
        `INSERT OR REPLACE INTO evolution_ledger (id, proposal, verdict, evidence, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(full.id, proposalJson, full.verdict, evidenceJson, full.createdAt)

    try {
      this.bus?.publish({
        type: 'evolution.ledger' as unknown as import('../types/index.js').BusEventType,
        payload: {
          id: full.id,
          eventId,
          eventHash,
          previousEventHash,
          verdict: full.verdict,
          proposal: full.proposal as unknown as JsonValue,
        } as JsonValue,
        timestamp: full.createdAt,
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    return full
  }

  history(proposalId?: string, limit = 100): LedgerEventRecord[] {
    this.ensureTable()
    const sqlite = this.db.sqlite
    if (!sqlite) return []
    const rows = (
      proposalId
        ? sqlite
            .prepare(
              `SELECT seq, event_id, proposal_id, verdict, evidence_digest, actor, artifact_hash,
                      approval_receipt, previous_event_hash, event_hash, proposal_snapshot,
                      evidence_snapshot, created_at
               FROM evolution_ledger_events
               WHERE proposal_id = ?
               ORDER BY seq ASC
               LIMIT ?`,
            )
            .all(proposalId, limit)
        : sqlite
            .prepare(
              `SELECT seq, event_id, proposal_id, verdict, evidence_digest, actor, artifact_hash,
                      approval_receipt, previous_event_hash, event_hash, proposal_snapshot,
                      evidence_snapshot, created_at
               FROM evolution_ledger_events
               ORDER BY seq ASC
               LIMIT ?`,
            )
            .all(limit)
    ) as Array<{
      seq: number
      event_id: string
      proposal_id: string
      verdict: string
      evidence_digest: string
      actor: string | null
      artifact_hash: string | null
      approval_receipt: string | null
      previous_event_hash: string
      event_hash: string
      proposal_snapshot: string
      evidence_snapshot: string | null
      created_at: number
    }>

    return rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      proposalId: r.proposal_id,
      verdict: r.verdict as LedgerVerdict,
      evidenceDigest: r.evidence_digest,
      actor: r.actor,
      artifactHash: r.artifact_hash,
      approvalReceipt: r.approval_receipt,
      previousEventHash: r.previous_event_hash,
      eventHash: r.event_hash,
      proposal: parseProposalFallback(r.proposal_id, r.proposal_snapshot, r.created_at),
      evidence: parseEvidenceFallback(r.evidence_snapshot),
      createdAt: r.created_at,
    }))
  }

  verifyIntegrity(): LedgerIntegrityReport {
    this.ensureTable()
    const sqlite = this.db.sqlite
    if (!sqlite) {
      return { valid: true, totalEvents: 0, headHash: 'GENESIS' }
    }
    const rows = sqlite
      .prepare(
        `SELECT seq, event_id, proposal_id, verdict, evidence_digest, actor, artifact_hash,
                approval_receipt, previous_event_hash, event_hash, proposal_snapshot,
                evidence_snapshot, created_at
         FROM evolution_ledger_events
         ORDER BY seq ASC`,
      )
      .all() as Array<{
      seq: number
      event_id: string
      proposal_id: string
      verdict: string
      evidence_digest: string
      actor: string | null
      artifact_hash: string | null
      approval_receipt: string | null
      previous_event_hash: string
      event_hash: string
      proposal_snapshot: string
      evidence_snapshot: string | null
      created_at: number
    }>

    let expectedPrev = 'GENESIS'
    for (const r of rows) {
      if (r.previous_event_hash !== expectedPrev) {
        return {
          valid: false,
          totalEvents: rows.length,
          headHash: expectedPrev,
          brokenAtEventId: r.event_id,
          reason: `broken previous_event_hash link at ${r.event_id} (expected ${expectedPrev.slice(0, 12)}, got ${r.previous_event_hash.slice(0, 12)})`,
        }
      }
      const evidenceSnap = r.evidence_snapshot ?? 'null'
      const recomputedDigest = sha256(evidenceSnap)
      if (recomputedDigest !== r.evidence_digest) {
        return {
          valid: false,
          totalEvents: rows.length,
          headHash: expectedPrev,
          brokenAtEventId: r.event_id,
          reason: `evidence digest mismatch at ${r.event_id}`,
        }
      }
      const recomputedHash = computeEventHash({
        previousEventHash: r.previous_event_hash,
        proposalId: r.proposal_id,
        verdict: r.verdict,
        evidenceDigest: r.evidence_digest,
        actor: r.actor,
        artifactHash: r.artifact_hash,
        approvalReceipt: r.approval_receipt,
        proposalSnapshot: r.proposal_snapshot,
        evidenceSnapshot: evidenceSnap,
        createdAt: r.created_at,
      })
      if (recomputedHash !== r.event_hash) {
        return {
          valid: false,
          totalEvents: rows.length,
          headHash: expectedPrev,
          brokenAtEventId: r.event_id,
          reason: `event_hash mismatch at ${r.event_id}`,
        }
      }
      expectedPrev = r.event_hash
    }

    return {
      valid: true,
      totalEvents: rows.length,
      headHash: expectedPrev,
    }
  }

  list(limit = 50): LedgerEntry[] {
    this.ensureTable()
    const sqlite = this.db.sqlite
    if (!sqlite) return []
    const rows = sqlite
      .prepare(
        `SELECT id, proposal, verdict, evidence, created_at FROM evolution_ledger ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string
      proposal: string
      verdict: string
      evidence: string | null
      created_at: number
    }>
    return rows.map((r) => ({
      id: r.id,
      proposal: parseProposalFallback(r.id, r.proposal, r.created_at),
      verdict: r.verdict as LedgerVerdict,
      evidence: parseEvidenceFallback(r.evidence),
      createdAt: r.created_at,
    }))
  }

  get(id: string): LedgerEntry | null {
    this.ensureTable()
    const sqlite = this.db.sqlite
    if (!sqlite) return null
    const row = sqlite
      .prepare(
        `SELECT id, proposal, verdict, evidence, created_at FROM evolution_ledger WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string
          proposal: string
          verdict: string
          evidence: string | null
          created_at: number
        }
      | undefined
    if (!row) return null
    return {
      id: row.id,
      proposal: parseProposalFallback(row.id, row.proposal, row.created_at),
      verdict: row.verdict as LedgerVerdict,
      evidence: parseEvidenceFallback(row.evidence),
      createdAt: row.created_at,
    }
  }

  count(): number {
    this.ensureTable()
    const sqlite = this.db.sqlite
    if (!sqlite) return 0
    const row = sqlite.prepare(`SELECT COUNT(*) as c FROM evolution_ledger`).get() as
      | { c: number }
      | undefined
    return row?.c ?? 0
  }

  eventCount(): number {
    this.ensureTable()
    const sqlite = this.db.sqlite
    if (!sqlite) return 0
    const row = sqlite.prepare(`SELECT COUNT(*) as c FROM evolution_ledger_events`).get() as
      | { c: number }
      | undefined
    return row?.c ?? 0
  }

  health(): { table: string; count: number; eventCount: number; integrityValid: boolean } {
    const integrity = this.verifyIntegrity()
    return {
      table: 'evolution_ledger',
      count: this.count(),
      eventCount: integrity.totalEvents,
      integrityValid: integrity.valid,
    }
  }
}
