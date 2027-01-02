import { TrainingApprovals } from '../learning/training-export.js'
import {
  SessionAutonomyStore,
  buildSessionGovernanceSnapshot,
  isSessionAutonomyMode,
} from '../session/autonomy.js'
import { isEnforceEnabled } from '../guardrails/index.js'
import type { Role } from '../auth/roles.js'
import type { Hono, Context } from 'hono'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import type { SessionPrompt } from '../session/prompt.js'
import { getJob, listJobs, cancelJob } from '../tools/task.js'
import type { JsonValue } from '../types/index.js'
import type { TodoStatus, TodoPriority } from '../types/index.js'
import { isKnownAgent } from '../agents/templates.js'
import { z } from 'zod'
import { remapImportedSnapshotPath } from '../storage/snapshot-paths.js'
import { desc, eq } from 'drizzle-orm'
import { sessions } from '../storage/schema.js'
import { sessionVisibleTo as sessionVisibleToRow } from '../auth/session-access.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import {
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from '../workspace/permissions.js'

/** Typed session row — mirrors the Drizzle `sessions` schema. */
interface SessionRow {
  id: string
  title: string
  model: string
  provider: string
  createdAt: number
  updatedAt: number
  parentID: string | null
  agent: string | null
  ownerID: string | null
  orgID: string | null
  tokensIn: number | null
  tokensOut: number | null
  costUsd: number | null
  cwd: string | null
  projectId: string | null
  workspaceId?: string | null
  selectedWorkingDirectory?: string | null
}

/** Zod schema for POST /session body validation. */
const createSessionSchema = z.object({
  model: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
  agent: z.string().min(1).max(100).optional(),
  parentID: z.string().min(1).optional(),
  cwd: z.string().optional(),
  projectId: z.string().optional(),
  projectName: z.string().min(1).max(200).optional(),
  targetFolder: z.string().max(500).optional(),
  workspaceId: z.string().min(1).optional(),
  allocateWorkspace: z.boolean().optional(),
})

const forkSessionSchema = z.object({
  messageID: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
  branchKind: z.enum(['conversation', 'research', 'fanout']).optional(),
  hypothesisLabel: z.string().max(120).optional(),
})

/** Zod schemas for the versioned session export/import envelope (P2-2). */
const exportPartSchema = z
  .object({
    type: z.string(),
    text: z.string().nullable().optional(),
    tool: z.string().nullable().optional(),
    toolCallID: z.string().nullable().optional(),
    args: z.custom<JsonValue>().nullable().optional(),
    result: z.custom<JsonValue>().nullable().optional(),
    isError: z.boolean().nullable().optional(),
    createdAt: z.number().nullable().optional(),
  })
  .passthrough()

const exportMessageSchema = z
  .object({
    role: z.string(),
    createdAt: z.number().nullable().optional(),
    parts: z.array(exportPartSchema).optional(),
  })
  .passthrough()

const exportTodoSchema = z
  .object({
    content: z.string().min(1).max(2000),
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']).optional(),
    priority: z.enum(['high', 'medium', 'low']).optional(),
    createdAt: z.number().nullable().optional(),
  })
  .passthrough()

const exportSnapshotSchema = z
  .object({
    path: z.string(),
    messageID: z.string().nullable().optional(),
    content: z.string().nullable().optional(),
    createdAt: z.number().nullable().optional(),
  })
  .passthrough()

