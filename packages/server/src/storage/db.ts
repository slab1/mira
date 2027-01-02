/**
 * Storage — SQLite + Drizzle (Bun native)
 *
 * - WAL mode for concurrent read/write (server + TUI can read while loop writes)
 * - drizzle-orm/bun-sqlite driver (no better-sqlite3 native build needed)
 * - Schema in ./schema.ts, migrations via drizzle-kit or auto-create in dev
 *
 * Env: MIRA_DB=./data/mira.db (default)
 */

import { drizzle } from 'drizzle-orm/bun-sqlite'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import * as schema from './schema.js'
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import { error } from '../util/logger.js'

/** Drizzle instance (schema-aware → typed db.query.*) + raw client + schema refs */
export type MiraDB = BunSQLiteDatabase<typeof schema> & {
  sqlite: Database
  schema: typeof schema
}

export function createDatabase(path = './data/mira.db') {
  // Validate DB path — prevent writing to sensitive locations like /etc/mira.db
  const normalized = path.replace(/\/$/, '')
  if (
    normalized.startsWith('/etc/') ||
    normalized.startsWith('/proc/') ||
    normalized.startsWith('/sys/') ||
    normalized.includes('..')
  ) {
    throw new Error(`MIRA_DB path blocked: ${path}`)
  }
  // Ensure parent dir exists
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {}

  const sqlite = new Database(path)

  // WAL mode + sane pragmas (Mira pattern — pragmatism over Postgres for local)
  sqlite.exec('PRAGMA journal_mode = WAL;')
  sqlite.exec('PRAGMA synchronous = NORMAL;')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec('PRAGMA busy_timeout = 5000;')

  // Augment the drizzle instance with the raw client + schema (consumers use
  // both: query builder for ORM reads, raw sqlite for ad-hoc SQL like backups).
  const db = drizzle({ client: sqlite, schema })
  const mira: MiraDB = Object.assign(db, { sqlite, schema })
  return mira
}

/**
 * Auto-migrate: create tables if not exist (dev convenience).
 * For production, use `drizzle-kit generate` + `drizzle-kit migrate`.
 */
