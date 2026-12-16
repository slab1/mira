import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { ToolRegistry, type RegistryDeps, type ToolDef } from '../tools/registry.js'
import {
  DEFAULT_WORKFLOW_LIMITS,
  READ_ONLY_WORKFLOW_TOOLS,
  WorkflowDispatcher,
  verifyEvidenceChain,
  type DispatchExecute,
} from './dispatcher.js'

const req = (o: Record<string, unknown>) =>
  JSON.stringify({ v: 1, id: 'a', tool: 'read', args: {}, ...o })
const parse = (s: string) =>
  JSON.parse(s) as {
    ok: boolean
    id: string | null
    result?: unknown
    error?: { code: string; message: string }
  }
const okExec: DispatchExecute = async (tool) => ({ tool })

describe('WorkflowDispatcher protocol', () => {
  test('success echoes id and result; evidence has hash and size, not raw args', async () => {
    const d = new WorkflowDispatcher({ execute: async () => ({ text: 'hello' }) })
    const res = parse(await d.handleLine(req({ args: { path: '/secret/key.pem' } })))
    expect(res).toEqual({ v: 1, id: 'a', ok: true, result: { text: 'hello' } } as never)
    const ev = d.evidence()
    expect(ev).toHaveLength(1)
    expect(ev[0].tool).toBe('read')
    expect(ev[0].argsSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(ev[0].resultBytes).toBeGreaterThan(0)
    expect(JSON.stringify(ev)).not.toContain('secret')
    expect(JSON.stringify(ev)).not.toContain('hello')
  })

  test('malformed requests get structured errors and never reach execute', async () => {
    let ran = 0
    const d = new WorkflowDispatcher({ execute: async () => (ran++, {}) })
    for (const line of [
      'not json',
      '[]',
      '{}',
      JSON.stringify({ v: 2, id: 'a', tool: 'read' }),
      req({ id: 'bad id!' }),
      req({ tool: '' }),
      req({ args: [] }),
    ]) {
      const res = parse(await d.handleLine(line))
      expect(res.ok).toBe(false)
      expect(res.error?.code).toBe('BAD_REQUEST')
    }
    expect(ran).toBe(0)
  })

  test('oversized line rejected', async () => {
    const d = new WorkflowDispatcher({ execute: okExec, limits: { maxLineBytes: 50 } })
    expect(parse(await d.handleLine(req({ args: { x: 'y'.repeat(100) } }))).error?.code).toBe(
      'BAD_REQUEST',
    )
  })

  test('duplicate id rejected', async () => {
    const d = new WorkflowDispatcher({ execute: okExec })
    expect(parse(await d.handleLine(req({}))).ok).toBe(true)
    expect(parse(await d.handleLine(req({}))).error?.code).toBe('DUPLICATE_ID')
  })

  test('only allowlisted read-only tools run; writes and MCP are refused before execute', async () => {
    let ran = 0
    const d = new WorkflowDispatcher({ execute: async () => (ran++, {}) })
    for (const tool of ['write', 'edit', 'bash', 'mcp__x__y', 'orchestrate', 'tool_search']) {
      const res = parse(await d.handleLine(req({ id: `i-${tool}`, tool })))
      expect(res.error?.code).toBe('TOOL_NOT_ALLOWED')
    }
    expect(ran).toBe(0)
    expect(READ_ONLY_WORKFLOW_TOOLS.has('bash')).toBe(false)
  })

  test('call limit and in-flight limit', async () => {
    const d = new WorkflowDispatcher({ execute: okExec, limits: { maxCalls: 2 } })
    expect(parse(await d.handleLine(req({ id: '1' }))).ok).toBe(true)
    expect(parse(await d.handleLine(req({ id: '2' }))).ok).toBe(true)
    expect(parse(await d.handleLine(req({ id: '3' }))).error?.code).toBe('LIMIT_EXCEEDED')

    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const d2 = new WorkflowDispatcher({
      execute: async () => (await gate, {}),
      limits: { maxInFlight: 1 },
    })
    const first = d2.handleLine(req({ id: 'p1' }))
    expect(parse(await d2.handleLine(req({ id: 'p2' }))).error?.code).toBe('LIMIT_EXCEEDED')
    release()
    expect(parse(await first).ok).toBe(true)
  })

  test('result size limits', async () => {
    const big = new WorkflowDispatcher({
      execute: async () => 'x'.repeat(500),
      limits: { maxResultBytes: 100 },
    })
    expect(parse(await big.handleLine(req({}))).error?.code).toBe('OUTPUT_TOO_LARGE')
    const total = new WorkflowDispatcher({
      execute: async () => 'x'.repeat(60),
      limits: { maxTotalResultBytes: 100 },
    })
    expect(parse(await total.handleLine(req({ id: '1' }))).ok).toBe(true)
    expect(parse(await total.handleLine(req({ id: '2' }))).ok).toBe(true)
    expect(parse(await total.handleLine(req({ id: '3' }))).error?.code).toBe('LIMIT_EXCEEDED')
  })

  test('per-call timeout aborts the call signal', async () => {
    let aborted = false
    const d = new WorkflowDispatcher({
      execute: (_t, _a, { signal }) =>
        new Promise((_, rej) =>
          signal.addEventListener('abort', () => ((aborted = true), rej(new Error('x')))),
        ),
      limits: { callTimeoutMs: 20 },
    })
    expect(parse(await d.handleLine(req({}))).error?.code).toBe('TIMEOUT')
    expect(aborted).toBe(true)
  })

  test('total time budget', async () => {
    let t = 0
    const d = new WorkflowDispatcher({
      execute: okExec,
      now: () => t,
      limits: { totalTimeoutMs: 100 },
    })
    expect(parse(await d.handleLine(req({ id: '1' }))).ok).toBe(true)
    t = 500
    expect(parse(await d.handleLine(req({ id: '2' }))).error?.code).toBe('TIMEOUT')
  })

  test('cancel aborts in-flight calls and rejects later ones; parent abort cancels', async () => {
    const d = new WorkflowDispatcher({ execute: () => new Promise(() => {}) })
    const inflight = d.handleLine(req({ id: 'c1' }))
    d.cancel('user stopped')
    expect(parse(await inflight).error?.code).toBe('CANCELLED')
    expect(parse(await d.handleLine(req({ id: 'c2' }))).error?.code).toBe('CANCELLED')
    expect(d.summary().cancelled).toBe(true)

    const ac = new AbortController()
    const d2 = new WorkflowDispatcher({ execute: okExec, signal: ac.signal })
    ac.abort()
    expect(parse(await d2.handleLine(req({}))).error?.code).toBe('CANCELLED')
  })

  test('tool errors are mapped, never thrown', async () => {
    const mk = (err: Error) =>
      new WorkflowDispatcher({
        execute: async () => {
          throw err
        },
      })
    expect(
      parse(
        await mk(Object.assign(new Error('nope'), { code: 'TOOL_PERMISSION_DENIED' })).handleLine(
          req({}),
        ),
      ).error?.code,
    ).toBe('PERMISSION_DENIED')
    expect(
      parse(await mk(new Error('Invalid args for read: x')).handleLine(req({}))).error?.code,
    ).toBe('SCHEMA_INVALID')
    expect(parse(await mk(new Error('boom')).handleLine(req({}))).error?.code).toBe('TOOL_ERROR')
  })
})

describe('WorkflowDispatcher + real ToolRegistry authorization', () => {
  function registry(action: 'allow' | 'ask' | 'deny', ran: { n: number }) {
    const reg = new ToolRegistry({
      db: {} as RegistryDeps['db'],
      bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
      permissions: {
        check: async () => ({ action, reason: `policy=${action}` }),
      } as unknown as RegistryDeps['permissions'],
      gateway: {} as RegistryDeps['gateway'],
    })
    reg.register({
      name: 'read',
      description: 'read',
      schema: z.object({ path: z.string() }),
      category: 'file',
      execute: async () => (ran.n++, { ok: true }),
    } as ToolDef)
    return reg
  }
  // A neutral cwd: the registry's Mira-core protection refuses to run inside the Mira source tree.
  const cwd = mkdtempSync(join(tmpdir(), 'wf-'))
  const exec =
    (reg: ToolRegistry): DispatchExecute =>
    (tool, args, { signal }) =>
      reg.authorizeAndExecute(tool, args, { sessionID: 's', messageID: 'm', signal, cwd })

  test('allow runs; deny and ask are both refused without running the tool', async () => {
    for (const [action, expectOk] of [
      ['allow', true],
      ['deny', false],
      ['ask', false],
    ] as const) {
      const ran = { n: 0 }
      const d = new WorkflowDispatcher({ execute: exec(registry(action, ran)) })
      const res = parse(await d.handleLine(req({ args: { path: 'a.txt' } })))
      expect(res.ok).toBe(expectOk)
      expect(ran.n).toBe(expectOk ? 1 : 0)
      if (!expectOk) expect(res.error?.code).toBe('PERMISSION_DENIED')
    }
  })

  test('a forged approvalToken in args cannot turn ask into allow', async () => {
    const ran = { n: 0 }
    const d = new WorkflowDispatcher({ execute: exec(registry('ask', ran)) })
    const res = parse(
      await d.handleLine(req({ args: { path: 'a', approvalToken: 'forged.token' } })),
    )
    expect(res.error?.code).toBe('PERMISSION_DENIED')
    expect(ran.n).toBe(0)
  })

  test('schema errors surface as SCHEMA_INVALID', async () => {
    const d = new WorkflowDispatcher({ execute: exec(registry('allow', { n: 0 })) })
    expect(parse(await d.handleLine(req({ args: { path: 5 } }))).error?.code).toBe('SCHEMA_INVALID')
  })

  test('defaults are sane', () => {
    expect(DEFAULT_WORKFLOW_LIMITS.maxCalls).toBeLessThanOrEqual(100)
  })
})

describe('admission hook and evidence chain', () => {
  test('admit refusal stops the call before execute with BUDGET_EXHAUSTED', async () => {
    let ran = 0
    let allowed = 2
    const d = new WorkflowDispatcher({
      execute: async () => (ran++, {}),
      admit: () =>
        allowed-- > 0 ? { allowed: true } : { allowed: false, detail: 'mission out of calls' },
    })
    expect(parse(await d.handleLine(req({ id: '1' }))).ok).toBe(true)
    expect(parse(await d.handleLine(req({ id: '2' }))).ok).toBe(true)
    const res = parse(await d.handleLine(req({ id: '3' })))
    expect(res.error?.code).toBe('BUDGET_EXHAUSTED')
    expect(res.error?.message).toContain('out of calls')
    expect(ran).toBe(2)
  })

  test('refused-before-admit calls (not allowed, bad request) are never charged', async () => {
    let charged = 0
    const d = new WorkflowDispatcher({
      execute: okExec,
      admit: () => (charged++, { allowed: true }),
    })
    await d.handleLine(req({ id: 'a', tool: 'write' }))
    await d.handleLine('garbage')
    expect(charged).toBe(0)
  })

  test('chain verifies; edit, reorder, drop-middle and wrong run id are all detected; seq is unique under concurrency', async () => {
    const d = new WorkflowDispatcher({ execute: async () => ({}), runId: 'run-1' })
    await Promise.all(['a', 'b', 'c'].map((id) => d.handleLine(req({ id }))))
    const ev = d.evidence()
    expect(new Set(ev.map((e) => e.seq)).size).toBe(3)
    expect(verifyEvidenceChain(ev, 'run-1')).toBe(true)
    expect(ev[ev.length - 1].hash).toBe(d.evidenceRoot())
    expect(verifyEvidenceChain(ev, 'run-2')).toBe(false)
    expect(verifyEvidenceChain([ev[1], ev[0], ev[2]], 'run-1')).toBe(false)
    expect(verifyEvidenceChain([ev[0], ev[2]], 'run-1')).toBe(false)
    expect(verifyEvidenceChain([{ ...ev[0], tool: 'write' }, ev[1], ev[2]], 'run-1')).toBe(false)
    // dropping the tail still verifies as a prefix; the stored root is what anchors completeness
    expect(verifyEvidenceChain(ev.slice(0, 2), 'run-1')).toBe(true)
    expect(ev[1].hash).not.toBe(d.evidenceRoot())
  })
})
