import { describe, test, expect } from 'bun:test'
import { z } from 'zod'
import { ToolRegistry, type ToolDef, type ToolContext, type RegistryDeps } from './registry.js'

/**
 * Deterministic seam tests for ToolRegistry.
 *
 * Deps note: db/bus/permissions/gateway are stubbed with empty objects because the
 * code paths under test (timeout wrapper, maxCallsPerRun, result normalization,
 * tool.executed events) never dereference them for a non-mutating fake tool —
 * guardrails is left undefined so pre/post checks are skipped.
 */

function makeRegistry(): ToolRegistry {
  const deps = {
    db: {} as RegistryDeps['db'],
    bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
    permissions: {} as RegistryDeps['permissions'],
    gateway: {} as RegistryDeps['gateway'],
    // guardrails intentionally omitted
  } as RegistryDeps
  return new ToolRegistry(deps)
}

function fakeTool(overrides: Partial<ToolDef> & { name: string }): ToolDef {
  return {
    description: 'fake tool for tests',
    schema: z.object({}).passthrough(),
    category: 'other',
    execute: async () => ({ done: true }),
    ...overrides,
  } as ToolDef
}

const ctx = (overrides?: Partial<ToolContext>): ToolContext => ({
  sessionID: 'sess-1',
  messageID: 'msg-1',
  ...overrides,
})

describe('ToolRegistry.execute — timeout wrapper', () => {
  test('rejects with TOOL_TIMEOUT when tool.execute exceeds metadata.timeoutMs', async () => {
    const reg = makeRegistry()
    reg.register(
      fakeTool({
        name: 'slow_tool',
        metadata: {
          riskLevel: 'low',
          sideEffect: 'none',
          isReadOnly: true,
          isIdempotent: true,
          timeoutMs: 50, // per-tool timeoutMs is the injectable seam (default 30000)
        },
        execute: () => new Promise((resolve) => setTimeout(resolve, 500)),
      }),
    )
    let err: unknown
    try {
      await reg.execute('slow_tool', {}, ctx())
    } catch (e) {
      err = e
    }
    expect(String(err)).toContain('timed out after 50ms')
    expect((err as { code?: string })?.code).toBe('TOOL_TIMEOUT')
  })

  test('resolves normally when tool finishes within timeoutMs', async () => {
    const reg = makeRegistry()
    reg.register(
      fakeTool({
        name: 'fast_tool',
        metadata: {
          riskLevel: 'low',
          sideEffect: 'none',
          isReadOnly: true,
          isIdempotent: true,
          timeoutMs: 1000,
        },
        execute: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 10)),
      }),
    )
    const out = await reg.execute('fast_tool', {}, ctx())
    expect(out).toEqual({ ok: true })
  })

  test('tool.executed bus event has success:false + errorCode on timeout', async () => {
    const reg = makeRegistry()
    const events: Array<Record<string, unknown>> = []
    reg.register(
      fakeTool({
        name: 'slow_bus_tool',
        metadata: {
          riskLevel: 'low',
          sideEffect: 'none',
          isReadOnly: true,
          isIdempotent: true,
          timeoutMs: 40,
        },
        execute: () => new Promise((resolve) => setTimeout(resolve, 400)),
      }),
    )
    await expect(
      reg.execute(
        'slow_bus_tool',
        {},
        ctx({ bus: { publish: (e: Record<string, unknown>) => void events.push(e) } as never }),
      ),
    ).rejects.toThrow('timed out')
    expect(events).toHaveLength(1)
    const payload = events[0].payload as Record<string, unknown>
    expect(payload.tool).toBe('slow_bus_tool')
    expect(payload.success).toBe(false)
    expect(payload.errorCode).toBe('TOOL_TIMEOUT')
  })

  test('clears timeout timer when tool finishes early so signal is never aborted later', async () => {
    const reg = makeRegistry()
    let capturedSignal: AbortSignal | undefined
    reg.register(
      fakeTool({
        name: 'fast_signal_tool',
        metadata: {
          riskLevel: 'low',
          sideEffect: 'none',
          isReadOnly: true,
          isIdempotent: true,
          timeoutMs: 40,
        },
        execute: async (_args, toolCtx) => {
          capturedSignal = toolCtx.signal
          return { ok: true }
        },
      }),
    )
    const out = await reg.execute('fast_signal_tool', {}, ctx())
    expect(out).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 70))
    expect(capturedSignal?.aborted).toBe(false)
  })

  test('swallows late rejection from timed-out tool without unhandledRejection', async () => {
    const reg = makeRegistry()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      reg.register(
        fakeTool({
          name: 'late_reject_tool',
          metadata: {
            riskLevel: 'low',
            sideEffect: 'none',
            isReadOnly: true,
            isIdempotent: true,
            timeoutMs: 25,
          },
          execute: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error('late boom after timeout')), 60)
            }),
        }),
      )
      await expect(reg.execute('late_reject_tool', {}, ctx())).rejects.toThrow('timed out')
      await new Promise((r) => setTimeout(r, 90))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('ToolRegistry.execute — maxCallsPerRun rate limit', () => {
  test('throws TOOL_RATE_LIMIT after maxCallsPerRun, counts per session', async () => {
    const reg = makeRegistry()
    let calls = 0
    reg.register(
      fakeTool({
        name: 'limited_tool',
        metadata: {
          riskLevel: 'low',
          sideEffect: 'none',
          isReadOnly: true,
          isIdempotent: true,
          maxCallsPerRun: 2,
        },
        execute: async () => {
          calls++
          return { calls }
        },
      }),
    )
    await reg.execute('limited_tool', {}, ctx())
    await reg.execute('limited_tool', {}, ctx())
    let err: unknown
    try {
      await reg.execute('limited_tool', {}, ctx())
    } catch (e) {
      err = e
    }
    expect((err as { code?: string })?.code).toBe('TOOL_RATE_LIMIT')
    expect(String(err)).toContain('rate limit exceeded')
    expect(calls).toBe(2) // third call never executed

    // different session has an independent counter
    const other = await reg.execute('limited_tool', {}, ctx({ sessionID: 'sess-2' }))
    expect(other).toEqual({ calls: 3 })
  })
})

