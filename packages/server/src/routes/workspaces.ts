import type { Hono } from 'hono'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import { getSessionCost } from '../gateway/subgateway.js'
import { createUnifiedDiff } from '../patching/diff.js'
import { revertSnapshot } from '../storage/snapshots.js'
import {
  getSnapshotStorageStats,
  pinSnapshot,
  pruneSnapshots,
} from '../storage/snapshot-gc.js'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'
import { entryReadableBy } from '../learning/knowledge.js'
import { createOwnerMemoryScope } from '../memory/scope.js'
import type { JsonValue } from '../types/index.js'

const MAX_CHANGE_AFTER_BYTES = 256 * 1024

export function mountWorkspacesRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: {
    db: MiraDB
    /** P3.3 tenancy: session ids the caller may read (owner or same org) */
    visibleSessionIDs?: (
      c: Hono<{ Variables: { requestID: string } }>['request'] extends never
        ? never
        : { req: { header: (n: string) => string | undefined } },
    ) => Promise<string[]>
    resolveOwner?: (t: string) => string | undefined
    resolveRole?: (t: string) => string | undefined
    bearerOf?: (h?: string) => string
    ownerOfSession?: (id: string) => Promise<string | null>
    orgOfSession?: (id: string) => Promise<string | null>
    orgOfOwner?: (owner: string | null | undefined) => string | undefined
    OWNERSHIP_ENABLED?: boolean | (() => boolean)
    bus?: Bus
  },
) {
  const { db } = deps

  /**
   * Session ids whose file snapshots the caller may see (P3.3 rule).
   * Returns null when tenancy is off — callers then behave as before (global).
   */
  const visibleSnapshotSessions = async (c: {
    req: { header: (n: string) => string | undefined }
  }): Promise<string[] | null> => {
    const on =
      typeof deps.OWNERSHIP_ENABLED === 'function'
        ? (deps.OWNERSHIP_ENABLED as () => boolean)()
        : !!deps.OWNERSHIP_ENABLED
    if (!on || !deps.ownerOfSession || !deps.resolveOwner) return null
    const caller = deps.resolveOwner(deps.bearerOf?.(c.req.header('Authorization')) ?? '')
    if (!caller) return []
    const ids = db.sqlite.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>
    const visible: string[] = []
    for (const { id } of ids) {
      const owner = await deps.ownerOfSession(id)
      if (owner === null || owner === caller) {
        visible.push(id)
        continue
      }
      const org = await deps.orgOfSession?.(id)
      if (org != null && deps.orgOfOwner?.(caller) === org) visible.push(id)
    }
    return visible
  }

  // GET /files — list unique files with latest snapshot timestamp and size
  app.get('/files', async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 1000)
    const sessions = await visibleSnapshotSessions(c)
    // Tenancy on: restrict to the caller's sessions; off: all rows (as before).
    const rows = (
      sessions
        ? db.sqlite
            .prepare(
              `SELECT fs.path, fs.created_at as modified, fs.content
             FROM file_snapshots fs
             WHERE fs.session_id IN (${sessions.map(() => '?').join(',') || "''"})
             AND fs.created_at = (
               SELECT MAX(f2.created_at) FROM file_snapshots f2
               WHERE f2.path = fs.path
                 AND f2.session_id IN (${sessions.map(() => '?').join(',') || "''"})
             )
             ORDER BY modified DESC LIMIT ?`,
            )
            .all(...sessions, ...sessions, limit)
        : db.sqlite
            .prepare(
              `
      SELECT fs.path, fs.created_at as modified, fs.content
      FROM file_snapshots fs
      JOIN (
        SELECT path, MAX(created_at) as max_created
        FROM file_snapshots
        GROUP BY path
      ) latest ON fs.path = latest.path AND fs.created_at = latest.max_created
      ORDER BY modified DESC
      LIMIT ?
    `,
            )
            .all(limit)
    ) as Array<{ path: string; modified: number; content: string | null }>

    const items = rows.map((r) => ({
      path: r.path,
      status: 'modified',
      size: r.content ? Buffer.byteLength(r.content, 'utf8') : 0,
      modified: r.modified,
    }))
    return c.json(items)
  })

  // GET /artifacts — real workspace artifacts (file parts, snapshots, and research reports)
  app.get('/artifacts', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '100', 10) || 100, 1), 500)
    const typeFilter = c.req.query('type')
    const sessions = await visibleSnapshotSessions(c)
    if (sessions && sessions.length === 0) return c.json([])

    const qs = sessions ? sessions.map(() => '?').join(',') : ''
    const artifacts: Array<{
      id: string
      type: 'file' | 'snapshot' | 'report'
      kind: string
      name: string
      path: string | null
      mimeType: string
      size: number
      sessionId: string | null
      messageId: string | null
      createdAt: number
    }> = []

    if (!typeFilter || typeFilter === 'file') {
      try {
        const partRows = (
          sessions
            ? db.sqlite
                .prepare(
                  `SELECT id, session_id, message_id, text, args, created_at
                   FROM parts
                   WHERE type = 'file' AND session_id IN (${qs})
                   ORDER BY created_at DESC LIMIT ?`,
                )
                .all(...sessions, limit)
            : db.sqlite
                .prepare(
                  `SELECT id, session_id, message_id, text, args, created_at
                   FROM parts
                   WHERE type = 'file'
                   ORDER BY created_at DESC LIMIT ?`,
                )
                .all(limit)
        ) as Array<{
          id: string
          session_id: string
          message_id: string
          text: string | null
          args: string | null
          created_at: number
        }>

        for (const r of partRows) {
          let meta: Record<string, unknown> = {}
          try {
            meta = r.args ? (JSON.parse(r.args) as Record<string, unknown>) : {}
          } catch {}
          const name = typeof meta.name === 'string' && meta.name ? meta.name : 'Attachment'
          const mimeType =
            typeof meta.mimeType === 'string' && meta.mimeType
              ? meta.mimeType
              : 'application/octet-stream'
          const kind = typeof meta.kind === 'string' && meta.kind ? meta.kind : 'file'
          const size =
            typeof meta.size === 'number' && Number.isFinite(meta.size)
              ? meta.size
              : r.text
                ? Buffer.byteLength(r.text, 'utf8')
                : 0
          artifacts.push({
            id: r.id,
            type: 'file',
            kind,
            name,
            path: typeof meta.path === 'string' ? meta.path : name,
            mimeType,
            size,
            sessionId: r.session_id,
            messageId: r.message_id,
            createdAt: r.created_at,
          })
        }
      } catch {}
    }

    if (!typeFilter || typeFilter === 'snapshot') {
      try {
        const snapRows = (
          sessions
            ? db.sqlite
                .prepare(
                  `SELECT id, session_id, message_id, path, content, created_at
                   FROM file_snapshots
                   WHERE session_id IN (${qs})
                   ORDER BY created_at DESC LIMIT ?`,
                )
                .all(...sessions, limit)
            : db.sqlite
                .prepare(
                  `SELECT id, session_id, message_id, path, content, created_at
                   FROM file_snapshots
                   ORDER BY created_at DESC LIMIT ?`,
                )
                .all(limit)
        ) as Array<{
          id: string
          session_id: string
          message_id: string | null
          path: string
          content: string | null
          created_at: number
        }>

        for (const r of snapRows) {
          artifacts.push({
            id: r.id,
            type: 'snapshot',
            kind: r.content == null ? 'deleted-snapshot' : 'snapshot',
            name: basename(r.path) || r.path,
            path: r.path,
            mimeType: 'text/plain',
            size: r.content ? Buffer.byteLength(r.content, 'utf8') : 0,
            sessionId: r.session_id,
            messageId: r.message_id,
            createdAt: r.created_at,
          })
        }
      } catch {}
    }

    if (!typeFilter || typeFilter === 'report') {
      try {
        const reportRows = (
          sessions
            ? db.sqlite
                .prepare(
                  `SELECT id, session_id, branch_session_id, mode, query, report_markdown, created_at, completed_at
                   FROM research_runs
                   WHERE report_markdown IS NOT NULL AND report_markdown != ''
                     AND (session_id IN (${qs}) OR branch_session_id IN (${qs}))
                   ORDER BY COALESCE(completed_at, created_at) DESC LIMIT ?`,
                )
                .all(...sessions, ...sessions, limit)
            : db.sqlite
                .prepare(
                  `SELECT id, session_id, branch_session_id, mode, query, report_markdown, created_at, completed_at
                   FROM research_runs
                   WHERE report_markdown IS NOT NULL AND report_markdown != ''
                   ORDER BY COALESCE(completed_at, created_at) DESC LIMIT ?`,
                )
                .all(limit)
        ) as Array<{
          id: string
          session_id: string | null
          branch_session_id: string | null
          mode: string | null
          query: string
          report_markdown: string
          created_at: number
          completed_at: number | null
        }>

        for (const r of reportRows) {
          artifacts.push({
            id: r.id,
            type: 'report',
            kind: r.mode ?? 'deep-investigation',
            name: r.query.trim().slice(0, 120) || 'Research Report',
            path: null,
            mimeType: 'text/markdown',
            size: Buffer.byteLength(r.report_markdown, 'utf8'),
            sessionId: r.session_id ?? r.branch_session_id,
            messageId: null,
            createdAt: r.completed_at ?? r.created_at,
          })
        }
      } catch {}
    }

    artifacts.sort((a, b) => b.createdAt - a.createdAt)
    return c.json(artifacts.slice(0, limit))
  })

  type SnapshotChangeRow = {
    id: string
    session_id: string
    message_id: string | null
    path: string
    content: string | null
    created_at: number
    rowid?: number
  }

  const readConfinedCurrentFile = (
    rawPath: string,
    sessionCwd: string | null | undefined,
    diskCache: Map<string, { status: 'ok'; content: string } | { status: 'deleted' | 'unavailable' }>,
  ): { status: 'ok'; content: string } | { status: 'deleted' | 'unavailable' } => {
    const workspace = sessionCwd?.trim() || process.cwd()
    const candidate = isAbsolute(rawPath) ? rawPath : resolve(workspace, rawPath)
    const cacheKey = `${workspace}\0${candidate}`
    const cached = diskCache.get(cacheKey)
    if (cached) return cached

    const safePath = safeWorkspacePath(candidate, workspace)
    if (!safePath) {
      const res = { status: 'unavailable' as const }
      diskCache.set(cacheKey, res)
      return res
    }
    if (!existsSync(safePath)) {
      const res = { status: 'deleted' as const }
      diskCache.set(cacheKey, res)
      return res
    }
    try {
      const st = statSync(safePath)
      if (!st.isFile() || st.size > MAX_CHANGE_AFTER_BYTES) {
        const res = { status: 'unavailable' as const }
        diskCache.set(cacheKey, res)
        return res
      }
      const buf = readFileSync(safePath)
      const checkLen = Math.min(buf.length, 4096)
      for (let i = 0; i < checkLen; i++) {
        if (buf[i] === 0) {
          const res = { status: 'unavailable' as const }
          diskCache.set(cacheKey, res)
          return res
        }
      }
      const res = { status: 'ok' as const, content: buf.toString('utf-8') }
      diskCache.set(cacheKey, res)
      return res
    } catch {
      const res = { status: 'unavailable' as const }
      diskCache.set(cacheKey, res)
      return res
    }
  }

  const hydrateChangeEntries = (rows: SnapshotChangeRow[]) => {
    if (rows.length === 0) return []

    const sessionIDs = [...new Set(rows.map((r) => r.session_id).filter(Boolean))]
    const sessionFacts = new Map<
      string,
      { agent: string | null; cwd: string | null; verification: string | null }
    >()
    const timelineByKey = new Map<
      string,
      Array<{ id: string; content: string | null; created_at: number; rowid: number }>
    >()

    if (sessionIDs.length > 0 && db.sqlite) {
      try {
        const qs = sessionIDs.map(() => '?').join(',')
        const sessRows = db.sqlite
          .prepare(`SELECT id, agent, cwd FROM sessions WHERE id IN (${qs})`)
          .all(...sessionIDs) as Array<{ id: string; agent: string | null; cwd: string | null }>
        for (const r of sessRows) {
          sessionFacts.set(r.id, { agent: r.agent, cwd: r.cwd, verification: null })
        }

        // Load verification state per session (worst-state-wins across jobs)
        const jobRows = db.sqlite
          .prepare(
            `SELECT parent_session_id, verification_state FROM jobs WHERE parent_session_id IN (${qs})`,
          )
          .all(...sessionIDs) as Array<{
          parent_session_id: string
          verification_state: string | null
        }>
        const rank: Record<string, number> = {
          FAILED_VERIFICATION: 3,
          PARTIALLY_VERIFIED: 2,
          VERIFIED: 1,
          UNVERIFIED: 0,
        }
        for (const j of jobRows) {
          const cur = sessionFacts.get(j.parent_session_id)
          if (!cur || !j.verification_state) continue
          const next = rank[j.verification_state] ?? 0
          const prev = rank[cur.verification ?? 'UNVERIFIED'] ?? 0
          if (next > prev) cur.verification = j.verification_state
        }

        // Load chronological snapshot chains for touched sessions to compute real `after`
        // when multiple edits happened to the same file.
        const chainRows = db.sqlite
          .prepare(
            `SELECT id, session_id, path, content, created_at, rowid
             FROM file_snapshots
             WHERE session_id IN (${qs})
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(...sessionIDs) as Array<{
          id: string
          session_id: string
          path: string
          content: string | null
          created_at: number
          rowid: number
        }>
        for (const cr of chainRows) {
          const key = `${cr.session_id}\0${cr.path}`
          let list = timelineByKey.get(key)
          if (!list) {
            list = []
            timelineByKey.set(key, list)
          }
          list.push(cr)
        }
      } catch {}
    }

    const diskCache = new Map<
      string,
      { status: 'ok'; content: string } | { status: 'deleted' | 'unavailable' }
    >()

    return rows.map((s) => {
      const hasContent = s.content !== null && s.content !== undefined
      const type = hasContent ? 'update' : 'create'
      const before = s.content ?? ''
      const facts = s.session_id ? sessionFacts.get(s.session_id) : undefined

      // Resolve `after`: prefer next chronological snapshot's pre-image, else current file on disk.
      let after: string | null = hasContent ? '' : null
      let afterResolved = false
      let deletedOnDisk = false
      const chain = timelineByKey.get(`${s.session_id}\0${s.path}`)
      if (chain) {
        const idx = chain.findIndex((entry) => entry.id === s.id)
        if (idx >= 0 && idx + 1 < chain.length) {
          const nextSnap = chain[idx + 1]!
          after = nextSnap.content
          afterResolved = nextSnap.content !== null
          // A subsequent snapshot with content === null means the file did not exist
          // right before that later mutation (creation/re-creation), not necessarily
          // that it is deleted now. Fall through to the disk check for accurate state.
        }
      }

      if (!afterResolved && !deletedOnDisk) {
        const disk = readConfinedCurrentFile(s.path, facts?.cwd, diskCache)
        if (disk.status === 'ok') {
          after = disk.content
          afterResolved = true
        } else if (disk.status === 'deleted') {
          deletedOnDisk = true
          after = null
        }
      }

      const cleanPath = s.path.replace(/^\/+/, '') || s.path
      let diff = ''
      if (type === 'create') {
        if (afterResolved && typeof after === 'string') {
          diff = createUnifiedDiff(s.path, '', after, { isCreation: true })
        } else if (deletedOnDisk) {
          diff = `--- /dev/null\n+++ b/${cleanPath}\n(created file was later deleted or reverted)\n`
        } else {
          diff = `--- /dev/null\n+++ b/${cleanPath}\n+ new file created\n`
        }
      } else {
        if (afterResolved && typeof after === 'string') {
          diff =
            after === before
              ? `--- a/${cleanPath}\n+++ b/${cleanPath}\n(no net changes vs current file)`
              : createUnifiedDiff(s.path, before, after)
        } else if (deletedOnDisk) {
          diff = createUnifiedDiff(s.path, before, '', { isDeletion: true })
        } else {
          const preview = before.slice(0, 200).replace(/\n/g, '\\n')
          diff = `--- a/${cleanPath} (pre-change snapshot)\n- ${preview}${before.length > 200 ? '…' : ''}`
        }
      }

      return {
        id: s.id,
        path: s.path,
        type,
        diff,
        createdAt: s.created_at,
        sessionId: s.session_id,
        messageId: s.message_id,
        before,
        after,
        snapshot: s.id,
        agent: facts?.agent ?? null,
        verification: facts?.verification ?? null,
        tools: null,
        tests: null,
        rollback: s.id ? 'available' : null,
        approval: null,
      }
    })
  }

  // GET /changes — list recent file snapshots with real unified diffs and post-change content
  app.get('/changes', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 500)
    const sessionFilter = c.req.query('sessionId')?.trim() || null
    const typeFilter = c.req.query('type')?.trim() || null
    const searchQuery = c.req.query('q')?.trim().toLowerCase() || null

    const visibleSessions = await visibleSnapshotSessions(c)
    let scopedSessions: string[] | null = visibleSessions
    if (sessionFilter) {
      if (visibleSessions !== null) {
        scopedSessions = visibleSessions.includes(sessionFilter) ? [sessionFilter] : []
      } else {
        scopedSessions = [sessionFilter]
      }
    }

    if (scopedSessions && scopedSessions.length === 0) {
      return c.json([])
    }

    const clauses: string[] = []
    const params: Array<string | number> = []
    if (scopedSessions) {
      clauses.push(`session_id IN (${scopedSessions.map(() => '?').join(',')})`)
      params.push(...scopedSessions)
    }
    if (typeFilter === 'create') {
      clauses.push('content IS NULL')
    } else if (typeFilter === 'update') {
      clauses.push('content IS NOT NULL')
    }
    if (searchQuery) {
      clauses.push('LOWER(path) LIKE ?')
      params.push(`%${searchQuery}%`)
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db.sqlite
      .prepare(
        `SELECT id, session_id, message_id, path, content, created_at, rowid
         FROM file_snapshots
         ${whereSql}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params, limit) as SnapshotChangeRow[]

    return c.json(hydrateChangeEntries(rows))
  })

  // GET /changes/:id — inspect a single file snapshot change entry
  app.get('/changes/:id', async (c) => {
    const id = c.req.param('id')?.trim()
    if (!id) return c.json({ error: 'change id required' }, 400)
    const row = db.sqlite
      .prepare(
        `SELECT id, session_id, message_id, path, content, created_at, rowid
         FROM file_snapshots WHERE id = ?`,
      )
      .get(id) as SnapshotChangeRow | undefined
    if (!row) return c.json({ error: 'change not found' }, 404)

    const sessions = await visibleSnapshotSessions(c)
    if (sessions !== null && !sessions.includes(row.session_id)) {
      return c.json({ error: 'change not found' }, 404)
    }

    const hydrated = hydrateChangeEntries([row])
    return c.json(hydrated[0])
  })

  // POST /changes/:id/revert — snapshot-scoped rewind (restores pre-image or removes created file)
  app.post('/changes/:id/revert', async (c) => {
    const token = deps.bearerOf?.(c.req.header('Authorization')) ?? ''
    if (deps.resolveRole?.(token) === 'viewer') {
      return c.json({ ok: false, error: 'Viewer role cannot revert file changes' }, 403)
    }

    const id = c.req.param('id')?.trim()
    if (!id) return c.json({ ok: false, error: 'change id required' }, 400)
    const row = db.sqlite
      .prepare(`SELECT id, session_id, path FROM file_snapshots WHERE id = ?`)
      .get(id) as { id: string; session_id: string; path: string } | undefined
    if (!row) return c.json({ ok: false, error: 'change not found' }, 404)

    const sessions = await visibleSnapshotSessions(c)
    if (sessions !== null && !sessions.includes(row.session_id)) {
      return c.json({ ok: false, error: 'change not found' }, 404)
    }

    let force = false
    try {
      const body = (await c.req.json()) as { force?: unknown } | null
      if (body && body.force === true) force = true
    } catch {
      // Optional JSON body; ignore empty/non-JSON POSTs.
    }

    try {
      const outcome = revertSnapshot(db, row.session_id, { snapshotID: id, force })
      if (!outcome.reverted) {
        const status = outcome.code === 'NEWER_SNAPSHOT_EXISTS' ? 409 : 400
        return c.json(
          {
            ok: false,
            error: outcome.reason ?? 'revert failed',
            ...(outcome.code ? { code: outcome.code } : {}),
            ...(outcome.newerSnapshotID ? { newerSnapshotId: outcome.newerSnapshotID } : {}),
          },
          status,
        )
      }
      deps.bus?.publish({
        type: 'session.updated',
        sessionID: row.session_id,
        payload: { revertedSnapshotId: id, path: outcome.reverted.path },
        timestamp: Date.now(),
      })
      return c.json({
        ok: true,
        id,
        sessionId: row.session_id,
        path: outcome.reverted.path,
        existedBefore: outcome.reverted.existedBefore,
        action: outcome.reverted.existedBefore ? 'restored' : 'deleted',
      })
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      )
    }
  })

  // POST /changes/:id/pin — manually pin/unpin a snapshot to override automatic GC
  app.post('/changes/:id/pin', async (c) => {
    const token = deps.bearerOf?.(c.req.header('Authorization')) ?? ''
    if (deps.resolveRole?.(token) === 'viewer') {
      return c.json({ ok: false, error: 'Viewer role cannot modify snapshot pins' }, 403)
    }

    const id = c.req.param('id')?.trim()
    if (!id) return c.json({ ok: false, error: 'change id required' }, 400)
    const row = db.sqlite
      .prepare(`SELECT id, session_id FROM file_snapshots WHERE id = ?`)
      .get(id) as { id: string; session_id: string } | undefined
    if (!row) return c.json({ ok: false, error: 'change not found' }, 404)

    const sessions = await visibleSnapshotSessions(c)
    if (sessions !== null && !sessions.includes(row.session_id)) {
      return c.json({ ok: false, error: 'change not found' }, 404)
    }

    let pinned = true
    try {
      const body = (await c.req.json()) as { pinned?: unknown } | null
      if (body && typeof body.pinned === 'boolean') pinned = body.pinned
    } catch {
      // Optional body defaults to pinning the snapshot.
    }

    const ok = pinSnapshot(db, id, pinned)
    return c.json({ ok, id, sessionId: row.session_id, pinned })
  })

  // GET /snapshots/stats — live snapshot storage usage and pin counts
  app.get('/snapshots/stats', async (c) => {
    const token = deps.bearerOf?.(c.req.header('Authorization')) ?? ''
    const role = deps.resolveRole?.(token)
    if (deps.resolveRole && role !== 'admin' && role !== 'operator') {
      return c.json({ error: 'Admin or operator role required' }, 403)
    }
    return c.json(getSnapshotStorageStats(db))
  })

  // POST /snapshots/gc — run snapshot retention & LRU garbage collection on demand
  app.post('/snapshots/gc', async (c) => {
    const token = deps.bearerOf?.(c.req.header('Authorization')) ?? ''
    const role = deps.resolveRole?.(token)
    if (deps.resolveRole && role !== 'admin' && role !== 'operator') {
      return c.json({ ok: false, error: 'Admin or operator role required' }, 403)
    }
    let body: {
      dryRun?: boolean
      retentionDays?: number
      perSessionCap?: number
      maxTotalBytes?: number
      vacuum?: boolean
    } = {}
    try {
      const parsed = (await c.req.json()) as typeof body | null
      if (parsed && typeof parsed === 'object') body = parsed
    } catch {
      // Optional JSON body
    }
    const report = pruneSnapshots(db, {
      dryRun: body.dryRun === true,
      ...(typeof body.retentionDays === 'number' && Number.isFinite(body.retentionDays) && body.retentionDays >= 0
        ? { retentionMs: Math.floor(body.retentionDays * 24 * 60 * 60 * 1000) }
        : {}),
      ...(typeof body.perSessionCap === 'number' && Number.isFinite(body.perSessionCap) && body.perSessionCap >= 0
        ? { perSessionCap: Math.floor(body.perSessionCap) }
        : {}),
      ...(typeof body.maxTotalBytes === 'number' && Number.isFinite(body.maxTotalBytes) && body.maxTotalBytes >= 0
        ? { maxTotalBytes: Math.floor(body.maxTotalBytes) }
        : {}),
      vacuum: body.vacuum === true,
    })
    return c.json({ ok: true, report })
  })

  // GET /cost — aggregated persisted + live gateway spend and usage breakdown
  app.get('/cost', async (c) => {
    const sessions = await visibleSnapshotSessions(c)
    if (sessions && sessions.length === 0) {
      return c.json({
        total: 0,
        tokensIn: 0,
        tokensOut: 0,
        sessions: 0,
        missions: 0,
        breakdown: [],
      })
    }

    const qs = sessions ? sessions.map(() => '?').join(',') : ''
    let sessionRows: Array<{
      id: string
      model: string | null
      provider: string | null
      tokens_in: number | null
      tokens_out: number | null
      cost_usd: number | null
      parent_id: string | null
      branch_kind: string | null
    }> = []

    try {
      sessionRows = (
        sessions
          ? db.sqlite
              .prepare(
                `SELECT id, model, provider, tokens_in, tokens_out, cost_usd, parent_id, branch_kind
                 FROM sessions
                 WHERE id IN (${qs})`,
              )
              .all(...sessions)
          : db.sqlite
              .prepare(
                `SELECT id, model, provider, tokens_in, tokens_out, cost_usd, parent_id, branch_kind
                 FROM sessions`,
              )
              .all()
      ) as typeof sessionRows
    } catch {}

    let total = 0
    let totalTokensIn = 0
    let totalTokensOut = 0
    const byModel = new Map<
      string,
      {
        provider: string
        model: string
        costUSD: number
        tokensIn: number
        tokensOut: number
        sessions: number
      }
    >()

    for (const row of sessionRows) {
      const live = getSessionCost(row.id)
      const costUSD = Math.max(Number(row.cost_usd ?? 0) || 0, live.costUSD)
      const tokensIn = Math.max(Number(row.tokens_in ?? 0) || 0, live.inputTokens)
      const tokensOut = Math.max(Number(row.tokens_out ?? 0) || 0, live.outputTokens)
      total += costUSD
      totalTokensIn += tokensIn
      totalTokensOut += tokensOut

      const provider = row.provider || 'unknown'
      const model = row.model || 'unknown'
      const key = `${provider}::${model}`
      const cur = byModel.get(key) ?? {
        provider,
        model,
        costUSD: 0,
        tokensIn: 0,
        tokensOut: 0,
        sessions: 0,
      }
      cur.costUSD += costUSD
      cur.tokensIn += tokensIn
      cur.tokensOut += tokensOut
      cur.sessions += 1
      byModel.set(key, cur)
    }

    let missionCount = 0
    const trackedChildSessions = new Set<string>()
    try {
      const jobRows = (
        sessions
          ? db.sqlite
              .prepare(
                `SELECT id, child_session_id FROM jobs WHERE parent_session_id IN (${qs})`,
              )
              .all(...sessions)
          : db.sqlite.prepare(`SELECT id, child_session_id FROM jobs`).all()
      ) as Array<{ id: string; child_session_id: string | null }>
      missionCount += jobRows.length
      for (const j of jobRows) {
        if (j.child_session_id) trackedChildSessions.add(j.child_session_id)
      }
    } catch {}

    for (const row of sessionRows) {
      const isBranchMission =
        row.parent_id != null || row.branch_kind === 'research' || row.branch_kind === 'fanout'
      if (isBranchMission && !trackedChildSessions.has(row.id)) {
        missionCount += 1
      }
    }

    const roundUsd = (n: number) => Math.round(n * 1_000_000) / 1_000_000
    const breakdown = [...byModel.values()]
      .map((entry) => ({
        ...entry,
        costUSD: roundUsd(entry.costUSD),
      }))
      .sort((a, b) => b.costUSD - a.costUSD || b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut))

    return c.json({
      total: roundUsd(total),
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      sessions: sessionRows.length,
      missions: missionCount,
      breakdown,
    })
  })

  // GET /missions — real multi-agent / subagent / branch mission summaries
  app.get('/missions', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 200)
    const statusFilter = c.req.query('status')
    const sessions = await visibleSnapshotSessions(c)
    if (sessions && sessions.length === 0) return c.json([])

    const qs = sessions ? sessions.map(() => '?').join(',') : ''
    type SessionMetaRow = {
      id: string
      title: string
      agent: string | null
      model: string | null
      provider: string | null
      parent_id: string | null
      branch_kind: string | null
      tokens_in: number | null
      tokens_out: number | null
      cost_usd: number | null
      created_at: number
      updated_at: number
    }
    type JobMetaRow = {
      id: string
      parent_session_id: string
      child_session_id: string | null
      agent: string | null
      prompt: string
      status: string
      verification_state: string | null
      created_at: number
      updated_at: number
    }

    let sessionRows: SessionMetaRow[] = []
    let jobRows: JobMetaRow[] = []

    try {
      sessionRows = (
        sessions
          ? db.sqlite
              .prepare(
                `SELECT id, title, agent, model, provider, parent_id, branch_kind, tokens_in, tokens_out, cost_usd, created_at, updated_at
                 FROM sessions
                 WHERE id IN (${qs})`,
              )
              .all(...sessions)
          : db.sqlite
              .prepare(
                `SELECT id, title, agent, model, provider, parent_id, branch_kind, tokens_in, tokens_out, cost_usd, created_at, updated_at
                 FROM sessions`,
              )
              .all()
      ) as SessionMetaRow[]
    } catch {}

    try {
      jobRows = (
        sessions
          ? db.sqlite
              .prepare(
                `SELECT id, parent_session_id, child_session_id, agent, prompt, status, verification_state, created_at, updated_at
                 FROM jobs
                 WHERE parent_session_id IN (${qs})
                 ORDER BY updated_at DESC`,
              )
              .all(...sessions)
          : db.sqlite
              .prepare(
                `SELECT id, parent_session_id, child_session_id, agent, prompt, status, verification_state, created_at, updated_at
                 FROM jobs
                 ORDER BY updated_at DESC`,
              )
              .all()
      ) as JobMetaRow[]
    } catch {}

    const sessionById = new Map(sessionRows.map((s) => [s.id, s]))
    const jobsByParent = new Map<string, JobMetaRow[]>()
    for (const j of jobRows) {
      const list = jobsByParent.get(j.parent_session_id) ?? []
      list.push(j)
      jobsByParent.set(j.parent_session_id, list)
    }

    const childrenByParent = new Map<string, SessionMetaRow[]>()
    for (const s of sessionRows) {
      if (!s.parent_id) continue
      const list = childrenByParent.get(s.parent_id) ?? []
      list.push(s)
      childrenByParent.set(s.parent_id, list)
    }

    const missionRootIDs = new Set<string>()
    for (const parentId of jobsByParent.keys()) missionRootIDs.add(parentId)
    for (const parentId of childrenByParent.keys()) missionRootIDs.add(parentId)
    for (const s of sessionRows) {
      if (!s.parent_id && (s.branch_kind === 'research' || s.branch_kind === 'fanout')) {
        missionRootIDs.add(s.id)
      }
    }

    const verificationRank: Record<string, number> = {
      FAILED_VERIFICATION: 3,
      PARTIALLY_VERIFIED: 2,
      VERIFIED: 1,
      UNVERIFIED: 0,
    }
    const roundUsd = (n: number) => Math.round(n * 1_000_000) / 1_000_000

    const missions = [...missionRootIDs].map((rootId) => {
      const root = sessionById.get(rootId)
      const rootJobs = jobsByParent.get(rootId) ?? []
      const childSessions = childrenByParent.get(rootId) ?? []

      const childSessionIDs = new Set<string>(childSessions.map((c) => c.id))
      for (const j of rootJobs) {
        if (j.child_session_id) childSessionIDs.add(j.child_session_id)
      }

      const activeJobs = rootJobs.filter((j) => j.status === 'running').length
      const completedJobs = rootJobs.filter((j) => j.status === 'completed').length
      const failedJobs = rootJobs.filter((j) => j.status === 'failed').length
      const cancelledJobs = rootJobs.filter((j) => j.status === 'cancelled').length

      let status: 'running' | 'completed' | 'failed' | 'cancelled' | 'idle' = 'idle'
      if (activeJobs > 0) status = 'running'
      else if (failedJobs > 0) status = 'failed'
      else if (rootJobs.length > 0 && cancelledJobs === rootJobs.length) status = 'cancelled'
      else if (completedJobs > 0 || rootJobs.length > 0 || childSessionIDs.size > 0)
        status = 'completed'

      let verification: string | null = null
      for (const j of rootJobs) {
        if (!j.verification_state) continue
        const next = verificationRank[j.verification_state] ?? 0
        const prev = verificationRank[verification ?? 'UNVERIFIED'] ?? -1
        if (next > prev) verification = j.verification_state
      }

      let costUSD = 0
      let tokensIn = 0
      let tokensOut = 0
      const costSessionIDs = new Set<string>([rootId, ...childSessionIDs])
      for (const sid of costSessionIDs) {
        const sRow = sessionById.get(sid)
        const live = getSessionCost(sid)
        costUSD += Math.max(Number(sRow?.cost_usd ?? 0) || 0, live.costUSD)
        tokensIn += Math.max(Number(sRow?.tokens_in ?? 0) || 0, live.inputTokens)
        tokensOut += Math.max(Number(sRow?.tokens_out ?? 0) || 0, live.outputTokens)
      }

      const timestamps: number[] = []
      if (root) {
        timestamps.push(root.created_at, root.updated_at)
      }
      for (const j of rootJobs) {
        timestamps.push(j.created_at, j.updated_at)
      }
      for (const child of childSessions) {
        timestamps.push(child.created_at, child.updated_at)
      }
      const createdAt = timestamps.length ? Math.min(...timestamps) : Date.now()
      const updatedAt = timestamps.length ? Math.max(...timestamps) : createdAt

      return {
        id: rootId,
        sessionId: rootId,
        title: root?.title || rootJobs[0]?.prompt.slice(0, 80) || 'Mission',
        agent: root?.agent ?? rootJobs[0]?.agent ?? null,
        status,
        verification,
        jobCount: rootJobs.length,
        activeJobs,
        completedJobs,
        failedJobs,
        childCount: childSessionIDs.size,
        costUSD: roundUsd(costUSD),
        tokensIn,
        tokensOut,
        createdAt,
        updatedAt,
      }
    })

    const filtered = statusFilter ? missions.filter((m) => m.status === statusFilter) : missions
    filtered.sort((a, b) => b.updatedAt - a.updatedAt)
    return c.json(filtered.slice(0, limit))
  })

  // GET /memory — real knowledge_entries, scoped with the same MemoryScope rule
  // as GET /knowledge/graph so private/owner/workspace entries never leak.
  app.get('/memory', async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 500)
    const tier = c.req.query('tier')
    const token = deps.bearerOf
      ? deps.bearerOf(c.req.header('Authorization'))
      : (() => {
          const raw = c.req.header('Authorization') ?? ''
          return raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw.trim()
        })()
    const caller = token ? deps.resolveOwner?.(token) : undefined
    const tenancyOn =
      typeof deps.OWNERSHIP_ENABLED === 'function'
        ? (deps.OWNERSHIP_ENABLED as () => boolean)()
        : !!deps.OWNERSHIP_ENABLED
    if (tenancyOn && deps.resolveOwner && !caller) {
      return c.json([])
    }
    const readerScope = caller ? createOwnerMemoryScope(caller) : undefined
    const fetchLimit = Math.min(limit * 4, 2000)
    try {
      const rows = db.sqlite
        .prepare(
          `SELECT id, tier, source, title, content, tags, metadata, created_at, updated_at
             FROM knowledge_entries
             ${tier ? 'WHERE tier = ?' : ''}
             ORDER BY created_at DESC LIMIT ?`,
        )
        .all(...(tier ? [tier, fetchLimit] : [fetchLimit])) as Array<{
        id: string
        tier: string | null
        source: string | null
        title: string | null
        content: string
        tags: string | null
        metadata: string | null
        created_at: number
        updated_at: number | null
      }>
      const parse = (raw: string | null): string[] => {
        if (!raw) return []
        try {
          const v = JSON.parse(raw)
          return Array.isArray(v) ? v.map(String) : []
        } catch {
          return []
        }
      }
      const visible: Array<Record<string, unknown>> = []
      for (const r of rows) {
        let meta: Record<string, JsonValue> = {}
        try {
          const parsed = r.metadata ? JSON.parse(r.metadata) : {}
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            meta = parsed as Record<string, JsonValue>
          }
        } catch {}
        if (!entryReadableBy({ metadata: meta }, readerScope)) continue
        const provenance = typeof meta.provenance === 'string' ? meta.provenance : 'unverified'
        const confidence = typeof meta.confidence === 'number' ? meta.confidence : 0.5
        visible.push({
          id: r.id,
          tier: r.tier ?? 'semantic',
          source: r.source ?? 'user',
          title: r.title ?? r.content.slice(0, 80),
          content: r.content,
          tags: parse(r.tags),
          provenance,
          confidence,
          createdAt: r.created_at,
          updatedAt: r.updated_at ?? r.created_at,
        })
        if (visible.length >= limit) break
      }
      return c.json(visible)
    } catch {
      // A missing table must degrade to "no memories", not a 500.
      return c.json([])
    }
  })
}
