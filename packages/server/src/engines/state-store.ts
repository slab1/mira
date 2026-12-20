/**
 * SQLite persistence store for EngineRegistry version and artifact history.
 * Ensures verified upgrades and rollback state survive server restarts.
 */

import type { MiraDB } from '../storage/db.js'
import type { CandidateArtifact } from './artifact-upgrade.js'

export interface PersistedEngineState {
  id: string
  version: string
  priorVersion: string | null
  activeArtifact: CandidateArtifact | null
  history: Array<{ version: string; artifact: CandidateArtifact | null }>
  updatedAt: number
}

export interface EngineStateStore {
  load(): Map<string, PersistedEngineState>
  save(state: PersistedEngineState): void
}

function safeParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function createSqliteEngineStateStore(db: MiraDB): EngineStateStore {
  const sqlite = db.sqlite
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS engine_registry_state (
      engine_id TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      prior_version TEXT,
      active_artifact_json TEXT,
      history_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    )
  `)

  const selectAll = sqlite.prepare(
    `SELECT engine_id, version, prior_version, active_artifact_json, history_json, updated_at
     FROM engine_registry_state`,
  )
  const upsert = sqlite.prepare(`
    INSERT INTO engine_registry_state (
      engine_id, version, prior_version, active_artifact_json, history_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(engine_id) DO UPDATE SET
      version = excluded.version,
      prior_version = excluded.prior_version,
      active_artifact_json = excluded.active_artifact_json,
      history_json = excluded.history_json,
      updated_at = excluded.updated_at
  `)

  return {
    load(): Map<string, PersistedEngineState> {
      const out = new Map<string, PersistedEngineState>()
      const rows = selectAll.all() as Array<{
        engine_id: string
        version: string
        prior_version: string | null
        active_artifact_json: string | null
        history_json: string | null
        updated_at: number
      }>
      for (const row of rows) {
        out.set(row.engine_id, {
          id: row.engine_id,
          version: row.version,
          priorVersion: row.prior_version ?? null,
          activeArtifact: safeParse<CandidateArtifact | null>(row.active_artifact_json, null),
          history: safeParse<Array<{ version: string; artifact: CandidateArtifact | null }>>(
            row.history_json,
            [],
          ),
          updatedAt: row.updated_at,
        })
      }
      return out
    },

    save(state: PersistedEngineState): void {
      upsert.run(
        state.id,
        state.version,
        state.priorVersion,
        state.activeArtifact ? JSON.stringify(state.activeArtifact) : null,
        JSON.stringify(state.history ?? []),
        state.updatedAt,
      )
    },
  }
}
