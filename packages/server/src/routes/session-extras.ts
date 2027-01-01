import type { Hono, Context } from 'hono'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import { IdempotencyConflictError, type SessionPrompt } from '../session/prompt.js'
import { getPendingQuestionsForSession } from '../tools/question.js'
import { listJobs } from '../tools/task.js'
import { isKnownAgent } from '../agents/templates.js'
import type { JsonValue } from '../types/index.js'
import type { TodoStatus, TodoPriority } from '../types/index.js'
import { sessionVisibleTo } from '../auth/session-access.js'
import {
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from '../workspace/errors.js'
import { ProviderError } from '../providers/types.js'
import { z } from 'zod'

const importSessionSchema = z
  .object({
    session: z
      .object({
        title: z.string().max(200).optional(),
        model: z.string().min(1).optional(),
        agent: z.string().max(100).optional(),
      })
      .passthrough()
      .optional(),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant', 'system']).or(z.string()),
            parts: z
              .array(
                z
                  .object({
                    type: z
                      .enum(['text', 'tool-call', 'tool-result', 'reasoning', 'file'])
                      .or(z.string()),
                    text: z.string().nullable().optional(),
                    tool: z.string().nullable().optional(),
                    toolCallID: z.string().nullable().optional(),
                    args: z.custom<JsonValue>().nullable().optional(),
                    result: z.custom<JsonValue>().nullable().optional(),
                    isError: z.boolean().nullable().optional(),
                  })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
    title: z.string().max(200).optional(),
    model: z.string().min(1).optional(),
    agent: z.string().max(100).optional(),
  })
  .passthrough()

const attachmentSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(120),
  size: z.number().int().min(0).max(4_500_000),
  kind: z.enum(['image', 'text', 'file']).optional(),
  textContent: z.string().max(300_000).optional(),
  dataUrl: z
    .string()
    .max(4_500_000)
    .regex(/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i, 'invalid image dataUrl')
    .optional(),
})

const MAX_TOTAL_ATTACHMENT_CHARS = 4_500_000

function attachmentsPayloadSize(
  attachments: Array<{ dataUrl?: string; textContent?: string }>,
): number {
  return attachments.reduce(
    (sum, a) => sum + (a.dataUrl?.length ?? 0) + (a.textContent?.length ?? 0),
    0,
  )
}

const queuePushSchema = z
  .object({
    prompt: z.string().max(20000).optional().default(''),
    attachments: z.array(attachmentSchema).max(10).optional(),
  })
  .refine((v) => v.prompt.trim().length > 0 || (v.attachments?.length ?? 0) > 0, {
    message: 'prompt or attachments required',
  })

const todoSchema = z.array(
  z.object({
    content: z.string().min(1).max(2000),
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']).optional(),
    priority: z.enum(['high', 'medium', 'low']).optional(),
  }),
)

function requireId(c: Context): string | null {
  const v = c.req.param('id')
  return v && v.length > 0 ? v : null
}

