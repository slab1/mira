import {
  TrainingApprovals,
  buildEvolutionPreferencePairs,
  deduplicateTrainingRecords,
  sessionToTrainingRecord,
  type EvolutionOutcomeRecord,
  type ExportMessage,
  type TrainingRecord,
} from '../learning/training-export.js'
import type { Hono } from 'hono'
import { randomBytes, createHash } from 'node:crypto'
import { z } from 'zod'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue } from '../types/index.js'
import { isRole } from '../auth/roles.js'
import { getConfig } from '../config/index.js'
import { redactText, redactValue } from '../compliance/redact.js'
import {
  applyRetention,
  autoRollbackEnabled,
  buildViolationReport,
  resolveRetentionDays,
} from '../compliance/index.js'

const ownerSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, 'owner must be alphanumeric, dot, underscore or hyphen')
const expiresAtSchema = z.number().int().positive().optional()
const MAX_KEYS = 100

export function mountAdminRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: {
    db: MiraDB
    REQUIRED_TOKEN: string
    NO_AUTH_MODE: boolean
    API_KEY_OWNERS: Map<string, string>
    API_KEY_CREDENTIAL_ROLES: Map<string, import('../auth/roles.js').Role>
    API_KEY_EXPIRES_AT: Map<string, number | null>
    API_KEY_REVOKED_AT: Map<string, number | null>
    LEGACY_API_KEY_ROLES: Map<string, import('../auth/roles.js').Role>
    resolveOwner: (t: string) => string | undefined
    resolveRole: (t: string) => import('../auth/roles.js').Role
    bearerOf: (h: string | undefined) => string
    sessionOwnerCache: Map<string, { owner: string | null; org: string | null; ts: number }>
    /** Org of a session for per-org compliance reporting (P3.3/P3.5) */
    orgOfSession?: (sessionID: string) => Promise<string | null>
  },
) {
  const {
    db,
    REQUIRED_TOKEN,
    NO_AUTH_MODE,
    API_KEY_OWNERS,
    API_KEY_CREDENTIAL_ROLES,
    API_KEY_EXPIRES_AT,
    API_KEY_REVOKED_AT,
    LEGACY_API_KEY_ROLES,
    resolveRole,
    bearerOf,
    sessionOwnerCache,
  } = deps

  // Admin = any bearer whose RBAC role is 'admin' (P3.1: the master
  // MIRA_TOKEN/owner "default" is always admin; explicitly-roled admin
  // owners pass too). When NO_AUTH_MODE is set, admin endpoints are
  // reachable without auth - MIRA_STRICT_AUTH=0 allows open mode even on
  // public binds (HOST=0.0.0.0), otherwise loopback-only.
  let adminOpenWarned = false
  const isAdmin = (c: { req: { header: (n: string) => string | undefined } }): boolean => {
    const token = bearerOf(c.req.header('Authorization'))
    if (token) return resolveRole(token) === 'admin'

    const authConfigured = REQUIRED_TOKEN !== '' || API_KEY_OWNERS.size > 0
    if (!NO_AUTH_MODE && authConfigured) return false

    // Explicit opt-out: MIRA_STRICT_AUTH=0 relaxes all auth enforcement
    if (process.env.MIRA_STRICT_AUTH === '0') {
      if (!adminOpenWarned) {
        adminOpenWarned = true
        console.warn(
          '[admin] MIRA_STRICT_AUTH=0 — admin endpoints unauthenticated by explicit opt-out',
        )
      }
      return true
    }

    // Default: only allow admin on loopback when no auth configured
    const host = process.env.HOST ?? '127.0.0.1'
    const strictLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
    const hasProxyHeaders = Boolean(
      c.req.header('x-forwarded-for') ||
      c.req.header('x-forwarded-host') ||
      c.req.header('forwarded'),
    )
    const reqHostRaw = (c.req.header('host') ?? '').split(',')[0].trim().toLowerCase()
    const reqHostBare = reqHostRaw.startsWith('[')
      ? reqHostRaw.replace(/\]:\d+$/, '').replace(/^\[|\]$/g, '')
      : reqHostRaw.replace(/:\d+$/, '')
    const reqLoopback =
      !reqHostBare ||
      reqHostBare === '127.0.0.1' ||
      reqHostBare === 'localhost' ||
      reqHostBare === '::1'
    if (!strictLoopback || hasProxyHeaders || !reqLoopback) {
      return false
    }
    if (!adminOpenWarned) {
      adminOpenWarned = true
      console.warn(
        `[admin] NO_AUTH_MODE: admin endpoints reachable without auth (loopback only, HOST=${host})`,
      )
    }
    return true
  }
  const deny = (c: { json: (b: JsonValue, s: number) => Response }) =>
    c.json({ error: 'unauthorized' }, 401)

  let tableEnsured = false
  const ensureTable = () => {
    if (tableEnsured) return
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS api_keys (
      key TEXT PRIMARY KEY,
      key_hash TEXT,
      key_prefix TEXT,
      owner TEXT NOT NULL,
      role TEXT,
      expires_at INTEGER,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'default'
    ); CREATE INDEX IF NOT EXISTS api_keys_owner_idx ON api_keys(owner);`)
    // Idempotent column adds for existing DBs (P3-1)
    try {
      db.sqlite.exec(`ALTER TABLE api_keys ADD COLUMN key_hash TEXT;`)
    } catch (e) {
      if (!String(e).includes('duplicate column name'))
        console.warn('[admin] addColumn key_hash failed:', String(e))
    }
    try {
      db.sqlite.exec(`ALTER TABLE api_keys ADD COLUMN key_prefix TEXT;`)
    } catch (e) {
      if (!String(e).includes('duplicate column name'))
        console.warn('[admin] addColumn key_prefix failed:', String(e))
    }
    // RBAC (P3.1): role column for minted keys
    try {
      db.sqlite.exec(`ALTER TABLE api_keys ADD COLUMN role TEXT;`)
    } catch (e) {
      if (!String(e).includes('duplicate column name'))
        console.warn('[admin] addColumn role failed:', String(e))
    }
    // Credential lifecycle (P1): expiry, revocation, last used
    try {
      db.sqlite.exec(`ALTER TABLE api_keys ADD COLUMN expires_at INTEGER;`)
    } catch (e) {
      if (!String(e).includes('duplicate column name'))
        console.warn('[admin] addColumn expires_at failed:', String(e))
    }
    try {
      db.sqlite.exec(`ALTER TABLE api_keys ADD COLUMN revoked_at INTEGER;`)
    } catch (e) {
      if (!String(e).includes('duplicate column name'))
        console.warn('[admin] addColumn revoked_at failed:', String(e))
    }
    try {
      db.sqlite.exec(`ALTER TABLE api_keys ADD COLUMN last_used_at INTEGER;`)
    } catch (e) {
      if (!String(e).includes('duplicate column name'))
        console.warn('[admin] addColumn last_used_at failed:', String(e))
    }
    tableEnsured = true
  }

  // Mint a scoped API key for a user (admin only). The raw key is stored
  // server-side (DB + API_KEY_OWNERS) for verification but is NEVER returned
  // in the response — only key_prefix + key_hash presence (Gap 2).
  app.post('/admin/api-keys', async (c) => {
    if (!isAdmin(c)) return deny(c)
    let body: { owner?: JsonValue; role?: JsonValue; expiresInDays?: JsonValue } = {}
    try {
      body = (await c.req.json()) as {
        owner?: JsonValue
        role?: JsonValue
        expiresInDays?: JsonValue
      }
    } catch {}
    const parsed = ownerSchema.safeParse(typeof body.owner === 'string' ? body.owner : 'user')
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid owner',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    const owner = parsed.data
    // RBAC (P3.1): optional role on minted keys — default operator
    const roleStr = typeof body.role === 'string' ? body.role : 'operator'
    if (!isRole(roleStr))
      return c.json({ error: `invalid role: must be one of viewer, operator, admin` }, 400)
    const role = roleStr
    // Optional expiry (P1: credential lifecycle)
    const expiresParsed = expiresAtSchema.safeParse(
      typeof body.expiresInDays === 'number' ? body.expiresInDays : undefined,
    )
    const expiresAt =
      expiresParsed.success && expiresParsed.data
        ? Date.now() + expiresParsed.data * 24 * 60 * 60 * 1000
        : null
    ensureTable()
    const count = (db.sqlite.prepare('SELECT COUNT(*) as n FROM api_keys').get() as { n: number }).n
    if (count >= MAX_KEYS)
      return c.json({ error: `key limit reached (${MAX_KEYS}) — revoke unused keys first` }, 429)
    const key = randomBytes(48).toString('hex')
    const keyHash = createHash('sha256').update(key).digest('hex')
    const keyPrefix = key.slice(0, 12)
    // Option 1 safe: DB bearer column `key` stores hash-only (DB dump ≠ bearer); raw kept only for log preview
    db.sqlite
      .prepare(
        'INSERT INTO api_keys (key, key_hash, key_prefix, owner, role, expires_at, revoked_at, last_used_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(keyHash, keyHash, keyPrefix, owner, role, expiresAt, null, null, Date.now(), 'default')
    API_KEY_OWNERS.set(keyHash, owner)
    // Per-credential role (fixes P0: roles now per-credential, not per-owner)
    API_KEY_CREDENTIAL_ROLES.set(keyHash, role)
    console.log(
      `[admin] mint key for owner="${owner}" role=${role}${expiresAt ? ` expiresInDays=${expiresParsed.data}` : ''} preview=${key.slice(0, 6)}…${key.slice(-4)}`,
    )
    return c.json({ key_prefix: keyPrefix, key_hash: true, owner, role, expiresAt }, 201)
  })

  // List issued keys (admin only). Raw keys are never selected or returned —
  // only key_prefix + key_hash presence (Gap 2).
  app.get('/admin/api-keys', async (c) => {
    if (!isAdmin(c)) return deny(c)
    ensureTable()
    const rows = db.sqlite
      .prepare(
        'SELECT key_prefix, key_hash, owner, role, expires_at, revoked_at, last_used_at, created_at, created_by FROM api_keys ORDER BY created_at DESC',
      )
      .all() as Array<{
      key_prefix: string | null
      key_hash: string | null
      owner: string
      role: string | null
      expires_at: number | null
      revoked_at: number | null
      last_used_at: number | null
      created_at: number
      created_by: string
    }>
    const issued = rows.map((r) => ({
      owner: r.owner,
      role: r.role && isRole(r.role) ? r.role : 'operator',
      created_at: r.created_at,
      created_by: r.created_by,
      key_prefix: r.key_prefix ?? null,
      key_hash: !!r.key_hash,
      expiresAt: r.expires_at ?? null,
      revokedAt: r.revoked_at ?? null,
      lastUsedAt: r.last_used_at ?? null,
    }))
    return c.json({ count: rows.length, issued })
  })

  // Soft revoke a key (admin only) — sets revoked_at, keeps record for audit
  app.post('/admin/api-keys/:key/revoke', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const key = c.req.param('key')
    if (!key || key.length < 32) return c.json({ error: 'not found' }, 404)
    ensureTable()
    const hash = createHash('sha256').update(key).digest('hex')
    const existing = db.sqlite
      .prepare('SELECT owner FROM api_keys WHERE key_hash = ? OR key = ?')
      .get(hash, key) as { owner?: string } | undefined
    if (!existing) return c.json({ error: 'not found' }, 404)
    const now = Date.now()
    db.sqlite
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_hash = ? OR key = ?')
      .run(now, hash, key)
    // Credential lifecycle maps
    API_KEY_CREDENTIAL_ROLES.delete(hash)
    API_KEY_REVOKED_AT.set(hash, now)
    sessionOwnerCache.clear()
    console.log(`[admin] revoke key preview=${key.slice(0, 6)}…${key.slice(-4)}`)
    return c.json({ ok: true, key: `${key.slice(0, 6)}…${key.slice(-4)}`, revokedAt: now })
  })

  // Hard delete a key (admin only) — removes record entirely
  app.delete('/admin/api-keys/:key', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const key = c.req.param('key')
    if (!key || key.length < 32) return c.json({ error: 'not found' }, 404)
    ensureTable()
    const hash = createHash('sha256').update(key).digest('hex')
    const existing = db.sqlite
      .prepare('SELECT owner FROM api_keys WHERE key_hash = ? OR key = ?')
      .get(hash, key) as { owner?: string } | undefined
    db.sqlite.prepare('DELETE FROM api_keys WHERE key_hash = ? OR key = ?').run(hash, key)
    API_KEY_OWNERS.delete(hash)
    API_KEY_OWNERS.delete(key)
    // Per-credential cleanup (fixes P0)
    API_KEY_CREDENTIAL_ROLES.delete(hash)
    API_KEY_EXPIRES_AT.delete(hash)
    API_KEY_REVOKED_AT.delete(hash)
    // Legacy per-owner role cleanup (env MIRA_API_KEYS)
    if (existing?.owner) {
      const remaining = db.sqlite
        .prepare('SELECT COUNT(*) as n FROM api_keys WHERE owner = ? AND role IS NOT NULL')
        .get(existing.owner) as { n: number }
      if (!remaining.n) LEGACY_API_KEY_ROLES.delete(existing.owner)
    }
    sessionOwnerCache.clear()
    if (existing) console.log(`[admin] delete key preview=${key.slice(0, 6)}…${key.slice(-4)}`)
    return c.json({ ok: true, key: existing ? `${key.slice(0, 6)}…${key.slice(-4)}` : 'not found' })
  })

  // Rotate a key (admin only) — revoke old, mint new with same owner/role
  app.post('/admin/api-keys/:key/rotate', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const key = c.req.param('key')
    if (!key || key.length < 32) return c.json({ error: 'not found' }, 404)
    ensureTable()
    const hash = createHash('sha256').update(key).digest('hex')
    const existing = db.sqlite
      .prepare('SELECT owner, role, expires_at FROM api_keys WHERE key_hash = ? OR key = ?')
      .get(hash, key) as
      { owner?: string; role?: string | null; expires_at: number | null } | undefined
    if (!existing || !existing.owner) return c.json({ error: 'not found' }, 404)
    // Revoke old
    const now = Date.now()
    db.sqlite
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_hash = ? OR key = ?')
      .run(now, hash, key)
    // Credential lifecycle maps
    API_KEY_CREDENTIAL_ROLES.delete(hash)
    API_KEY_REVOKED_AT.set(hash, now)
    // Mint new with same owner/role
    const role = existing.role && isRole(existing.role) ? existing.role : 'operator'
    const newKey = randomBytes(48).toString('hex')
    const newKeyHash = createHash('sha256').update(newKey).digest('hex')
    const newKeyPrefix = newKey.slice(0, 12)
    const expiresAt = existing.expires_at ? existing.expires_at + (now - Date.now()) : null // preserve relative expiry
    db.sqlite
      .prepare(
        'INSERT INTO api_keys (key, key_hash, key_prefix, owner, role, expires_at, revoked_at, last_used_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        newKeyHash,
        newKeyHash,
        newKeyPrefix,
        existing.owner,
        role,
        expiresAt ?? null,
        null,
        null,
        Date.now(),
        'default',
      )
    API_KEY_OWNERS.set(newKeyHash, existing.owner)
    API_KEY_CREDENTIAL_ROLES.set(newKeyHash, role)
    API_KEY_EXPIRES_AT.set(newKeyHash, expiresAt)
    console.log(
      `[admin] rotate key for owner="${existing.owner}" role=${role} preview=${newKey.slice(0, 6)}…${newKey.slice(-4)}`,
    )
    return c.json(
      {
        key_prefix: newKeyPrefix,
        key_hash: true,
        owner: existing.owner,
        role,
        expiresAt,
        rotatedFrom: `${key.slice(0, 6)}…${key.slice(-4)}`,
      },
      201,
    )
  })

  // Queryable audit log (admin only) — DB mirror of file audit (Risk 2)
  app.get('/admin/audit', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const tool = c.req.query('tool')
    const decision = c.req.query('decision') as 'allow' | 'deny' | 'warn' | undefined
    const sessionID = c.req.query('sessionID') ?? c.req.query('session_id')
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? '50') || 50))
    // Ensure table exists (migrate may not have run on older DB)
    try {
      db.sqlite.exec(
        'CREATE TABLE IF NOT EXISTS audit_entries (id TEXT PRIMARY KEY, session_id TEXT, tool TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT, args TEXT, result TEXT, created_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS audit_entries_session_idx ON audit_entries(session_id); CREATE INDEX IF NOT EXISTS audit_entries_tool_idx ON audit_entries(tool); CREATE INDEX IF NOT EXISTS audit_entries_decision_idx ON audit_entries(decision); CREATE INDEX IF NOT EXISTS audit_entries_created_idx ON audit_entries(created_at);',
      )
    } catch {}
    let sql =
      'SELECT id, session_id as sessionID, tool, decision, reason, args, result, error, created_at as createdAt FROM audit_entries WHERE 1=1'
    const params: Array<string | number> = []
    if (tool) {
      sql += ' AND tool = ?'
      params.push(tool)
    }
    if (decision && ['allow', 'deny', 'warn'].includes(decision)) {
      sql += ' AND decision = ?'
      params.push(decision)
    }
    if (sessionID) {
      sql += ' AND session_id = ?'
      params.push(sessionID)
    }
    sql += ' ORDER BY created_at DESC LIMIT ?'
    params.push(limit)
    try {
      const rows = db.sqlite.prepare(sql).all(...params) as Array<Record<string, JsonValue>>
      // Parse JSON fields for convenience; redact on read as defense-in-depth
      // for rows stored before P3.5 redaction existed.
      const entries = rows.map((r) => {
        const parsed = {
          ...r,
          args: (() => {
            try {
              return r.args ? JSON.parse(r.args as string) : null
            } catch {
              return r.args
            }
          })(),
          result: (() => {
            try {
              return r.result ? JSON.parse(r.result as string) : null
            } catch {
              return r.result
            }
          })(),
        } as Record<string, JsonValue>
        return redactRowFields(parsed)
      })
      return c.json({ count: entries.length, entries })
    } catch (e) {
      return c.json({ error: String(e) }, 500)
    }
  })

  // ── P3.5 compliance ──────────────────────────────────────────────────
  // Violation report, retention sweep, and defense-in-depth redaction of the
  // audit read paths (rows written before redaction existed still get masked).
  //
  // Counting caveat: every tool call logs twice (guardrail pre-check at
  // guardrails.check + post-execution logResult in tools/registry.ts), so the
  // report exposes `rows` AND distinct `events` rather than pretending rows are
  // events.

  /** Defense-in-depth: mask secrets in rows stored before redaction was wired. */
  const redactMaybeJson = (v: JsonValue | undefined): JsonValue => {
    if (v === null || v === undefined) return null
    // Callers hand us either raw JSON text or an already-parsed value.
    let parsed: unknown = v
    if (typeof v === 'string') {
      try {
        parsed = JSON.parse(v)
      } catch {
        parsed = v
      }
    }
    return redactValue(parsed) as JsonValue
  }
  const redactRowFields = (r: Record<string, JsonValue>) => ({
    ...r,
    args: redactMaybeJson(r.args),
    result: redactMaybeJson(r.result),
    reason: typeof r.reason === 'string' ? redactText(r.reason) : r.reason,
  })

  app.get('/admin/compliance/violations', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const sinceDays = Number(c.req.query('days') ?? '30')
    const orgID = c.req.query('org')
    try {
      const report = await buildViolationReport(db, {
        sinceDays: Number.isFinite(sinceDays) ? Math.min(365, Math.max(1, sinceDays)) : 30,
        orgID: orgID ?? undefined,
        // Per-org scoping resolves each row's session → org (P3.3 tenancy).
        sessionOrg:
          orgID && deps.orgOfSession ? (sessionID) => deps.orgOfSession!(sessionID) : undefined,
      })
      return c.json({ report, orgID: orgID ?? null })
    } catch (e) {
      return c.json({ error: String(e) }, 500)
    }
  })

  app.post('/admin/compliance/retention', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const body = (await c.req.json().catch(() => ({}))) as {
      retentionDays?: unknown
      maxRows?: unknown
    }
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    const retentionDays = num(body?.retentionDays)
    const maxRows = num(body?.maxRows)
    const result = await applyRetention(db, { retentionDays, maxRows })
    return c.json({
      result,
      effectiveRetentionDays: resolveRetentionDays({ retentionDays }),
    })
  })

  app.get('/admin/compliance/retention', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const row = db.sqlite.prepare('SELECT COUNT(*) AS c FROM audit_entries').get() as
      { c: number } | undefined
    return c.json({
      effectiveRetentionDays: resolveRetentionDays(),
      autoRollback: autoRollbackEnabled(),
      totalRows: row?.c ?? 0,
      auditLogPath: getConfig().guardrails?.auditLogPath ?? './data/audit.log',
    })
  })

  // ── GET /admin/training/export — NDJSON of owner-approved sessions in the
  // agent-training format (slab1/mira-training-scripts, agent_data.py).
  // Admin only; redacted; session ids hashed; sessions with attachments or
  // tool errors are skipped and counted in the X-Skipped header.
  app.get('/admin/training/export', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const approvals = new TrainingApprovals(db)
    const limit = Math.min(10000, Math.max(1, Number(c.req.query('limit') ?? '10000') || 10000))
    const shouldDedupe = c.req.query('dedupe') !== '0'
    const records: TrainingRecord[] = []
    let skipped = 0
    for (const id of approvals.list(limit)) {
      const messages = await db.query.messages.findMany({
        where: (m, { eq }) => eq(m.sessionID, id),
        with: { parts: true },
        orderBy: (m, { asc }) => [asc(m.createdAt)],
      })
      const rec = sessionToTrainingRecord(id, messages as ExportMessage[])
      if (typeof rec === 'string') skipped++
      else records.push(rec)
    }
    const { records: finalRecords, duplicatesRemoved } = shouldDedupe
      ? deduplicateTrainingRecords(records)
      : { records, duplicatesRemoved: 0 }
    const lines = finalRecords.map((r) => JSON.stringify(r))
    return new Response(lines.length ? lines.join('\n') + '\n' : '', {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Exported': String(lines.length),
        'X-Skipped': String(skipped),
        'X-Duplicates-Removed': String(duplicatesRemoved),
      },
    })
  })

  // ── GET /admin/training/dpo — redacted DPO preference pairs from evolution
  // cycle outcomes (PROMOTED vs REJECTED/ROLLED_BACK/BLOCKED).
  app.get('/admin/training/dpo', (c) => {
    if (!isAdmin(c)) return deny(c)
    const limit = Math.min(1000, Math.max(1, Number(c.req.query('limit') ?? '500') || 500))
    let cycles: EvolutionOutcomeRecord[] = []
    try {
      const rows = (db.sqlite
        ?.prepare(
          'SELECT cycle_id, failure, target_file, patch, state, created_at FROM evolution_cycles ORDER BY created_at DESC LIMIT 2000',
        )
        .all() ?? []) as Array<{
        cycle_id: string
        failure: string
        target_file: string | null
        patch: string | null
        state: string
        created_at: number
      }>
      cycles = rows.map((r) => ({
        cycleId: r.cycle_id,
        failure: r.failure,
        targetFile: r.target_file,
        patch: r.patch,
        state: r.state,
        createdAt: r.created_at,
      }))
    } catch {
      cycles = []
    }
    const pairs = buildEvolutionPreferencePairs(cycles, limit)
    const lines = pairs.map((p) => JSON.stringify(p))
    return new Response(lines.length ? lines.join('\n') + '\n' : '', {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Exported': String(lines.length),
      },
    })
  })

  // ── GET /admin/audit/export (P3.2) — CSV/JSON download of the audit trail.
  // Same filters as GET /admin/audit; higher row cap for compliance exports.
  app.get('/admin/audit/export', async (c) => {
    if (!isAdmin(c)) return deny(c)
    const tool = c.req.query('tool')
    const decision = c.req.query('decision') as 'allow' | 'deny' | 'warn' | undefined
    const sessionID = c.req.query('sessionID') ?? c.req.query('session_id')
    const limit = Math.min(10000, Math.max(1, Number(c.req.query('limit') ?? '10000') || 10000))
    const format = (c.req.query('format') ?? 'csv').toLowerCase()
    try {
      db.sqlite.exec(
        'CREATE TABLE IF NOT EXISTS audit_entries (id TEXT PRIMARY KEY, session_id TEXT, tool TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT, args TEXT, result TEXT, created_at INTEGER NOT NULL);',
      )
    } catch {}
    let sql =
      'SELECT id, session_id, tool, decision, reason, args, result, error, created_at FROM audit_entries WHERE 1=1'
    const params: Array<string | number> = []
    if (tool) {
      sql += ' AND tool = ?'
      params.push(tool)
    }
    if (decision && ['allow', 'deny', 'warn'].includes(decision)) {
      sql += ' AND decision = ?'
      params.push(decision)
    }
    if (sessionID) {
      sql += ' AND session_id = ?'
      params.push(sessionID)
    }
    sql += ' ORDER BY created_at DESC LIMIT ?'
    params.push(limit)
    const rows = db.sqlite.prepare(sql).all(...params) as Array<{
      id: string
      session_id: string | null
      tool: string
      decision: string
      reason: string | null
      args: string | null
      result: string | null
      created_at: number
    }>
    const iso = (t: number) => new Date(t).toISOString()
    if (format === 'json') {
      // Redact on export too — rows written before P3.5 may hold raw secrets.
      const safeRows = rows.map((r) =>
        redactRowFields({
          ...(r as unknown as Record<string, JsonValue>),
          args: r.args,
          result: r.result,
        }),
      )
      return c.json(
        { exportedAt: iso(Date.now()), count: safeRows.length, entries: safeRows },
        200,
        {
          'Content-Disposition': `attachment; filename="mira-audit-${Date.now()}.json"`,
        },
      )
    }
    if (format !== 'csv') return c.json({ error: 'format must be csv or json' }, 400)
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v)
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const lines = ['timestamp,session_id,tool,decision,reason,result']
    for (const r of rows) {
      lines.push(
        [iso(r.created_at), r.session_id ?? '', r.tool, r.decision, r.reason ?? '', r.result ?? '']
          .map(esc)
          .join(','),
      )
    }
    return new Response(lines.join('\n') + '\n', {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="mira-audit-${Date.now()}.csv"`,
      },
    })
  })
}
