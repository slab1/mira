/**
 * Evolution System Rollback — §6 system-level rollback metadata
 *
 * Docs: MIRA_WEAKNESSES_AND_OBSTACLES.md §6 (Canary Promotion and System-Level
 * Rollback, P0): file snapshots ≠ system rollback. Self-evolution can change
 * dependencies, models, prompts, configuration, engines — every candidate needs:
 *   Candidate Version / Parent Version / Changed Components / Dependencies /
 *   Configuration / Migration State / Benchmark Results / Rollback Metadata.
 *
 * Design: capture system-state snapshots (component versions from collectors,
 * dependency versions, config-file content hashes) BEFORE a candidate is
 * applied, diff AFTER, and persist rollback metadata per proposal. Restoring
 * component state executes via the existing per-engine rollback() (EngineRegistry)
 * and file snapshots (RollbackManager) — this module supplies the METADATA and
 * the diff that make system rollback actionable instead of best-effort.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/system-rollback.ts |
 * | 2 | Public interfaces | Implemented | SystemRollbackManager.capture(); recordCandidate(id, before, after?); metadata(id); list(); diffSnapshots() |
 * | 3 | Events | Implemented | caller emits evolution.system_rollback via Bus (module is pure) |
 * | 4 | Configuration | Implemented | collectors injected (engines/deps/config paths); MIRA_SYSTEM_ROLLBACK_MAX (default 200) |
 * | 5 | Tests | Implemented | packages/server/src/evolution/system-rollback.test.ts (capture/diff/metadata/caps) |
 * | 6 | Security boundaries | Implemented | config files hashed (sha256) — content never stored, so no secret leakage; collectors fail-soft to {} |
 * | 7 | Operational procedures | Implemented | capture() at rollback-point time in observe; metadata exposed via GET /evolution/rollback/:id/metadata |
 * | 8 | Migration strategy | Implemented | additive; durable store optional (SQLite evolution_system_rollback, write-through) — rollback metadata survives restarts, which is the point of rollback metadata |
 * | 9 | Rollback strategy | Implemented | this module IS the §6 rollback strategy: diff + metadata drive engine rollback()/snapshot restore; in-memory mode unchanged without a store |
 * | 10 | Known limitations | Implemented | durable store uses optimistic CAS versioning; DB-schema objects tracked via captureSchemaState(db) fingerprint (restore still requires migrationRecover adapter) |
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { MiraDB } from '../storage/db.js'

export interface StoredSystemRollbackEntry {
  proposalId: string
  before: SystemStateSnapshot
  after: SystemStateSnapshot | null
  metadata: SystemRollbackMetadata
  version?: number
}

/** Durable §6 metadata store — rollback metadata must outlive the process. */
export interface SystemRollbackStore {
  load(): StoredSystemRollbackEntry[]
  save(entry: StoredSystemRollbackEntry): void
  /** Optimistic compare-and-swap save for multi-process concurrency. */
  saveWithCas?(
    entry: StoredSystemRollbackEntry,
    expectedVersion: number,
  ): { ok: boolean; version: number }
  clear(proposalId: string): void
}

