/**
 * Workspace Intelligence — persistent awareness of:
 *   - Roadmaps
 *   - Open Issues
 *   - Technical Debt
 *   - CI Status
 *   - Architectural Decisions
 *
 * Stores scoped workspace context items in SQLite and provides query API for
 * agents to maintain persistent awareness without repeated discovery.
 */

import type { MiraDB } from '../storage/db.js'
import { SYSTEM_MEMORY_SCOPE, type MemoryScope } from '../memory/scope.js'

export type WorkspaceItemKind = 'roadmap' | 'issue' | 'tech-debt' | 'ci-status' | 'decision'

export interface WorkspaceItem {
  id: string
  kind: WorkspaceItemKind
  title: string
  description: string
  status: 'open' | 'in-progress' | 'resolved' | 'wontfix'
  priority: 'low' | 'medium' | 'high'
  metadata: Record<string, string | number | boolean>
  createdAt: number
  updatedAt: number
}

export interface WorkspaceItemInput {
  kind: WorkspaceItemKind
  title: string
  description?: string
  status?: WorkspaceItem['status']
  priority?: WorkspaceItem['priority']
  metadata?: Record<string, string | number | boolean>
}

interface PersistedScope {
  level: 'workspace' | 'system'
  ownerID: string
  orgID: string | null
  workspaceID: string | null
}

function isExactSystemScope(scope: MemoryScope): boolean {
  return (
    scope.ownerID === SYSTEM_MEMORY_SCOPE.ownerID &&
    scope.orgID === SYSTEM_MEMORY_SCOPE.orgID &&
    scope.projectID === SYSTEM_MEMORY_SCOPE.projectID &&
    scope.workspaceID === SYSTEM_MEMORY_SCOPE.workspaceID &&
    scope.sessionID === SYSTEM_MEMORY_SCOPE.sessionID
  )
}

/** Validate at each API boundary; only an explicit workspace or exact system principal is usable. */
function persistedScope(scope: MemoryScope): PersistedScope {
  if (!scope || typeof scope !== 'object')
    throw new Error('Workspace intelligence requires an explicit memory scope')
  if (isExactSystemScope(scope)) {
    return {
      level: 'system',
      ownerID: SYSTEM_MEMORY_SCOPE.ownerID,
      orgID: null,
      workspaceID: null,
    }
  }
  if (scope.ownerID === SYSTEM_MEMORY_SCOPE.ownerID) {
    throw new Error('System workspace items require the exact SYSTEM_MEMORY_SCOPE')
  }
  if (typeof scope.ownerID !== 'string' || !scope.ownerID.trim()) {
    throw new Error('Workspace memory scope requires an ownerID')
  }
  if (typeof scope.orgID !== 'string' && scope.orgID !== null) {
    throw new Error('Workspace memory scope requires an explicit nullable orgID')
  }
  if (typeof scope.workspaceID !== 'string' || !scope.workspaceID.trim()) {
    throw new Error('Workspace memory scope requires a workspaceID')
  }
  return {
    level: 'workspace',
    ownerID: scope.ownerID,
    orgID: scope.orgID,
    workspaceID: scope.workspaceID,
  }
}

function scopePredicate(scope: PersistedScope): { sql: string; params: Array<string | null> } {
  return {
    sql: 'scope_level = ? AND owner_id = ? AND org_id IS ? AND workspace_id IS ?',
    params: [scope.level, scope.ownerID, scope.orgID, scope.workspaceID],
  }
}

export class WorkspaceIntelligence {
  constructor(private deps: { db?: MiraDB }) {
    this.initSchema()
  }

