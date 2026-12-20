import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from './prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway, GatewayChunk } from '../gateway/index.js'

const noopWriter = {
  write: () => {},
  close: async () => {},
} as unknown as WritableStreamDefaultWriter<Uint8Array>

describe('SessionPrompt display-only reasoning persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-reasoning-persist-'))

  afterAll(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('persists one reasoning part per step and excludes it from loadContext on future turns', async () => {
    const db = createDatabase(join(dir, 'reasoning.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ read: { '*': 'allow' } })
    const gateway: Gateway = {
      stream: () => {
        const chunks: GatewayChunk[] = [
          { type: 'reasoning-delta', text: 'First thought chunk. ' },
          { type: 'reasoning-delta', text: 'Second thought chunk.' },
          { type: 'text-delta', text: 'Here is the final answer.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* chunks
          })(),
        )
      },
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
    const tools = new ToolRegistry({ db, bus, permissions, gateway })
    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Reasoning Display Only', cwd: dir })

    const userMsgID = crypto.randomUUID()
    const assistantMsgID = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: userMsgID, sessionID: sess.id, role: 'user', createdAt: Date.now() },
      { id: assistantMsgID, sessionID: sess.id, role: 'assistant', createdAt: Date.now() + 1 },
    ])
    await db.insert(db.schema.parts).values({
      id: crypto.randomUUID(),
      messageID: userMsgID,
      sessionID: sess.id,
      type: 'text',
      text: 'Hello',
      createdAt: Date.now(),
    })

    await (sp as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sess.id,
      assistantMessageID: assistantMsgID,
      userText: 'Hello',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      writer: noopWriter,
      send: () => {},
    })

    const savedParts = await db.query.parts.findMany({
      where: (p, { eq }) => eq(p.messageID, assistantMsgID),
    })
    const reasoningParts = savedParts.filter((p) => p.type === 'reasoning')
    expect(reasoningParts.length).toBe(1)
    expect(reasoningParts[0].text).toBe('First thought chunk. Second thought chunk.')
    expect(reasoningParts[0].toolCallID).toBe('reasoning-step-1')
    expect(reasoningParts[0].args).toEqual({ step: 1 })

    // Updating the same step via upsertReasoningPart stays idempotent (1 row, updated text)
    await (
      sp as unknown as {
        upsertReasoningPart: (m: string, s: string, step: number, text: string) => Promise<void>
      }
    ).upsertReasoningPart(assistantMsgID, sess.id, 1, 'Updated reasoning text.')
    const afterUpdate = await db.query.parts.findMany({
      where: (p, { eq }) => eq(p.messageID, assistantMsgID),
    })
    const updatedReasoning = afterUpdate.filter((p) => p.type === 'reasoning')
    expect(updatedReasoning.length).toBe(1)
    expect(updatedReasoning[0].text).toBe('Updated reasoning text.')

    // Verify loadContext excludes persisted reasoning parts so zero extra input tokens are sent
    const ctx = await (
      sp as unknown as {
        loadContext: (sessionID: string, systemPrompt: string) => Promise<Array<{ role: string; content: unknown }>>
      }
    ).loadContext(sess.id, 'sys')
    const serialized = JSON.stringify(ctx)
    expect(serialized).toContain('Here is the final answer.')
    expect(serialized).not.toContain('Updated reasoning text.')
    expect(serialized).not.toContain('First thought chunk.')
  })
})