/** Capture a deterministic SQLite schema fingerprint for §6 migration-state tracking. */
export function captureSchemaState(db?: MiraDB | null): Record<string, string> {
  const sqlite = db?.sqlite
  if (!sqlite) return {}
  try {
    const rows = sqlite
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE type IN ('table', 'index', 'trigger', 'view')
           AND name NOT LIKE 'sqlite_%'
         ORDER BY type ASC, name ASC`,
      )
      .all() as Array<{ type: string; name: string; sql: string | null }>
    const tableNames = rows.filter((r) => r.type === 'table').map((r) => r.name)
    const canonical = rows.map((r) => `${r.type}:${r.name}:${r.sql ?? ''}`).join('\n')
    const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
    return {
      tables: String(tableNames.length),
      objects: String(rows.length),
      schema: hash,
    }
  } catch {
    return {}
  }
}

/** SQLite-backed store — write-through with optimistic CAS versioning, fail-soft at call sites. */
export function createSqliteSystemRollbackStore(db: MiraDB): SystemRollbackStore {
  const sqlite = db.sqlite
  if (!sqlite) throw new Error('no sqlite handle')
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS evolution_system_rollback (
      proposal_id TEXT PRIMARY KEY,
      before_state TEXT NOT NULL,
      after_state TEXT,
      metadata TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );
  `)
  // Additive migration for pre-existing tables created without version column.
  try {
    sqlite.exec(
      `ALTER TABLE evolution_system_rollback ADD COLUMN version INTEGER NOT NULL DEFAULT 1`,
    )
  } catch {
    // Column already exists
  }
  return {
    load() {
      try {
        const rows = sqlite
          .prepare(
            'SELECT proposal_id, before_state, after_state, metadata, version FROM evolution_system_rollback',
          )
          .all() as Array<{
          proposal_id: string
          before_state: string
          after_state: string | null
          metadata: string
          version: number | null
        }>
        return rows.map((r) => ({
          proposalId: r.proposal_id,
          before: JSON.parse(r.before_state) as SystemStateSnapshot,
          after: r.after_state ? (JSON.parse(r.after_state) as SystemStateSnapshot) : null,
          metadata: JSON.parse(r.metadata) as SystemRollbackMetadata,
          version: typeof r.version === 'number' && r.version >= 1 ? r.version : 1,
        }))
      } catch {
        return []
      }
    },
    save(entry) {
      try {
        sqlite
          .prepare(
            `INSERT INTO evolution_system_rollback (proposal_id, before_state, after_state, metadata, version)
             VALUES (?, ?, ?, ?, 1)
             ON CONFLICT(proposal_id) DO UPDATE SET
               before_state = excluded.before_state,
               after_state = excluded.after_state,
               metadata = excluded.metadata,
               version = evolution_system_rollback.version + 1`,
          )
          .run(
            entry.proposalId,
            JSON.stringify(entry.before),
            entry.after ? JSON.stringify(entry.after) : null,
            JSON.stringify(entry.metadata),
          )
      } catch {}
    },
    saveWithCas(entry, expectedVersion) {
      try {
        const beforeJson = JSON.stringify(entry.before)
        const afterJson = entry.after ? JSON.stringify(entry.after) : null
        const metaJson = JSON.stringify(entry.metadata)
        if (expectedVersion <= 0) {
          const info = sqlite
            .prepare(
              `INSERT OR IGNORE INTO evolution_system_rollback (proposal_id, before_state, after_state, metadata, version)
               VALUES (?, ?, ?, ?, 1)`,
            )
            .run(entry.proposalId, beforeJson, afterJson, metaJson)
          if (info.changes > 0) {
            return { ok: true, version: 1 }
          }
          const existing = sqlite
            .prepare('SELECT version FROM evolution_system_rollback WHERE proposal_id = ?')
            .get(entry.proposalId) as { version: number } | undefined
          return { ok: false, version: existing?.version ?? 1 }
        }
        const info = sqlite
          .prepare(
            `UPDATE evolution_system_rollback
             SET before_state = ?, after_state = ?, metadata = ?, version = version + 1
             WHERE proposal_id = ? AND version = ?`,
          )
          .run(beforeJson, afterJson, metaJson, entry.proposalId, expectedVersion)
        if (info.changes > 0) {
          return { ok: true, version: expectedVersion + 1 }
        }
        const existing = sqlite
          .prepare('SELECT version FROM evolution_system_rollback WHERE proposal_id = ?')
          .get(entry.proposalId) as { version: number } | undefined
        return { ok: false, version: existing?.version ?? expectedVersion }
      } catch {
        return { ok: false, version: expectedVersion }
      }
    },
    clear(proposalId) {
      try {
        sqlite
          .prepare('DELETE FROM evolution_system_rollback WHERE proposal_id = ?')
          .run(proposalId)
      } catch {}
    },
  }
}

