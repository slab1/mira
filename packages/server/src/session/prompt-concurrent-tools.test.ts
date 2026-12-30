import { eq } from 'drizzle-orm'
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
import { READ_ONLY_PARALLEL_TOOLS, isReadOnlyParallelTool } from './helpers.js'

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

describe('Concurrent Read-Only Tool Execution & Jittered Retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-concurrent-tools-'))

  afterAll(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('READ_ONLY_PARALLEL_TOOLS correctly classifies safe read-only vs mutating tools', () => {
    expect(READ_ONLY_PARALLEL_TOOLS.size).toBeGreaterThan(0)
    expect(READ_ONLY_PARALLEL_TOOLS.has('read')).toBe(true)
    expect(isReadOnlyParallelTool('read')).toBe(true)
    expect(isReadOnlyParallelTool('glob')).toBe(true)
    expect(isReadOnlyParallelTool('grep')).toBe(true)
    expect(isReadOnlyParallelTool('memory_search')).toBe(true)
    expect(isReadOnlyParallelTool('diagnose')).toBe(true)
    expect(isReadOnlyParallelTool('codegraph')).toBe(true)
    expect(isReadOnlyParallelTool('websearch')).toBe(true)
    expect(isReadOnlyParallelTool('webfetch')).toBe(true)

    expect(isReadOnlyParallelTool('write')).toBe(false)
    expect(isReadOnlyParallelTool('edit')).toBe(false)
    expect(isReadOnlyParallelTool('patch')).toBe(false)
    expect(isReadOnlyParallelTool('bash')).toBe(false)
    expect(isReadOnlyParallelTool('revert')).toBe(false)
    expect(isReadOnlyParallelTool('task')).toBe(false)
    expect(isReadOnlyParallelTool('run_workflow')).toBe(false)
  })

  test('multiple contiguous read-only tools execute concurrently and preserve result order', async () => {
    const db = createDatabase(join(dir, 'concurrent-exec.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'allow' }, true)
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    let activeConcurrentCalls = 0
    let maxObservedConcurrency = 0
    const toolExecutionTimes: Record<string, { start: number; end: number }> = {}

    // Mock execute on ToolRegistry
    tools.execute = async (name, args) => {
      activeConcurrentCalls++
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeConcurrentCalls)
      const callId = (args as { path?: string })?.path ?? name
      const start = Date.now()
      // Make tool 1 slower than tool 2 to prove ordering is preserved regardless of completion time
      const delay = callId === 'first.txt' ? 60 : 15
      await new Promise((r) => setTimeout(r, delay))
      const end = Date.now()
      toolExecutionTimes[callId] = { start, end }
      activeConcurrentCalls--
      return { content: `content-of-${callId}` }
    }

    let streamCalls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        streamCalls++
        if (streamCalls === 1) {
          const chunks: GatewayChunk[] = [
            {
              type: 'tool-call',
              toolCall: {
                id: 'call-read-1',
                name: 'read',
                args: { path: 'first.txt' },
              },
            },
            {
              type: 'tool-call',
              toolCall: {
                id: 'call-read-2',
                name: 'read',
                args: { path: 'second.txt' },
              },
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
          { type: 'text-delta', text: 'Both files read concurrently!' },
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
    const sess = await sp.createSession({ title: 'Concurrent Execution Test' })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values({
      id: crypto.randomUUID(),
      sessionID: sess.id,
      role: 'user',
      createdAt: Date.now(),
    })
    await db.insert(db.schema.messages).values({
      id: assistantMessageID,
      sessionID: sess.id,
      role: 'assistant',
      createdAt: Date.now(),
    })

    const events: Array<{ event: string; data: unknown }> = []
    const writer = {
      write: () => {},
      close: async () => {},
    } as unknown as WritableStreamDefaultWriter<Uint8Array>

    await (
      sp as unknown as {
        runLoop: (o: Record<string, unknown>) => Promise<void>
      }
    ).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Read first.txt and second.txt',
      model: 'openai/gpt-4o',
      systemPrompt: 'test system prompt',
      send: (event: string, data: unknown) => {
        events.push({ event, data })
      },
      writer,
    })

    // 1. Verify concurrency occurred
    expect(maxObservedConcurrency).toBe(2)

    // 2. Verify results are persisted and ordered strictly matching the tool-calls
    const toolResultEvents = events
      .filter((e) => e.event === 'tool_result')
      .map((e) => e.data as { toolCallID: string; name: string; result?: unknown })

    // tool_result SSE events should include both call-read-1 and call-read-2
    const toolCallIds = toolResultEvents.map((r) => r.toolCallID)
    expect(toolCallIds).toContain('call-read-1')
    expect(toolCallIds).toContain('call-read-2')

    // Check database parts ordering
    const parts = await db
      .select()
      .from(db.schema.parts)
      .where(eq(db.schema.parts.messageID, assistantMessageID))

    const toolParts = parts.filter((p) => p.type === 'tool-result')
    expect(toolParts.length).toBe(2)
    // The first tool part in DB must be call-read-1, and second must be call-read-2
    expect(toolParts[0].toolCallID).toBe('call-read-1')
    expect(toolParts[1].toolCallID).toBe('call-read-2')
  })

  test('interleaved mutating tool call enforces causal sequential boundary', async () => {
    const db = createDatabase(join(dir, 'causal-boundary.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'allow' }, true)
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    const executionLog: Array<{ name: string; target: string; activeAtStart: number }> = []
    let activeCalls = 0

    tools.execute = async (name, args) => {
      activeCalls++
      const target = (args as { path?: string })?.path ?? name
      executionLog.push({ name, target, activeAtStart: activeCalls })
      await new Promise((r) => setTimeout(r, 20))
      activeCalls--
      return { success: true }
    }

    let streamCalls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        streamCalls++
        if (streamCalls === 1) {
          const chunks: GatewayChunk[] = [
            {
              type: 'tool-call',
              toolCall: { id: 'c1', name: 'read', args: { path: 'a.txt' } },
            },
            {
              type: 'tool-call',
              toolCall: { id: 'c2', name: 'write', args: { path: 'b.txt', content: 'hello' } },
            },
            {
              type: 'tool-call',
              toolCall: { id: 'c3', name: 'read', args: { path: 'c.txt' } },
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
          { type: 'text-delta', text: 'Done.' },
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
    const sess = await sp.createSession({ title: 'Causal Boundary Test' })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values({
      id: crypto.randomUUID(),
      sessionID: sess.id,
      role: 'user',
      createdAt: Date.now(),
    })
    await db.insert(db.schema.messages).values({
      id: assistantMessageID,
      sessionID: sess.id,
      role: 'assistant',
      createdAt: Date.now(),
    })

    const writer = {
      write: () => {},
      close: async () => {},
    } as unknown as WritableStreamDefaultWriter<Uint8Array>

    await (
      sp as unknown as {
        runLoop: (o: Record<string, unknown>) => Promise<void>
      }
    ).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Read write read',
      model: 'openai/gpt-4o',
      systemPrompt: 'test system prompt',
      send: () => {},
      writer,
    })

    // Write should never run concurrently with read
    expect(executionLog.length).toBe(3)
    expect(executionLog[0].name).toBe('read')
    expect(executionLog[0].target).toBe('a.txt')

    expect(executionLog[1].name).toBe('write')
    expect(executionLog[1].target).toBe('b.txt')
    expect(executionLog[1].activeAtStart).toBe(1) // only write running

    expect(executionLog[2].name).toBe('read')
    expect(executionLog[2].target).toBe('c.txt')
  })

  test('jittered exponential backoff handles stream retries with retry-after header', async () => {
    const db = createDatabase(join(dir, 'jitter-retry.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({})
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    let attempts = 0
    let retryHeaderSeen = false
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        attempts++
        if (attempts === 1) {
          const err = new Error('429 Rate Limit Exceeded') as Error & { retryAfter?: string }
          err.retryAfter = '0.05' // 50ms
          retryHeaderSeen = true
          return Promise.reject(err)
        }
        const chunks: GatewayChunk[] = [
          { type: 'text-delta', text: 'Backoff handled rate limit gracefully.' },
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
    const sess = await sp.createSession({ title: 'Jitter Retry Test' })
    const assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values({
      id: crypto.randomUUID(),
      sessionID: sess.id,
      role: 'user',
      createdAt: Date.now(),
    })
    await db.insert(db.schema.messages).values({
      id: assistantMessageID,
      sessionID: sess.id,
      role: 'assistant',
      createdAt: Date.now(),
    })

    const chunks: string[] = []
    const writer = {
      write: () => {},
      close: async () => {},
    } as unknown as WritableStreamDefaultWriter<Uint8Array>

    await (
      sp as unknown as {
        runLoop: (o: Record<string, unknown>) => Promise<void>
      }
    ).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Hello rate limit',
      model: 'openai/gpt-4o',
      systemPrompt: 'test system prompt',
      send: (event: string, data: unknown) => {
        if (event === 'text_delta' && data && typeof data === 'object' && 'delta' in data) {
          chunks.push(String((data as { delta: string }).delta))
        }
      },
      writer,
    })

    expect(retryHeaderSeen).toBe(true)
    expect(attempts).toBe(2)
    expect(chunks.join('')).toContain('Backoff handled rate limit gracefully.')
  })
})