export async function migrate(db: MiraDB) {
  const sqlite: Database = db.sqlite
  if (!sqlite) return

  // Idempotent DDL — safe to run on every startup
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Session',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4',
      provider TEXT NOT NULL DEFAULT 'anthropic',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      parent_id TEXT,
      cwd TEXT,
      project_id TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_session_idx ON messages(session_id);
    CREATE INDEX IF NOT EXISTS messages_created_idx ON messages(created_at);

    CREATE TABLE IF NOT EXISTS parts (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      text TEXT,
      tool TEXT,
      tool_call_id TEXT,
      args TEXT,
      result TEXT,
      is_error INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS parts_message_idx ON parts(message_id);
    CREATE INDEX IF NOT EXISTS parts_session_idx ON parts(session_id);

    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority TEXT NOT NULL DEFAULT 'medium',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS todos_session_idx ON todos(session_id);

    CREATE TABLE IF NOT EXISTS file_snapshots (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT,
      path TEXT NOT NULL,
      content TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS file_snapshots_session_idx ON file_snapshots(session_id);
    CREATE INDEX IF NOT EXISTS file_snapshots_created_idx ON file_snapshots(created_at);

    CREATE TABLE IF NOT EXISTS session_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT,
      label TEXT NOT NULL,
      note TEXT,
      kind TEXT NOT NULL DEFAULT 'manual',
      message_count INTEGER NOT NULL DEFAULT 0,
      todos_json TEXT NOT NULL DEFAULT '[]',
      files_json TEXT NOT NULL DEFAULT '[]',
      git_head TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_checkpoints_session_idx ON session_checkpoints(session_id, created_at);

    CREATE TABLE IF NOT EXISTS checkpoint_blobs (
      sha256 TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS message_queue (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_queue_session_idx ON message_queue(session_id);

    CREATE TABLE IF NOT EXISTS run_inbox (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      run_id TEXT,
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      reason TEXT,
      sender TEXT NOT NULL DEFAULT 'user',
      priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS run_inbox_session_status_idx ON run_inbox(session_id, status, created_at);
    CREATE INDEX IF NOT EXISTS run_inbox_run_status_idx ON run_inbox(run_id, status);

    CREATE TABLE IF NOT EXISTS follow_up_queue (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_run_id TEXT,
      parent_job_id TEXT,
      workspace_id TEXT,
      title TEXT,
      prompt TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      lease_owner TEXT,
      lease_expires_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      run_after INTEGER NOT NULL,
      result TEXT,
      last_error TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS follow_up_queue_ready_idx ON follow_up_queue(status, priority, run_after, created_at);
    CREATE INDEX IF NOT EXISTS follow_up_queue_session_idx ON follow_up_queue(session_id, status);
    CREATE INDEX IF NOT EXISTS follow_up_queue_lease_idx ON follow_up_queue(lease_expires_at);

    CREATE TABLE IF NOT EXISTS chat_streams (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'running',
      last_sequence INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER,
      idempotency_key TEXT,
      request_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS chat_streams_session_idx ON chat_streams(session_id, status);
    CREATE INDEX IF NOT EXISTS chat_streams_updated_idx ON chat_streams(updated_at);

    CREATE TABLE IF NOT EXISTS chat_stream_events (
      stream_id TEXT NOT NULL REFERENCES chat_streams(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      event TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (stream_id, sequence)
    );
    CREATE INDEX IF NOT EXISTS chat_stream_events_created_idx ON chat_stream_events(created_at);

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      child_session_id TEXT,
      agent TEXT,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      result TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_parent_session_idx ON jobs(parent_session_id);
    CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);

    CREATE TABLE IF NOT EXISTS findings (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      source TEXT NOT NULL DEFAULT 'agent',
      severity TEXT NOT NULL DEFAULT 'info',
      title TEXT NOT NULL,
      evidence TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS findings_status_idx ON findings(status);
    CREATE INDEX IF NOT EXISTS findings_session_idx ON findings(session_id);

    CREATE TABLE IF NOT EXISTS knowledge_entries (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      kind TEXT,
      owner_id TEXT,
      org_id TEXT,
      project_id TEXT,
      workspace_id TEXT,
      scope_level TEXT NOT NULL DEFAULT 'quarantined',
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
      entities TEXT
    );
    CREATE INDEX IF NOT EXISTS knowledge_entries_session_idx ON knowledge_entries(session_id);
    CREATE INDEX IF NOT EXISTS knowledge_entries_kind_idx ON knowledge_entries(kind);

    CREATE TABLE IF NOT EXISTS api_keys (
      key TEXT PRIMARY KEY,
      key_hash TEXT,
      key_prefix TEXT,
      owner TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'default'
    );
    CREATE INDEX IF NOT EXISTS api_keys_owner_idx ON api_keys(owner);

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL DEFAULT 'user',
      profile TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS users_owner_idx ON users(owner);

    CREATE TABLE IF NOT EXISTS orgs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS org_members (
      org_id TEXT NOT NULL,
      owner TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'member',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, owner)
    );
    CREATE INDEX IF NOT EXISTS org_members_org_idx ON org_members(org_id);

    CREATE TABLE IF NOT EXISTS audit_entries (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      tool TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT,
      args TEXT,
      result TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_entries_session_idx ON audit_entries(session_id);
    CREATE INDEX IF NOT EXISTS audit_entries_tool_idx ON audit_entries(tool);
    CREATE INDEX IF NOT EXISTS audit_entries_decision_idx ON audit_entries(decision);
    CREATE INDEX IF NOT EXISTS audit_entries_created_idx ON audit_entries(created_at);
  `)
  // Idempotent column adds (SQLite lacks IF NOT EXISTS for columns)
  // Log real errors but ignore duplicate column
  const addColumn = (table: string, col: string, type: string) => {
    try {
      sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type};`)
    } catch (e) {
      const msg = String(e)
      if (!msg.includes('duplicate column name'))
        console.warn(`[storage] addColumn ${table}.${col} failed:`, msg)
    }
  }
  addColumn('sessions', 'tokens_in', 'INTEGER')
  addColumn('sessions', 'tokens_out', 'INTEGER')
  addColumn('sessions', 'cost_usd', 'REAL')
  addColumn('sessions', 'owner_id', 'TEXT')
  addColumn('sessions', 'org_id', 'TEXT')
  addColumn('sessions', 'agent', 'TEXT')
  addColumn('sessions', 'cwd', 'TEXT')
  addColumn('sessions', 'project_id', 'TEXT')
  addColumn('sessions', 'workspace_id', 'TEXT')
  addColumn('sessions', 'selected_working_directory', 'TEXT')
  addColumn('sessions', 'branch_kind', 'TEXT')
  addColumn('sessions', 'forked_from_message_id', 'TEXT')
  addColumn('sessions', 'hypothesis_label', 'TEXT')
  addColumn('sessions', 'merged_into_session_id', 'TEXT')
  addColumn('sessions', 'merged_at', 'INTEGER')
  addColumn('sessions', 'merge_summary', 'TEXT')
  addColumn('jobs', 'workspace_id', 'TEXT')
  addColumn('chat_streams', 'idempotency_key', 'TEXT')
  addColumn('chat_streams', 'request_hash', 'TEXT')
  addColumn('file_snapshots', 'pinned', 'INTEGER NOT NULL DEFAULT 0')
  addColumn('file_snapshots', 'last_accessed_at', 'INTEGER')
  try {
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS file_snapshots_lru_idx ON file_snapshots(pinned, last_accessed_at, created_at);`,
    )
  } catch {}
  try {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS sessions_project_id_idx ON sessions(project_id);`)
  } catch (e) {
    console.warn(`[storage] createIndex sessions_project_id_idx failed:`, String(e))
  }
  try {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS sessions_workspace_id_idx ON sessions(workspace_id);`)
  } catch (e) {
    console.warn(`[storage] createIndex sessions_workspace_id_idx failed:`, String(e))
  }
  try {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS sessions_org_idx ON sessions(org_id);`)
  } catch (e) {
    console.warn(`[storage] createIndex sessions_org_idx failed:`, String(e))
  }
  try {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS jobs_workspace_idx ON jobs(workspace_id);`)
  } catch {}
  try {
    sqlite.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS chat_streams_session_idem_idx ON chat_streams(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL;`,
    )
  } catch {}
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS review_coverage_manifests (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        manifest_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_coverage_session_updated_idx
        ON review_coverage_manifests(session_id, updated_at);

      CREATE TABLE IF NOT EXISTS research_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        branch_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        owner_id TEXT,
        org_id TEXT,
        mode TEXT NOT NULL DEFAULT 'deep-investigation',
        query TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'planning',
        plan_json TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        report_markdown TEXT,
        citations_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        provider TEXT,
        model TEXT,
        tokens_in INTEGER DEFAULT 0,
        tokens_out INTEGER DEFAULT 0,
        duration_ms INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS research_runs_session_idx ON research_runs(session_id);
      CREATE INDEX IF NOT EXISTS research_runs_branch_idx ON research_runs(branch_session_id);
      CREATE INDEX IF NOT EXISTS research_runs_status_idx ON research_runs(status);
      CREATE INDEX IF NOT EXISTS research_runs_updated_idx ON research_runs(updated_at);

      CREATE TABLE IF NOT EXISTS coordination_sequences (
        resource_key TEXT PRIMARY KEY,
        next_token INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS coordination_leases (
        resource_kind TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        holder_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        task_id TEXT,
        expires_at INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL,
        payload TEXT,
        PRIMARY KEY (resource_kind, resource_key)
      );
      CREATE INDEX IF NOT EXISTS coordination_leases_expires_idx
        ON coordination_leases(expires_at);
      CREATE INDEX IF NOT EXISTS coordination_leases_holder_idx
        ON coordination_leases(holder_id);

      CREATE TABLE IF NOT EXISTS coordination_writes (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        holder_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        git_remote TEXT,
        default_branch TEXT NOT NULL DEFAULT 'main',
        owner_id TEXT,
        org_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'user',
        metadata TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS workspace_projects_canonical_idx ON workspace_projects(canonical_path);
      CREATE INDEX IF NOT EXISTS workspace_projects_owner_idx ON workspace_projects(owner_id);
      CREATE INDEX IF NOT EXISTS workspace_projects_org_idx ON workspace_projects(org_id);
      CREATE INDEX IF NOT EXISTS workspace_projects_status_idx ON workspace_projects(status);

      CREATE TABLE IF NOT EXISTS agent_workspaces (
        workspace_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_name TEXT NOT NULL,
        parent_workspace_id TEXT,
        session_id TEXT,
        parent_session_id TEXT,
        agent_id TEXT,
        mission_id TEXT,
        owner_id TEXT,
        org_id TEXT,
        repository_path TEXT NOT NULL,
        working_directory TEXT NOT NULL,
        branch TEXT NOT NULL,
        commit_hash TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        evaluated_source_hash TEXT,
        isolation_mode TEXT NOT NULL,
        role_policy TEXT NOT NULL,
        autonomy_level TEXT DEFAULT 'L2',
        trust_class TEXT DEFAULT 'trusted-local',
        is_mira_core_dev INTEGER NOT NULL DEFAULT 0,
        l5_lease_id TEXT,
        execution_profile TEXT NOT NULL DEFAULT 'trusted-local',
        sandbox_verified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'requested',
        cleanup_status TEXT NOT NULL DEFAULT 'none',
        cleanup_attempts INTEGER NOT NULL DEFAULT 0,
        cleanup_error TEXT,
        expires_at INTEGER,
        failure_reason TEXT,
        metadata TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS agent_workspaces_project_idx ON agent_workspaces(project_id);
      CREATE INDEX IF NOT EXISTS agent_workspaces_session_idx ON agent_workspaces(session_id);
      CREATE INDEX IF NOT EXISTS agent_workspaces_mission_idx ON agent_workspaces(mission_id);
      CREATE INDEX IF NOT EXISTS agent_workspaces_status_idx ON agent_workspaces(status);
      CREATE INDEX IF NOT EXISTS agent_workspaces_owner_idx ON agent_workspaces(owner_id);
      CREATE INDEX IF NOT EXISTS agent_workspaces_expires_idx ON agent_workspaces(expires_at);
    `)
    addColumn('agent_workspaces', 'autonomy_level', "TEXT DEFAULT 'L2'")
    addColumn('agent_workspaces', 'trust_class', "TEXT DEFAULT 'trusted-local'")
    addColumn('agent_workspaces', 'is_mira_core_dev', 'INTEGER NOT NULL DEFAULT 0')
    addColumn('agent_workspaces', 'l5_lease_id', 'TEXT')
    sqlite.exec(`

      CREATE TABLE IF NOT EXISTS workspace_provenance (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        actor_id TEXT,
        commit_hash TEXT,
        source_hash TEXT,
        patch_hash TEXT,
        evidence TEXT,
        note TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_provenance_ws_idx ON workspace_provenance(workspace_id);
      CREATE INDEX IF NOT EXISTS workspace_provenance_proj_idx ON workspace_provenance(project_id);

      CREATE TABLE IF NOT EXISTS variant_candidates (
        proposal_id TEXT PRIMARY KEY,
        workspace_id TEXT,
        root_dir TEXT NOT NULL,
        dir TEXT NOT NULL,
        origin TEXT NOT NULL,
        source_hash TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS variant_candidates_status_idx ON variant_candidates(status);
      CREATE INDEX IF NOT EXISTS variant_candidates_expires_idx ON variant_candidates(expires_at);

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
    addColumn('workspace_items', 'workspace_id', 'TEXT')
    addColumn('workspace_items', 'project_id', 'TEXT')
    addColumn('workspace_items', 'provenance', "TEXT NOT NULL DEFAULT 'system'")
    addColumn('workspace_items', 'freshness_at', 'INTEGER')
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS workspace_items_ws_idx ON workspace_items(workspace_id);`,
    )
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS workspace_items_proj_idx ON workspace_items(project_id);`,
    )
  } catch (e) {
    console.warn(
      '[storage] review/research/coordination/workspace table migration failed:',
      String(e),
    )
  }
  // P3-1 / Option 1 safe: api_keys hash/prefix for DB-dump protection (hash-only storage)
  // `key` holds hash for new rows; `key_hash` authoritative; legacy rows backfilled on load
  // Credential lifecycle + per-credential role. These columns are security-critical:
  // without them, the boot-time credential loader cannot read role/expiry/revocation,
  // and every previously-issued credential stops working. Fail-fast if they cannot be added.
  function addApiKeyColumn(col: string, type: string): void {
    try {
      sqlite.exec(`ALTER TABLE api_keys ADD COLUMN ${col} ${type};`)
    } catch (e) {
      const msg = String(e)
      if (!msg.includes('duplicate column name')) {
        error(
          `[storage] CRITICAL: cannot add api_keys.${col} — credential lifecycle broken. ${msg}`,
        )
        throw e
      }
    }
  }
  addApiKeyColumn('key_hash', 'TEXT')
  addApiKeyColumn('key_prefix', 'TEXT')
  addApiKeyColumn('role', 'TEXT')
  addApiKeyColumn('expires_at', 'INTEGER')
  addApiKeyColumn('revoked_at', 'INTEGER')
  addApiKeyColumn('last_used_at', 'INTEGER')
  // NOT NULL DEFAULT is safe on SQLite for pre-existing rows.
  addColumn('api_keys', 'created_by', "TEXT NOT NULL DEFAULT 'default'")
  // P3.5: audit attribution columns — stamped when a session is deleted so the
  // evidence keeps its owner/org after the session row is gone.
  addColumn('audit_entries', 'owner_id', 'TEXT')
  addColumn('audit_entries', 'org_id', 'TEXT')
  addColumn('audit_entries', 'error', 'TEXT')
  try {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS audit_entries_org_idx ON audit_entries(org_id);`)
  } catch {}
  // H2-1 Memory v2: temporal decay + entity graph columns
  // Legacy memory rows have no trustworthy ownership provenance; the default
  // scope_level quarantines them instead of treating them as shared memory.
  addColumn('knowledge_entries', 'owner_id', 'TEXT')
  addColumn('knowledge_entries', 'org_id', 'TEXT')
  addColumn('knowledge_entries', 'project_id', 'TEXT')
  addColumn('knowledge_entries', 'workspace_id', 'TEXT')
  addColumn('knowledge_entries', 'scope_level', "TEXT NOT NULL DEFAULT 'quarantined'")
  addColumn('knowledge_entries', 'tier', 'TEXT')
  addColumn('knowledge_entries', 'source', 'TEXT')
  addColumn('knowledge_entries', 'title', 'TEXT')
  addColumn('knowledge_entries', 'tags', 'TEXT')
  addColumn('knowledge_entries', 'graph_links', 'TEXT')
  addColumn('knowledge_entries', 'embedding', 'TEXT')
  addColumn('knowledge_entries', 'metadata', 'TEXT')
  addColumn('knowledge_entries', 'updated_at', 'INTEGER')
  addColumn('knowledge_entries', 'last_accessed_at', 'INTEGER')
  addColumn('knowledge_entries', 'access_count', 'INTEGER')
  addColumn('knowledge_entries', 'entities', 'TEXT')
  // Trust & Provenance (docs/PROVENANCE_DESIGN.md §2.2): 8 columns + backfill.
  // addColumn ignores `duplicate column name`, so DBs where the parallel lane
  // already added nullable provenance/confidence keep theirs — the UPDATEs below
  // then make legacy NULLs durable-safe (unknown → the lowest honest rung).
  addColumn('knowledge_entries', 'provenance', "TEXT NOT NULL DEFAULT 'unverified'")
  addColumn('knowledge_entries', 'confidence', 'REAL NOT NULL DEFAULT 0.2')
  addColumn('knowledge_entries', 'source_kind', "TEXT NOT NULL DEFAULT 'unknown'")
  addColumn('knowledge_entries', 'source_ref', 'TEXT') // nullable by nature
  addColumn('knowledge_entries', 'created_by', "TEXT NOT NULL DEFAULT 'legacy'")
  addColumn('knowledge_entries', 'evidence', "TEXT NOT NULL DEFAULT '[]'")
  addColumn('knowledge_entries', 'derived_from', "TEXT NOT NULL DEFAULT '[]'")
  addColumn('knowledge_entries', 'last_verified_at', 'INTEGER') // nullable → created_at on read
  // Backfill pre-existing rows (mandatory for lane-created nullable columns,
  // no-op when the DEFAULTs above already applied). §2.2 / §2.4.
  try {
    sqlite.exec(`UPDATE knowledge_entries SET provenance = 'unverified' WHERE provenance IS NULL;`)
    sqlite.exec(`UPDATE knowledge_entries SET confidence = 0.2 WHERE confidence IS NULL;`)
    sqlite.exec(`UPDATE knowledge_entries SET source_kind = 'unknown' WHERE source_kind IS NULL;`)
    sqlite.exec(`UPDATE knowledge_entries SET created_by = 'legacy' WHERE created_by IS NULL;`)
    sqlite.exec(`UPDATE knowledge_entries SET evidence = '[]' WHERE evidence IS NULL;`)
    sqlite.exec(`UPDATE knowledge_entries SET derived_from = '[]' WHERE derived_from IS NULL;`)
  } catch (e) {
    console.warn('[storage] knowledge_entries provenance backfill failed:', String(e))
  }
  // Task Verification States (docs/VERIFICATION_STATES_DESIGN.md §2.2): 3 columns
  // + backfill, same idempotent addColumn pattern as the provenance block above
  // (duplicate column name ignored → boot-safe for fresh + existing DBs).
  addColumn('jobs', 'verification_state', "TEXT NOT NULL DEFAULT 'UNVERIFIED'")
  addColumn('jobs', 'verification_evidence', "TEXT NOT NULL DEFAULT '[]'")
  addColumn('jobs', 'verification_updated_at', 'INTEGER')
  // Backfill pre-existing rows → honest default (§2.4: never infer historical
  // verification; evidence parts may have been compacted away).
  try {
    sqlite.exec(
      `UPDATE jobs SET verification_state = 'UNVERIFIED' WHERE verification_state IS NULL;`,
    )
    sqlite.exec(`UPDATE jobs SET verification_evidence = '[]' WHERE verification_evidence IS NULL;`)
  } catch (e) {
    console.warn('[storage] jobs verification backfill failed:', String(e))
  }
  // Create tier/source indexes after columns exist (for old DBs)
  try {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS knowledge_entries_tier_idx ON knowledge_entries(tier);`)
  } catch {}
  try {
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS knowledge_entries_source_idx ON knowledge_entries(source);`,
    )
  } catch {}
  try {
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS knowledge_entries_scope_idx ON knowledge_entries(owner_id, org_id, project_id, workspace_id, session_id, scope_level);`,
    )
  } catch {}
  // Retention: prune old knowledge_entries >30d if table large
  try {
    const count = sqlite.prepare('SELECT COUNT(*) as c FROM knowledge_entries').get() as
      { c: number } | undefined
    if (count && count.c > 5000) {
      sqlite.exec(
        'DELETE FROM knowledge_entries WHERE created_at < ' +
          (Date.now() - 30 * 24 * 60 * 60 * 1000) +
          ' LIMIT 1000',
      )
    }
  } catch {}
  // Retention (P3.5): trim audit evidence past the window / row cap. Bounded
  // per boot; the admin endpoint can run it on demand (POST /admin/compliance/retention).
  try {
    const { applyRetention } = await import('../compliance/index.js')
    const res = await applyRetention(db)
    if (res.deletedByAge || res.deletedByCap)
      console.warn(
        `[storage] audit retention: -${res.deletedByAge} by age, -${res.deletedByCap} by cap, ${res.remaining} remain`,
      )
  } catch (e) {
    console.warn('[storage] audit retention sweep failed:', String(e))
  }
  if (process.env.MIRA_VACUUM === '1') {
    try {
      sqlite.exec('VACUUM;')
    } catch {}
  }
  // console.log("[storage] migrated")
}

export {
  isSqliteBusyError,
  withSqliteRetry,
  withSqliteRetrySync,
  withSqliteTransaction,
  type SqliteRetryOptions,
} from './retry.js'
export { schema }
