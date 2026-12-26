import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Bus } from './index.js'
import { mountToolsRoutes } from '../routes/tools-routes.js'
import { mountVoiceRoutes } from '../routes/voice.js'
import { ToolRegistry } from '../tools/registry.js'
import { PermissionManager } from '../permission/index.js'
import { GuardrailsManager } from '../guardrails/index.js'
import { createDatabase, migrate } from '../storage/db.js'
import type { Gateway } from '../gateway/index.js'

describe('Bus permission waiters and REST endpoints', () => {
  const bus = new Bus()

  afterEach(() => {
    bus.clear()
  })

  test('waitForPermissionReply tracks metadata and resolves on matching nonce', async () => {
    const p = bus.waitForPermissionReply('tc-1', 'nonce-abc', 5000, {
      sessionID: 'sess-1',
      tool: 'bash',
      args: { command: 'echo hi' },
      reason: 'Need confirmation',
      risk: 'medium',
    })

    const pendingAll = bus.listPendingPermissions()
    expect(pendingAll).toHaveLength(1)
    expect(pendingAll[0]?.toolCallID).toBe('tc-1')
    expect(pendingAll[0]?.sessionID).toBe('sess-1')
    expect(pendingAll[0]?.tool).toBe('bash')

    expect(bus.listPendingPermissions('sess-other')).toHaveLength(0)

    const mismatch = bus.resolvePermissionReply({
      toolCallID: 'tc-1',
      nonce: 'wrong-nonce',
      decision: 'allow',
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.status).toBe('nonce_mismatch')
    expect(bus.listPendingPermissions()).toHaveLength(1)

    const resolved = bus.resolvePermissionReply({
      toolCallID: 'tc-1',
      nonce: 'nonce-abc',
      decision: 'allow',
    })
    expect(resolved.ok).toBe(true)
    expect(resolved.status).toBe('resolved')
    expect(await p).toBe('allow')
    expect(bus.listPendingPermissions()).toHaveLength(0)
  })

  test('cancelPermissionWait unblocks waiter immediately', async () => {
    const p = bus.waitForPermissionReply('tc-cancel', 'nonce-2', 30_000, {
      sessionID: 'sess-2',
      tool: 'write',
    })
    expect(bus.listPendingPermissions('sess-2')).toHaveLength(1)

    const cancelled = bus.cancelPermissionWait('tc-cancel', 'deny')
    expect(cancelled).toBe(true)
    expect(await p).toBe('deny')
    expect(bus.listPendingPermissions('sess-2')).toHaveLength(0)
  })

  test('GET /permission/pending and POST /permission/reply wire cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-perm-route-'))
    try {
      const db = createDatabase(join(dir, 'test.db'))
      await migrate(db)
      const permissions = new PermissionManager({})
      const stubGateway = {
        stream: async () => (async function* () {})(),
        complete: async () => ({ text: '' }),
        summarize: async () => '',
        listModels: async () => [],
        stats: () => ({
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUSD: 0,
          avgLatencyMs: 0,
          byModel: {},
        }),
      } as unknown as Gateway
      const app = new Hono<{ Variables: { requestId: string } }>()
      mountToolsRoutes(app, {
        tools: new ToolRegistry({ db, bus, permissions, gateway: stubGateway }),
        permissions,
        guardrails: new GuardrailsManager(),
        gateway: stubGateway,
        bus,
      })

      const waitPromise = bus.waitForPermissionReply('tc-http', 'nonce-http', 10_000, {
        sessionID: 'sess-http',
        tool: 'bash',
        args: { command: 'ls' },
      })

      const pendingRes = await app.fetch(new Request('http://local/permission/pending?sessionID=sess-http'))
      expect(pendingRes.status).toBe(200)
      const pendingBody = (await pendingRes.json()) as { pending: Array<{ toolCallID: string; nonce: string }> }
      expect(pendingBody.pending).toHaveLength(1)
      expect(pendingBody.pending[0]?.toolCallID).toBe('tc-http')

      const badRes = await app.fetch(
        new Request('http://local/permission/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ toolCallID: 'tc-http', nonce: 'bad', decision: 'allow' }),
        }),
      )
      expect(badRes.status).toBe(403)

      const okRes = await app.fetch(
        new Request('http://local/permission/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ toolCallID: 'tc-http', nonce: 'nonce-http', decision: 'allow' }),
        }),
      )
      expect(okRes.status).toBe(200)
      expect(await waitPromise).toBe('allow')

      const goneRes = await app.fetch(
        new Request('http://local/permission/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ toolCallID: 'tc-http', nonce: 'nonce-http', decision: 'allow' }),
        }),
      )
      expect(goneRes.status).toBe(404)
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  test('enforces multi-owner and same-org authorization on REST permission endpoints and WS replies', async () => {
    const { authorizeClientReply } = await import('../auth/approval-auth.js')
    const { sessionVisibleTo } = await import('../auth/session-access.js')
    const { questionTool, getPendingQuestion } = await import('../tools/question.js')

    const dir = mkdtempSync(join(tmpdir(), 'mira-perm-mt-'))
    try {
      const db = createDatabase(join(dir, 'mt.db'))
      await migrate(db)
      const permissions = new PermissionManager({})
      const stubGateway = {
        stream: async () => (async function* () {})(),
        complete: async () => ({ text: '' }),
        summarize: async () => '',
        listModels: async () => [],
        stats: () => ({
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUSD: 0,
          avgLatencyMs: 0,
          byModel: {},
        }),
      } as unknown as Gateway

      // ownerA (org1), ownerB (org2), ownerC (org2 — same org as B)
      const owners: Record<string, string> = {
        'tok-a': 'ownerA',
        'tok-b': 'ownerB',
        'tok-c': 'ownerC',
      }
      const orgs: Record<string, string> = {
        ownerA: 'org1',
        ownerB: 'org2',
        ownerC: 'org2',
      }
      const sessions = new Map<string, { ownerID: string | null; orgID: string | null }>([
        ['sess-a', { ownerID: 'ownerA', orgID: 'org1' }],
        ['sess-b', { ownerID: 'ownerB', orgID: 'org2' }],
      ])
      const orgOfOwner = (o: string | null | undefined) => (o ? orgs[o] : undefined)
      const canOwnerAccess = async (sid: string, caller: string | undefined) => {
        const row = sessions.get(sid)
        if (!row) return false
        return sessionVisibleTo(row, caller, orgOfOwner)
      }
      const authorizedSession = async (id: string, c: { req: { header: (n: string) => string | undefined } }) => {
        const auth = c.req.header('Authorization') ?? ''
        const token = auth.replace(/^Bearer\s+/i, '').trim()
        const caller = owners[token]
        if (!caller) return null
        return (await canOwnerAccess(id, caller)) ? { id } : null
      }

      const app = new Hono<{ Variables: { requestId: string } }>()
      mountToolsRoutes(app, {
        tools: new ToolRegistry({ db, bus, permissions, gateway: stubGateway }),
        permissions,
        guardrails: new GuardrailsManager(),
        gateway: stubGateway,
        bus,
        authorizedSession,
      })

      // Owner B has a pending permission request
      const waitB = bus.waitForPermissionReply('tc-b', 'secret-nonce-b', 10_000, {
        sessionID: 'sess-b',
        tool: 'bash',
        args: { command: 'rm -rf temp' },
      })

      // Owner A cannot list Owner B's pending request or see its nonce
      const listAAll = await app.fetch(
        new Request('http://local/permission/pending', {
          headers: { Authorization: 'Bearer tok-a' },
        }),
      )
      expect(listAAll.status).toBe(200)
      const listAAllBody = (await listAAll.json()) as { pending: Array<{ toolCallID: string; nonce: string }> }
      expect(listAAllBody.pending).toHaveLength(0)

      const listABySession = await app.fetch(
        new Request('http://local/permission/pending?sessionID=sess-b', {
          headers: { Authorization: 'Bearer tok-a' },
        }),
      )
      expect(listABySession.status).toBe(404)

      // Owner A cannot reply to Owner B's permission even if Owner A obtains the valid nonce
      const replyA = await app.fetch(
        new Request('http://local/permission/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: 'Bearer tok-a' },
          body: JSON.stringify({ toolCallID: 'tc-b', nonce: 'secret-nonce-b', decision: 'allow' }),
        }),
      )
      expect(replyA.status).toBe(404)
      expect(bus.getPendingPermission('tc-b')).toBeDefined()

      // Owner A cannot reply via WebSocket either (even with valid toolCallID + nonce and spoofed sessionID)
      const wsDenyA = await authorizeClientReply(
        {
          type: 'permission.reply',
          sessionID: 'sess-a',
          payload: { toolCallID: 'tc-b', nonce: 'secret-nonce-b', decision: 'allow' },
          timestamp: Date.now(),
        },
        {
          getPendingPermission: (id) => bus.getPendingPermission(id),
          getPendingQuestion,
          canAccessSession: (sid) => canOwnerAccess(sid, 'ownerA'),
        },
      )
      expect(wsDenyA.ok).toBe(false)
      if (!wsDenyA.ok) expect(wsDenyA.code).toBe('forbidden')

      // Same-org member (Owner C in org2) CAN list and reply per sessionVisibleTo org policy
      const listC = await app.fetch(
        new Request('http://local/permission/pending?sessionID=sess-b', {
          headers: { Authorization: 'Bearer tok-c' },
        }),
      )
      expect(listC.status).toBe(200)
      const listCBody = (await listC.json()) as { pending: Array<{ toolCallID: string; nonce: string }> }
      expect(listCBody.pending).toHaveLength(1)
      expect(listCBody.pending[0]?.nonce).toBe('secret-nonce-b')

      const replyC = await app.fetch(
        new Request('http://local/permission/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: 'Bearer tok-c' },
          body: JSON.stringify({ toolCallID: 'tc-b', nonce: 'secret-nonce-b', decision: 'deny' }),
        }),
      )
      expect(replyC.status).toBe(200)
      expect(await waitB).toBe('deny')

      // WebSocket question.reply authorization + sessionID binding
      let askedQuestionID = ''
      const unsub = bus.subscribe('question.ask', (ev) => {
        const p = ev.payload as { questionID?: string }
        if (p?.questionID) askedQuestionID = p.questionID
      })
      const qPromise = questionTool.execute(
        {
          questions: [
            {
              question: 'Proceed?',
              header: 'Confirm',
              options: [
                { label: 'Yes', description: 'Continue' },
                { label: 'No', description: 'Stop' },
              ],
            },
          ],
        },
        { sessionID: 'sess-b', messageID: 'm-1', bus } as never,
      )
      unsub()
      expect(askedQuestionID).not.toBe('')

      // Owner A is forbidden from answering Owner B's question over WS
      const qDenyA = await authorizeClientReply(
        {
          type: 'question.reply',
          sessionID: 'sess-a',
          payload: { questionID: askedQuestionID, answers: ['No'] },
          timestamp: Date.now(),
        },
        {
          getPendingPermission: (id) => bus.getPendingPermission(id),
          getPendingQuestion,
          canAccessSession: (sid) => canOwnerAccess(sid, 'ownerA'),
        },
      )
      expect(qDenyA.ok).toBe(false)
      if (!qDenyA.ok) expect(qDenyA.code).toBe('forbidden')

      // Publishing a mismatched sessionID directly on bus must NOT resolve questionTool
      bus.publish({
        type: 'question.reply',
        sessionID: 'sess-a',
        payload: { questionID: askedQuestionID, answers: ['Spoofed'] },
        timestamp: Date.now(),
      })
      expect(getPendingQuestion(askedQuestionID)).toBeDefined()

      // Owner B is authorized, and authoritative sessionID 'sess-b' is stamped onto the event
      const qAllowB = await authorizeClientReply(
        {
          type: 'question.reply',
          sessionID: 'spoofed-ignored',
          payload: { questionID: askedQuestionID, answers: ['Yes'] },
          timestamp: Date.now(),
        },
        {
          getPendingPermission: (id) => bus.getPendingPermission(id),
          getPendingQuestion,
          canAccessSession: (sid) => canOwnerAccess(sid, 'ownerB'),
        },
      )
      expect(qAllowB.ok).toBe(true)
      if (qAllowB.ok) {
        expect(qAllowB.event.sessionID).toBe('sess-b')
        bus.publish(qAllowB.event)
      }
      const qResult = (await qPromise) as { answered?: boolean; answers?: string[] }
      expect(qResult.answered).toBe(true)
      expect(qResult.answers).toEqual(['Yes'])
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })
})

describe('Voice routes status & validation', () => {
  const savedGemini = process.env.GEMINI_API_KEY
  const savedGoogleGen = process.env.GOOGLE_GENERATIVE_AI_API_KEY
  const savedGoogle = process.env.GOOGLE_API_KEY
  const savedOpenAI = process.env.OPENAI_API_KEY

  afterEach(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restore('GEMINI_API_KEY', savedGemini)
    restore('GOOGLE_GENERATIVE_AI_API_KEY', savedGoogleGen)
    restore('GOOGLE_API_KEY', savedGoogle)
    restore('OPENAI_API_KEY', savedOpenAI)
  })

  test('POST /voice/transcribe rejects empty payload with 400', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app)
    const res = await app.fetch(
      new Request('http://local/voice/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )
    expect(res.status).toBe(400)
  })

  test('GET /voice/status reflects Gemini key availability', async () => {
    process.env.GEMINI_API_KEY = 'AIzaTestDummyKey'
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app)
    const res = await app.fetch(new Request('http://local/voice/status'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { available: boolean; provider: string; model: string }
    expect(body.available).toBe(true)
    expect(body.provider).toBe('gemini')
    expect(body.model).toBe('gemini-3.5-transcribe')
  })
})