export interface ComponentState {
  version: string
  hash?: string
}

export interface SystemStateSnapshot {
  /** Component name → version (+ optional content hash). */
  components: Record<string, ComponentState>
  dependencies: Record<string, string>
  /** Config file path → sha256 of content (content itself never stored). */
  configHashes: Record<string, string>
  /** Free-form migration marker for components that expose one. */
  migrationState?: Record<string, string>
  timestamp: number
}

export interface SystemRollbackMetadata {
  proposalId: string
  /** Whether a post-change snapshot was captured and diffed against before. */
  afterCaptured?: boolean
  /** §6: Candidate Version — the post-state component versions (when captured). */
  candidateVersion: Record<string, string> | null
  /** §6: Parent Version — the pre-state component versions. */
  parentVersion: Record<string, string>
  /** §6: Changed Components — diff between before/after. */
  changedComponents: string[]
  /** §6: Dependencies — added/removed/changed dependency names. */
  changedDependencies: string[]
  /** §6: Configuration — config files whose hash changed. */
  changedConfig: string[]
  /** Whether migration state changed between before and after. */
  migrationChanged?: boolean
  /** §6: Migration State snapshot reference. */
  migrationState?: Record<string, string>
  /** §6: Rollback Metadata — how to restore. */
  rollback: {
    strategy: 'engine-rollback' | 'config-restore' | 'manual'
    steps: string[]
    capturedAt: number
  }
}

export interface SystemRollbackCollectors {
  /** Live component versions (e.g. from EngineRegistry.list()). */
  componentVersions?: () => Record<string, string>
  /** Live dependency versions (e.g. from package.json). */
  dependencyVersions?: () => Record<string, string>
  /** Config files whose content is hash-tracked (paths). */
  configPaths?: string[]
  /** §6 Migration State — schema/migration markers (e.g. table-count + schema
   *  fingerprint from sqlite_master). Fail-soft; absent → snapshot omits it. */
  migrationState?: () => Record<string, string>
}

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

export interface SystemRollbackAdapters {
  engineRollback?: (engineId: string, targetVersion?: string) => Promise<void> | void
  configRestore?: (configPath: string, expectedHash: string) => Promise<boolean> | boolean
  dependencyRestore?: (dep: string, targetVersion: string | undefined) => Promise<boolean> | boolean
  migrationRecover?: (
    beforeState: Record<string, string>,
    afterState: Record<string, string>,
  ) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string }
}

export interface RollbackStepEvidence {
  kind: 'engine' | 'config' | 'dependency' | 'migration'
  target: string
  status: 'restored' | 'verified' | 'failed' | 'unrecoverable'
  detail: string
}

export interface SystemRollbackExecution {
  proposalId: string
  recorded: boolean
  success: boolean
  steps: RollbackStepEvidence[]
  errors: string[]
  executedAt: number
}

/** Diff two snapshots — changed components/deps/config names and migration state. */
export function diffSnapshots(
  before: SystemStateSnapshot,
  after: SystemStateSnapshot | null,
): {
  changedComponents: string[]
  changedDependencies: string[]
  changedConfig: string[]
  migrationChanged: boolean
} {
  if (!after) {
    return {
      changedComponents: [],
      changedDependencies: [],
      changedConfig: [],
      migrationChanged: false,
    }
  }
  const changedComponents = Object.keys(after.components).filter(
    (k) => before.components[k]?.version !== after.components[k]?.version,
  )
  const deps = new Set([...Object.keys(before.dependencies), ...Object.keys(after.dependencies)])
  const changedDependencies = [...deps].filter(
    (k) => before.dependencies[k] !== after.dependencies[k],
  )
  const configs = new Set([...Object.keys(before.configHashes), ...Object.keys(after.configHashes)])
  const changedConfig = [...configs].filter((k) => before.configHashes[k] !== after.configHashes[k])
  const beforeMig = before.migrationState ?? {}
  const afterMig = after.migrationState ?? {}
  const migKeys = new Set([...Object.keys(beforeMig), ...Object.keys(afterMig)])
  const migrationChanged = [...migKeys].some((k) => beforeMig[k] !== afterMig[k])
  return { changedComponents, changedDependencies, changedConfig, migrationChanged }
}