  private initSchema(): void {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS workspace_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'medium',
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        owner_id TEXT,
        org_id TEXT,
        workspace_id TEXT,
        scope_level TEXT NOT NULL DEFAULT 'quarantined'
      );
    `)

    // The table predates scope columns in some installations. ALTER TABLE keeps
    // every existing row at the safe default rather than inferring ownership.
    const columns = sqlite.prepare('PRAGMA table_info(workspace_items)').all() as {
      name: string
    }[]
    const existingColumns = new Set(columns.map((column) => column.name))
    if (!existingColumns.has('owner_id'))
      sqlite.exec('ALTER TABLE workspace_items ADD COLUMN owner_id TEXT')
    if (!existingColumns.has('org_id'))
      sqlite.exec('ALTER TABLE workspace_items ADD COLUMN org_id TEXT')
    if (!existingColumns.has('workspace_id'))
      sqlite.exec('ALTER TABLE workspace_items ADD COLUMN workspace_id TEXT')
    if (!existingColumns.has('scope_level')) {
      sqlite.exec(
        "ALTER TABLE workspace_items ADD COLUMN scope_level TEXT NOT NULL DEFAULT 'quarantined'",
      )
    }

    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS workspace_items_kind_idx ON workspace_items(kind);
      CREATE INDEX IF NOT EXISTS workspace_items_status_idx ON workspace_items(status);
      CREATE INDEX IF NOT EXISTS workspace_items_scope_dedupe_idx
        ON workspace_items(scope_level, owner_id, org_id, workspace_id, kind, title);
    `)
  }

  /** Add or update an item, deduplicating only within the exact scope and (kind, title). */
  upsert(scope: MemoryScope, input: WorkspaceItemInput): WorkspaceItem {
    const identity = persistedScope(scope)
    const now = Date.now()
    const sqlite = this.deps.db?.sqlite
    const predicate = scopePredicate(identity)
    const existing = sqlite
      ?.prepare(
        `SELECT id, created_at FROM workspace_items
         WHERE ${predicate.sql} AND kind = ? AND title = ? LIMIT 1`,
      )
      .get(...predicate.params, input.kind, input.title) as
      { id: string; created_at: number } | undefined
    const id =
      existing?.id ??
      `ws_${input.kind}_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const createdAt = existing?.created_at ?? now
    const item: WorkspaceItem = {
      id,
      kind: input.kind,
      title: input.title,
      description: input.description ?? '',
      status: input.status ?? 'open',
      priority: input.priority ?? 'medium',
      metadata: input.metadata ?? {},
      createdAt,
      updatedAt: now,
    }
    sqlite
      ?.prepare(
        `INSERT INTO workspace_items
           (id, kind, title, description, status, priority, metadata, created_at, updated_at,
            owner_id, org_id, workspace_id, scope_level)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           description = excluded.description,
           status = excluded.status,
           priority = excluded.priority,
           metadata = excluded.metadata,
           updated_at = excluded.updated_at,
           owner_id = excluded.owner_id,
           org_id = excluded.org_id,
           workspace_id = excluded.workspace_id,
           scope_level = excluded.scope_level`,
      )
      .run(
        item.id,
        item.kind,
        item.title,
        item.description,
        item.status,
        item.priority,
        JSON.stringify(item.metadata),
        item.createdAt,
        item.updatedAt,
        identity.ownerID,
        identity.orgID,
        identity.workspaceID,
        identity.level,
      )
    return item
  }

  /** Query items visible in the supplied scope, optionally filtered by kind and status. */
  query(
    scope: MemoryScope,
    filter?: { kind?: WorkspaceItemKind; status?: WorkspaceItem['status'] },
  ): WorkspaceItem[] {
    const identity = persistedScope(scope)
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return []
    const predicate = scopePredicate(identity)
    const conditions = [predicate.sql]
    const params: Array<string | null> = [...predicate.params]
    if (filter?.kind) {
      conditions.push('kind = ?')
      params.push(filter.kind)
    }
    if (filter?.status) {
      conditions.push('status = ?')
      params.push(filter.status)
    }
    const rows = sqlite
      .prepare(
        `SELECT * FROM workspace_items WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC`,
      )
      .all(...params) as Record<string, unknown>[]
    return rows.map((row) => this.rowToItem(row))
  }

  /** Get an item by id only when it belongs to the supplied scope. */
  get(scope: MemoryScope, id: string): WorkspaceItem | null {
    const identity = persistedScope(scope)
    const predicate = scopePredicate(identity)
    const row = this.deps.db?.sqlite
      .prepare(`SELECT * FROM workspace_items WHERE id = ? AND ${predicate.sql}`)
      .get(id, ...predicate.params) as Record<string, unknown> | undefined
    return row ? this.rowToItem(row) : null
  }

  /** Update status with one scope-guarded SQL UPDATE; foreign IDs are a no-op. */
  setStatus(scope: MemoryScope, id: string, status: WorkspaceItem['status']): void {
    const identity = persistedScope(scope)
    const predicate = scopePredicate(identity)
    this.deps.db?.sqlite
      .prepare(
        `UPDATE workspace_items SET status = ?, updated_at = ? WHERE id = ? AND ${predicate.sql}`,
      )
      .run(status, Date.now(), id, ...predicate.params)
  }

  /** Summary counts for the supplied scope only. */
  summary(scope: MemoryScope): Record<string, number> {
    const identity = persistedScope(scope)
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return {}
    const predicate = scopePredicate(identity)
    const rows = sqlite
      .prepare(
        `SELECT kind, status, COUNT(*) c FROM workspace_items
         WHERE ${predicate.sql} GROUP BY kind, status`,
      )
      .all(...predicate.params) as { kind: string; status: string; c: number }[]
    const out: Record<string, number> = {}
    for (const row of rows) out[`${row.kind}:${row.status}`] = row.c
    return out
  }

  private rowToItem(row: Record<string, unknown>): WorkspaceItem {
    return {
      id: row.id as string,
      kind: row.kind as WorkspaceItemKind,
      title: row.title as string,
      description: (row.description as string) ?? '',
      status: row.status as WorkspaceItem['status'],
      priority: row.priority as WorkspaceItem['priority'],
      metadata: JSON.parse(row.metadata as string) as Record<string, string | number | boolean>,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    }
  }
}

export function createWorkspaceIntelligence(deps: { db?: MiraDB }): WorkspaceIntelligence {
  return new WorkspaceIntelligence(deps)
}

/** Singleton for cross-module wiring (findings, governance) — one instance per process */
let _shared: WorkspaceIntelligence | undefined
export function setSharedWorkspace(ws: WorkspaceIntelligence): void {
  _shared = ws
}
export function sharedWorkspace(): WorkspaceIntelligence | undefined {
  return _shared
}
