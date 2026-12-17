// @ts-nocheck
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const COMP_DIR = join(__dirname, '..', 'components')
const PAGES_DIR = join(__dirname, '..', 'pages')

describe('HITL dialog keyboard, focus restoration, stopped-by-user, and length safety', () => {
  const chatSrc = readFileSync(join(COMP_DIR, 'ChatView.tsx'), 'utf-8')

  test('QuestionGateCard moves focus in on mount and restores to next gate / previousFocus / composer on cleanup', () => {
    const start = chatSrc.indexOf('function QuestionGateCard(')
    const end = chatSrc.indexOf('// ── Main ChatView', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = chatSrc.slice(start, end)

    expect(block).toContain("const previousFocus =")
    expect(block).toContain(".approval-gate[role=\"dialog\"]")
    expect(block).toContain("firstOpt?.focus()")
    expect(block).toContain(".approval-gate button:not([disabled])")
    expect(block).toContain('[data-slot="prompt-textarea"], [data-slot="composer"] textarea')
    expect(block).toContain("e.key === 'Escape'")
    expect(block).toContain("e.key !== 'ArrowDown' && e.key !== 'ArrowUp'")
    expect(block).toContain('role="dialog"')
    expect(block).toContain('role="group"')
    expect(block).toContain('aria-pressed={selected()')
  })

  test('PermissionGateCard uses exact .approval-gate[role="dialog"] check and restores focus on cleanup', () => {
    const start = chatSrc.indexOf('function PermissionGateCard(')
    const end = chatSrc.indexOf('function QuestionGateCard(', start)
    const block = chatSrc.slice(start, end)
    expect(block).toContain(".approval-gate[role=\"dialog\"]")
    expect(block).toContain(".approval-gate button:not([disabled])")
    expect(block).toContain('[data-slot="prompt-textarea"], [data-slot="composer"] textarea')
  })

  test('stopped-by-user note renders Continue action bound to CONTINUE_PROMPT', () => {
    expect(chatSrc).toContain('data-slot="stopped-by-user"')
    expect(chatSrc).toContain('Stopped by user. Partial output is kept.')
    expect(chatSrc).toContain('props.store.sendPrompt(CONTINUE_PROMPT')
  })

  test('ARIA live status region is wired cleanly through nextLiveStatus', () => {
    expect(chatSrc).toContain('role="status" aria-live="polite" aria-atomic="true"')
    expect(chatSrc).toContain('nextLiveStatus(prevLive, cur)')
  })

  test('workspace views guard optional collections before accessing .length', () => {
    const changesSrc = readFileSync(join(PAGES_DIR, 'Changes.tsx'), 'utf-8')
    expect(changesSrc).toContain('(m().diff?.changedFiles ?? []).length')
    expect(changesSrc).toContain('(m().items ?? []).length')
    expect(changesSrc).toContain('(m().blockers ?? []).length')
    expect(changesSrc).toContain('(sec.candidatePaths ?? []).length')

    const dashSrc = readFileSync(join(PAGES_DIR, 'Dashboard.tsx'), 'utf-8')
    expect(dashSrc).toContain('(dash().agents?.stats ?? []).length')
    expect(dashSrc).toContain('Object.keys(dash().governance?.byState ?? {}).length')
    expect(dashSrc).toContain('(dash().learning?.qualityScores ?? []).length')

    const sessionListSrc = readFileSync(join(COMP_DIR, 'SessionList.tsx'), 'utf-8')
    expect(sessionListSrc).toContain('(s.queued?.length ?? 0)')
  })
})
