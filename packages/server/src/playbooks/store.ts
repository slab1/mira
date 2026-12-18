import type { MiraDB } from '../storage/db.js'
import {
  computePlaybookHash,
  type PlaybookLifecycleState,
  type PlaybookRevision,
  type MissionPreflightRecord,
  type MissionProofBundle,
} from './types.js'
import { createHmac, randomUUID } from 'node:crypto'

export type PlaybookApprovalAction =
  | 'approve'
  | 'request_changes'
  | 'reject'
  | 'suspend'
  | 'restore'

export interface PlaybookAuditEntry {
  id: string
  playbookId: string
  version: string
  artifactHash: string
  action: PlaybookApprovalAction
  fromState: PlaybookLifecycleState
  toState: PlaybookLifecycleState
  actorId: string
  actorRole: string
  rationale: string
  evidenceRefsJson?: string
  signature?: string
  createdAt: number
}

function getSqlite(db: MiraDB): any {
  return (db as any).sqlite ?? (db as any).db ?? (db as any).client ?? db
}

export function ensurePlaybookTables(db: MiraDB): void {
  try {
    const sqlite = getSqlite(db)
    if (typeof sqlite?.exec === 'function') {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS playbook_revisions (
          id TEXT PRIMARY KEY,
          playbook_id TEXT NOT NULL,
          version TEXT NOT NULL,
          state TEXT NOT NULL,
          yaml_content TEXT NOT NULL,
          artifact_hash TEXT NOT NULL,
          parent_version TEXT,
          created_by TEXT NOT NULL,
          evidence_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(playbook_id, version)
        );
        CREATE INDEX IF NOT EXISTS playbook_revisions_pid_idx ON playbook_revisions(playbook_id, state);

        CREATE TABLE IF NOT EXISTS playbook_approval_audit (
          id TEXT PRIMARY KEY,
          playbook_id TEXT NOT NULL,
          version TEXT NOT NULL,
          artifact_hash TEXT NOT NULL,
          action TEXT NOT NULL,
          from_state TEXT NOT NULL,
          to_state TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_role TEXT NOT NULL,
          rationale TEXT NOT NULL,
          evidence_refs_json TEXT,
          signature TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS playbook_audit_pid_idx ON playbook_approval_audit(playbook_id, created_at);

        CREATE TABLE IF NOT EXISTS mission_preflight_records (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          playbook_id TEXT NOT NULL,
          playbook_version TEXT NOT NULL,
          playbook_hash TEXT NOT NULL,
          gate_level INTEGER NOT NULL,
          assessment_json TEXT NOT NULL,
          missing_fields_json TEXT NOT NULL,
          stop_explanation TEXT,
          approved_plan_json TEXT NOT NULL,
          auth_decisions_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mission_preflight_session_idx ON mission_preflight_records(session_id, created_at);

        CREATE TABLE IF NOT EXISTS mission_proof_bundles (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          job_id TEXT,
          playbook_id TEXT NOT NULL,
          playbook_version TEXT NOT NULL,
          playbook_hash TEXT NOT NULL,
          tool_compliance_json TEXT NOT NULL,
          checks_json TEXT NOT NULL,
          verdict TEXT NOT NULL,
          unresolved_risks_json TEXT NOT NULL,
          telemetry_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mission_proof_session_idx ON mission_proof_bundles(session_id, created_at);
      `)
    }
  } catch (err) {
    console.warn('[playbooks] Failed to initialize playbook tables:', err)
  }
}

function mapRevisionRow(row: any): PlaybookRevision {
  return {
    id: row.id,
    playbookId: row.playbook_id,
    version: row.version,
    state: row.state as PlaybookLifecycleState,
    yamlContent: row.yaml_content,
    artifactHash: row.artifact_hash,
    parentVersion: row.parent_version ?? undefined,
    createdBy: row.created_by,
    evidenceJson: row.evidence_json ?? undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function signAuditReceipt(payload: {
  playbookId: string
  version: string
  artifactHash: string
  action: string
  toState: string
  actorId: string
  createdAt: number
}): string | undefined {
  const secret = process.env.MIRA_APPROVAL_SECRET
  if (!secret) return undefined
  const canonical = `${payload.playbookId}:${payload.version}:${payload.artifactHash}:${payload.action}:${payload.toState}:${payload.actorId}:${payload.createdAt}`
  return createHmac('sha256', secret).update(canonical).digest('hex')
}

export function seedPlaybookRevisionIfMissing(
  db: MiraDB,
  opts: {
    playbookId: string
    version: string
    state: PlaybookLifecycleState
    yamlContent: string
    artifactHash: string
    createdBy?: string
  },
): PlaybookRevision | null {
  ensurePlaybookTables(db)
  const sqlite = getSqlite(db)
  if (typeof sqlite?.prepare !== 'function') return null

  const existing = sqlite
    .prepare('SELECT * FROM playbook_revisions WHERE playbook_id = ? AND version = ?')
    .get(opts.playbookId, opts.version)
  if (existing) {
    const rev = mapRevisionRow(existing)
    // Fail-closed hash integrity check for active approved revisions
    if (rev.state === 'approved' && rev.artifactHash !== opts.artifactHash) {
      const now = Date.now()
      sqlite
        .prepare('UPDATE playbook_revisions SET state = ?, updated_at = ? WHERE id = ?')
        .run('suspended', now, rev.id)
      sqlite
        .prepare(
          `INSERT INTO playbook_approval_audit (id, playbook_id, version, artifact_hash, action, from_state, to_state, actor_id, actor_role, rationale, evidence_refs_json, signature, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `paudit-${randomUUID()}`,
          opts.playbookId,
          opts.version,
          opts.artifactHash,
          'suspend',
          'approved',
          'suspended',
          'system:integrity',
          'system',
          `Automatic suspension: disk YAML hash (${opts.artifactHash.slice(0, 12)}) does not match pinned ledger hash (${rev.artifactHash.slice(0, 12)}).`,
          null,
          null,
          now,
        )
      return { ...rev, state: 'suspended', updatedAt: now }
    }
    return rev
  }

  const now = Date.now()
  const id = `prev-${randomUUID()}`
  sqlite
    .prepare(
      `INSERT INTO playbook_revisions (id, playbook_id, version, state, yaml_content, artifact_hash, parent_version, created_by, evidence_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.playbookId,
      opts.version,
      opts.state,
      opts.yamlContent,
      opts.artifactHash,
      null,
      opts.createdBy ?? 'system:bundled',
      JSON.stringify({ source: 'canonical-yaml' }),
      now,
      now,
    )
  return {
    id,
    playbookId: opts.playbookId,
    version: opts.version,
    state: opts.state,
    yamlContent: opts.yamlContent,
    artifactHash: opts.artifactHash,
    createdBy: opts.createdBy ?? 'system:bundled',
    evidenceJson: JSON.stringify({ source: 'canonical-yaml' }),
    createdAt: now,
    updatedAt: now,
  }
}

export function proposePlaybookRevision(
  db: MiraDB,
  opts: {
    playbookId: string
    version: string
    yamlContent: string
    parentVersion?: string
    createdBy: string
    evidence?: Record<string, unknown>
    submitForReview?: boolean
  },
): PlaybookRevision {
  ensurePlaybookTables(db)
  const sqlite = getSqlite(db)
  const existing = sqlite
    .prepare('SELECT id, state FROM playbook_revisions WHERE playbook_id = ? AND version = ?')
    .get(opts.playbookId, opts.version) as { id: string; state: string } | undefined

  if (existing && existing.state === 'approved') {
    throw new Error(
      `Cannot overwrite immutable approved revision ${opts.playbookId}@${opts.version}; propose a new semantic version.`,
    )
  }

  const now = Date.now()
  const hash = computePlaybookHash(opts.yamlContent)
  const state: PlaybookLifecycleState = opts.submitForReview ? 'under_review' : 'draft'
  const id = existing?.id ?? `prev-${randomUUID()}`

  sqlite
    .prepare(
      `INSERT OR REPLACE INTO playbook_revisions
       (id, playbook_id, version, state, yaml_content, artifact_hash, parent_version, created_by, evidence_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.playbookId,
      opts.version,
      state,
      opts.yamlContent,
      hash,
      opts.parentVersion ?? null,
      opts.createdBy,
      opts.evidence ? JSON.stringify(opts.evidence) : null,
      now,
      now,
    )

  return {
    id,
    playbookId: opts.playbookId,
    version: opts.version,
    state,
    yamlContent: opts.yamlContent,
    artifactHash: hash,
    parentVersion: opts.parentVersion,
    createdBy: opts.createdBy,
    evidenceJson: opts.evidence ? JSON.stringify(opts.evidence) : undefined,
    createdAt: now,
    updatedAt: now,
  }
}

export function transitionPlaybookRevision(
  db: MiraDB,
  opts: {
    playbookId: string
    version: string
    action: PlaybookApprovalAction
    actorId: string
    actorRole: string
    rationale: string
    evidenceRefs?: string[]
  },
): { revision: PlaybookRevision; audit: PlaybookAuditEntry } {
  ensurePlaybookTables(db)
  const sqlite = getSqlite(db)
  const row = sqlite
    .prepare('SELECT * FROM playbook_revisions WHERE playbook_id = ? AND version = ?')
    .get(opts.playbookId, opts.version)
  if (!row) {
    throw new Error(`Playbook revision ${opts.playbookId}@${opts.version} not found`)
  }
  const rev = mapRevisionRow(row)

  if (!opts.rationale || !opts.rationale.trim()) {
    throw new Error('Governance decision requires a non-empty rationale')
  }

  // Self-approval ban on promotions/restores when non-system author
  if (
    (opts.action === 'approve' || opts.action === 'restore') &&
    rev.createdBy &&
    rev.createdBy === opts.actorId &&
    !rev.createdBy.startsWith('system:')
  ) {
    throw new Error(`Self-approval forbidden: author "${rev.createdBy}" cannot approve or restore their own revision`)
  }

  let nextState: PlaybookLifecycleState
  switch (opts.action) {
    case 'approve':
      if (rev.state !== 'draft' && rev.state !== 'under_review') {
        throw new Error(`Cannot approve revision in state "${rev.state}"`)
      }
      nextState = 'approved'
      break
    case 'request_changes':
      if (rev.state !== 'under_review' && rev.state !== 'draft') {
        throw new Error(`Cannot request changes for revision in state "${rev.state}"`)
      }
      nextState = 'draft'
      break
    case 'reject':
      if (rev.state !== 'draft' && rev.state !== 'under_review') {
        throw new Error(`Cannot reject revision in state "${rev.state}"`)
      }
      nextState = 'rejected'
      break
    case 'suspend':
      if (rev.state !== 'approved') {
        throw new Error(`Only approved playbooks can be suspended (current: "${rev.state}")`)
      }
      nextState = 'suspended'
      break
    case 'restore':
      if (rev.state !== 'deprecated' && rev.state !== 'suspended') {
        throw new Error(`Only deprecated or suspended versions can be restored (current: "${rev.state}")`)
      }
      nextState = 'approved'
      break
  }

  const now = Date.now()
  if (nextState === 'approved') {
    // Deprecate any currently approved other version cleanly without silent overwrite
    const activeApproved = sqlite
      .prepare('SELECT * FROM playbook_revisions WHERE playbook_id = ? AND state = ? AND version != ?')
      .all(opts.playbookId, 'approved', opts.version) as any[]
    for (const prev of activeApproved) {
      sqlite
        .prepare('UPDATE playbook_revisions SET state = ?, updated_at = ? WHERE id = ?')
        .run('deprecated', now, prev.id)
      sqlite
        .prepare(
          `INSERT INTO playbook_approval_audit (id, playbook_id, version, artifact_hash, action, from_state, to_state, actor_id, actor_role, rationale, evidence_refs_json, signature, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `paudit-${randomUUID()}`,
          opts.playbookId,
          prev.version,
          prev.artifact_hash,
          'approve',
          'approved',
          'deprecated',
          opts.actorId,
          opts.actorRole,
          `Superseded by ${opts.playbookId}@${opts.version}: ${opts.rationale}`,
          opts.evidenceRefs ? JSON.stringify(opts.evidenceRefs) : null,
          null,
          now,
        )
    }
  }

  sqlite
    .prepare('UPDATE playbook_revisions SET state = ?, updated_at = ? WHERE id = ?')
    .run(nextState, now, rev.id)

  const signature = signAuditReceipt({
    playbookId: opts.playbookId,
    version: opts.version,
    artifactHash: rev.artifactHash,
    action: opts.action,
    toState: nextState,
    actorId: opts.actorId,
    createdAt: now,
  })

  const audit: PlaybookAuditEntry = {
    id: `paudit-${randomUUID()}`,
    playbookId: opts.playbookId,
    version: opts.version,
    artifactHash: rev.artifactHash,
    action: opts.action,
    fromState: rev.state,
    toState: nextState,
    actorId: opts.actorId,
    actorRole: opts.actorRole,
    rationale: opts.rationale,
    evidenceRefsJson: opts.evidenceRefs ? JSON.stringify(opts.evidenceRefs) : undefined,
    signature,
    createdAt: now,
  }

  sqlite
    .prepare(
      `INSERT INTO playbook_approval_audit (id, playbook_id, version, artifact_hash, action, from_state, to_state, actor_id, actor_role, rationale, evidence_refs_json, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      audit.id,
      audit.playbookId,
      audit.version,
      audit.artifactHash,
      audit.action,
      audit.fromState,
      audit.toState,
      audit.actorId,
      audit.actorRole,
      audit.rationale,
      audit.evidenceRefsJson ?? null,
      audit.signature ?? null,
      audit.createdAt,
    )

  return {
    revision: { ...rev, state: nextState, updatedAt: now },
    audit,
  }
}

export function listPlaybookRevisions(db: MiraDB, playbookId?: string): PlaybookRevision[] {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    const rows = playbookId
      ? sqlite
          .prepare('SELECT * FROM playbook_revisions WHERE playbook_id = ? ORDER BY updated_at DESC')
          .all(playbookId)
      : sqlite.prepare('SELECT * FROM playbook_revisions ORDER BY updated_at DESC').all()
    return (rows as any[]).map(mapRevisionRow)
  } catch {
    return []
  }
}

export function listPlaybookAuditTrail(db: MiraDB, playbookId?: string): PlaybookAuditEntry[] {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    const rows = playbookId
      ? sqlite
          .prepare('SELECT * FROM playbook_approval_audit WHERE playbook_id = ? ORDER BY created_at DESC LIMIT 100')
          .all(playbookId)
      : sqlite.prepare('SELECT * FROM playbook_approval_audit ORDER BY created_at DESC LIMIT 100').all()
    return (rows as any[]).map((r) => ({
      id: r.id,
      playbookId: r.playbook_id,
      version: r.version,
      artifactHash: r.artifact_hash,
      action: r.action as PlaybookApprovalAction,
      fromState: r.from_state as PlaybookLifecycleState,
      toState: r.to_state as PlaybookLifecycleState,
      actorId: r.actor_id,
      actorRole: r.actor_role,
      rationale: r.rationale,
      evidenceRefsJson: r.evidence_refs_json ?? undefined,
      signature: r.signature ?? undefined,
      createdAt: Number(r.created_at),
    }))
  } catch {
    return []
  }
}

export function saveMissionPreflight(db: MiraDB, record: MissionPreflightRecord): void {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    if (typeof sqlite?.prepare === 'function') {
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO mission_preflight_records
          (id, session_id, playbook_id, playbook_version, playbook_hash, gate_level, assessment_json, missing_fields_json, stop_explanation, approved_plan_json, auth_decisions_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.sessionID,
          record.playbookId,
          record.playbookVersion,
          record.playbookHash,
          record.gateLevel,
          record.assessmentJson,
          record.missingFieldsJson,
          record.stopExplanation ?? null,
          record.approvedPlanJson,
          record.authDecisionsJson,
          record.createdAt,
        )
    }
  } catch (err) {
    console.warn('[playbooks] Failed to save mission preflight record:', err)
  }
}

export function getMissionPreflightRecord(db: MiraDB, sessionID: string): MissionPreflightRecord | null {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    if (typeof sqlite?.prepare === 'function') {
      const row = sqlite
        .prepare('SELECT * FROM mission_preflight_records WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(sessionID) as any
      if (!row) return null
      return {
        id: row.id,
        sessionID: row.session_id,
        playbookId: row.playbook_id,
        playbookVersion: row.playbook_version,
        playbookHash: row.playbook_hash,
        gateLevel: row.gate_level,
        assessmentJson: row.assessment_json,
        missingFieldsJson: row.missing_fields_json,
        stopExplanation: row.stop_explanation ?? undefined,
        approvedPlanJson: row.approved_plan_json,
        authDecisionsJson: row.auth_decisions_json,
        createdAt: Number(row.created_at),
      }
    }
  } catch {}
  return null
}

export function saveMissionProofBundle(db: MiraDB, bundle: MissionProofBundle): void {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    if (typeof sqlite?.prepare === 'function') {
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO mission_proof_bundles
          (id, session_id, job_id, playbook_id, playbook_version, playbook_hash, tool_compliance_json, checks_json, verdict, unresolved_risks_json, telemetry_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          bundle.id,
          bundle.sessionID,
          bundle.jobID ?? null,
          bundle.playbookId,
          bundle.playbookVersion,
          bundle.playbookHash,
          bundle.toolComplianceJson,
          bundle.checksJson,
          bundle.verdict,
          bundle.unresolvedRisksJson,
          bundle.telemetryJson,
          bundle.createdAt,
        )
    }
  } catch (err) {
    console.warn('[playbooks] Failed to save mission proof bundle:', err)
  }
}

export function getMissionProofBundle(db: MiraDB, sessionID: string): MissionProofBundle | null {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    if (typeof sqlite?.prepare === 'function') {
      const row = sqlite
        .prepare('SELECT * FROM mission_proof_bundles WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(sessionID) as any
      if (!row) return null
      return {
        id: row.id,
        sessionID: row.session_id,
        jobID: row.job_id ?? undefined,
        playbookId: row.playbook_id,
        playbookVersion: row.playbook_version,
        playbookHash: row.playbook_hash,
        toolComplianceJson: row.tool_compliance_json,
        checksJson: row.checks_json,
        verdict: row.verdict,
        unresolvedRisksJson: row.unresolved_risks_json,
        telemetryJson: row.telemetry_json,
        createdAt: Number(row.created_at),
      }
    }
  } catch {}
  return null
}

export function listPlaybookExecutionHistory(db: MiraDB, limit = 50): Array<{
  sessionID: string
  playbookId: string
  playbookVersion: string
  playbookHash: string
  gateLevel: number | null
  verdict: string | null
  mutatingCount: number | null
  createdAt: number
}> {
  ensurePlaybookTables(db)
  try {
    const sqlite = getSqlite(db)
    const rows = sqlite
      .prepare(
        `SELECT
           b.session_id AS session_id,
           b.playbook_id AS playbook_id,
           b.playbook_version AS playbook_version,
           b.playbook_hash AS playbook_hash,
           p.gate_level AS gate_level,
           b.verdict AS verdict,
           b.tool_compliance_json AS tool_compliance_json,
           b.created_at AS created_at
         FROM mission_proof_bundles b
         LEFT JOIN mission_preflight_records p ON p.session_id = b.session_id
         ORDER BY b.created_at DESC
         LIMIT ?`,
      )
      .all(limit) as any[]

    return rows.map((r) => {
      let mutatingCount: number | null = null
      try {
        const tc = JSON.parse(r.tool_compliance_json)
        if (typeof tc.mutatingCount === 'number') mutatingCount = tc.mutatingCount
      } catch {}
      return {
        sessionID: r.session_id,
        playbookId: r.playbook_id,
        playbookVersion: r.playbook_version,
        playbookHash: r.playbook_hash,
        gateLevel: typeof r.gate_level === 'number' ? r.gate_level : null,
        verdict: r.verdict ?? null,
        mutatingCount,
        createdAt: Number(r.created_at),
      }
    })
  } catch {
    return []
  }
}
