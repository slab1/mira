import { describe, expect, it } from 'bun:test'
import {
  extractReasoningStep,
  groupEntriesByTodo,
  mergeActivityEntries,
  type MergeableEntry,
} from './activityHelpers'

describe('groupEntriesByTodo', () => {
  it('distributes entries chronologically across completed and active steps without filling future pending steps', () => {
    const todos = [
      { id: 't1', status: 'completed' },
      { id: 't2', status: 'in_progress' },
      { id: 't3', status: 'pending' },
    ]
    const entries = [
      { id: 'e3', timestamp: 300 },
      { id: 'e1', timestamp: 100 },
      { id: 'e4', timestamp: 400 },
      { id: 'e2', timestamp: 200 },
    ]

    const groups = groupEntriesByTodo(todos, entries)
    expect(groups.length).toBe(3)
    expect(groups[0].entries.map((e) => e.id)).toEqual(['e1', 'e2'])
    expect(groups[1].entries.map((e) => e.id)).toEqual(['e3', 'e4'])
    expect(groups[2].entries).toEqual([])
  })

  it('returns empty array when no todos exist', () => {
    expect(groupEntriesByTodo([], [{ id: 'e1', timestamp: 1 }])).toEqual([])
  })

  it('keeps completed-only todos populated instead of dumping into index 0', () => {
    const todos = [
      { id: 't1', status: 'completed' },
      { id: 't2', status: 'completed' },
    ]
    const entries = [
      { id: 'e1', timestamp: 1 },
      { id: 'e2', timestamp: 2 },
    ]
    const groups = groupEntriesByTodo(todos, entries)
    expect(groups[0].entries.map((e) => e.id)).toEqual(['e1'])
    expect(groups[1].entries.map((e) => e.id)).toEqual(['e2'])
  })
})

describe('extractReasoningStep', () => {
  it('reads step from raw.step, raw.args.step, toolCallID, and live id', () => {
    expect(
      extractReasoningStep({ id: 'x', type: 'reasoning', raw: { step: 2 } }),
    ).toBe('2')
    expect(
      extractReasoningStep({ id: 'x', type: 'reasoning', raw: { args: { step: 3 } } }),
    ).toBe('3')
    expect(
      extractReasoningStep({
        id: 'x',
        type: 'reasoning',
        raw: { toolCallID: 'reasoning-step-4' },
      }),
    ).toBe('4')
    expect(
      extractReasoningStep({ id: 'live-reasoning-5', type: 'reasoning', raw: {} }),
    ).toBe('5')
    expect(
      extractReasoningStep({ id: 'live-tc-1', type: 'tool_call', raw: { step: 1 } }),
    ).toBeNull()
  })
})

describe('mergeActivityEntries', () => {
  it('keeps all distinct persisted and live reasoning entries without colliding on reasoning:undefined', () => {
    const persisted: MergeableEntry[] = [
      { id: 'm1-p0', tool: 'reasoning', type: 'reasoning', output: 'Turn 1 thought' },
      { id: 'm2-p0', tool: 'reasoning', type: 'reasoning', output: 'Turn 2 thought' },
    ]
    const live: MergeableEntry[] = [
      { id: 'live-reasoning-1', tool: 'reasoning', type: 'reasoning', output: 'Live step 1' },
      { id: 'live-reasoning-2', tool: 'reasoning', type: 'reasoning', output: 'Live step 2' },
    ]

    const merged = mergeActivityEntries(persisted, live)
    expect(merged.map((e) => e.id)).toEqual([
      'm1-p0',
      'm2-p0',
      'live-reasoning-1',
      'live-reasoning-2',
    ])
  })

  it('suppresses live reasoning once identical text is persisted', () => {
    const persisted: MergeableEntry[] = [
      { id: 'm1-p0', tool: 'reasoning', type: 'reasoning', output: '  Checking files first  ' },
    ]
    const live: MergeableEntry[] = [
      { id: 'live-reasoning-1', tool: 'reasoning', type: 'reasoning', output: 'Checking files first' },
      { id: 'live-reasoning-2', tool: 'reasoning', type: 'reasoning', output: 'Next step thought' },
    ]

    const merged = mergeActivityEntries(persisted, live)
    expect(merged.map((e) => e.id)).toEqual(['m1-p0', 'live-reasoning-2'])
  })

  it('deduplicates duplicate live tool calls and persisted tool calls', () => {
    const persisted: MergeableEntry[] = [
      { id: 'p1', tool: 'read', type: 'tool_call', input: { path: 'a.ts' } },
    ]
    const live: MergeableEntry[] = [
      { id: 'l1', tool: 'read', type: 'tool_call', input: { path: 'a.ts' } },
      { id: 'l2', tool: 'grep', type: 'tool_call', input: { pattern: 'foo' } },
      { id: 'l3', tool: 'grep', type: 'tool_call', input: { pattern: 'foo' } },
    ]

    const merged = mergeActivityEntries(persisted, live)
    expect(merged.map((e) => e.id)).toEqual(['p1', 'l2'])
  })
})