describe('ToolRegistry.execute — result normalization', () => {
  test('primitive (non-object) result is wrapped as { ok: true, data }', async () => {
    const reg = makeRegistry()
    reg.register(fakeTool({ name: 'prim_tool', execute: async () => 'hello' as never }))
    const out = (await reg.execute('prim_tool', {}, ctx())) as { ok: boolean; data: string }
    expect(out.ok).toBe(true)
    expect(out.data).toBe('hello')
  })

  test('object result passes through unwrapped', async () => {
    const reg = makeRegistry()
    reg.register(fakeTool({ name: 'obj_tool', execute: async () => ({ a: 1 }) as never }))
    const out = (await reg.execute('obj_tool', {}, ctx())) as Record<string, unknown>
    expect(out).toEqual({ a: 1 })
    // NOTE (gap): the { ok, data, error, errorCode } envelope is NOT built for
    // object results, and error/errorCode live only on the tool.executed bus
    // event — the return value on failure is a thrown exception, not a shape.
  })

  test('thrown Error propagates with message (stringified on bus event)', async () => {
    const reg = makeRegistry()
    const events: Array<Record<string, unknown>> = []
    reg.register(
      fakeTool({
        name: 'throwing_tool',
        execute: async () => {
          throw new Error('boom')
        },
      }),
    )
    const bus = { publish: (e: Record<string, unknown>) => void events.push(e) }
    await expect(reg.execute('throwing_tool', {}, ctx({ bus: bus as never }))).rejects.toThrow(
      'boom',
    )
    expect(events).toHaveLength(1)
    const payload = events[0].payload as Record<string, unknown>
    expect(payload.success).toBe(false)
    expect(String(payload.error)).toContain('boom')
    expect(payload.errorCode).toBeUndefined() // plain Error has no .code
  })

  test('Error-like with .code surfaces the code on the bus event', async () => {
    const reg = makeRegistry()
    const events: Array<Record<string, unknown>> = []
    reg.register(
      fakeTool({
        name: 'coded_tool',
        execute: async () => {
          const e = new Error('nope') as Error & { code: string }
          e.code = 'E_CUSTOM'
          throw e
        },
      }),
    )
    await expect(
      reg.execute(
        'coded_tool',
        {},
        ctx({ bus: { publish: (e: Record<string, unknown>) => void events.push(e) } as never }),
      ),
    ).rejects.toThrow('nope')
    expect((events[0].payload as Record<string, unknown>).errorCode).toBe('E_CUSTOM')
  })

  test('successful call emits tool.executed with success:true', async () => {
    const reg = makeRegistry()
    const events: Array<Record<string, unknown>> = []
    reg.register(fakeTool({ name: 'ok_tool', execute: async () => ({ v: 42 }) as never }))
    await reg.execute(
      'ok_tool',
      {},
      ctx({
        sessionID: 'sess-x',
        messageID: 'msg-x',
        bus: { publish: (e: Record<string, unknown>) => void events.push(e) } as never,
      }),
    )
    expect(events).toHaveLength(1)
    expect(events[0].payload as Record<string, unknown>).toMatchObject({
      messageID: 'msg-x',
      tool: 'ok_tool',
      success: true,
    })
  })
})