const sessionImportSchema = z
  .object({
    // New envelope marker. Absent (or the legacy "0.1.0" string) = legacy body.
    version: z.unknown().optional(),
    session: z
      .object({
        title: z.string().max(200).nullable().optional(),
        model: z.string().min(1).nullable().optional(),
        agent: z.string().max(100).nullable().optional(),
        parentID: z.string().nullable().optional(),
        cwd: z.string().nullable().optional(),
        projectId: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
    messages: z.array(exportMessageSchema).optional(),
    todos: z.array(exportTodoSchema).optional(),
    snapshots: z.array(exportSnapshotSchema).optional(),
    // Legacy top-level aliases (pre-envelope import bodies)
    title: z.string().max(200).nullable().optional(),
    model: z.string().min(1).nullable().optional(),
    agent: z.string().max(100).nullable().optional(),
  })
  .passthrough()

function requireId(c: Context): string | null {
  const v = c.req.param('id')
  return v && v.length > 0 ? v : null
}

export function mountSessionRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: {
    db: MiraDB
    bus: Bus
    prompt: SessionPrompt
    authorizedSession: (id: string, c: Context) => Promise<SessionRow | null>
    ownerOfSession: (id: string) => Promise<string | null>
    /** Org of an owner from the live membership map (P3.3) — undefined when orgless */
    orgOfOwner: (owner: string | null | undefined) => string | undefined
    /** Org a session was created under (null on legacy/personal sessions) */
    orgOfSession: (id: string) => Promise<string | null>
    resolveOwner: (t: string) => string | undefined
    resolveRole?: (t: string) => Role
    bearerOf: (h?: string) => string
    OWNERSHIP_ENABLED: boolean | (() => boolean)
    sessionOwnerCache: Map<string, { owner: string | null; org: string | null; ts: number }>
    workspaceManager?: WorkspaceManager
  },
) {
  const { db, bus, prompt } = deps
  const isOwnershipEnabled = () =>
    typeof deps.OWNERSHIP_ENABLED === 'function'
      ? (deps.OWNERSHIP_ENABLED as () => boolean)()
      : !!deps.OWNERSHIP_ENABLED

  /** Org-tenancy access (P3.3) — shared rule from auth/session-access.ts */
  const sessionVisibleTo = (
    s: { id: string; ownerID: string | null; orgID: string | null },
    owner: string | undefined,
  ) => sessionVisibleToRow(s, owner, deps.orgOfOwner)

  app.get('/session', async (c: Context) => {
    const owner = isOwnershipEnabled()
      ? deps.resolveOwner(deps.bearerOf(c.req.header('Authorization')))
      : undefined
    const all = (await db.query.sessions.findMany({
      orderBy: desc(sessions.updatedAt),
    })) as SessionRow[]
    if (!owner) return c.json(all)
    return c.json(all.filter((s) => sessionVisibleTo(s, owner)))
  })
  app.post('/session', async (c: Context) => {
    const parsed = createSessionSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid session',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    }
    const body = parsed.data
    if (body.allocateWorkspace === false && deps.workspaceManager) {
      return c.json(
        {
          error:
            'allocateWorkspace=false bypass is forbidden; project sessions require an isolated workspace',
          code: 'WORKSPACE_FORBIDDEN',
        },
        403,
      )
    }
    if (body.parentID) {
      const parent = await deps.authorizedSession(body.parentID, c)
      if (!parent) return c.json({ error: 'parent session not found' }, 404)
    }
    const owner = isOwnershipEnabled()
      ? (deps.resolveOwner(deps.bearerOf(c.req.header('Authorization'))) ?? 'default')
      : null
    const ownerOrg = owner ? (deps.orgOfOwner(owner) ?? null) : null
    if (body.workspaceId && deps.workspaceManager) {
      try {
        const ws = deps.workspaceManager.getWorkspace(
          body.workspaceId,
          owner ? { ownerId: owner, orgId: ownerOrg } : undefined,
        )
        if (!ws) return c.json({ error: `Workspace not found: ${body.workspaceId}` }, 404)
      } catch (err) {
        if (err instanceof WorkspaceAuthorizationError) {
          return c.json({ error: err.message }, 403)
        }
        throw err
      }
    }
    let rawSession: Awaited<ReturnType<SessionPrompt['createSession']>>
    try {
      rawSession = await prompt.createSession({
        ...body,
        allocateWorkspace:
          body.allocateWorkspace ??
          (deps.workspaceManager && (body.projectId || body.projectName || body.cwd)
            ? true
            : undefined),
        ownerID: owner,
        // Stamp the org the creating owner belongs to (P3.3); null when orgless
        // or when ownership is off (sessions are global then — no org needed).
        orgID: ownerOrg,
        emitEvent: false,
      })
    } catch (err) {
      if (err instanceof WorkspaceLifecycleError) {
        return c.json({ error: err.message }, err.status as 400 | 404 | 409)
      }
      if (err instanceof WorkspaceAuthorizationError || err instanceof WorkspaceConfinementError) {
        return c.json({ error: err.message }, 403)
      }
      throw err
    }
    // Proper type bridge: prompt.createSession returns Session-like object, narrow to SessionRow via runtime check
    const session: SessionRow = {
      id: rawSession.id,
      title: rawSession.title,
      model: rawSession.model,
      provider: rawSession.provider,
      createdAt: rawSession.createdAt,
      updatedAt: rawSession.updatedAt,
      parentID: rawSession.parentID ?? null,
      agent: rawSession.agent ?? null,
      ownerID: rawSession.ownerID ?? null,
      orgID: (rawSession as { orgID?: string | null }).orgID ?? null,
      tokensIn: (rawSession as Partial<SessionRow>).tokensIn ?? null,
      tokensOut: (rawSession as Partial<SessionRow>).tokensOut ?? null,
      costUsd: (rawSession as Partial<SessionRow>).costUsd ?? null,
      cwd: (rawSession as Partial<SessionRow>).cwd ?? null,
      projectId: (rawSession as Partial<SessionRow>).projectId ?? null,
      workspaceId: (rawSession as Partial<SessionRow>).workspaceId ?? null,
      selectedWorkingDirectory:
        (rawSession as Partial<SessionRow>).selectedWorkingDirectory ?? null,
    }
    const projectContext = (rawSession as { projectContext?: unknown }).projectContext
    deps.sessionOwnerCache?.set(session.id, {
      owner: session.ownerID ?? null,
      org: session.orgID ?? null,
      ts: Date.now(),
    })
    bus.publish({
      type: 'session.created',
      payload: JSON.parse(JSON.stringify(session)) as JsonValue,
      timestamp: Date.now(),
    })
    return c.json(projectContext ? { ...session, projectContext } : session, 201)
  })
  app.get('/session/:id', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    if (deps.workspaceManager && (session.workspaceId || session.projectId)) {
      try {
        const resolved = prompt.resolveSessionProjectContext(session)
        if (resolved.projectContext) {
          return c.json({ ...session, projectContext: resolved.projectContext })
        }
      } catch {
        // Return session row even if workspace recovery/inspection is handled later
      }
    }
    return c.json(session)
  })
  app.get('/session/:id/children', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const parent = await deps.authorizedSession(id, c)
    if (!parent) return c.json({ error: 'not found' }, 404)
    const owner = isOwnershipEnabled()
      ? deps.resolveOwner(deps.bearerOf(c.req.header('Authorization')))
      : undefined
    const children = (await db.query.sessions.findMany({
      where: (s, { eq }) => eq(s.parentID, id),
      orderBy: desc(sessions.createdAt),
    })) as SessionRow[]
    if (!owner) return c.json(children)
    return c.json(children.filter((s) => sessionVisibleTo(s, owner)))
  })
  app.post('/session/:id/fork', async (c: Context) => {
    if (deps.resolveRole?.(deps.bearerOf(c.req.header('Authorization'))) === 'viewer') {
      return c.json({ error: 'Viewer role cannot fork sessions' }, 403)
    }
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const source = await deps.authorizedSession(id, c)
    if (!source) return c.json({ error: 'not found' }, 404)
    const raw = await c.req.json().catch(() => ({}))
    const parsed = forkSessionSchema.safeParse(raw ?? {})
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid fork options',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    }
    try {
      const forked = await prompt.forkSession({
        sourceSessionID: id,
        messageID: parsed.data.messageID,
        title: parsed.data.title,
      })
      await db
        .update(sessions)
        .set({
          branchKind: parsed.data.branchKind ?? 'conversation',
          forkedFromMessageId: parsed.data.messageID ?? null,
          hypothesisLabel: parsed.data.hypothesisLabel ?? null,
        })
        .where(eq(sessions.id, forked.sessionID))
      const created = (await prompt.getSession(forked.sessionID)) as SessionRow | undefined
      if (created) {
        deps.sessionOwnerCache?.set(created.id, {
          owner: created.ownerID ?? null,
          org: created.orgID ?? null,
          ts: Date.now(),
        })
      }
      return c.json(
        {
          id: forked.sessionID,
          session: created ?? null,
          copiedMessages: forked.copiedMessages,
        },
        201,
      )
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })
  app.patch('/session/:id', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const body = (await c.req.json().catch(() => null)) as {
      title?: string
      model?: string
      agent?: string
      cwd?: string
      projectId?: string
      workspaceId?: string
    } | null
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'invalid payload' }, 400)
    }
    if (body.cwd !== undefined || body.projectId !== undefined || body.workspaceId !== undefined) {
      if (deps.workspaceManager) {
        try {
          deps.workspaceManager.assertSessionWorkspaceImmutable(id, {
            cwd: body.cwd,
            projectId: body.projectId,
            workspaceId: body.workspaceId,
          })
        } catch (err) {
          if (err instanceof WorkspaceLifecycleError) {
            return c.json({ error: err.message }, 409)
          }
          throw err
        }
      }
      if (
        (body.workspaceId !== undefined &&
          session.workspaceId &&
          body.workspaceId !== session.workspaceId) ||
        (body.projectId !== undefined &&
          session.projectId &&
          body.projectId !== session.projectId) ||
        (body.cwd !== undefined && session.cwd && body.cwd !== session.cwd)
      ) {
        return c.json({ error: `Session ${id} workspace context is immutable mid-session` }, 409)
      }
    }
    const patch: Record<string, unknown> = { updatedAt: Date.now() }
    if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim()
    if (typeof body.model === 'string' && body.model.trim()) {
      const nextModel = body.model.trim()
      patch.model = nextModel
      patch.provider = nextModel.includes('/')
        ? nextModel.split('/')[0]!.toLowerCase()
        : nextModel.toLowerCase() === 'auto'
          ? 'auto'
          : (session.provider && session.provider !== 'offline' ? session.provider : 'openrouter')
    }
    if (typeof body.agent === 'string') {
      if (body.agent && !isKnownAgent(body.agent))
        return c.json({ error: `unknown agent "${body.agent}"` }, 400)
      patch.agent = body.agent.trim() || null
    }
    await db
      .update(db.schema.sessions)
      .set(patch as never)
      .where(eq(db.schema.sessions.id, id))
    const updated = await deps.authorizedSession(id, c)
    if (updated) {
      bus.publish({
        type: 'session.updated',
        payload: JSON.parse(JSON.stringify(updated)) as JsonValue,
        timestamp: Date.now(),
      })
    }
    return c.json(updated ?? { ok: true })
  })
  app.get('/session/:id/cost', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const { getSessionCost } = await import('../gateway/subgateway.js')
    const live = getSessionCost(id)
    return c.json({
      sessionID: id,
      tokensIn: live.inputTokens,
      tokensOut: live.outputTokens,
      costUSD: live.costUSD,
      requests: live.requests,
      persisted: {
        tokensIn: (session as SessionRow).tokensIn ?? 0,
        tokensOut: (session as SessionRow).tokensOut ?? 0,
        costUSD: (session as SessionRow).costUsd ?? 0,
      },
    })
  })
  app.delete('/session/:id', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    // Cross-device: export before deleting so session is recoverable
    try {
      const { autoExportSession } = await import('../session/cross-device.js')
      await autoExportSession(db, id)
    } catch {
      /* best-effort — don't fail the delete if export fails */
    }
    deps.sessionOwnerCache.delete(id)
    await prompt.deleteSession(id)
    bus.publish({ type: 'session.deleted', payload: { id }, timestamp: Date.now() })
    return c.json({ ok: true })
  })

  // ── Session export/import (P2-2, versioned JSON envelope) ──────────
  // NOTE: session-extras.ts also registers these paths, but this module is
  // mounted first so these handlers win. They preserve the legacy contract
  // (bare export defaults to the markdown transcript, `?format=json` opts
  // into the versioned envelope; version-less import bodies accepted) to
  // keep the CLI/e2e flows working.
  app.get('/session/:id/export', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    if ((c.req.query('format') ?? 'md') === 'md') {
      const lines: string[] = [
        `# ${session.title ?? 'Session'}`,
        '',
        `- Model: \`${session.model ?? 'unknown'}\``,
        `- Exported: ${new Date().toISOString()}`,
        '',
      ]
      for (const m of await prompt.getMessages(id)) {
        const role = m.role === 'user' ? '🙋 User' : m.role === 'assistant' ? '🤖 Mira' : m.role
        lines.push(`## ${role}`)
        for (const p of m.parts ?? []) {
          if (p.type === 'text' && p.text) lines.push(p.text)
          else if (p.type === 'file') {
            const meta = (p.args && typeof p.args === 'object' ? p.args : {}) as Record<
              string,
              unknown
            >
            const name = typeof meta.name === 'string' && meta.name ? meta.name : 'attachment'
            const mime = typeof meta.mimeType === 'string' && meta.mimeType ? meta.mimeType : ''
            const size = typeof meta.size === 'number' ? meta.size : undefined
            const details = [mime, size !== undefined ? `${size} bytes` : '']
              .filter(Boolean)
              .join(', ')
            lines.push(`> 📎 Attachment: \`${name}\`${details ? ` (${details})` : ''}`)
          } else if (p.type === 'tool-call') lines.push(`> 🔧 \`${p.tool}\``)
          else if (p.type === 'tool-result')
            lines.push(p.isError ? `> ⚠️ tool error` : `> ✓ result`)
        }
        lines.push('')
      }
      return c.text(lines.join('\n'), 200, { 'Content-Type': 'text/markdown; charset=utf-8' })
    }
    const messages = await prompt.getMessages(id)
    const todos = await prompt.getTodos(id)
    const snapshots = await db.query.fileSnapshots.findMany({
      where: (s, { eq }) => eq(s.sessionID, id),
      orderBy: (s, { asc }) => [asc(s.createdAt)],
    })
    return c.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      session,
      messages,
      todos,
      snapshots,
    })
  })
  // Owner opt-in/out of using this session for model training. Default off.
  app.post('/session/:id/training-approval', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const body = (await c.req.json().catch(() => null)) as { approved?: unknown } | null
    if (!body || typeof body.approved !== 'boolean') {
      return c.json({ error: 'body must be {"approved": boolean}' }, 400)
    }
    new TrainingApprovals(db).set(id, body.approved)
    return c.json({ ok: true, approved: body.approved })
  })
  app.get('/session/:id/training-approval', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    return c.json({ approved: new TrainingApprovals(db).isApproved(id) })
  })
  // Per-session autonomy mode (watch / assist / autonomous) enforced by ToolRegistry.authorizeToolCall
  app.get('/session/:id/autonomy', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const rec = new SessionAutonomyStore(db).getRecord(id)
    return c.json({
      ok: true,
      sessionID: id,
      mode: rec.mode,
      explicit: rec.updatedAt !== null,
      updatedAt: rec.updatedAt,
      updatedBy: rec.updatedBy,
    })
  })
  app.post('/session/:id/autonomy', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const token = deps.bearerOf(c.req.header('Authorization'))
    const role: Role = token && deps.resolveRole ? deps.resolveRole(token) : 'operator'
    if (role === 'viewer') {
      return c.json({ error: 'Insufficient role: viewer cannot change autonomy mode' }, 403)
    }
    const body = (await c.req.json().catch(() => null)) as { mode?: unknown } | null
    if (!body || !isSessionAutonomyMode(body.mode)) {
      return c.json({ error: 'body must be {"mode": "watch" | "assist" | "autonomous"}' }, 400)
    }
    const actor = token ? (deps.resolveOwner(token) ?? 'operator') : 'local'
    const saved = new SessionAutonomyStore(db).set(id, body.mode, actor)
    bus.publish({
      type: 'session.updated',
      sessionID: id,
      payload: {
        id,
        autonomyMode: saved.mode,
        updatedBy: saved.updatedBy,
      } as unknown as JsonValue,
      timestamp: Date.now(),
    })
    const governance = buildSessionGovernanceSnapshot({
      sessionID: id,
      autonomyMode: saved.mode,
      role,
      guardrailsEnforced: isEnforceEnabled(),
      updatedAt: saved.updatedAt,
      updatedBy: saved.updatedBy,
    })
    return c.json({
      ok: true,
      sessionID: id,
      mode: saved.mode,
      explicit: true,
      updatedAt: saved.updatedAt,
      updatedBy: saved.updatedBy,
      governance,
    })
  })
  // Live runtime governance snapshot for Activity & Governance panel
  app.get('/session/:id/governance', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const token = deps.bearerOf(c.req.header('Authorization'))
    const role: Role = token && deps.resolveRole ? deps.resolveRole(token) : 'operator'
    const rec = new SessionAutonomyStore(db).getRecord(id)
    const governance = buildSessionGovernanceSnapshot({
      sessionID: id,
      autonomyMode: rec.mode,
      role,
      guardrailsEnforced: isEnforceEnabled(),
      updatedAt: rec.updatedAt,
      updatedBy: rec.updatedBy,
    })
    return c.json({
      ok: true,
      explicit: rec.updatedAt !== null,
      governance,
    })
  })
  app.post('/session/import', async (c: Context) => {
    const raw = await c.req.json().catch(() => null)
    const parsed = sessionImportSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid import',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    }
    const body = parsed.data
    // Reject unknown envelope versions; absent (or legacy "0.1.0") = legacy body.
    if (body.version !== undefined && body.version !== 1 && body.version !== '0.1.0') {
      return c.json({ error: `unsupported import version ${JSON.stringify(body.version)}` }, 400)
    }
    const srcSession = body.session ?? {}
    const srcTitle = body.title ?? srcSession.title
    const title = srcTitle ? `${srcTitle} (import)` : 'Imported Session'
    const model = body.model ?? srcSession.model
    const agent = body.agent ?? srcSession.agent
    if (agent && !isKnownAgent(agent)) return c.json({ error: `unknown agent "${agent}"` }, 400)
    // parentID is dropped unless the referenced parent session still exists.
    let parentID: string | undefined
    const candidateParent = srcSession.parentID ?? null
    if (candidateParent) {
      try {
        const parent = await prompt.getSession(candidateParent)
        if (parent) parentID = candidateParent
      } catch {
        /* treat as missing → drop */
      }
    }
    const owner = isOwnershipEnabled()
      ? (deps.resolveOwner(deps.bearerOf(c.req.header('Authorization'))) ?? 'default')
      : null
    const importedProjectId = srcSession.projectId?.trim() || undefined
    let created: Awaited<ReturnType<SessionPrompt['createSession']>>
    try {
      created = await prompt.createSession({
        title,
        model: model ?? undefined,
        parentID,
        agent: agent ?? undefined,
        ownerID: owner,
        orgID: owner ? (deps.orgOfOwner(owner) ?? null) : null,
        // Imported cwd is untrusted; omit process.cwd() when binding to a projectId or workspaceManager.
        cwd: !importedProjectId && !deps.workspaceManager ? process.cwd() : undefined,
        projectId: importedProjectId,
        allocateWorkspace: importedProjectId && deps.workspaceManager ? true : undefined,
        emitEvent: false,
      })
    } catch (err) {
      if (err instanceof WorkspaceLifecycleError) {
        return c.json({ error: err.message }, err.status as 400 | 404 | 409)
      }
      if (err instanceof WorkspaceAuthorizationError || err instanceof WorkspaceConfinementError) {
        return c.json({ error: err.message }, 403)
      }
      throw err
    }
    const rebaseRoot =
      created.cwd ??
      (created as { selectedWorkingDirectory?: string | null }).selectedWorkingDirectory ??
      process.cwd()
    let copiedMessages = 0
    let copiedParts = 0
    for (const m of body.messages ?? []) {
      const mid = crypto.randomUUID()
      try {
        await db.insert(db.schema.messages).values({
          id: mid,
          sessionID: created.id,
          role: m.role as 'user' | 'assistant' | 'system',
          createdAt: m.createdAt ?? Date.now(),
        })
        copiedMessages++
        for (const p of m.parts ?? []) {
          await db.insert(db.schema.parts).values({
            id: crypto.randomUUID(),
            messageID: mid,
            sessionID: created.id,
            type: p.type as 'text' | 'tool-call' | 'tool-result' | 'reasoning' | 'file',
            text: p.text ?? null,
            tool: p.tool ?? null,
            toolCallID: p.toolCallID ?? null,
            args: (p.args ?? null) as Record<string, JsonValue> | null,
            result: (p.result ?? null) as JsonValue,
            isError: p.isError ?? null,
            createdAt: p.createdAt ?? Date.now(),
          })
          copiedParts++
        }
      } catch {
        /* skip malformed message, keep the rest */
      }
    }
    let copiedTodos = 0
    for (const t of body.todos ?? []) {
      await db.insert(db.schema.todos).values({
        id: crypto.randomUUID(),
        sessionID: created.id,
        content: t.content,
        status: (t.status ?? 'pending') as TodoStatus,
        priority: (t.priority ?? 'medium') as TodoPriority,
        createdAt: t.createdAt ?? Date.now(),
      })
      copiedTodos++
    }
    let copiedSnapshots = 0
    for (const s of body.snapshots ?? []) {
      const safePath = remapImportedSnapshotPath(s.path, srcSession.cwd, rebaseRoot)
      if (!safePath) continue
      try {
        await db.insert(db.schema.fileSnapshots).values({
          id: crypto.randomUUID(),
          sessionID: created.id,
          messageID: s.messageID ?? null,
          path: safePath,
          content: s.content ?? null,
          createdAt: s.createdAt ?? Date.now(),
        })
        copiedSnapshots++
      } catch {
        /* skip malformed snapshot */
      }
    }
    deps.sessionOwnerCache?.set(created.id, {
      owner: (created as { ownerID?: string | null }).ownerID ?? owner,
      org: (created as { orgID?: string | null }).orgID ?? null,
      ts: Date.now(),
    })
    bus.publish({
      type: 'session.created',
      payload: {
        id: created.id,
        title: created.title,
        importedFrom: true,
        copiedMessages,
        copiedParts,
        copiedTodos,
        copiedSnapshots,
      } as JsonValue,
      timestamp: Date.now(),
    })
    return c.json(
      {
        id: created.id,
        session: created,
        copiedMessages,
        copiedParts,
        copiedTodos,
        copiedSnapshots,
      },
      201,
    )
  })

  app.get('/session/:id/jobs', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'session not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'session not found' }, 404)
    return c.json(await listJobs(db, id))
  })
  app.get('/job/:id', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const job = await getJob(db, id)
    if (!job || !(await deps.authorizedSession(job.parentSessionID, c)))
      return c.json({ error: 'not found' }, 404)
    return c.json(job)
  })
  app.post('/job/:id/cancel', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const job = await getJob(db, id)
    if (!job || !(await deps.authorizedSession(job.parentSessionID, c)))
      return c.json({ error: 'not found' }, 404)
    const cancelled = await cancelJob(db, id, { bus, sessionID: job.parentSessionID })
    return c.json(cancelled)
  })
  app.get('/jobs', async (c: Context) => {
    const owner = isOwnershipEnabled()
      ? deps.resolveOwner(deps.bearerOf(c.req.header('Authorization')))
      : undefined
    const all = await listJobs(db)
    if (!owner) return c.json(all)
    const filtered: typeof all = []
    for (const j of all) {
      const o = await deps.ownerOfSession(j.parentSessionID)
      // Org of the parent session only needs resolving for foreign-owned jobs
      const g = o !== null && o !== owner ? await deps.orgOfSession(j.parentSessionID) : null
      if (sessionVisibleToRow({ ownerID: o, orgID: g }, owner, deps.orgOfOwner)) filtered.push(j)
    }
    return c.json(filtered)
  })
  app.get('/task/:id', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const job = await getJob(db, id)
    if (!job || !(await deps.authorizedSession(job.parentSessionID, c)))
      return c.json({ error: 'not found' }, 404)
    return c.json(job)
  })
  app.post('/task/:id/cancel', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const job = await getJob(db, id)
    if (!job || !(await deps.authorizedSession(job.parentSessionID, c)))
      return c.json({ error: 'not found' }, 404)
    const cancelled = await cancelJob(db, id, { bus, sessionID: job.parentSessionID })
    return c.json(cancelled)
  })
  app.get('/jobs/:id', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const job = await getJob(db, id)
    if (!job || !(await deps.authorizedSession(job.parentSessionID, c)))
      return c.json({ error: 'not found' }, 404)
    return c.json(job)
  })
}
