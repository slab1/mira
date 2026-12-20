// @ts-nocheck
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChangeEntry } from '../api/client'
import {
  WORKSPACE_ITEMS,
  WORK_SUBTAB_ITEMS,
  WORKBENCH_TABS,
  isWorkbenchTab,
  loadWorkbenchState,
  saveWorkbenchState,
  nextWorkbenchState,
  resolveRightInspectorState,
  filterQuickChanges,
  formatChangeActionText,
} from '../components/workspaceHelpers'

const COMP_DIR = join(__dirname, '..', 'components')

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
  }
}

describe('Workspace consolidation & coding workbench', () => {
  test('canonical workspace & sub-tab metadata covers all workspaces and workbench tabs', () => {
    expect(WORKSPACE_ITEMS.map((w) => w.id)).toEqual([
      'work',
      'missions',
      'playbooks',
      'intelligence',
      'changes',
      'system',
      'evolution',
      'dashboard',
    ])
    expect(WORK_SUBTAB_ITEMS.map((t) => t.id)).toEqual([
      'chat',
      'brio',
      'terminal',
      'agents',
      'tools',
      'files',
    ])
    expect(WORKBENCH_TABS.map((t) => t.id)).toEqual(['files', 'changes', 'terminal'])
    expect(isWorkbenchTab('files')).toBe(true)
    expect(isWorkbenchTab('changes')).toBe(true)
    expect(isWorkbenchTab('terminal')).toBe(true)
    expect(isWorkbenchTab('unknown')).toBe(false)
  })

  test('loadWorkbenchState and saveWorkbenchState persist safely with fallback defaults', () => {
    const storage = makeMemoryStorage()
    expect(loadWorkbenchState(storage)).toEqual({ open: false, tab: 'files' })

    saveWorkbenchState({ open: true, tab: 'terminal' }, storage)
    expect(loadWorkbenchState(storage)).toEqual({ open: true, tab: 'terminal' })

    const corruptStorage = makeMemoryStorage({ 'mira.workbench': '{bad-json' })
    expect(loadWorkbenchState(corruptStorage)).toEqual({ open: false, tab: 'files' })

    const invalidTabStorage = makeMemoryStorage({
      'mira.workbench': JSON.stringify({ open: true, tab: 'bogus' }),
    })
    expect(loadWorkbenchState(invalidTabStorage)).toEqual({ open: true, tab: 'files' })
  })

  test('nextWorkbenchState toggles open/close and switches tabs intuitively', () => {
    const closed = { open: false, tab: 'files' as const }
    expect(nextWorkbenchState(closed)).toEqual({ open: true, tab: 'files' })
    expect(nextWorkbenchState(closed, 'terminal')).toEqual({ open: true, tab: 'terminal' })

    const openChanges = { open: true, tab: 'changes' as const }
    expect(nextWorkbenchState(openChanges, 'files')).toEqual({ open: true, tab: 'files' })
    expect(nextWorkbenchState(openChanges, 'changes')).toEqual({ open: false, tab: 'changes' })
    expect(nextWorkbenchState(openChanges, 'changes', true)).toEqual({ open: true, tab: 'changes' })
    expect(nextWorkbenchState(openChanges, undefined, false)).toEqual({ open: false, tab: 'changes' })
  })

  test('resolveRightInspectorState keeps Workbench and Activity mutually exclusive', () => {
    const res1 = resolveRightInspectorState({
      target: 'workbench',
      workbench: { open: false, tab: 'files' },
      activityOpen: true,
      workbenchTab: 'changes',
    })
    expect(res1.workbench).toEqual({ open: true, tab: 'changes' })
    expect(res1.activityOpen).toBe(false)

    const res2 = resolveRightInspectorState({
      target: 'activity',
      workbench: { open: true, tab: 'terminal' },
      activityOpen: false,
    })
    expect(res2.activityOpen).toBe(true)
    expect(res2.workbench).toEqual({ open: false, tab: 'terminal' })
  })

  test('filterQuickChanges prioritizes active session edits and formats status cleanly', () => {
    const entries: ChangeEntry[] = [
      {
        id: '1',
        type: 'update',
        path: 'src/other.ts',
        diff: '',
        agent: 'coder',
        tools: null,
        before: '',
        after: null,
        tests: null,
        verification: 'VERIFIED',
        snapshot: null,
        rollback: null,
        approval: null,
        sessionId: 'sess-a',
        createdAt: 1000,
      },
      {
        id: '2',
        type: 'create',
        path: 'src/new.ts',
        diff: '',
        agent: 'coder',
        tools: null,
        before: '',
        after: 'hello',
        tests: null,
        verification: null,
        snapshot: null,
        rollback: null,
        approval: 'approved',
        sessionId: 'sess-b',
        createdAt: 500,
      },
    ]

    const prioritized = filterQuickChanges(entries, '', 'sess-b')
    expect(prioritized.map((e) => e.id)).toEqual(['2', '1'])

    expect(filterQuickChanges(entries, 'new.ts', 'sess-b').map((e) => e.id)).toEqual(['2'])
    expect(formatChangeActionText(entries[0]!)).toBe('Updated · verified')
    expect(formatChangeActionText(entries[1]!)).toBe('Created · approved')
  })

  test('UI wiring keeps decluttered chrome and integrated CodingWorkbenchPane intact', () => {
    const layoutSrc = readFileSync(join(COMP_DIR, 'MiraGoldLayout.tsx'), 'utf-8')
    const topNavSrc = readFileSync(join(COMP_DIR, 'TopNav.tsx'), 'utf-8')
    const chatSrc = readFileSync(join(COMP_DIR, 'ChatView.tsx'), 'utf-8')
    const workbenchSrc = readFileSync(join(COMP_DIR, 'CodingWorkbenchPane.tsx'), 'utf-8')
    const helpSrc = readFileSync(join(COMP_DIR, 'HelpOverlay.tsx'), 'utf-8')

    // Single source of truth for nav items
    expect(topNavSrc).toContain('WORKSPACE_ITEMS')
    expect(layoutSrc).toContain('WORKSPACE_ITEMS')
    expect(layoutSrc).toContain('WORK_SUBTAB_ITEMS')

    // Clutter removed: no thick left accent border or permanent gateway ticker in sidebar
    expect(layoutSrc).not.toContain('inset 3px 0 0 var(--accent)')
    expect(layoutSrc).not.toContain('Gateway online')

    // Coding workbench integrated into Work -> Chat + ⌘J shortcut + HelpOverlay
    expect(layoutSrc).toContain('<CodingWorkbenchPane')
    expect(layoutSrc).toContain("=== 'j'")
    expect(chatSrc).toContain('onToggleWorkbench')
    expect(chatSrc).toContain('<span>Workbench</span>')
    expect(workbenchSrc).toContain('data-slot="coding-workbench-pane"')
    expect(helpSrc).toContain('Coding Workbench')
  })
})