describe('ToolRegistry.execute — misc guards', () => {
  test('unknown tool name throws', async () => {
    const reg = makeRegistry()
    await expect(reg.execute('nope', {}, ctx())).rejects.toThrow('Unknown tool: nope')
  })

  test('invalid args fail Zod validation before execute runs', async () => {
    const reg = makeRegistry()
    let executed = false
    reg.register(
      fakeTool({
        name: 'strict_tool',
        schema: z.object({ required_str: z.string() }),
        execute: async () => {
          executed = true
          return {}
        },
      }),
    )
    await expect(reg.execute('strict_tool', { required_str: 5 }, ctx())).rejects.toThrow(
      'Invalid args for strict_tool',
    )
    expect(executed).toBe(false)
  })

  test('duplicate non-mcp registration is rejected', () => {
    const reg = makeRegistry()
    reg.register(fakeTool({ name: 'dup' }))
    expect(() => reg.register(fakeTool({ name: 'dup' }))).toThrow('already registered')
  })
})

describe('ToolRegistry.execute — LLM arg coercion', () => {
  test('coerces JSON-stringified arrays, numeric/boolean strings, and null optional fields', async () => {
    const reg = makeRegistry()
    reg.register(
      fakeTool({
        name: 'coerced_tool',
        schema: z.object({
          todos: z.array(
            z.object({
              content: z.string(),
              status: z.enum(['pending', 'in_progress', 'completed']).default('pending'),
            }),
          ),
          count: z.number().optional(),
          verbose: z.boolean().optional(),
        }),
        execute: async (args) => args as never,
      }),
    )
    const out = (await reg.execute(
      'coerced_tool',
      {
        todos: JSON.stringify([{ content: 'Research sector 1', status: null }]),
        count: '7',
        verbose: 'true',
      },
      ctx(),
    )) as { todos: Array<{ content: string; status: string }>; count: number; verbose: boolean }

    expect(out.todos).toEqual([{ content: 'Research sector 1', status: 'pending' }])
    expect(out.count).toBe(7)
    expect(out.verbose).toBe(true)
  })

  test('strips null optional primitive arguments so Zod defaults apply cleanly', async () => {
    const reg = makeRegistry()
    reg.register(
      fakeTool({
        name: 'nullable_count_tool',
        schema: z.object({
          query: z.string(),
          count: z.number().optional(),
        }),
        execute: async (args) => args as never,
      }),
    )
    const out = (await reg.execute(
      'nullable_count_tool',
      { query: 'semiconductors', count: null },
      ctx(),
    )) as { query: string; count?: number }

    expect(out).toEqual({ query: 'semiconductors' })
  })
})

