import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from './prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway } from '../gateway/index.js'

// Wiring check: a session created with the default title takes its name from
// the first user prompt, through the real streamResponse path.

// The stub signals a clean `finish` so the session runLoop terminates instead
// of lingering. Tests drain the SSE body (see `run`) so the loop completes
// before the assertion — otherwise the runLoop outlives the test and touches
// the (soon-closed) database after teardown, spamming "Database has closed".
const stubGateway: Gateway = {
  stream: () =>
    Promise.resolve(
      (async function* () {
        yield { type: 'finish' as const, finishReason: 'stop' as const }
      })(),
    ),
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
}

let db: ReturnType<typeof createDatabase>
let prompt!: SessionPrompt

beforeEach(async () => {
  db = createDatabase(':memory:')
  await migrate(db)
  const bus = new Bus()
  const permissions = new PermissionManager({})
  const tools = new ToolRegistry({ db, bus: new Bus(), permissions, gateway: stubGateway })
  await tools.registerAll()
  prompt = new SessionPrompt({ db, bus, gateway: stubGateway, tools, permissions })
})

afterEach(() => {
  try {
    db.sqlite.close()
  } catch {}
})

/** Drive one prompt turn to completion (drains the SSE stream so runLoop ends). */
const run = async (sessionID: string, text: string) => {
  const res = await prompt.streamResponse(sessionID, text)
  await res.text()
}

describe('streamResponse → auto-title wiring', () => {
  test('first prompt titles a default session', async () => {
    const s = await prompt.createSession({ title: 'New Session' })
    await run(s.id, 'fix the login bug in the auth module\nsteps: 1. reproduce')
    const row = (await prompt.getSession(s.id)) as { title: string }
    expect(row.title).toBe('fix the login bug in the auth module')
  })

  test('a session created with an explicit title keeps it', async () => {
    const s = await prompt.createSession({ title: 'release prep' })
    await run(s.id, 'do the thing')
    const row = (await prompt.getSession(s.id)) as { title: string }
    expect(row.title).toBe('release prep')
  })

  test('first prompt titles New Chat and New chat sessions via streamResponse', async () => {
    const s1 = await prompt.createSession({ title: 'New Chat' })
    const s2 = await prompt.createSession({ title: 'New chat' })
    await run(s1.id, 'refactor oauth callback handler')
    await run(s2.id, 'investigate websocket reconnect delay')
    const row1 = (await prompt.getSession(s1.id)) as { title: string }
    const row2 = (await prompt.getSession(s2.id)) as { title: string }
    expect(row1.title).toBe('refactor oauth callback handler')
    expect(row2.title).toBe('investigate websocket reconnect delay')
  })

  test('second prompt does not retitle', async () => {
    const s = await prompt.createSession({ title: 'New Session' })
    await run(s.id, 'first task')
    await run(s.id, 'a completely different second task that is long')
    const row = (await prompt.getSession(s.id)) as { title: string }
    expect(row.title).toBe('first task')
  })
})
