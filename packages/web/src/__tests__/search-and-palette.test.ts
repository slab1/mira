// @ts-nocheck
import { describe, test, expect, afterEach, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSettingsStore } from '../stores/settings'
mock.module('../components/Toast', () => ({
  toast: Object.assign(() => '', {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  }),
}))
const { createAppStore } = await import('../stores/app')
const {
  buildGlobalSearchResults,
  buildPaletteItems,
  dispatchSlashCommand,
  filterCommands,
  fuzzyScore,
} = await import('../components/commandHelpers')

const COMP_DIR = join(__dirname, '..', 'components')

describe('Search & Command Palette unification', () => {
  const realFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  test('fuzzyScore and filterCommands rank exact/prefix matches ahead of fuzzy subsequences', () => {
    expect(fuzzyScore('res', 'research')).toBeGreaterThan(fuzzyScore('res', 'review-status'))
    expect(fuzzyScore('xyz', 'research')).toBe(0)

    const cmds = [
      { name: '/research', description: 'Run deep online research', source: 'built-in' as const },
      { name: '/redo', description: 'Redo last action', source: 'built-in' as const },
      { name: '/models', description: 'Browse and switch models', source: 'built-in' as const },
    ]
    const matches = filterCommands('/res', cmds)
    expect(matches[0]?.name).toBe('/research')
    expect(filterCommands('', cmds)).toHaveLength(3)
  })

  test('settingsStore.allCommands includes unified chat workflow commands without duplicates', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/commands')) {
        return new Response(
          JSON.stringify([
            { name: '/new', description: 'Start a new session', source: 'built-in' },
            { name: '/research', description: 'Server research override', source: 'command' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/skills')) {
        return new Response(JSON.stringify([{ name: 'audit', description: 'Audit repo' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch

    const settings = createSettingsStore()
    await Promise.all([settings.loadCommands(), settings.loadSkills()])
    const names = settings.allCommands().map((c) => c.name)

    expect(names).toContain('/research')
    expect(names).toContain('/fanout')
    expect(names).toContain('/checkpoint')
    expect(names).toContain('/playbook')
    expect(names).toContain('/new')
    expect(names).toContain('/audit')
    expect(names.filter((n) => n === '/research')).toHaveLength(1)
  })

  test('buildPaletteItems supports multi-category search and /, >, @ prefix modes', () => {
    const commands = [
      { name: '/themes', description: 'Switch theme', source: 'built-in' as const },
      { name: '/research', description: 'Deep research', source: 'built-in' as const },
    ]
    const sessions = [
      { id: 'sess_1', title: 'Fix billing race', cwd: '/repo/app' },
      { id: 'sess_2', title: 'Add dark mode', cwd: '/repo/web' },
    ]
    const files = ['packages/web/src/App.tsx', 'packages/server/src/index.ts']

    // Prefix `/` restricts to commands
    const cmdOnly = buildPaletteItems({
      query: '/res',
      commands,
      sessions,
      files,
      onOpenHelp: () => {},
    })
    expect(cmdOnly.every((x) => x.kind === 'command')).toBe(true)
    expect(cmdOnly[0]?.title).toBe('/research')

    // Prefix `>` restricts to views & actions
    const viewOnly = buildPaletteItems({
      query: '>play',
      commands,
      sessions,
      files,
      onOpenHelp: () => {},
    })
    expect(viewOnly.length).toBeGreaterThan(0)
    expect(viewOnly.every((x) => x.kind === 'view' || x.kind === 'action')).toBe(true)
    expect(viewOnly[0]?.title).toContain('Playbooks')

    // Prefix `@` restricts to files
    const fileOnly = buildPaletteItems({
      query: '@App.tsx',
      commands,
      sessions,
      files,
    })
    expect(fileOnly).toHaveLength(1)
    expect(fileOnly[0]?.kind).toBe('file')
    expect(fileOnly[0]?.subtitle).toBe('packages/web/src/App.tsx')

    // General query finds sessions, actions, and files together
    const mixed = buildPaletteItems({
      query: 'dark',
      commands,
      sessions,
      files,
      onSetTheme: () => {},
    })
    expect(mixed.some((x) => x.kind === 'session' && x.sessionId === 'sess_2')).toBe(true)
    expect(mixed.some((x) => x.kind === 'action' && x.title === 'Theme: Dark')).toBe(true)
  })

  test('buildGlobalSearchResults searches sessions, files, agents, tools, commands, and views', () => {
    const results = buildGlobalSearchResults({
      query: 'audit',
      sessions: [{ id: 's1', title: 'Security audit run', createdAt: '2026-01-01', updatedAt: '2026-01-01' }],
      files: ['packages/server/src/audit.ts', 'README.md'],
      agents: [{ name: 'auditor', description: 'Read-only auditor', tools: ['read'], permissions: 'readonly', custom: false }],
      tools: [{ name: 'audit_log', description: 'Inspect audit log' }],
      commands: [{ name: '/audit', description: 'Run repository audit', source: 'skill' }],
    })

    const kinds = new Set(results.map((r) => r.kind))
    expect(kinds.has('session')).toBe(true)
    expect(kinds.has('file')).toBe(true)
    expect(kinds.has('agent')).toBe(true)
    expect(kinds.has('tool')).toBe(true)
    expect(kinds.has('command')).toBe(true)

    // `@` narrows to files and `/` narrows to commands
    const fileRes = buildGlobalSearchResults({
      query: '@README',
      files: ['packages/server/src/audit.ts', 'README.md'],
      commands: [{ name: '/readme', description: 'Generate readme', source: 'command' }],
    })
    expect(fileRes).toHaveLength(1)
    expect(fileRes[0]?.kind).toBe('file')

    const cmdRes = buildGlobalSearchResults({
      query: '/aud',
      files: ['packages/server/src/audit.ts'],
      commands: [{ name: '/audit', description: 'Run repository audit', source: 'skill' }],
    })
    expect(cmdRes).toHaveLength(1)
    expect(cmdRes[0]?.kind).toBe('command')

    // `>` narrows to views & actions just like the Command Palette
    let appliedTheme = ''
    const viewActionRes = buildGlobalSearchResults({
      query: '>dark',
      sessions: [{ id: 's2', title: 'dark mode fix', createdAt: '2026-01-01', updatedAt: '2026-01-01' }],
      files: ['dark.css'],
      commands: [{ name: '/dark', description: 'cmd', source: 'built-in' }],
      onSetTheme: (t) => {
        appliedTheme = t
      },
    })
    expect(viewActionRes.every((r) => r.kind === 'view' || r.kind === 'action')).toBe(true)
    const darkAct = viewActionRes.find((r) => r.kind === 'action' && r.title === 'Theme: Dark')
    expect(darkAct).toBeTruthy()
    if (darkAct && darkAct.kind === 'action') darkAct.run()
    expect(appliedTheme).toBe('dark')
  })

  test('dispatchSlashCommand routes built-in commands consistently for palette & composer', () => {
    const settings = createSettingsStore()
    const store = createAppStore()
    let settingsTabOpened: string | undefined
    let helpOpened = false
    let sessionsOpened = false
    let connectArg: string | undefined
    let composerFocused = false

    const callbacks = {
      store,
      settings,
      openSettings: (tab?: string) => {
        settingsTabOpened = tab ?? 'default'
      },
      openHelp: () => {
        helpOpened = true
      },
      openSessionsDrawer: () => {
        sessionsOpened = true
      },
      openConnect: (p?: string) => {
        connectArg = p ?? 'none'
      },
      focusComposer: () => {
        composerFocused = true
      },
    }

    expect(dispatchSlashCommand('/models', callbacks)).toBe(true)
    expect(settingsTabOpened).toBe('providers')

    expect(dispatchSlashCommand('/settings', callbacks)).toBe(true)
    expect(settingsTabOpened).toBe('general')

    expect(dispatchSlashCommand('/help', callbacks)).toBe(true)
    expect(helpOpened).toBe(true)

    expect(dispatchSlashCommand('/sessions', callbacks)).toBe(true)
    expect(sessionsOpened).toBe(true)

    expect(dispatchSlashCommand('/connect openai', callbacks)).toBe(true)
    expect(connectArg).toBe('openai')

    // /themes sets explicit theme or cycles
    expect(dispatchSlashCommand('/themes dark', callbacks)).toBe(true)
    expect(settings.state.theme).toBe('dark')
    expect(dispatchSlashCommand('/themes', callbacks)).toBe(true)
    expect(settings.state.theme).toBe('system')

    // /new clears input & resets draft
    store.setInput('old draft')
    expect(dispatchSlashCommand('/new', callbacks)).toBe(true)
    expect(store.input()).toBe('')

    // /compact, /redo, /unshare, /undo, /export are intercepted cleanly rather than sent to LLM
    expect(dispatchSlashCommand('/compact', callbacks, { fromComposerSubmit: true })).toBe(true)
    expect(dispatchSlashCommand('/redo', callbacks, { fromComposerSubmit: true })).toBe(true)
    expect(dispatchSlashCommand('/unshare', callbacks, { fromComposerSubmit: true })).toBe(true)
    expect(dispatchSlashCommand('/undo', callbacks, { fromComposerSubmit: true })).toBe(true)
    expect(dispatchSlashCommand('/export', callbacks, { fromComposerSubmit: true })).toBe(true)

    // Parameterized commands insert when chosen from palette, but pass through on composer submit
    expect(dispatchSlashCommand('/playbook security-review', callbacks, { fromComposerSubmit: false })).toBe(true)
    expect(store.input()).toBe('/playbook security-review ')
    expect(dispatchSlashCommand('/playbook security-review check auth', callbacks, { fromComposerSubmit: true })).toBe(false)
    void composerFocused
  })

  test('UI wiring guards for CommandPalette, SlashAutocomplete, Global Search, and shortcuts', () => {
    const paletteSrc = readFileSync(join(COMP_DIR, 'CommandPalette.tsx'), 'utf-8')
    expect(paletteSrc).toContain('scrollIntoView')
    expect(paletteSrc).toContain('aria-activedescendant')
    expect(paletteSrc).toContain('Clear command search')
    expect(paletteSrc).toContain('props.loading')
    expect(paletteSrc).not.toContain('class="pill"')

    const layoutSrc = readFileSync(join(COMP_DIR, 'MiraGoldLayout.tsx'), 'utf-8')
    expect(layoutSrc).toContain('id="mira-global-search-results"')
    expect(layoutSrc).toContain('aria-label="Clear search"')
    expect(layoutSrc).toContain('mira:open-sessions')
    expect(layoutSrc).toContain('requestedPath={requestedExplorerPath()}')

    const appSrc = readFileSync(join(COMP_DIR, '..', 'App.tsx'), 'utf-8')
    expect(appSrc).toContain("e.key === ':'")
    expect(appSrc).toContain('[data-slot="workspace-explorer"]')
    expect(appSrc).toContain('dispatchSlashCommand')

    const helpSrc = readFileSync(join(COMP_DIR, 'HelpOverlay.tsx'), 'utf-8')
    expect(helpSrc).toContain('Global Search')
    expect(helpSrc).toContain('⌘K / :')
    expect(helpSrc).toContain('New Session')
  })
})
