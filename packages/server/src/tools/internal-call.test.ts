import { beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { clearInternalCallAudit, getInternalCallAudit, runInternalTool } from './internal-call.js'

const ctx = { sessionID: 's', messageID: 'm' }
const tool = {
  schema: z.object({ query: z.string() }),
  execute: async (a: unknown) => ({ echoed: (a as { query: string }).query }) as never,
}

describe('runInternalTool', () => {
  beforeEach(clearInternalCallAudit)

  test('runs an allowed call and audits success', async () => {
    const out = await runInternalTool(tool, 'websearch', { query: 'x' }, ctx, 'research')
    expect(out).toEqual({ echoed: 'x' })
    expect(getInternalCallAudit()).toHaveLength(1)
    expect(getInternalCallAudit()[0]).toMatchObject({
      tool: 'websearch',
      origin: 'research',
      ok: true,
    })
  })
  test('rejects a tool/origin pair outside the allowlist, audited', async () => {
    await expect(runInternalTool(tool, 'bash', { query: 'x' }, ctx, 'research')).rejects.toThrow(
      'INTERNAL_TOOL_NOT_ALLOWED',
    )
    await expect(runInternalTool(tool, 'brio', { query: 'x' }, ctx, 'research')).rejects.toThrow(
      'INTERNAL_TOOL_NOT_ALLOWED',
    )
    expect(getInternalCallAudit().every((r) => !r.ok)).toBe(true)
    expect(getInternalCallAudit()).toHaveLength(2)
  })
  test('rejects invalid args without executing', async () => {
    let ran = false
    const t = { ...tool, execute: async () => ((ran = true), {} as never) }
    await expect(runInternalTool(t, 'websearch', { query: 1 }, ctx, 'research')).rejects.toThrow(
      'INTERNAL_TOOL_BAD_ARGS',
    )
    expect(ran).toBe(false)
  })
  test('audits executor failures', async () => {
    const t = { ...tool, execute: async () => Promise.reject(new Error('boom')) }
    await expect(runInternalTool(t, 'websearch', { query: 'x' }, ctx, 'research')).rejects.toThrow(
      'boom',
    )
    expect(getInternalCallAudit()[0]).toMatchObject({ ok: false, error: 'boom' })
  })
})
