import { describe, expect, test } from 'bun:test'
import type { CompactionMessage } from './compaction.js'
import {
  compactEpisodicTurns,
  MilestoneArchive,
  shouldCompactByTurnCount,
} from './milestone-compactor.js'

describe('episodic milestone compactor', () => {
  test('triggers only after configured turn interval', () => {
    expect(shouldCompactByTurnCount(5, 0, 10)).toBe(false)
    expect(shouldCompactByTurnCount(10, 0, 10)).toBe(true)
    expect(shouldCompactByTurnCount(14, 10, 10)).toBe(false)
    expect(shouldCompactByTurnCount(20, 10, 10)).toBe(true)
  })

  test('condenses older turns into structured milestone note while preserving constraints, files, and recent tail', async () => {
    const messages: CompactionMessage[] = [
      { role: 'system', content: 'You are Mira.' },
      {
        role: 'user',
        content: 'Never modify src/core/auth.ts. Always preserve backwards compatibility.',
      },
      {
        role: 'assistant',
        content: 'Implemented the wrapper in packages/server/src/mcp/guardrail-proxy.ts.',
        toolCalls: [{ id: 'tc1', name: 'edit', args: { path: 'packages/server/src/mcp/index.ts' } }],
      },
      { role: 'tool', toolCallID: 'tc1', content: '{"ok":true}' },
      { role: 'user', content: 'Add retry backoff without changing the schema.' },
      {
        role: 'assistant',
        content: 'Added packages/server/src/storage/retry.ts.\n- [ ] Write integration test',
      },
      { role: 'user', content: 'Now add unit tests.' },
      { role: 'assistant', content: 'Writing tests now.' },
      { role: 'user', content: 'Check lint status.' },
      { role: 'assistant', content: 'Lint is green.' },
    ]

    const archive = new MilestoneArchive()
    const res = await compactEpisodicTurns(messages, {
      intervalTurns: 4,
      keepRecentTurns: 2,
      archive,
      sessionID: 'sess-1',
    })

    expect(res.compacted).toBe(true)
    expect(res.milestone).toBeDefined()
    expect(res.milestone!.userConstraints.some((c) => c.includes('Never modify'))).toBe(true)
    expect(res.milestone!.userConstraints.some((c) => c.includes('without changing'))).toBe(true)
    expect(res.milestone!.activeFiles).toContain('packages/server/src/mcp/guardrail-proxy.ts')
    expect(res.milestone!.activeFiles).toContain('packages/server/src/mcp/index.ts')
    expect(res.milestone!.decisions.length).toBeGreaterThan(0)
    expect(res.milestone!.openTasks.some((t) => t.includes('Write integration test'))).toBe(true)
    expect(res.messages[0]?.content).toBe('You are Mira.')
    expect(res.messages[1]?.role).toBe('system')
    expect(String(res.messages[1]?.content)).toContain('## Episodic Milestone #1')
    expect(res.messages[2]?.content).toBe('Now add unit tests.')
    expect(archive.list('sess-1')).toHaveLength(1)
    expect(archive.getTurns('sess-1', 1)?.length).toBe(res.archivedMessages.length)
  })

  test('skips compaction when below interval threshold', async () => {
    const messages: CompactionMessage[] = [
      { role: 'system', content: 'System' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
    ]
    const res = await compactEpisodicTurns(messages, { intervalTurns: 10, keepRecentTurns: 2 })
    expect(res.compacted).toBe(false)
    expect(res.messages).toEqual(messages)
    expect(res.archivedMessages).toEqual([])
  })
})