export class SystemRollbackManager {
  private collectors: SystemRollbackCollectors
  private adapters: SystemRollbackAdapters
  private candidates = new Map<
    string,
    {
      before: SystemStateSnapshot
      after: SystemStateSnapshot | null
      metadata: SystemRollbackMetadata
    }
  >()
  private readonly maxEntries: number
  private store?: SystemRollbackStore
  private versions = new Map<string, number>()

  constructor(
    collectors: SystemRollbackCollectors = {},
    opts: {
      maxEntries?: number
      store?: SystemRollbackStore
      adapters?: SystemRollbackAdapters
    } = {},
  ) {
    this.collectors = collectors
    this.adapters = opts.adapters ?? {}
    this.maxEntries = opts.maxEntries ?? envInt('MIRA_SYSTEM_ROLLBACK_MAX', 200)
    if (opts.store) {
      this.store = opts.store
      try {
        for (const { proposalId, before, after, metadata, version } of this.store.load()) {
          this.candidates.set(proposalId, { before, after, metadata })
          this.versions.set(proposalId, typeof version === 'number' && version >= 1 ? version : 1)
        }
      } catch {}
    }
  }

  /** Capture the CURRENT system state (call before a candidate is applied). */
  capture(now = Date.now()): SystemStateSnapshot {
    const components: Record<string, ComponentState> = {}
    try {
      for (const [name, version] of Object.entries(this.collectors.componentVersions?.() ?? {})) {
        components[name] = { version: String(version).slice(0, 100) }
      }
    } catch {}
    let dependencies: Record<string, string> = {}
    try {
      dependencies = this.collectors.dependencyVersions?.() ?? {}
    } catch {}
    const configHashes: Record<string, string> = {}
    for (const p of this.collectors.configPaths ?? []) {
      try {
        if (p && existsSync(p)) configHashes[p] = sha256(readFileSync(p, 'utf-8'))
      } catch {}
    }
    let migrationState: Record<string, string> | undefined
    try {
      const ms = this.collectors.migrationState?.()
      if (ms && typeof ms === 'object' && Object.keys(ms).length > 0) {
        migrationState = Object.fromEntries(
          Object.entries(ms).map(([k, v]) => [String(k).slice(0, 100), String(v).slice(0, 100)]),
        )
      }
    } catch {}
    return {
      components,
      dependencies,
      configHashes,
      ...(migrationState ? { migrationState } : {}),
      timestamp: now,
    }
  }

