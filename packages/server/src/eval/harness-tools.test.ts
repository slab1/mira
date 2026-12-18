import { expect, test } from 'bun:test'
import { runMiraAgent } from './benchmarks.js'

test('live eval harness offers the real tool set to the model', async () => {
  let offered: string[] = []
  const gateway = {
    async *stream(opts: { tools?: Record<string, unknown> }) {
      offered = Object.keys(opts.tools ?? {})
      yield { type: 'text-delta', text: 'ok' }
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1 },
      }
    },
  }
  await runMiraAgent({ id: 'harness-tools', input: 'say ok', expected: 'ok' } as never, {
    mode: 'live',
    model: 'x/y',
    gateway: gateway as never,
    maxSteps: 1,
  })
  for (const name of ['read', 'grep', 'glob', 'write', 'edit']) expect(offered).toContain(name)
}, 60_000)
