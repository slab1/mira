import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from './prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import { readTool } from '../tools/read.js'
import { SubgatewayError } from '../gateway/subgateway.js'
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

describe('SessionPrompt resilience (reasoning nudge & CIRCUIT_OPEN fail-fast)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-prompt-resilience-'))

  afterAll(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('nudges once when model outputs only reasoning with zero tool calls while tools are offered', async () => {
    const db = createDatabase(join(dir, 'reasoning-nudge.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({
      read: { '*': 'allow' },
      external_directory: 'allow',
    })
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })
    tools.register(readTool)
    const sampleFile = join(dir, 'reconcile.ts')
    writeFileSync(sampleFile, 'export function reconcileLedger() { return true }\n')

    let calls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        calls++
        if (calls === 1) {
          const chunks: GatewayChunk[] = [
            {
              type: 'reasoning-delta',
              text: 'I should search for reconcileLedger. Let me use read to check it.',
            },
            {
              type: 'text-delta',
              text: 'I should search for reconcileLedger. Let me use read to check it.',
              promotedFromReasoning: true,
            },
            { type: 'finish', finishReason: 'stop' },
          ]
          return Promise.resolve(
            (async function* () {
              yield* chunks
            })(),
          )
        }
        if (calls === 2) {
          const chunks: GatewayChunk[] = [
            {
              type: 'tool-call',
              toolCall: { id: 'tc-1', name: 'read', args: { path: sampleFile } },
            },
            { type: 'finish', finishReason: 'tool-calls' },
          ]
          return Promise.resolve(
            (async function* () {
              yield* chunks
            })(),
          )
        }
        const chunks: GatewayChunk[] = [
          { type: 'text-delta', text: 'reconcileLedger is defined in reconcile.ts.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* chunks
          })(),
        )
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Reasoning Nudge', cwd: dir })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sess.id, role: 'user', createdAt: Date.now() },
      { id: assistantMessageID, sessionID: sess.id, role: 'assistant', createdAt: Date.now() },
    ])

    const events: Array<{ event: string; data: unknown }> = []
    await (sp as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Where is reconcileLedger defined?',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: (event: string, data: unknown) => {
        events.push({ event, data })
      },
      writer: noopWriter,
    })

    const text = events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { delta?: string }).delta ?? '')
      .join('')
    const toolCalls = events.filter((e) => e.event === 'tool_call')

    expect(calls).toBe(3)
    expect(toolCalls).toHaveLength(1)
    expect(text).toBe('reconcileLedger is defined in reconcile.ts.')
    expect(text).not.toContain('Let me use read to check it')
    db.sqlite.close()
  })

  test('does not nudge when no tools are offered and promotes reasoning cleanly', async () => {
    const db = createDatabase(join(dir, 'no-tools-reasoning.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'deny' })
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    let calls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        calls++
        const chunks: GatewayChunk[] = [
          { type: 'reasoning-delta', text: 'Answer directly from reasoning.' },
          {
            type: 'text-delta',
            text: 'Answer directly from reasoning.',
            promotedFromReasoning: true,
          },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* chunks
          })(),
        )
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'No Tools', cwd: dir })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sess.id, role: 'user', createdAt: Date.now() },
      { id: assistantMessageID, sessionID: sess.id, role: 'assistant', createdAt: Date.now() },
    ])

    const events: Array<{ event: string; data: unknown }> = []
    await (sp as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Explain X',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: (event: string, data: unknown) => {
        events.push({ event, data })
      },
      writer: noopWriter,
    })

    const text = events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { delta?: string }).delta ?? '')
      .join('')
    expect(calls).toBe(1)
    expect(text).toBe('Answer directly from reasoning.')
    db.sqlite.close()
  })

  test('CIRCUIT_OPEN fails fast without 5 transient stream retries', async () => {
    const db = createDatabase(join(dir, 'circuit-open.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'deny' })
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    let calls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        calls++
        return Promise.reject(
          new SubgatewayError({
            message: 'Circuit breaker OPEN for provider "google" — failing fast',
            code: 'CIRCUIT_OPEN',
            provider: 'google',
            lane: 'default',
            status: 503,
            retryable: true,
          }),
        )
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Circuit Open', cwd: dir })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sess.id, role: 'user', createdAt: Date.now() },
      { id: assistantMessageID, sessionID: sess.id, role: 'assistant', createdAt: Date.now() },
    ])

    const events: Array<{ event: string; data: unknown }> = []
    await (sp as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'hello',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: (event: string, data: unknown) => {
        events.push({ event, data })
      },
      writer: noopWriter,
    })

    const errors = events.filter((e) => e.event === 'error')
    expect(calls).toBe(1)
    expect(errors.length).toBeGreaterThanOrEqual(1)
    db.sqlite.close()
  })

  test('records success:false in usage.recordSession on error and cancellation (not just doom loops)', async () => {
    const db = createDatabase(join(dir, 'finish-success.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'deny' })
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    const recorded: Array<{ sessionID: string; success: boolean; doomLoops: number }> = []
    const usageStub = {
      recordSession: async (entry: { sessionID: string; success: boolean; doomLoops: number }) => {
        recorded.push(entry)
      },
    }

    const failingGateway: Gateway = {
      ...stubGateway,
      stream: () =>
        Promise.reject(
          new SubgatewayError({
            message: 'Provider unavailable',
            code: 'CIRCUIT_OPEN',
            provider: 'google',
            lane: 'default',
            status: 503,
            retryable: true,
          }),
        ),
    }

    const spFail = new SessionPrompt({
      db,
      bus,
      gateway: failingGateway,
      tools,
      permissions,
      usage: usageStub as never,
    })
    const sessFail = await spFail.createSession({ title: 'Fail Outcome', cwd: dir })
    const msgFail = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sessFail.id, role: 'user', createdAt: Date.now() },
      { id: msgFail, sessionID: sessFail.id, role: 'assistant', createdAt: Date.now() },
    ])
    await (spFail as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sessFail.id,
      assistantMessageID: msgFail,
      userText: 'trigger fail',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: () => {},
      writer: noopWriter,
    })

    // Aborted turn with zero doom loops must also record success: false
    const ac = new AbortController()
    const abortGateway: Gateway = {
      ...stubGateway,
      stream: () =>
        Promise.resolve(
          (async function* () {
            yield { type: 'text-delta', text: 'partial' } as GatewayChunk
            ac.abort()
            yield { type: 'finish', finishReason: 'stop' } as GatewayChunk
          })(),
        ),
    }
    const spAbort = new SessionPrompt({
      db,
      bus,
      gateway: abortGateway,
      tools,
      permissions,
      usage: usageStub as never,
    })
    const sessAbort = await spAbort.createSession({ title: 'Abort Outcome', cwd: dir })
    const msgAbort = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sessAbort.id, role: 'user', createdAt: Date.now() },
      { id: msgAbort, sessionID: sessAbort.id, role: 'assistant', createdAt: Date.now() },
    ])
    await (spAbort as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sessAbort.id,
      assistantMessageID: msgAbort,
      userText: 'trigger abort',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: () => {},
      writer: noopWriter,
      signal: ac.signal,
    })

    const failRec = recorded.find((r) => r.sessionID === sessFail.id)
    const abortRec = recorded.find((r) => r.sessionID === sessAbort.id)
    expect(failRec?.doomLoops).toBe(0)
    expect(failRec?.success).toBe(false)
    expect(abortRec?.doomLoops).toBe(0)
    expect(abortRec?.success).toBe(false)
    db.sqlite.close()
  })
})