export function mountSessionExtrasRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: {
    db: MiraDB
    bus: Bus
    prompt: SessionPrompt
    authorizedSession: (id: string, c: Context) => Promise<{ id: string } | null>
    ownerOfSession: (id: string) => Promise<string | null>
    /** Org of an owner from the live membership map (P3.3) — undefined when orgless */
    orgOfOwner: (owner: string | null | undefined) => string | undefined
    /** Org a session was created under (null on legacy/personal sessions) */
    orgOfSession: (id: string) => Promise<string | null>
    resolveOwner: (t: string) => string | undefined
    resolveRole?: (t: string) => string | undefined
    bearerOf: (h?: string) => string
    API_KEY_OWNERS: Map<string, string>
    sessionOwnerCache: Map<string, { owner: string | null; org: string | null; ts: number }>
  },
) {
  const { db, bus, prompt } = deps

  // Prompt — the core loop (streamed via SSE)
  app.post('/session/:id/prompt', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, JsonValue>
    const {
      prompt: text,
      model,
      agent,
      maxSteps,
      attachments: rawAttachments,
    } = rawBody
    const cleanText = typeof text === 'string' ? text : ''
    let validAttachments: Array<z.infer<typeof attachmentSchema>> = []
    if (rawAttachments !== undefined) {
      const parsedAtt = z.array(attachmentSchema).max(10).safeParse(rawAttachments)
      if (!parsedAtt.success) {
        return c.json(
          {
            error: 'invalid attachments',
            issues: parsedAtt.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
          },
          400,
        )
      }
      if (attachmentsPayloadSize(parsedAtt.data) > MAX_TOTAL_ATTACHMENT_CHARS) {
        return c.json({ error: 'attachments exceed maximum allowed size' }, 413)
      }
      validAttachments = parsedAtt.data
    }
    const lastEventId =
      c.req.header('Last-Event-ID') ??
      c.req.query('lastEventId') ??
      (typeof rawBody.lastEventId === 'string' || typeof rawBody.lastEventId === 'number'
        ? String(rawBody.lastEventId)
        : undefined)

    if (!cleanText.trim() && validAttachments.length === 0) {
      if (lastEventId !== undefined) {
        if (!(await deps.authorizedSession(id, c)))
          return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
        try {
          const resumed = await prompt.resumeStreamResponse(id, lastEventId, {
            signal: (c.req.raw as Request & { signal?: AbortSignal })?.signal,
          })
          if (resumed) return resumed
        } catch (err) {
          if (err instanceof WorkspaceLifecycleError) {
            return c.json(
              { error: err.message, code: err.code },
              (err.status as 400 | 404 | 409) || 409,
            )
          }
          if (err instanceof WorkspaceAuthorizationError || err instanceof WorkspaceConfinementError) {
            return c.json({ error: err.message, code: err.code }, 403)
          }
          throw err
        }
      }
      return c.json({ error: 'empty prompt' }, 400)
    }
    if (!(await deps.authorizedSession(id, c)))
      return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    if (
      agent !== undefined &&
      agent !== null &&
      typeof agent === 'string' &&
      agent.length > 0 &&
      !isKnownAgent(agent)
    ) {
      return c.json({ error: `unknown agent "${agent}"` }, 400)
    }
    const idempotencyKeyRaw =
      c.req.header('Idempotency-Key') ??
      c.req.header('X-Idempotency-Key') ??
      (typeof rawBody.idempotencyKey === 'string' ? rawBody.idempotencyKey : undefined)
    const idempotencyKey = idempotencyKeyRaw?.trim()
    if (idempotencyKey && (idempotencyKey.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey))) {
      return c.json({ error: 'invalid Idempotency-Key', code: 'INVALID_IDEMPOTENCY_KEY' }, 400)
    }
    const signal = (c.req.raw as Request & { signal?: AbortSignal })?.signal
    // Who is present (P3.3): the driving owner may be a same-org member, not
    // the session's creator — agents address whoever is actually here.
    const callerOwner = deps.resolveOwner(deps.bearerOf(c.req.header('Authorization'))) ?? null
    try {
      const playbookId = typeof rawBody.playbookId === 'string' ? rawBody.playbookId : undefined
      const preflightAnswers =
        rawBody.preflightAnswers &&
        typeof rawBody.preflightAnswers === 'object' &&
        !Array.isArray(rawBody.preflightAnswers)
          ? (rawBody.preflightAnswers as Record<string, string>)
          : undefined
      const hitlConfirmed = typeof rawBody.hitlConfirmed === 'boolean' ? rawBody.hitlConfirmed : undefined
      const rawEffort = typeof rawBody.reasoningEffort === 'string' ? rawBody.reasoningEffort.trim().toLowerCase() : ''
      const reasoningEffort =
        rawEffort === 'none' || rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high'
          ? rawEffort
          : undefined
      return await prompt.streamResponse(id, cleanText, model as string | undefined, {
        maxSteps: maxSteps as number | undefined,
        agent: (agent as string | undefined) ?? undefined,
        attachments: validAttachments.length > 0 ? validAttachments : undefined,
        idempotencyKey: idempotencyKey || undefined,
        lastEventId,
        signal,
        callerOwner,
        playbookId,
        preflightAnswers,
        hitlConfirmed,
        reasoningEffort,
      })
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return c.json({ error: err.message, code: err.code }, 409)
      }
      if (err instanceof WorkspaceLifecycleError) {
        return c.json(
          { error: err.message, code: err.code },
          (err.status as 400 | 404 | 409) || 409,
        )
      }
      if (err instanceof WorkspaceAuthorizationError || err instanceof WorkspaceConfinementError) {
        return c.json({ error: err.message, code: err.code }, 403)
      }
      if (err instanceof Error && err.message === 'session not found') {
        return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
      }
      if (err instanceof ProviderError || (err as { code?: string }).code === 'NO_API_KEY') {
        return c.json(
          {
            error: (err as Error).message,
            code: 'NO_API_KEY',
            provider: (err as { provider?: string }).provider,
          },
          400,
        )
      }
      throw err
    }
  })

  // Active stream discovery & HITL pending question restoration (CHAT-02)
  app.get('/session/:id/stream/status', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    if (!(await deps.authorizedSession(id, c)))
      return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    const streamId = c.req.query('streamId') ?? undefined
    const idempotencyKey = c.req.query('idempotencyKey') ?? undefined
    const activeStream = prompt.getStreamStatus(id, { streamId, idempotencyKey })
    const pendingQuestions = getPendingQuestionsForSession(id)
    return c.json({ sessionId: id, activeStream, pendingQuestions })
  })

  app.get('/session/:id/questions', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    if (!(await deps.authorizedSession(id, c)))
      return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    return c.json(getPendingQuestionsForSession(id))
  })

  // Resumable SSE chat stream — reconnect to live generation and replay missed events (CHT-02)
  const handleStreamResume = async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)
    if (!(await deps.authorizedSession(id, c)))
      return c.json({ error: 'session not found', code: 'SESSION_NOT_FOUND' }, 404)

    const lastEventId =
      c.req.header('Last-Event-ID') ??
      c.req.query('lastEventId') ??
      c.req.query('cursor') ??
      null
    const streamId = c.req.query('streamId') ?? undefined
    const signal = (c.req.raw as Request & { signal?: AbortSignal })?.signal

    const res = await prompt.resumeStreamResponse(id, lastEventId, { signal, streamId })
    if (res) return res

    return c.json({ error: 'no active or recent stream for session' }, 404)
  }

  app.get('/session/:id/stream', handleStreamResume)
  app.get('/session/:id/prompt/resume', handleStreamResume)

  // Abort streaming prompt — actively stops running loops + notifies subscribers
  app.post('/session/:id/abort', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const aborted = prompt.abortSession(id)
    bus.publish({ type: 'session.abort', sessionID: id, payload: { aborted }, timestamp: Date.now() })
    return c.json({ ok: true, aborted })
  })

  // Messages & parts (supports optional ?limit=&before= window pagination while preserving array format)
  app.get('/session/:id/message', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const messages = await prompt.getMessages(id)
    const limitRaw = c.req.query('limit')
    const beforeId = c.req.query('before')
    if (limitRaw !== undefined) {
      const limit = Math.max(1, Math.min(500, parseInt(limitRaw, 10) || 100))
      const endIdx = beforeId
        ? messages.findIndex((m) => m.id === beforeId)
        : messages.length
      const effectiveEnd = endIdx >= 0 ? endIdx : messages.length
      const startIdx = Math.max(0, effectiveEnd - limit)
      const slice = messages.slice(startIdx, effectiveEnd)
      c.header('X-Total-Count', String(messages.length))
      c.header('X-Has-More', startIdx > 0 ? 'true' : 'false')
      return c.json(slice)
    }
    return c.json(messages)
  })

  // Session export — shareable transcript (markdown or JSON)
  app.get('/session/:id/export', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    const session = await deps.authorizedSession(id, c)
    if (!session) return c.json({ error: 'not found' }, 404)
    const messages = await prompt.getMessages(id)
    const format = c.req.query('format') ?? 'md'
    if (format === 'json') {
      return c.json({ session, messages, exportedAt: new Date().toISOString(), version: '0.1.0' })
    }
    const s = session as Record<string, unknown>
    const lines: string[] = [
      `# ${s.title ?? 'Session'}`,
      '',
      `- Model: \`${s.model ?? 'unknown'}\``,
      `- Exported: ${new Date().toISOString()}`,
      '',
    ]
    for (const m of messages) {
      const role = m.role === 'user' ? '🙋 User' : m.role === 'assistant' ? '🤖 Mira' : m.role
      lines.push(`## ${role}`)
      for (const p of m.parts ?? []) {
        if (p.type === 'text' && p.text) lines.push(p.text)
        else if (p.type === 'file') {
          const meta = (p.args && typeof p.args === 'object' ? p.args : {}) as Record<string, unknown>
          const name = typeof meta.name === 'string' && meta.name ? meta.name : 'attachment'
          const mime = typeof meta.mimeType === 'string' && meta.mimeType ? meta.mimeType : ''
          const size = typeof meta.size === 'number' ? meta.size : undefined
          const details = [mime, size !== undefined ? `${size} bytes` : ''].filter(Boolean).join(', ')
          lines.push(`> 📎 Attachment: \`${name}\`${details ? ` (${details})` : ''}`)
        } else if (p.type === 'tool-call') lines.push(`> 🔧 \`${p.tool}\``)
        else if (p.type === 'tool-result') lines.push(p.isError ? `> ⚠️ tool error` : `> ✓ result`)
      }
      lines.push('')
    }
    return c.text(lines.join('\n'), 200, { 'Content-Type': 'text/markdown; charset=utf-8' })
  })

  // Session import
  app.post('/session/import', async (c: Context) => {
    const raw = await c.req.json().catch(() => null)
    const parsed = importSessionSchema.safeParse(raw)
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid import',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    const body = parsed.data as {
      session?: { title?: string; model?: string; agent?: string }
      messages?: Array<{
        role: string
        parts?: Array<{
          type: string
          text?: string
          tool?: string
          toolCallID?: string
          args?: JsonValue
          result?: JsonValue
          isError?: boolean
        }>
      }>
      title?: string
      model?: string
      agent?: string
    }
    const srcSession = body.session
    const title = body.title ?? srcSession?.title ?? 'Imported Session'
    const model = body.model ?? srcSession?.model
    const agent = body.agent ?? srcSession?.agent
    if (agent && !isKnownAgent(agent)) return c.json({ error: `unknown agent "${agent}"` }, 400)
    const owner =
      deps.API_KEY_OWNERS.size > 0
        ? (deps.resolveOwner(deps.bearerOf(c.req.header('Authorization'))) ?? 'default')
        : null
    const created = await prompt.createSession({
      title,
      model,
      agent,
      ownerID: owner,
      orgID: owner ? (deps.orgOfOwner(owner) ?? null) : null,
      emitEvent: false,
    })
    const msgs = body.messages ?? []
    let copiedMessages = 0
    let copiedParts = 0
    for (const m of msgs) {
      const mid = crypto.randomUUID()
      try {
        await db.insert(db.schema.messages).values({
          id: mid,
          sessionID: created.id,
          role: m.role as 'user' | 'assistant' | 'system',
          createdAt: Date.now(),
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
            createdAt: Date.now(),
          })
          copiedParts++
        }
      } catch {}
    }
    deps.sessionOwnerCache.set(created.id, {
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
      } as JsonValue,
      timestamp: Date.now(),
    })
    return c.json({ session: created, copiedMessages, copiedParts }, 201)
  })

  // Agent Manager lite — active jobs + recent sessions
  app.get('/manager', async (c: Context) => {
    const owner =
      deps.API_KEY_OWNERS.size > 0
        ? deps.resolveOwner(deps.bearerOf(c.req.header('Authorization')))
        : undefined
    const allJobs = await listJobs(db)
    const activeJobs = allJobs.filter((j) => j.status === 'running').slice(0, 20)
    let jobs = activeJobs
    if (owner) {
      jobs = []
      for (const j of activeJobs) {
        const o = await deps.ownerOfSession(j.parentSessionID)
        // Org of the parent session only needs resolving for foreign-owned jobs
        const g = o !== null && o !== owner ? await deps.orgOfSession(j.parentSessionID) : null
        if (sessionVisibleTo({ ownerID: o, orgID: g }, owner, deps.orgOfOwner)) jobs.push(j)
      }
    }
    const sessions = (await db.query.sessions.findMany({
      orderBy: (s, { desc }) => [desc(s.updatedAt)],
      limit: 10,
    })) as Array<Record<string, JsonValue>>
    const filteredSessions = owner
      ? (sessions as Array<{ ownerID?: string | null; orgID?: string | null }>).filter((s) =>
          sessionVisibleTo(
            { ownerID: s.ownerID ?? null, orgID: s.orgID ?? null },
            owner,
            deps.orgOfOwner,
          ),
        )
      : sessions
    return c.json({
      activeJobs: jobs,
      recentSessions: filteredSessions.slice(0, 10),
      at: new Date().toISOString(),
    })
  })

  // Message queue — type while the agent streams
  app.post('/session/:id/queue', async (c: Context) => {
    const parsed = queuePushSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid queue push',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    if (
      parsed.data.attachments &&
      attachmentsPayloadSize(parsed.data.attachments) > MAX_TOTAL_ATTACHMENT_CHARS
    ) {
      return c.json({ error: 'attachments exceed maximum allowed size' }, 413)
    }
    const text = parsed.data.prompt.trim()
    const id = requireId(c)
    if (!id) return c.json({ error: 'session not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'session not found' }, 404)
    return c.json(prompt.queueMessage(id, text, parsed.data.attachments))
  })
  app.get('/session/:id/queue', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    return c.json(prompt.getQueue(id))
  })

  // Queue items with IDs for reorder/delete
  app.get('/session/:id/queue/items', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    try {
      const items = db.sqlite
        .prepare(
          'SELECT id, text FROM message_queue WHERE session_id = ? ORDER BY created_at, rowid',
        )
        .all(id) as Array<{ id: string; text: string }>
      return c.json(items)
    } catch {
      return c.json([], 200)
    }
  })

  app.delete('/session/:id/queue', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    return c.json({ cleared: prompt.clearQueue(id) })
  })

  // H3-E: DELETE /session/:id/queue/:itemId — remove a queued item by ID
  app.delete('/session/:id/queue/:itemId', async (c: Context) => {
    const id = requireId(c)
    const itemId = c.req.param('itemId')
    if (!id || !itemId) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    try {
      const result = db.sqlite
        .prepare('DELETE FROM message_queue WHERE session_id = ? AND id = ?')
        .run(id, itemId)
      return c.json({ ok: true, deleted: result.changes > 0 })
    } catch {
      return c.json({ error: 'delete failed' }, 500)
    }
  })

  // H3-E: DELETE /session/:id/queue/item — delete by text (for UI simplicity)
  app.delete('/session/:id/queue/item', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const body = await c.req.json().catch(() => null)
    const text = body?.text
    if (!text) return c.json({ error: 'text required' }, 400)
    const item = db.sqlite
      .prepare('SELECT id FROM message_queue WHERE session_id = ? AND text = ?')
      .get(id, text) as { id: string } | undefined
    if (!item) return c.json({ ok: true, deleted: false })
    db.sqlite.prepare('DELETE FROM message_queue WHERE session_id = ? AND id = ?').run(id, item.id)
    return c.json({ ok: true, deleted: true, item: { text } })
  })

  // H3-E: POST /session/:id/queue/reorder — reorder queue by explicit array of strings (text)
  app.post('/session/:id/queue/reorder', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const body = await c.req.json().catch(() => null)
    if (!body || !Array.isArray(body.texts)) return c.json({ error: 'texts array required' }, 400)
    const texts = body.texts as string[]
    try {
      // Delete all and re-insert in order
      db.sqlite.prepare('DELETE FROM message_queue WHERE session_id = ?').run(id)
      for (let i = 0; i < texts.length; i++) {
        db.sqlite
          .prepare(
            'INSERT INTO message_queue (id, session_id, text, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(crypto.randomUUID(), id, texts[i], Date.now() + i)
      }
      return c.json({ ok: true })
    } catch {
      return c.json({ error: 'reorder failed' }, 500)
    }
  })

  // File snapshots — undo/rewind agent file mutations
  app.get('/session/:id/snapshots', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const { listSnapshots } = await import('../storage/snapshots.js')
    return c.json(listSnapshots(db, id))
  })
  app.get('/session/:id/snapshots/:snapshotId', async (c: Context) => {
    const id = requireId(c)
    const snapshotId = c.req.param('snapshotId')
    if (!id || !snapshotId) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const { getSnapshotContent } = await import('../storage/snapshots.js')
    const snapshot = getSnapshotContent(db, snapshotId, id)
    if (!snapshot) return c.json({ error: 'snapshot not found' }, 404)
    let currentContent: string | null = null
    try {
      const fs = await import('fs/promises')
      currentContent = await fs.readFile(snapshot.path, 'utf-8')
    } catch {
      currentContent = null
    }
    return c.json({
      path: snapshot.path,
      snapshotContent: snapshot.content,
      currentContent,
      existedBefore: snapshot.existedBefore,
    })
  })
  app.post('/session/:id/revert', async (c: Context) => {
    if (deps.resolveRole?.(deps.bearerOf(c.req.header('Authorization'))) === 'viewer') {
      return c.json({ ok: false, error: 'Viewer role cannot revert sessions' }, 403)
    }
    const body = await c.req.json().catch(() => ({}))
    const { revertLast, revertToMessage } = await import('../storage/snapshots.js')
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    try {
      const outcome = body.messageID
        ? await revertToMessage(db, id, body.messageID, {
            filesOnly: body.filesOnly === true,
          })
        : await revertLast(db, id)
      const reverted = outcome.reverted.filter(Boolean)
      bus.publish({
        type: 'session.updated',
        sessionID: id,
        payload: { reverted: reverted.length },
        timestamp: Date.now(),
      })
      return c.json({
        ok: true,
        reverted: reverted.length,
        files: reverted.map((r) => (r as { path: string }).path),
        messagesDeleted: outcome.messagesDeleted,
      })
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 400)
    }
  })

  // Todos
  app.get('/session/:id/todo', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    return c.json(await prompt.getTodos(id))
  })
  app.post('/session/:id/todo', async (c: Context) => {
    const id = requireId(c)
    if (!id) return c.json({ error: 'not found' }, 404)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'not found' }, 404)
    const parsed = todoSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid todos',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    const sid = id
    const todos = parsed.data.map((t) => ({
      id: crypto.randomUUID(),
      sessionID: sid,
      content: t.content,
      status: (t.status ?? 'pending') as TodoStatus,
      priority: (t.priority ?? 'medium') as TodoPriority,
      createdAt: Date.now(),
    }))
    const result = await prompt.setTodos(sid, todos)
    bus.publish({ type: 'todo.updated', sessionID: sid, payload: result, timestamp: Date.now() })
    return c.json(result)
  })
}
