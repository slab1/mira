/**
 * Workspace Intelligence — persistent awareness of:
 *   - Roadmaps
 *   - Open Issues
 *   - Technical Debt
 *   - CI Status
 *   - Architectural Decisions
 *
 * Stores project/workspace-scoped context items in SQLite with provenance and freshness,
 * preserving backwards compatibility for unscoped global queries.
 */

import type { MiraDB } from '../storage/db.js'
import type { MemoryScope } from '../memory/scope.js'

export type WorkspaceItemKind = 'roadmap' | 'issue' | 'tech-debt' | 'ci-status' | 'decision'

export interface WorkspaceItem {
  id: string
  workspaceId?: string | null
  projectId?: string | null
  kind: WorkspaceItemKind
  title: string
  description: string
  status: 'open' | 'in-progress' | 'resolved' | 'wontfix'
  priority: 'low' | 'medium' | 'high'
  metadata: Record<string, string | number | boolean>
  provenance: string
  freshnessAt: number
  createdAt: number
  updatedAt: number
}

export interface WorkspaceItemInput {
  workspaceId?: string | null
  projectId?: string | null
  kind: WorkspaceItemKind
  title: string
  description?: string
  status?: WorkspaceItem['status']
  priority?: WorkspaceItem['priority']
  metadata?: Record<string, string | number | boolean>
  provenance?: string
  freshnessAt?: number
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
        workspace_id TEXT,
        project_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'medium',
        metadata TEXT NOT NULL DEFAULT '{}',
        provenance TEXT NOT NULL DEFAULT 'system',
        freshness_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_items_kind_idx ON workspace_items(kind);
      CREATE INDEX IF NOT EXISTS workspace_items_status_idx ON workspace_items(status);
    `)
    for (const [col, def] of [
      ['workspace_id', 'TEXT'],
      ['project_id', 'TEXT'],
      ['provenance', "TEXT NOT NULL DEFAULT 'system'"],
      ['freshness_at', 'INTEGER'],
    ] as const) {
      try {
        sqlite.exec(`ALTER TABLE workspace_items ADD COLUMN ${col} ${def};`)
      } catch {
        // Column already exists
      }
    }
    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS workspace_items_ws_idx ON workspace_items(workspace_id);
      CREATE INDEX IF NOT EXISTS workspace_items_proj_idx ON workspace_items(project_id);
    `)
  }

  /** Add or update a workspace item, deduplicating by (workspaceId, projectId, kind, title). */
  upsert(input: WorkspaceItemInput): WorkspaceItem {
    const now = Date.now()
    const sqlite = this.deps.db?.sqlite
    const workspaceId = input.workspaceId ?? null
    const projectId = input.projectId ?? null

    const existing = sqlite
      ?.prepare(
        `SELECT id, created_at FROM workspace_items
         WHERE kind = ? AND title = ? AND workspace_id IS ? AND project_id IS ?
         LIMIT 1`,
      )
      .get(input.kind, input.title, workspaceId, projectId) as
      | { id: string; created_at: number }
      | undefined

    const id =
      existing?.id ??
      `ws_${input.kind}_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const createdAt = existing?.created_at ?? now
    const item: WorkspaceItem = {
      id,
      workspaceId,
      projectId,
      kind: input.kind,
      title: input.title,
      description: input.description ?? '',
      status: input.status ?? 'open',
      priority: input.priority ?? 'medium',
      metadata: input.metadata ?? {},
      provenance: input.provenance ?? 'system',
      freshnessAt: input.freshnessAt ?? now,
      createdAt,
      updatedAt: now,
    }
    sqlite
      ?.prepare(
        `INSERT OR REPLACE INTO workspace_items
           (id, workspace_id, project_id, kind, title, description, status, priority, metadata, provenance, freshness_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.workspaceId ?? null,
        item.projectId ?? null,
        item.kind,
        item.title,
        item.description,
        item.status,
        item.priority,
        JSON.stringify(item.metadata),
        item.provenance,
        item.freshnessAt,
        item.createdAt,
        item.updatedAt,
      )
    return item
  }

  /** Query workspace items, optionally filtered by scope, kind, status, workspaceId, or projectId. */
  query(
    scopeOrFilter?:
      | MemoryScope
      | {
          kind?: WorkspaceItemKind
          status?: WorkspaceItem['status']
          workspaceId?: string
          projectId?: string
        },
    maybeFilter?: {
      kind?: WorkspaceItemKind
      status?: WorkspaceItem['status']
      workspaceId?: string
      projectId?: string
    },
  ): WorkspaceItem[] {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return []

    let filterObj: {
      kind?: WorkspaceItemKind
      status?: WorkspaceItem['status']
      workspaceId?: string
      projectId?: string
    } = {}

    if (scopeOrFilter && typeof scopeOrFilter === 'object' && 'ownerID' in scopeOrFilter) {
      if (scopeOrFilter.workspaceID) {
        filterObj.workspaceId = scopeOrFilter.workspaceID
      }
      if (scopeOrFilter.projectID) {
        filterObj.projectId = scopeOrFilter.projectID
      }
      if (maybeFilter) {
        filterObj = { ...filterObj, ...maybeFilter }
      }
    } else if (scopeOrFilter) {
      filterObj = scopeOrFilter
    }

    const conditions: string[] = []
    const params: string[] = []
    if (filterObj?.kind) {
      conditions.push('kind = ?')
      params.push(filterObj.kind)
    }
    if (filterObj?.status) {
      conditions.push('status = ?')
      params.push(filterObj.status)
    }
    if (filterObj?.workspaceId) {
      conditions.push('workspace_id = ?')
      params.push(filterObj.workspaceId)
    }
    if (filterObj?.projectId) {
      conditions.push('project_id = ?')
      params.push(filterObj.projectId)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = sqlite
      .prepare(`SELECT * FROM workspace_items ${where} ORDER BY updated_at DESC`)
      .all(...params) as Record<string, unknown>[]
    return rows.map((r) => this.rowToItem(r))
  }

  /** Get a single workspace item by id. */
  get(id: string): WorkspaceItem | null {
    const row = this.deps.db?.sqlite
      .prepare(`SELECT * FROM workspace_items WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined
    return row ? this.rowToItem(row) : null
  }

  /**
   * Update status of a workspace item. Optionally scoped by workspaceId/projectId.
   * Returns true when a matching row was updated, false when not found or out of scope.
   */
  setStatus(
    id: string,
    status: WorkspaceItem['status'],
    scope?: { workspaceId?: string; projectId?: string },
  ): boolean {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return false
    const now = Date.now()
    const conditions = ['id = ?']
    const params: Array<string | number> = [status, now, now, id]
    if (scope?.workspaceId) {
      conditions.push('workspace_id = ?')
      params.push(scope.workspaceId)
    }
    if (scope?.projectId) {
      conditions.push('project_id = ?')
      params.push(scope.projectId)
    }
    const res = sqlite
      .prepare(
        `UPDATE workspace_items SET status = ?, freshness_at = ?, updated_at = ? WHERE ${conditions.join(' AND ')}`,
      )
      .run(...params)
    return (res?.changes ?? 0) > 0
  }

  /** Summary counts by kind and status (optionally scoped by workspaceId/projectId). */
  summary(filter?: { workspaceId?: string; projectId?: string }): Record<string, number> {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return {}
    const conditions: string[] = []
    const params: string[] = []
    if (filter?.workspaceId) {
      conditions.push('workspace_id = ?')
      params.push(filter.workspaceId)
    }
    if (filter?.projectId) {
      conditions.push('project_id = ?')
      params.push(filter.projectId)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = sqlite
      .prepare(`SELECT kind, status, COUNT(*) c FROM workspace_items ${where} GROUP BY kind, status`)
      .all(...params) as { kind: string; status: string; c: number }[]
    const out: Record<string, number> = {}
    for (const r of rows) {
      out[`${r.kind}:${r.status}`] = r.c
    }
    return out
  }

  private rowToItem(r: Record<string, unknown>): WorkspaceItem {
    let metadata: Record<string, string | number | boolean> = {}
    if (typeof r.metadata === 'string' && r.metadata.length > 0) {
      try {
        const parsed = JSON.parse(r.metadata)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, string | number | boolean>
        }
      } catch {
        // Corrupt metadata row must not break workspace queries
        metadata = {}
      }
    }
    return {
      id: r.id as string,
      workspaceId: (r.workspace_id as string | null) ?? null,
      projectId: (r.project_id as string | null) ?? null,
      kind: r.kind as WorkspaceItemKind,
      title: r.title as string,
      description: (r.description as string) ?? '',
      status: r.status as WorkspaceItem['status'],
      priority: r.priority as WorkspaceItem['priority'],
      metadata,
      provenance: (r.provenance as string) ?? 'system',
      freshnessAt: (r.freshness_at as number | null) ?? (r.updated_at as number),
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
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
