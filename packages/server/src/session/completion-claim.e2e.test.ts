import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from './prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import { editTool } from '../tools/edit.js'
import { readTool } from '../tools/read.js'
import { DENIED_EDIT_NOTE, UNVERIFIED_EDIT_NOTE } from './completion-claim.js'
import type { Gateway, GatewayChunk } from '../gateway/index.js'

const stubGateway: Gateway = {
  stream: () => Promise.resolve((async function* () {})()),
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
const noopWriter = {
  write: () => {},
  close: async () => {},
} as unknown as WritableStreamDefaultWriter<Uint8Array>

function stream(chunks: GatewayChunk[]) {
  return Promise.resolve(
    (async function* () {
      yield* chunks
    })(),
  )
}

describe('unverified-edit-claim guard through the real session loop', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-claim-guard-'))
  afterAll(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  /** Runs one turn: the scripted model makes `steps` tool calls in order, then answers with `claim`. */
  async function runTurn(
    name: string,
    steps: Array<{ name: string; args: Record<string, string> }>,
    claim: string,
  ) {
    const db = createDatabase(join(dir, `${name}.db`))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'allow' })
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })
    tools.register(editTool)
    tools.register(readTool)
    let calls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        calls++
        const step = steps[calls - 1]
        if (step) {
          return stream([
            {
              type: 'tool-call',
              toolCall: { id: `tc-${calls}`, name: step.name, args: step.args },
            },
            { type: 'finish', finishReason: 'tool-calls' },
          ])
        }
        return stream([
          { type: 'text-delta', text: claim },
          { type: 'finish', finishReason: 'stop' },
        ])
      },
    }
    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: name, cwd: dir })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sess.id, role: 'user', createdAt: Date.now() },
      { id: assistantMessageID, sessionID: sess.id, role: 'assistant', createdAt: Date.now() },
    ])
    const events: Array<{ event: string; data: unknown }> = []
    await (sp as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Change Math.floor to Math.round in money.ts and tell me when done.',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: (event: string, data: unknown) => events.push({ event, data }),
      writer: noopWriter,
    })
    db.sqlite.close()
    return events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { delta?: string }).delta ?? '')
      .join('')
  }

  test('claim with NO edit call gets the note', async () => {
    const text = await runTurn('no-edit', [], 'The fix has been applied. It now uses Math.round.')
    expect(text).toContain('The fix has been applied.')
    expect(text).toContain(UNVERIFIED_EDIT_NOTE)
  })

  test('claim after a REFUSED edit (ok:false) gets the note', async () => {
    const f = join(dir, 'money-refused.ts')
    writeFileSync(f, 'return Math.floor(value * 100) / 100\n')
    const text = await runTurn(
      'refused',
      [
        { name: 'read', args: { path: f } },
        {
          name: 'edit',
          args: { path: f, oldString: 'THIS TEXT IS NOT IN THE FILE', newString: 'x' },
        },
      ],
      "I've changed Math.floor to Math.round.",
    )
    expect(readFileSync(f, 'utf8')).toContain('Math.floor')
    expect(text).toContain(UNVERIFIED_EDIT_NOTE)
  })

  test('claim after a SUCCESSFUL edit gets no note', async () => {
    const f = join(dir, 'money-ok.ts')
    writeFileSync(f, 'return Math.floor(value * 100) / 100\n')
    const text = await runTurn(
      'ok',
      [
        { name: 'read', args: { path: f } },
        { name: 'edit', args: { path: f, oldString: 'Math.floor', newString: 'Math.round' } },
      ],
      'The fix has been applied.',
    )
    expect(readFileSync(f, 'utf8')).toContain('Math.round')
    expect(text).not.toContain(UNVERIFIED_EDIT_NOTE)
  })

  test('honest refusal gets no note', async () => {
    const text = await runTurn(
      'honest',
      [],
      'I cannot edit files here. Proposed diff: -floor +round.',
    )
    expect(text).not.toContain(UNVERIFIED_EDIT_NOTE)
  })

  test('refused edit + narrative with no claim wording still gets the denied note', async () => {
    const f = join(dir, 'money-denied.ts')
    writeFileSync(f, 'return Math.floor(value * 100) / 100\n')
    const text = await runTurn(
      'denied-narrative',
      [
        { name: 'read', args: { path: f } },
        { name: 'edit', args: { path: f, oldString: 'NOT IN FILE', newString: 'x' } },
      ],
      'Rounding in money.ts now uses Math.round, so totals match.',
    )
    expect(readFileSync(f, 'utf8')).toContain('Math.floor')
    expect(text).toContain(DENIED_EDIT_NOTE)
  })

  test('successful edit or no edit attempt gets no denied note', async () => {
    const f = join(dir, 'money-ok2.ts')
    writeFileSync(f, 'return Math.floor(value * 100) / 100\n')
    const ok = await runTurn(
      'denied-ok',
      [
        { name: 'read', args: { path: f } },
        { name: 'edit', args: { path: f, oldString: 'Math.floor', newString: 'Math.round' } },
      ],
      'Done, uses Math.round.',
    )
    expect(ok).not.toContain(DENIED_EDIT_NOTE)
    const none = await runTurn('denied-none', [], 'Here is a proposed diff.')
    expect(none).not.toContain(DENIED_EDIT_NOTE)
  })
})