  /** Record a candidate's §6 rollback metadata from before/after snapshots. */
  recordCandidate(
    proposalId: string,
    before: SystemStateSnapshot,
    after?: SystemStateSnapshot | null,
    now = Date.now(),
  ): SystemRollbackMetadata {
    const d = diffSnapshots(before, after ?? null)
    const steps: string[] = []
    if (d.changedComponents.length > 0) {
      steps.push(
        `rollback affected engines via EngineRegistry.rollback(): ${d.changedComponents.join(', ')}`,
      )
    }
    if (d.changedConfig.length > 0) {
      steps.push(`restore config files from snapshots: ${d.changedConfig.join(', ')}`)
    }
    if (d.changedDependencies.length > 0) {
      steps.push(`revert dependency changes: ${d.changedDependencies.join(', ')}`)
    }
    if (d.migrationChanged) {
      steps.push(
        'verify or recover database migration compatibility before marking rollback complete',
      )
    }
    if (steps.length === 0) steps.push('no system-level changes recorded — file snapshots suffice')

    const metadata: SystemRollbackMetadata = {
      proposalId,
      afterCaptured: Boolean(after),
      candidateVersion: after
        ? Object.fromEntries(Object.entries(after.components).map(([k, v]) => [k, v.version]))
        : null,
      parentVersion: Object.fromEntries(
        Object.entries(before.components).map(([k, v]) => [k, v.version]),
      ),
      changedComponents: d.changedComponents,
      changedDependencies: d.changedDependencies,
      changedConfig: d.changedConfig,
      migrationChanged: d.migrationChanged,
      migrationState: after?.migrationState ?? before.migrationState,
      rollback: {
        strategy:
          d.changedComponents.length > 0
            ? 'engine-rollback'
            : d.changedConfig.length > 0
              ? 'config-restore'
              : 'manual',
        steps,
        capturedAt: now,
      },
    }
    this.candidates.set(proposalId, { before, after: after ?? null, metadata })
    try {
      const entry = { proposalId, before, after: after ?? null, metadata }
      if (this.store?.saveWithCas) {
        const expectedVersion = this.versions.get(proposalId) ?? 0
        const res = this.store.saveWithCas(entry, expectedVersion)
        if (res.ok) {
          this.versions.set(proposalId, res.version)
        } else {
          // Multi-process conflict: fall back to last-writer-wins save only after refreshing version
          this.versions.set(proposalId, res.version)
          const retry = this.store.saveWithCas(entry, res.version)
          if (retry.ok) this.versions.set(proposalId, retry.version)
          else this.store.save(entry)
        }
      } else {
        this.store?.save(entry)
      }
    } catch {}
    if (this.candidates.size > this.maxEntries) {
      const oldest = [...this.candidates.keys()][0]
      if (oldest) {
        this.candidates.delete(oldest)
        this.versions.delete(oldest)
        try {
          this.store?.clear(oldest)
        } catch {}
      }
    }
    return metadata
  }

  /** Capture and merge a post-change snapshot onto an existing pre-change record. */
  updateAfterSnapshot(
    proposalId: string,
    after: SystemStateSnapshot,
    now = Date.now(),
  ): SystemRollbackMetadata | null {
    const existing = this.candidates.get(proposalId)
    if (!existing) return null
    return this.recordCandidate(proposalId, existing.before, after, now)
  }

  /** Whether a post-change snapshot was recorded for this proposal. */
  hasAfterSnapshot(proposalId: string): boolean {
    const rec = this.candidates.get(proposalId)
    return Boolean(rec?.after)
  }

  /**
   * Verify before promotion or rollback that every changed subsystem has a
   * usable restoration mechanism/adapter configured.
   */
  verifyRestorationReadiness(
    proposalId: string,
    adapters: SystemRollbackAdapters = {},
  ): {
    recorded: boolean
    hasAfterSnapshot: boolean
    ready: boolean
    missingAdapters: string[]
    changedComponents: string[]
    changedDependencies: string[]
    changedConfig: string[]
    migrationChanged: boolean
  } {
    const rec = this.candidates.get(proposalId)
    if (!rec) {
      return {
        recorded: false,
        hasAfterSnapshot: false,
        ready: false,
        missingAdapters: ['system_rollback_record_missing'],
        changedComponents: [],
        changedDependencies: [],
        changedConfig: [],
        migrationChanged: false,
      }
    }
    const merged: SystemRollbackAdapters = { ...this.adapters, ...adapters }
    const diff = diffSnapshots(rec.before, rec.after)
    const missingAdapters: string[] = []
    if (diff.changedComponents.length > 0 && !merged.engineRollback) {
      missingAdapters.push(`engineRollback(${diff.changedComponents.join(',')})`)
    }
    if (diff.changedDependencies.length > 0 && !merged.dependencyRestore) {
      missingAdapters.push(`dependencyRestore(${diff.changedDependencies.join(',')})`)
    }
    if (diff.changedConfig.length > 0) {
      const unrecoverableConfigs = diff.changedConfig.filter((cfgPath) => {
        const expectedHash = rec.before.configHashes[cfgPath]
        if (merged.configRestore) return false
        return !(
          expectedHash &&
          existsSync(cfgPath) &&
          sha256(readFileSync(cfgPath, 'utf-8')) === expectedHash
        )
      })
      if (unrecoverableConfigs.length > 0) {
        missingAdapters.push(`configRestore(${unrecoverableConfigs.join(',')})`)
      }
    }
    if (diff.migrationChanged && !merged.migrationRecover) {
      missingAdapters.push('migrationRecover(schema)')
    }
    return {
      recorded: true,
      hasAfterSnapshot: Boolean(rec.after),
      ready: missingAdapters.length === 0,
      missingAdapters,
      changedComponents: diff.changedComponents,
      changedDependencies: diff.changedDependencies,
      changedConfig: diff.changedConfig,
      migrationChanged: diff.migrationChanged,
    }
  }

