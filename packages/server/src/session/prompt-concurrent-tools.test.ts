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
import {
  READ_ONLY_PARALLEL_TOOLS,
  MAX_PARALLEL_TOOL_CALLS,
  isReadOnlyParallelTool,
  extractRetryAfterHeader,
  sleepWithSignal,
} from './helpers.js'
import { DoomLoopDetector } from './doom-loop-detector.js'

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

  test('READ_ONLY_PARALLEL_TOOLS and isReadOnlyParallelTool enforce verified read-only safety', () => {
    expect(READ_ONLY_PARALLEL_TOOLS.size).toBeGreaterThan(0)
    expect(READ_ONLY_PARALLEL_TOOLS.has('read')).toBe(true)

    for (const tool of [
      'read',
      'glob',
      'grep',
      'memory_search',
      'finding_list',
      'session_list',
      'findCallers',
      'findDependencies',
      'findDependents',
      'analyzeRemoval',
      'getRepoMap',
      'analyzeImpact',
      'websearch',
      'webfetch',
      'tool_search',
      'think',
    ]) {
      expect(isReadOnlyParallelTool(tool)).toBe(true)
    }

    // Mutating, side-effecting, or non-existent phantom names must NEVER parallelize
    for (const unsafe of [
      'write',
      'edit',
      'patch',
      'bash',
      'revert',
      'task',
      'run_workflow',
      'session_fork',
      'diagnose',
      'codegraph',
      'open_findings',
    ]) {
      expect(isReadOnlyParallelTool(unsafe)).toBe(false)
    }

    // lsp fails closed without args or on rename, allows read-only ops
    expect(isReadOnlyParallelTool('lsp')).toBe(false)
    expect(isReadOnlyParallelTool('lsp', {})).toBe(false)
    expect(isReadOnlyParallelTool('lsp', { operation: 'rename' })).toBe(false)
    expect(isReadOnlyParallelTool('lsp', { action: 'RENAME' })).toBe(false)
    expect(isReadOnlyParallelTool('lsp', { operation: 'hover' })).toBe(true)
    expect(isReadOnlyParallelTool('lsp', { operation: 'references' })).toBe(true)
  })

  test('extractRetryAfterHeader and sleepWithSignal handle all provider formats and fast abort', async () => {
    expect(extractRetryAfterHeader(null)).toBeNull()
    expect(extractRetryAfterHeader({ retryAfter: '2.5' })).toBe('2.5')
    expect(extractRetryAfterHeader({ retryAfter: 3 })).toBe('3')
    expect(extractRetryAfterHeader({ retryAfterMs: 1500 })).toBe('1.5')
    expect(extractRetryAfterHeader({ headers: new Headers({ 'Retry-After': '4' }) })).toBe('4')
    expect(extractRetryAfterHeader({ headers: { 'reTry-aFter': '7' } })).toBe('7')

    const ac = new AbortController()
    const t0 = Date.now()
    setTimeout(() => ac.abort(), 30)
    const completed = await sleepWithSignal(10_000, ac.signal)
    expect(completed).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1_000)

    expect(await sleepWithSignal(5)).toBe(true)
  })

  test('DoomLoopDetector.peekBatch detects loops without mutating history', () => {
    const det = new DoomLoopDetector()
    det.check({ name: 'read', args: { path: 'x.ts' } })
    const before = det.getStats()

    const dupPeek = det.peekBatch([
      { name: 'read', args: { path: 'x.ts' } },
      { name: 'read', args: { path: 'x.ts' } },
    ])
    expect(dupPeek.detected).toBe(true)
    expect(dupPeek.index).toBe(1)
    expect(det.getStats()).toEqual(before)

    const okPeek = det.peekBatch([
      { name: 'read', args: { path: 'a.ts' } },
      { name: 'read', args: { path: 'b.ts' } },
    ])
    expect(okPeek.detected).toBe(false)
    expect(det.getStats()).toEqual(before)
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

    // tool_result SSE events must be emitted strictly in original tool-call order
    const toolCallIds = toolResultEvents.map((r) => r.toolCallID)
    expect(toolCallIds).toEqual(['call-read-1', 'call-read-2'])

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

  test('parallel wave cap limits max concurrent reads while preserving DB order', async () => {
    const db = createDatabase(join(dir, 'wave-cap.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({ '*': 'allow' }, true)
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    let active = 0
    let maxActive = 0
    tools.execute = async (_name, args) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 35))
      active--
      return { path: (args as { path?: string })?.path ?? '' }
    }

    const totalReads = MAX_PARALLEL_TOOL_CALLS + 2
    let streamCalls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        streamCalls++
        if (streamCalls === 1) {
          const chunks: GatewayChunk[] = [
            ...Array.from({ length: totalReads }, (_, i) => ({
              type: 'tool-call' as const,
              toolCall: { id: `wave-${i}`, name: 'read', args: { path: `f${i}.txt` } },
            })),
            { type: 'finish' as const, finishReason: 'tool-calls' },
          ]
          return Promise.resolve(
            (async function* () {
              yield* chunks
            })(),
          )
        }
        const doneChunks: GatewayChunk[] = [
          { type: 'text-delta', text: 'Wave complete.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* doneChunks
          })(),
        )
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Wave Cap Test' })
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
      userText: 'Read many files',
      model: 'openai/gpt-4o',
      systemPrompt: 'test system prompt',
      send: () => {},
      writer,
    })

    expect(maxActive).toBeLessThanOrEqual(MAX_PARALLEL_TOOL_CALLS)
    expect(maxActive).toBeGreaterThan(1)

    const parts = await db
      .select()
      .from(db.schema.parts)
      .where(eq(db.schema.parts.messageID, assistantMessageID))
    const toolParts = parts.filter((p) => p.type === 'tool-result')
    expect(toolParts.map((p) => p.toolCallID)).toEqual(
      Array.from({ length: totalReads }, (_, i) => `wave-${i}`),
    )
  })

  test('batch fallback on deny does not double-count DoomLoopDetector history', async () => {
    const db = createDatabase(join(dir, 'fallback-no-double-doom.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager(
      { read: { 'allowed.txt': 'allow', 'blocked.txt': 'deny' } },
      false,
    )
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    const executed: string[] = []
    tools.execute = async (_name, args) => {
      const p = String((args as { path?: string })?.path ?? '')
      executed.push(p)
      return { ok: true, path: p }
    }

    let streamCalls = 0
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        streamCalls++
        if (streamCalls === 1) {
          // Step 1: read allowed.txt + blocked.txt → batch falls back to sequential
          // If preflight mutated DoomLoopDetector, allowed.txt would be counted twice
          const c1: GatewayChunk[] = [
            {
              type: 'tool-call',
              toolCall: { id: 'fb-1', name: 'read', args: { path: 'allowed.txt' } },
            },
            {
              type: 'tool-call',
              toolCall: { id: 'fb-2', name: 'read', args: { path: 'blocked.txt' } },
            },
            { type: 'finish', finishReason: 'tool-calls' },
          ]
          return Promise.resolve(
            (async function* () {
              yield* c1
            })(),
          )
        }
        if (streamCalls === 2) {
          // Step 2: 2nd call to allowed.txt must still execute (NOT trigger 3x doom loop!)
          const c2: GatewayChunk[] = [
            {
              type: 'tool-call',
              toolCall: { id: 'fb-3', name: 'read', args: { path: 'allowed.txt' } },
            },
            { type: 'finish', finishReason: 'tool-calls' },
          ]
          return Promise.resolve(
            (async function* () {
              yield* c2
            })(),
          )
        }
        const c3: GatewayChunk[] = [
          { type: 'text-delta', text: 'Completed without false doom loop.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* c3
          })(),
        )
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Fallback No Double Doom' })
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
      userText: 'Read allowed and blocked',
      model: 'openai/gpt-4o',
      systemPrompt: 'test system prompt',
      send: (event: string, data: unknown) => events.push({ event, data }),
      writer,
    })

    expect(executed).toEqual(['allowed.txt', 'allowed.txt'])
    expect(events.some((e) => e.event === 'doom_loop_adjusted')).toBe(false)
    expect(events.some((e) => e.event === 'doom_loop')).toBe(false)
  })

  test('abort during Retry-After backoff exits promptly without waiting full delay', async () => {
    const db = createDatabase(join(dir, 'abort-backoff.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({})
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    const ac = new AbortController()
    const gateway: Gateway = {
      ...stubGateway,
      stream: () => {
        const err = new Error('429 Too Many Requests') as Error & { headers?: Headers }
        err.headers = new Headers({ 'Retry-After': '15' })
        setTimeout(() => ac.abort(), 40)
        return Promise.reject(err)
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Abort Backoff Test' })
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

    const events: string[] = []
    const writer = {
      write: () => {},
      close: async () => {},
    } as unknown as WritableStreamDefaultWriter<Uint8Array>

    const t0 = Date.now()
    await (
      sp as unknown as {
        runLoop: (o: Record<string, unknown>) => Promise<void>
      }
    ).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Trigger long backoff then cancel',
      model: 'openai/gpt-4o',
      systemPrompt: 'test system prompt',
      signal: ac.signal,
      send: (event: string) => events.push(event),
      writer,
    })

    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(events).toContain('aborted')
  })
})
