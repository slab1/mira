import { describe, expect, test } from 'bun:test'
import { buildHandoffEnvelope, formatHandoffContext } from './orchestrate-handoff.js'
import { mergeResults, type NodeResult } from './orchestrate-merge.js'

describe('ARCH-1 extracted orchestrate helpers', () => {
  test('buildHandoffEnvelope & formatHandoffContext preserve metadata and deduplicate changed files', () => {
    const h = buildHandoffEnvelope({
      taskId: 'plan',
      agent: 'architect',
      status: 'completed',
      text: 'Scoped auth patch',
      sessionID: 's-1',
      workspaceId: 'ws-1',
      changedFiles: ['a.ts', 'a.ts', 'b.ts'],
      verification: { state: 'passed', at: 1 },
      timestamp: 1,
    })
    expect(h.changedFiles).toEqual(['a.ts', 'b.ts'])
    const ctx = formatHandoffContext(['plan', 'missing'], new Map(), new Map([['plan', h]]))
    expect(ctx).toContain('[Upstream Handoff plan]')
    expect(ctx).toContain('agent=architect')
    expect(ctx).toContain('files=[a.ts, b.ts]')
    expect(ctx).not.toContain('missing')
  })

  test('mergeResults handles best-of-n, independent-review, and lead-synthesis deterministically', () => {
    const nodes: NodeResult[] = [
      { id: 'n1', status: 'completed', text: 'short' },
      { id: 'n2', status: 'completed', text: 'much longer answer' },
      { id: 'n3', status: 'failed', error: 'boom' },
    ]
    expect(mergeResults('fix', 'best-of-n', nodes)).toContain('[n2]')
    expect(mergeResults('fix', 'best-of-n', [{ id: 'f', status: 'failed' }])).toContain('No completed nodes')
    expect(mergeResults('fix', 'independent-review', nodes)).toContain('(2/3 completed)')
    expect(mergeResults('fix', 'lead-synthesis', nodes)).toContain('Synthesis for "fix"')
  })
})
