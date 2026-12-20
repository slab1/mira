/**
 * Session Checkpoints Routes — Named Savepoints, Diff Preview, Non-Destructive Restore & Branch-from-Checkpoint
 */
import type { Hono, Context } from 'hono'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import type { SessionPrompt } from '../session/prompt.js'
import type { JsonValue } from '../types/index.js'
import {
  createCheckpoint,
  deleteCheckpoint,
  diffCheckpoint,
  getCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
} from '../storage/checkpoints.js'

const createCheckpointSchema = z.object({
  label: z.string().min(1).max(160).optional(),
  note: z.string().max(1000).optional(),
  messageID: z.string().min(1).optional(),
  kind: z.enum(['manual', 'auto']).optional(),
  paths: z.array(z.string().min(1)).max(100).optional(),
})

const restoreCheckpointSchema = z.object({
  restoreFiles: z.boolean().optional(),
  restoreConversation: z.boolean().optional(),
  createSafetyCheckpoint: z.boolean().optional(),
})

const branchFromCheckpointSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  hypothesisLabel: z.string().min(1).max(120).optional(),
})

export function mountCheckpointRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: {
    db: MiraDB
    bus: Bus
    prompt: SessionPrompt
    authorizedSession: (id: string, c: Context) => Promise<unknown | null>
    resolveRole?: (t: string) => string | undefined
    bearerOf?: (header?: string) => string
    sessionOwnerCache?: Map<string, { owner: string | null; org: string | null; ts: number }>
  },
) {
  const isViewer = (c: Context) =>
    deps.resolveRole?.(deps.bearerOf?.(c.req.header('Authorization')) ?? '') === 'viewer'
  app.get('/session/:id/checkpoints', async (c: Context) => {
    const id = c.req.param('id') ?? ''
    if (!id) return c.json({ error: 'Missing session ID' }, 400)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'Session not found' }, 404)
    const checkpoints = listCheckpoints(deps.db, id)
    return c.json({ ok: true, checkpoints })
  })

  app.post('/session/:id/checkpoints', async (c: Context) => {
    if (isViewer(c)) {
      return c.json({ error: 'Viewer role cannot create checkpoints' }, 403)
    }
    const id = c.req.param('id') ?? ''
    if (!id) return c.json({ error: 'Missing session ID' }, 400)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'Session not found' }, 404)

    const raw = await c.req.json().catch(() => ({}))
    const parsed = createCheckpointSchema.safeParse(raw ?? {})
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid checkpoint payload', issues: parsed.error.issues },
        400,
      )
    }

    try {
      const checkpoint = createCheckpoint(deps.db, {
        sessionID: id,
        label: parsed.data.label,
        note: parsed.data.note,
        messageID: parsed.data.messageID,
        kind: parsed.data.kind ?? 'manual',
        paths: parsed.data.paths,
      })
      deps.bus.publish({
        type: 'session.checkpoint.created',
        sessionID: id,
        payload: { checkpointId: checkpoint.id, label: checkpoint.label } as unknown as JsonValue,
        timestamp: Date.now(),
      })
      return c.json({ ok: true, checkpoint }, 201)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/session/:id/checkpoints/:checkpointId', async (c: Context) => {
    const id = c.req.param('id') ?? ''
    const checkpointId = c.req.param('checkpointId') ?? ''
    if (!id || !checkpointId) return c.json({ error: 'Missing ID' }, 400)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'Session not found' }, 404)

    const checkpoint = getCheckpoint(deps.db, checkpointId, id)
    if (!checkpoint) return c.json({ error: 'Checkpoint not found' }, 404)

    const includeDiff = c.req.query('diff') !== '0'
    const diffs = includeDiff ? diffCheckpoint(deps.db, checkpointId, id) : []
    return c.json({ ok: true, checkpoint, diffs })
  })

  app.post('/session/:id/checkpoints/:checkpointId/restore', async (c: Context) => {
    if (isViewer(c)) {
      return c.json({ error: 'Viewer role cannot restore checkpoints' }, 403)
    }
    const id = c.req.param('id') ?? ''
    const checkpointId = c.req.param('checkpointId') ?? ''
    if (!id || !checkpointId) return c.json({ error: 'Missing ID' }, 400)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'Session not found' }, 404)

    const raw = await c.req.json().catch(() => ({}))
    const parsed = restoreCheckpointSchema.safeParse(raw ?? {})
    if (!parsed.success) {
      return c.json({ error: 'Invalid restore options', issues: parsed.error.issues }, 400)
    }

    try {
      const result = restoreCheckpoint(deps.db, checkpointId, id, parsed.data)
      const now = Date.now()
      deps.bus.publish({
        type: 'session.checkpoint.restored',
        sessionID: id,
        payload: {
          checkpointId,
          restoredFiles: result.restoredFiles.length,
          removedFiles: result.removedFiles.length,
          messagesDeleted: result.messagesDeleted,
        } as unknown as JsonValue,
        timestamp: now,
      })
      deps.bus.publish({
        type: 'session.updated',
        sessionID: id,
        payload: { checkpointRestored: checkpointId } as unknown as JsonValue,
        timestamp: now,
      })
      if (parsed.data.restoreConversation !== false) {
        const todos = await deps.prompt.getTodos(id)
        deps.bus.publish({
          type: 'todo.updated',
          sessionID: id,
          payload: todos as unknown as JsonValue,
          timestamp: now,
        })
      }
      return c.json({ ok: true, ...result })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/session/:id/checkpoints/:checkpointId/branch', async (c: Context) => {
    if (isViewer(c)) {
      return c.json({ error: 'Viewer role cannot branch from checkpoints' }, 403)
    }
    const id = c.req.param('id') ?? ''
    const checkpointId = c.req.param('checkpointId') ?? ''
    if (!id || !checkpointId) return c.json({ error: 'Missing ID' }, 400)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'Session not found' }, 404)

    const checkpoint = getCheckpoint(deps.db, checkpointId, id)
    if (!checkpoint) return c.json({ error: 'Checkpoint not found' }, 404)

    const raw = await c.req.json().catch(() => ({}))
    const parsed = branchFromCheckpointSchema.safeParse(raw ?? {})
    if (!parsed.success) {
      return c.json({ error: 'Invalid branch options', issues: parsed.error.issues }, 400)
    }

    try {
      const label = parsed.data.hypothesisLabel ?? `From: ${checkpoint.label}`
      const title = parsed.data.title ?? `⎇ ${checkpoint.label}`
      const forked = await deps.prompt.forkSession({
        sourceSessionID: id,
        messageID: checkpoint.messageID ?? undefined,
        title,
      })
      await deps.db
        .update(deps.db.schema.sessions)
        .set({
          branchKind: 'conversation',
          forkedFromMessageId: checkpoint.messageID ?? null,
          hypothesisLabel: label.slice(0, 120),
          updatedAt: Date.now(),
        })
        .where(eq(deps.db.schema.sessions.id, forked.sessionID))

      const created = (await deps.prompt.getSession(forked.sessionID)) as
        | { id: string; ownerID?: string | null; orgID?: string | null }
        | undefined
      if (created) {
        deps.sessionOwnerCache?.set(created.id, {
          owner: created.ownerID ?? null,
          org: created.orgID ?? null,
          ts: Date.now(),
        })
      }
      return c.json(
        {
          ok: true,
          id: forked.sessionID,
          session: created ?? null,
          copiedMessages: forked.copiedMessages,
          checkpointId: checkpoint.id,
        },
        201,
      )
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.delete('/session/:id/checkpoints/:checkpointId', async (c: Context) => {
    if (isViewer(c)) {
      return c.json({ error: 'Viewer role cannot delete checkpoints' }, 403)
    }
    const id = c.req.param('id') ?? ''
    const checkpointId = c.req.param('checkpointId') ?? ''
    if (!id || !checkpointId) return c.json({ error: 'Missing ID' }, 400)
    if (!(await deps.authorizedSession(id, c))) return c.json({ error: 'Session not found' }, 404)

    const deleted = deleteCheckpoint(deps.db, checkpointId, id)
    if (!deleted) return c.json({ error: 'Checkpoint not found' }, 404)

    deps.bus.publish({
      type: 'session.checkpoint.deleted',
      sessionID: id,
      payload: { checkpointId } as unknown as JsonValue,
      timestamp: Date.now(),
    })
    return c.json({ ok: true })
  })
}