describe('ToolRegistry.authorizeAndExecute — shared permission boundary', () => {
  test('denies tool execution when PermissionManager denies or returns ask without valid single-use approval token', async () => {
    let mode: 'deny' | 'ask' | 'allow' = 'deny'
    let ran = 0
    const reg = new ToolRegistry({
      db: {} as RegistryDeps['db'],
      bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
      permissions: {
        check: async () => ({
          action: mode,
          reason: `policy=${mode}`,
        }),
      } as unknown as RegistryDeps['permissions'],
      gateway: {} as RegistryDeps['gateway'],
    })
    reg.register(
      fakeTool({
        name: 'guarded_echo',
        execute: async () => {
          ran += 1
          return { ok: true }
        },
      }),
    )

    await expect(reg.authorizeAndExecute('guarded_echo', {}, ctx())).rejects.toThrow(
      /Permission deny for guarded_echo/,
    )
    expect(ran).toBe(0)

    mode = 'ask'
    await expect(reg.authorizeAndExecute('guarded_echo', { cmd: 'ls' }, ctx())).rejects.toThrow(
      /Permission ask for guarded_echo/,
    )
    expect(ran).toBe(0)

    // Forged / arbitrary caller strings are rejected
    await expect(
      reg.authorizeAndExecute('guarded_echo', { cmd: 'ls' }, { ...ctx(), approvalToken: 'forged.token' }),
    ).rejects.toThrow(/Permission ask for guarded_echo/)
    expect(ran).toBe(0)

    // Token issued for different args, tool, or session fails closed
    const boundToken = ToolRegistry.issueApprovalToken({
      sessionID: 'sess-1',
      tool: 'guarded_echo',
      args: { cmd: 'ls' },
    })
    await expect(
      reg.authorizeAndExecute('guarded_echo', { cmd: 'rm -rf .' }, { ...ctx(), approvalToken: boundToken }),
    ).rejects.toThrow(/Permission ask for guarded_echo/)
    await expect(
      reg.authorizeAndExecute(
        'guarded_echo',
        { cmd: 'ls' },
        { ...ctx({ sessionID: 'sess-other' }), approvalToken: boundToken },
      ),
    ).rejects.toThrow(/Permission ask for guarded_echo/)
    expect(ran).toBe(0)

    // Matching valid single-use approval token permits ask execution once
    const res = await reg.authorizeAndExecute(
      'guarded_echo',
      { cmd: 'ls' },
      { ...ctx(), approvalToken: boundToken },
    )
    expect(res).toEqual({ ok: true })
    expect(ran).toBe(1)

    // Reusing the same token fails (single-use enforcement)
    await expect(
      reg.authorizeAndExecute('guarded_echo', { cmd: 'ls' }, { ...ctx(), approvalToken: boundToken }),
    ).rejects.toThrow(/Permission ask for guarded_echo/)
    expect(ran).toBe(1)

    // Deny always overrides even a freshly minted approval token
    mode = 'deny'
    const denyToken = ToolRegistry.issueApprovalToken({
      sessionID: 'sess-1',
      tool: 'guarded_echo',
      args: { cmd: 'ls' },
    })
    await expect(
      reg.authorizeAndExecute('guarded_echo', { cmd: 'ls' }, { ...ctx(), approvalToken: denyToken }),
    ).rejects.toThrow(/Permission deny for guarded_echo/)
    expect(ran).toBe(1)

    mode = 'allow'
    const res2 = await reg.authorizeAndExecute('guarded_echo', { cmd: 'ls' }, ctx())
    expect(res2).toEqual({ ok: true })
    expect(ran).toBe(2)
  })

  test('readonly agent lane contract blocks mutating tools even when PermissionManager allows', async () => {
    let ran = 0
    const reg = new ToolRegistry({
      db: {} as RegistryDeps['db'],
      bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
      permissions: {
        check: async () => ({ action: 'allow', reason: 'explicit allow' }),
      } as unknown as RegistryDeps['permissions'],
      gateway: {} as RegistryDeps['gateway'],
    })
    reg.register(
      fakeTool({
        name: 'write',
        execute: async () => {
          ran += 1
          return { written: true }
        },
      }),
    )

    await expect(
      reg.authorizeAndExecute('write', { file_path: 'a.ts', content: 'x' }, ctx({ agent: 'ask' })),
    ).rejects.toThrow(/readonly/)
    expect(ran).toBe(0)
  })
})

