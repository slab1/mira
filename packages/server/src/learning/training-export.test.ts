import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { mountAdminRoutes } from '../routes/admin.js'
import {
  TrainingApprovals,
  pseudonymizeSessionId,
  sessionToTrainingRecord,
  type ExportMessage,
} from './training-export.js'

const convo = (): ExportMessage[] => [
  { role: 'user', parts: [{ type: 'text', text: 'Read the config' }] },
  {
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Reading it.' },
      { type: 'tool-call', tool: 'read', toolCallID: 'c1', args: { path: 'a.json' } },
      { type: 'tool-result', toolCallID: 'c1', result: '{"x":1}' },
      { type: 'text', text: 'x is 1.' },
    ],
  },
]

describe('sessionToTrainingRecord', () => {
  test('maps text, tool calls, tool results and the final answer in order', () => {
    const rec = sessionToTrainingRecord('sess-1', convo())
    if (typeof rec === 'string') throw new Error(rec)
    expect(rec.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(rec.messages[1].tool_calls).toEqual([{ name: 'read', arguments: { path: 'a.json' } }])
    expect(rec.messages[2]).toMatchObject({ role: 'tool', name: 'read', content: '{"x":1}' })
    expect(rec.messages[3].content).toBe('x is 1.')
    expect(rec.approved).toBe(true)
  })

  test('hashes the session id instead of exporting it', () => {
    const rec = sessionToTrainingRecord('sess-1', convo())
    if (typeof rec === 'string') throw new Error(rec)
    expect(rec.session_id).toBe(pseudonymizeSessionId('sess-1'))
    expect(rec.session_id).not.toContain('sess-1')
    expect(pseudonymizeSessionId('a')).not.toBe(pseudonymizeSessionId('b'))
  })

  test('redacts secrets in text, arguments and results', () => {
    const m = convo()
    m[0].parts![0].text = 'use key sk-live-1234567890abcdefghij please'
    m[1].parts![1].args = { token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', path: 'a' }
    const rec = sessionToTrainingRecord('s', m)
    expect(JSON.stringify(rec)).not.toMatch(/sk-live-1234567890|ghp_abcdefghijkl/)
  })

  test('refuses sessions with attachments, tool errors, or no final answer', () => {
    const withFile = convo()
    withFile[0].parts!.push({ type: 'file' })
    expect(sessionToTrainingRecord('s', withFile)).toBe('has attachments')

    const err = convo()
    err[1].parts![2].isError = true
    expect(sessionToTrainingRecord('s', err)).toBe('tool error in session')

    const noAnswer = convo()
    noAnswer[1].parts!.pop()
    expect(sessionToTrainingRecord('s', noAnswer)).toBe('must end with an assistant answer')

    expect(
      sessionToTrainingRecord('s', [{ role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }]),
    ).toBe('no user message')
  })

  test('drops reasoning parts', () => {
    const m = convo()
    m[1].parts!.unshift({ type: 'reasoning', text: 'secret chain of thought' })
    expect(JSON.stringify(sessionToTrainingRecord('s', m))).not.toContain('chain of thought')
  })
})

describe('admin training export', () => {
  let server!: { stop: (c?: boolean) => void; port: number | undefined }
  let db!: ReturnType<typeof createDatabase>
  let base = ''

  beforeAll(async () => {
    db = createDatabase(':memory:')
    await migrate(db)
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountAdminRoutes(app, {
      db,
      REQUIRED_TOKEN: 'tok',
      NO_AUTH_MODE: false,
      API_KEY_OWNERS: new Map(),
      API_KEY_CREDENTIAL_ROLES: new Map(),
      API_KEY_EXPIRES_AT: new Map(),
      API_KEY_REVOKED_AT: new Map(),
      LEGACY_API_KEY_ROLES: new Map(),
      resolveOwner: (t: string) => (t === 'tok' ? 'default' : undefined),
      resolveRole: (t: string) => (t === 'tok' ? 'admin' : 'operator'),
      bearerOf: (h?: string) => (h?.startsWith('Bearer ') ? h.slice(7) : ''),
      sessionOwnerCache: new Map(),
    })
    server = Bun.serve({ port: 0, fetch: app.fetch })
    base = `http://127.0.0.1:${server.port}`

    const now = Date.now()
    for (const sid of ['ok-sess', 'unapproved', 'attach-sess']) {
      db.sqlite.exec(
        `INSERT INTO sessions (id, created_at, updated_at) VALUES ('${sid}', ${now}, ${now})`,
      )
    }
    const add = (sid: string, mid: string, role: string, t: number) =>
      db.sqlite.exec(
        `INSERT INTO messages (id, session_id, role, created_at) VALUES ('${mid}', '${sid}', '${role}', ${t})`,
      )
    const part = (sid: string, mid: string, id: string, type: string, text: string, t: number) =>
      db.sqlite
        .prepare(
          'INSERT INTO parts (id, message_id, session_id, type, text, created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(id, mid, sid, type, text, t)
    for (const sid of ['ok-sess', 'unapproved', 'attach-sess']) {
      add(sid, `${sid}-u`, 'user', 1)
      part(sid, `${sid}-u`, `${sid}-up`, 'text', `question number ${sid.length}`, 1)
      add(sid, `${sid}-a`, 'assistant', 2)
      part(sid, `${sid}-a`, `${sid}-ap`, 'text', 'answer', 2)
    }
    part('attach-sess', 'attach-sess-u', 'f1', 'file', '', 1)
    const approvals = new TrainingApprovals(db)
    approvals.set('ok-sess', true)
    approvals.set('attach-sess', true)
  })

  afterAll(() => {
    try {
      server.stop(true)
    } catch {}
  })

  test('requires admin', async () => {
    expect((await fetch(`${base}/admin/training/export`)).status).toBe(401)
    expect(
      (await fetch(`${base}/admin/training/export`, { headers: { Authorization: 'Bearer nope' } }))
        .status,
    ).toBe(401)
  })

  test('exports only approved, usable sessions and reports skips', async () => {
    const res = await fetch(`${base}/admin/training/export`, {
      headers: { Authorization: 'Bearer tok' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Exported')).toBe('1')
    expect(res.headers.get('X-Skipped')).toBe('1')
    const rows = (await res.text())
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(rows).toHaveLength(1)
    expect(rows[0].session_id).toBe(pseudonymizeSessionId('ok-sess'))
    expect(JSON.stringify(rows)).not.toContain('unapproved')
    expect(JSON.stringify(rows)).not.toContain('ok-sess')
  })

  test('approval can be revoked', () => {
    const a = new TrainingApprovals(db)
    a.set('ok-sess', false)
    expect(a.isApproved('ok-sess')).toBe(false)
    expect(a.list()).toEqual(['attach-sess'])
  })
})
