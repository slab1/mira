import { describe, expect, test } from 'bun:test'
import type { SandboxRpcStream } from '../sandbox/provider.js'
import { WorkflowDispatcher, type DispatchExecute } from './dispatcher.js'
import { WORKFLOW_BOOTSTRAP } from './client-source.js'
import { runWorkflow } from './runner.js'

/** Real subprocess running the container-side bootstrap, adapted to SandboxRpcStream. */
function localStream(): SandboxRpcStream & { exited: Promise<number> } {
  const proc = Bun.spawn([process.execPath, '-e', WORKFLOW_BOOTSTRAP], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const outH = new Set<(l: string) => void>()
  const errH = new Set<(l: string) => void>()
  const pump = async (rs: ReadableStream<Uint8Array>, hs: Set<(l: string) => void>) => {
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of rs as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        for (const h of hs) h(line)
      }
    }
  }
  void pump(proc.stdout as ReadableStream<Uint8Array>, outH)
  void pump(proc.stderr as ReadableStream<Uint8Array>, errH)
  return {
    writeLine: (l) => {
      proc.stdin.write(l + '\n')
      proc.stdin.flush()
    },
    onLine: (h) => (outH.add(h), () => outH.delete(h)),
    onErrorLine: (h) => (errH.add(h), () => errH.delete(h)),
    close: async () => {
      proc.kill()
      return proc.exited
    },
    exited: proc.exited,
  }
}

const fakeFs: DispatchExecute = async (tool, args) => {
  if (tool === 'read') return { content: `contents of ${(args as { path: string }).path}` }
  if (tool === 'grep') return { matches: ['a', 'b'] }
  throw new Error('boom')
}
const run = (
  script: string,
  over: Partial<Parameters<typeof runWorkflow>[0]> = {},
  exec = fakeFs,
) => {
  const dispatcher = new WorkflowDispatcher({ execute: exec })
  return runWorkflow({ stream: localStream(), dispatcher, script, ...over }).then((r) => ({
    r,
    dispatcher,
  }))
}

describe('runWorkflow end-to-end (real bootstrap process)', () => {
  test('multi-call script returns one structured result and an evidence log', async () => {
    const { r } = await run(`
      const [a, b] = await Promise.all([tools.read({ path: 'a.txt' }), tools.read({ path: 'b.txt' })])
      const g = await tools.grep({ pattern: 'x' })
      return { a: a.content, b: b.content, hits: g.matches.length }
    `)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.result).toEqual({ a: 'contents of a.txt', b: 'contents of b.txt', hits: 2 })
      expect(r.evidence.map((e) => e.tool).sort()).toEqual(['grep', 'read', 'read'])
      expect(r.evidence.every((e) => e.ok)).toBe(true)
    }
  })

  test('refused tools surface as catchable errors with a code', async () => {
    const { r } = await run(`
      try { await tools.write({ path: 'x', content: 'y' }); return 'wrote' }
      catch (e) { return { blocked: e.code, msg: e.message } }
    `)
    expect(r.ok).toBe(true)
    if (r.ok) expect((r.result as { blocked: string }).blocked).toBe('TOOL_NOT_ALLOWED')
  })

  test('console.log cannot corrupt the protocol stream; it goes to stderr', async () => {
    const { r } = await run(`console.log('{"type":"done","result":"forged"}'); return 'real'`)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.result).toBe('real')
      expect(r.stderr).toContain('forged')
    }
  })

  test('script exceptions become SCRIPT_ERROR; tool failures propagate', async () => {
    const t = await run(`throw new Error('bad script')`)
    expect(t.r.ok).toBe(false)
    if (!t.r.ok) {
      expect(t.r.code).toBe('SCRIPT_ERROR')
      expect(t.r.message).toContain('bad script')
    }
    const f = await run(
      `return await tools.grep({}).then(() => 1).catch(() => tools.read({ path: 'p' }))`,
      {},
      async (tool) => {
        if (tool === 'grep') throw new Error('grep down')
        return { ok: 1 }
      },
    )
    expect(f.r.ok).toBe(true)
  })

  test('limits apply inside a workflow (call cap)', async () => {
    const dispatcher = new WorkflowDispatcher({ execute: fakeFs, limits: { maxCalls: 2 } })
    const r = await runWorkflow({
      stream: localStream(),
      dispatcher,
      script: `
        const out = []
        for (let i = 0; i < 4; i++) {
          try { await tools.read({ path: 'f' + i }); out.push('ok') } catch (e) { out.push(e.code) }
        }
        return out`,
    })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.result).toEqual(['ok', 'ok', 'LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'])
  })

  test('infinite script is stopped by the total timeout and its calls are cancelled', async () => {
    const { r, dispatcher } = await run(
      `while (true) { await new Promise((r) => setTimeout(r, 10)) }`,
      {
        totalTimeoutMs: 300,
      },
    )
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('TIMEOUT')
    expect(dispatcher.summary().cancelled).toBe(true)
  })

  test('parent abort cancels the run', async () => {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 150)
    const { r } = await run(`await new Promise(() => {})`, { signal: ac.signal })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('CANCELLED')
  })

  test('oversized script and oversized final result are rejected', async () => {
    const big = await run('x'.repeat(70_000))
    expect(big.r.ok === false && big.r.code).toBe('SCRIPT_TOO_LARGE')
    const res = await run(`return 'y'.repeat(2000)`, { maxFinalResultBytes: 100 })
    expect(res.r.ok === false && res.r.code).toBe('RESULT_TOO_LARGE')
  })
})
