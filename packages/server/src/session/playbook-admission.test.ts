import { describe, test, expect } from 'bun:test'
import { admitPlaybookRetry, admitPlaybookToolCall } from './playbook-admission.js'

const caps = { maxToolCalls: 3, maxAgents: 2, maxRetries: 1 }

describe('playbook per-call admission', () => {
  test('admits until the tool-call cap, then refuses each further call', () => {
    const st = { toolCalls: 0, agents: 1, retries: 0 }
    const results: boolean[] = []
    for (let i = 0; i < 5; i++) {
      const a = admitPlaybookToolCall(caps, st, 'read')
      results.push(a.ok)
      if (a.ok) st.toolCalls++
    }
    expect(results).toEqual([true, true, true, false, false])
  })

  test('several calls in one response cannot overshoot the cap', () => {
    const st = { toolCalls: 2, agents: 1, retries: 0 }
    const batch = ['read', 'grep', 'glob'].map((t) => {
      const a = admitPlaybookToolCall(caps, st, t)
      if (a.ok) st.toolCalls++
      return a.ok
    })
    expect(batch).toEqual([true, false, false])
    expect(st.toolCalls).toBe(3)
  })

  test('agent-spawning task calls respect maxAgents (root counts as one)', () => {
    expect(admitPlaybookToolCall(caps, { toolCalls: 0, agents: 1, retries: 0 }, 'task').ok).toBe(
      true,
    )
    const full = admitPlaybookToolCall(caps, { toolCalls: 0, agents: 2, retries: 0 }, 'task')
    expect(full.ok).toBe(false)
    expect(!full.ok && full.reason).toContain('agent budget')
    const orchFull = admitPlaybookToolCall(
      caps,
      { toolCalls: 0, agents: 2, retries: 0 },
      'orchestrate',
    )
    expect(orchFull.ok).toBe(false)
    expect(!orchFull.ok && orchFull.reason).toContain('agent budget')
    // non-spawning tools are not limited by maxAgents
    expect(admitPlaybookToolCall(caps, { toolCalls: 0, agents: 2, retries: 0 }, 'read').ok).toBe(
      true,
    )
  })

  test('retries are capped', () => {
    expect(admitPlaybookRetry(caps, { toolCalls: 0, agents: 1, retries: 0 }).ok).toBe(true)
    const r = admitPlaybookRetry(caps, { toolCalls: 0, agents: 1, retries: 1 })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toContain('retry budget')
  })
})