  /**
   * Execute Level 2 / Level 3 system rollback against registered restoration
   * adapters, returning verifiable step-level evidence. Fails closed whenever
   * recorded component, config, dependency, or schema-migration changes cannot
   * be restored or verified.
   */
  async executeRollback(
    proposalId: string,
    adapters: SystemRollbackAdapters = {},
  ): Promise<SystemRollbackExecution> {
    const executedAt = Date.now()
    const record = this.candidates.get(proposalId)
    if (!record) {
      return {
        proposalId,
        recorded: false,
        // Fail closed: with no record nothing was restored, so this cannot be a success.
        success: false,
        steps: [],
        errors: [`no system rollback record for proposal ${proposalId}; nothing was restored`],
        executedAt,
      }
    }

    const merged: SystemRollbackAdapters = { ...this.adapters, ...adapters }
    const { before, after, metadata } = record
    const steps: RollbackStepEvidence[] = []
    const errors: string[] = []

    // 1. Engine / component rollback
    for (const engineId of metadata.changedComponents) {
      const targetVersion = before.components[engineId]?.version
      if (!merged.engineRollback) {
        const msg = `no engineRollback adapter configured to restore component "${engineId}" to ${targetVersion ?? 'prior'}`
        steps.push({ kind: 'engine', target: engineId, status: 'failed', detail: msg })
        errors.push(msg)
        continue
      }
      try {
        await merged.engineRollback(engineId, targetVersion)
        steps.push({
          kind: 'engine',
          target: engineId,
          status: 'restored',
          detail: `rolled back component "${engineId}" toward ${targetVersion ?? 'prior'}`,
        })
      } catch (err) {
        const msg = `engineRollback failed for "${engineId}": ${String(err)}`
        steps.push({ kind: 'engine', target: engineId, status: 'failed', detail: msg })
        errors.push(msg)
      }
    }

    // 2. Config restoration / verification against pre-change sha256 hash
    for (const cfgPath of metadata.changedConfig) {
      const expectedHash = before.configHashes[cfgPath] ?? ''
      if (merged.configRestore) {
        try {
          const ok = await merged.configRestore(cfgPath, expectedHash)
          if (ok) {
            steps.push({
              kind: 'config',
              target: cfgPath,
              status: 'restored',
              detail: `restored config "${cfgPath}" (expected hash ${expectedHash})`,
            })
          } else {
            const msg = `configRestore declined or failed for "${cfgPath}"`
            steps.push({ kind: 'config', target: cfgPath, status: 'failed', detail: msg })
            errors.push(msg)
          }
        } catch (err) {
          const msg = `configRestore threw for "${cfgPath}": ${String(err)}`
          steps.push({ kind: 'config', target: cfgPath, status: 'failed', detail: msg })
          errors.push(msg)
        }
      } else if (expectedHash && existsSync(cfgPath)) {
        const currentHash = sha256(readFileSync(cfgPath, 'utf-8'))
        if (currentHash === expectedHash) {
          steps.push({
            kind: 'config',
            target: cfgPath,
            status: 'verified',
            detail: `config "${cfgPath}" hash matches pre-change snapshot (${expectedHash})`,
          })
        } else {
          const msg = `config "${cfgPath}" hash mismatch (expected ${expectedHash}, got ${currentHash}) and no configRestore adapter`
          steps.push({ kind: 'config', target: cfgPath, status: 'failed', detail: msg })
          errors.push(msg)
        }
      } else {
        const msg = `config "${cfgPath}" changed and no configRestore adapter is available`
        steps.push({ kind: 'config', target: cfgPath, status: 'failed', detail: msg })
        errors.push(msg)
      }
    }

    // 3. Dependency restoration
    for (const dep of metadata.changedDependencies) {
      const targetVersion = before.dependencies[dep]
      if (!merged.dependencyRestore) {
        const msg = `dependency "${dep}" changed (target=${targetVersion ?? 'absent'}) and no dependencyRestore adapter is configured`
        steps.push({ kind: 'dependency', target: dep, status: 'failed', detail: msg })
        errors.push(msg)
        continue
      }
      try {
        const ok = await merged.dependencyRestore(dep, targetVersion)
        if (ok) {
          steps.push({
            kind: 'dependency',
            target: dep,
            status: 'restored',
            detail: `restored dependency "${dep}" to ${targetVersion ?? 'absent'}`,
          })
        } else {
          const msg = `dependencyRestore failed for "${dep}"`
          steps.push({ kind: 'dependency', target: dep, status: 'failed', detail: msg })
          errors.push(msg)
        }
      } catch (err) {
        const msg = `dependencyRestore threw for "${dep}": ${String(err)}`
        steps.push({ kind: 'dependency', target: dep, status: 'failed', detail: msg })
        errors.push(msg)
      }
    }

    // 4. Migration state compatibility / recovery check (R-02)
    const beforeMig = before.migrationState ?? {}
    const liveMig = (() => {
      try {
        return this.collectors.migrationState?.()
      } catch {
        return undefined
      }
    })()
    const currentMig = liveMig ?? after?.migrationState ?? beforeMig
    const migKeys = new Set([...Object.keys(beforeMig), ...Object.keys(currentMig)])
    const migrationDiffers = [...migKeys].some((k) => beforeMig[k] !== currentMig[k])
    if (migrationDiffers) {
      if (!merged.migrationRecover) {
        const msg =
          'database migration state diverged from pre-change snapshot and no migrationRecover adapter is configured'
        steps.push({ kind: 'migration', target: 'schema', status: 'unrecoverable', detail: msg })
        errors.push(msg)
      } else {
        try {
          const migRes = await merged.migrationRecover(beforeMig, currentMig)
          if (migRes.ok) {
            steps.push({
              kind: 'migration',
              target: 'schema',
              status: 'restored',
              detail: migRes.detail ?? 'migration state verified/recovered',
            })
          } else {
            const msg = migRes.detail ?? 'migration recovery failed — schema state incompatible'
            steps.push({
              kind: 'migration',
              target: 'schema',
              status: 'unrecoverable',
              detail: msg,
            })
            errors.push(msg)
          }
        } catch (err) {
          const msg = `migrationRecover threw: ${String(err)}`
          steps.push({ kind: 'migration', target: 'schema', status: 'unrecoverable', detail: msg })
          errors.push(msg)
        }
      }
    } else if (Object.keys(beforeMig).length > 0) {
      steps.push({
        kind: 'migration',
        target: 'schema',
        status: 'verified',
        detail: 'schema migration fingerprint matches pre-change snapshot',
      })
    }

    return {
      proposalId,
      recorded: true,
      success: errors.length === 0,
      steps,
      errors,
      executedAt,
    }
  }

  metadata(proposalId: string): SystemRollbackMetadata | undefined {
    return this.candidates.get(proposalId)?.metadata
  }

  list(): SystemRollbackMetadata[] {
    return [...this.candidates.values()].map((c) => c.metadata)
  }

  count(): number {
    return this.candidates.size
  }
}
