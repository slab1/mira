import { afterEach, describe, expect, test } from 'bun:test'
import { Promoter } from './promoter.js'
import type { PatchProposal } from './types.js'

const saved = process.env.MIRA_AUTOPILOT
afterEach(() => {
  if (saved === undefined) delete process.env.MIRA_AUTOPILOT
  else process.env.MIRA_AUTOPILOT = saved
})

const proposal = {
  id: 'prop1',
  patchId: 'p1',
  painPointId: 'pp1',
  reason: 'r',
  change: '// note',
  targetFile: 'packages/server/src/tools/x.ts',
} as unknown as PatchProposal

describe('Promoter result says what happened', () => {
  test('autopilot disabled: not promoted, with a reason', async () => {
    delete process.env.MIRA_AUTOPILOT
    const r = await new Promoter(process.cwd()).promote(proposal)
    expect(r.applied).toBe(false)
    expect(r.outcome).toBe('not-promoted')
    expect(r.reason).toContain('not enabled')
  })
})
