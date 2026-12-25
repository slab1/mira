import { api, type AgentEntry, type CommandEntry, type Session, type ToolInfo } from '../api/client'
import type { AppStore } from '../stores/app'
import type { SettingsStore } from '../stores/settings'
import { UX_MODES, setUxMode, uxMode } from '../stores/uxMode'
import { toast } from './Toast'

export const CHAT_WORKFLOW_COMMANDS: CommandEntry[] = [
  {
    name: '/research',
    description: 'Run live online deep research with citations & editable plan',
    source: 'built-in',
  },
  {
    name: '/fanout',
    description: 'Fan out competing hypotheses: /fanout Option A | Option B',
    source: 'built-in',
  },
  {
    name: '/checkpoint',
    description: 'Save a named session checkpoint (files, chat & todos): /checkpoint [label]',
    source: 'built-in',
  },
  {
    name: '/playbook',
    description: 'Bind an approved operational playbook: /playbook <id> <prompt>',
    source: 'built-in',
  },
]

export function fuzzyMatchScore(query: string, target: string): number {
  const q = query.toLowerCase().trim()
  const t = target.toLowerCase()
  if (!q) return 1
  if (!t) return 0
  if (t.includes(q)) return 100 + (t.startsWith(q) ? 50 : 0) - t.length * 0.1

  let qi = 0
  let ti = 0
  let score = 0
  let consecutive = 0
  let lastMatch = -2

  while (qi < q.length && ti < t.length) {
    if (q[qi] === t[ti]) {
      const bonus = ti === 0 ? 10 : 0
      const contBonus = ti === lastMatch + 1 ? 5 + consecutive : 0
      score += 10 + bonus + contBonus
      consecutive = ti === lastMatch + 1 ? consecutive + 1 : 0
      lastMatch = ti
      qi++
    } else {
      consecutive = 0
    }
    ti++
  }
  if (qi < q.length) return 0
  score -= t.length * 0.2
  return score
}

export function fuzzyScore(query: string, target: string): number {
  return fuzzyMatchScore(query, target)
}

export function filterCommands(query: string, commands: CommandEntry[]): CommandEntry[] {
  const q = query.trim().toLowerCase().replace(/^\//, '')
  if (!q) return commands.slice(0, 20)
  const scored = commands
    .map((c) => {
      const nameScore = fuzzyScore(q, c.name.replace(/^\//, ''))
      const descScore = fuzzyScore(q, c.description) * 0.5
      const s = Math.max(nameScore, descScore)
      return { c, s }
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.c.name.localeCompare(b.c.name))
  return scored.slice(0, 20).map((x) => x.c)
}

export type PaletteEntry =
  | {
      id: string
      kind: 'command'
      category: string
      title: string
      subtitle: string
      hint: string
      command: CommandEntry
    }
  | {
      id: string
      kind: 'view'
      category: 'Views'
      title: string
      subtitle: string
      hint: string
      view: ViewShortcut
    }
  | {
      id: string
      kind: 'action'
      category: 'Actions'
      title: string
      subtitle: string
      hint: string
      run: () => void
    }
  | {
      id: string
      kind: 'session'
      category: 'Sessions'
      title: string
      subtitle: string
      hint: string
      sessionId: string
    }
  | {
      id: string
      kind: 'file'
      category: 'Files'
      title: string
      subtitle: string
      hint: string
      path: string
    }

export function buildPaletteItems(opts: {
  query: string
  commands: CommandEntry[]
  sessions?: Array<{ id: string; title?: string; cwd?: string | null }>
  files?: string[]
  includeViews?: boolean
  onNavigateView?: (workspace: string, subTab?: string) => void
  onOpenTrace?: () => void
  onOpenHelp?: () => void
  onSetTheme?: (theme: 'light' | 'dark' | 'system') => void
}): PaletteEntry[] {
  const raw = opts.query.trim()
  const isCmdOnly = raw.startsWith('/')
  const isViewOnly = raw.startsWith('>')
  const isFileOnly = raw.startsWith('@')
  const q = raw.replace(/^[/?>@]+/, '').trim()

  const candidates: Array<{ item: PaletteEntry; score: number }> = []

  const commandCategory = (source: CommandEntry['source']) =>
    source === 'skill' ? 'Skill' : source === 'built-in' ? 'Built-in' : 'Command'

  if (!isViewOnly && !isFileOnly) {
    for (const cmd of opts.commands) {
      const cleanName = cmd.name.replace(/^\//, '')
      const s = q ? Math.max(fuzzyScore(q, cleanName), fuzzyScore(q, cmd.description) * 0.55) : 100
      if (s > 0) {
        candidates.push({
          score: s + (isCmdOnly ? 40 : 10),
          item: {
            id: `cmd:${cmd.name}`,
            kind: 'command',
            category: commandCategory(cmd.source),
            title: cmd.name,
            subtitle: cmd.description || cmd.source,
            hint: '↵',
            command: cmd,
          },
        })
      }
    }
  }

  if (!isCmdOnly && !isFileOnly && opts.includeViews !== false) {
    for (const v of WORKSPACE_VIEW_SHORTCUTS) {
      const s = q
        ? Math.max(
            fuzzyScore(q, v.label),
            fuzzyScore(q, `${v.description} ${v.keywords ?? ''}`) * 0.65,
          )
        : 45
      if (s > 0) {
        candidates.push({
          score: s + (isViewOnly ? 40 : 0),
          item: {
            id: `view:${v.id}`,
            kind: 'view',
            category: 'Views',
            title: `Go to ${v.label}`,
            subtitle: v.description,
            hint: 'View',
            view: v,
          },
        })
      }
    }

    const staticActions: Array<{
      id: string
      title: string
      subtitle: string
      keywords: string
      run?: () => void
    }> = [
      ...UX_MODES.filter((m) => m.id !== uxMode()).map((m) => ({
        id: `action:ux-mode-${m.id}`,
        title: `Interface mode: ${m.label}`,
        subtitle: m.hint,
        keywords: 'interface mode switch standard pro expert complexity cockpit',
        run: () => setUxMode(m.id),
      })),
      ...(opts.onOpenTrace
        ? [
            {
              id: 'action:trace',
              title: 'Open Trace & Replay Drawer',
              subtitle: 'Inspect GenAI spans, subagent DAGs, and deterministic trace replay',
              keywords: 'trace replay dag jobs inspect genai otel',
              run: opts.onOpenTrace,
            },
          ]
        : []),
      ...(opts.onOpenHelp
        ? [
            {
              id: 'action:help',
              title: 'Open Help & Keyboard Shortcuts',
              subtitle: 'View keybindings and quick command actions',
              keywords: 'help shortcuts keybindings ?',
              run: opts.onOpenHelp,
            },
          ]
        : []),
      ...(opts.onSetTheme
        ? [
            {
              id: 'action:theme-light',
              title: 'Theme: Light',
              subtitle: 'Switch interface to light appearance',
              keywords: 'theme light appearance mode',
              run: () => opts.onSetTheme?.('light'),
            },
            {
              id: 'action:theme-dark',
              title: 'Theme: Dark',
              subtitle: 'Switch interface to dark appearance',
              keywords: 'theme dark appearance mode',
              run: () => opts.onSetTheme?.('dark'),
            },
            {
              id: 'action:theme-system',
              title: 'Theme: System (Auto)',
              subtitle: 'Follow OS light/dark preference',
              keywords: 'theme system auto appearance',
              run: () => opts.onSetTheme?.('system'),
            },
          ]
        : []),
    ]

    for (const act of staticActions) {
      if (!act.run) continue
      const s = q
        ? Math.max(
            fuzzyScore(q, act.title),
            fuzzyScore(q, `${act.subtitle} ${act.keywords}`) * 0.65,
          )
        : 35
      if (s > 0) {
        candidates.push({
          score: s + (isViewOnly ? 40 : 0),
          item: {
            id: act.id,
            kind: 'action',
            category: 'Actions',
            title: act.title,
            subtitle: act.subtitle,
            hint: 'Run',
            run: act.run,
          },
        })
      }
    }
  }

  if (!isCmdOnly && !isViewOnly && !isFileOnly && (opts.sessions?.length ?? 0) > 0) {
    for (const sess of opts.sessions ?? []) {
      const label = sess.title?.trim() || 'Untitled session'
      const s = q
        ? Math.max(fuzzyScore(q, label), fuzzyScore(q, `${sess.id} ${sess.cwd ?? ''}`) * 0.6)
        : 25
      if (s > 0) {
        candidates.push({
          score: s,
          item: {
            id: `sess:${sess.id}`,
            kind: 'session',
            category: 'Sessions',
            title: label,
            subtitle: sess.cwd || sess.id.slice(0, 12),
            hint: 'Switch',
            sessionId: sess.id,
          },
        })
      }
    }
  }

  if (!isCmdOnly && !isViewOnly && (opts.files?.length ?? 0) > 0) {
    for (const filePath of opts.files ?? []) {
      const fileName = filePath.split('/').pop() ?? filePath
      const s = q
        ? Math.max(fuzzyScore(q, fileName) * 1.05, fuzzyScore(q, filePath))
        : isFileOnly
          ? 60
          : 15
      if (s > 0) {
        candidates.push({
          score: s + (isFileOnly ? 40 : 0),
          item: {
            id: `file:${filePath}`,
            kind: 'file',
            category: 'Files',
            title: fileName,
            subtitle: filePath,
            hint: 'Open',
            path: filePath,
          },
        })
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title))
  return candidates.slice(0, 24).map((c) => c.item)
}

export type ViewShortcut = {
  id: string
  label: string
  description: string
  workspace: string
  subTab?: string
  keywords?: string
}

export const WORKSPACE_VIEW_SHORTCUTS: ViewShortcut[] = [
  {
    id: 'view-work-chat',
    label: 'Work · Chat',
    description: 'Open main AI chat workbench',
    workspace: 'work',
    subTab: 'chat',
    keywords: 'chat conversation prompt',
  },
  {
    id: 'view-work-files',
    label: 'Work · Files',
    description: 'Browse and edit workspace files',
    workspace: 'work',
    subTab: 'files',
    keywords: 'explorer tree editor code',
  },
  {
    id: 'view-work-terminal',
    label: 'Work · Terminal',
    description: 'Open integrated shell terminal',
    workspace: 'work',
    subTab: 'terminal',
    keywords: 'pty bash shell console',
  },
  {
    id: 'view-work-agents',
    label: 'Work · Agents',
    description: 'Inspect registered agents and tool lanes',
    workspace: 'work',
    subTab: 'agents',
    keywords: 'lane templates personas',
  },
  {
    id: 'view-work-tools',
    label: 'Work · Tools',
    description: 'Inspect available server and MCP tools',
    workspace: 'work',
    subTab: 'tools',
    keywords: 'capabilities schema mcp',
  },
  {
    id: 'view-work-brio',
    label: 'Work · Brio',
    description: 'Open closed-set Brio scoring workbench',
    workspace: 'work',
    subTab: 'brio',
    keywords: 'colibri scoring',
  },
  {
    id: 'view-missions',
    label: 'Missions',
    description: 'Autonomous execution cockpit & subagent jobs',
    workspace: 'missions',
    keywords: 'jobs tasks cockpit',
  },
  {
    id: 'view-playbooks',
    label: 'Playbooks',
    description: 'Operational procedures, preflight & proof bundles',
    workspace: 'playbooks',
    keywords: 'yaml workflows proof',
  },
  {
    id: 'view-intelligence',
    label: 'Intelligence',
    description: 'Memory graph, knowledge base & research runs',
    workspace: 'intelligence',
    keywords: 'memory knowledge research',
  },
  {
    id: 'view-changes',
    label: 'Changes',
    description: 'Review file diffs, snapshots & revert actions',
    workspace: 'changes',
    keywords: 'diff snapshots git',
  },
  {
    id: 'view-evolution',
    label: 'Evolution',
    description: 'Patch proposals, benchmarks & canary gates',
    workspace: 'evolution',
    keywords: 'proposals canary governance',
  },
  {
    id: 'view-system',
    label: 'System',
    description: 'Health, security guardrails & audit logs',
    workspace: 'system',
    keywords: 'audit guardrails security health',
  },
  {
    id: 'view-analytics',
    label: 'Analytics',
    description: 'Token spend, reliability & initiatives dashboard',
    workspace: 'dashboard',
    keywords: 'dashboard metrics cost telemetry',
  },
]

export type GlobalSearchResultItem =
  | {
      key: string
      kind: 'session'
      category: 'Sessions'
      title: string
      subtitle: string
      score: number
      session: Session
    }
  | {
      key: string
      kind: 'file'
      category: 'Files'
      title: string
      subtitle: string
      score: number
      path: string
    }
  | {
      key: string
      kind: 'agent'
      category: 'Agents'
      title: string
      subtitle: string
      score: number
      agent: AgentEntry
    }
  | {
      key: string
      kind: 'tool'
      category: 'Tools'
      title: string
      subtitle: string
      score: number
      tool: ToolInfo
    }
  | {
      key: string
      kind: 'command'
      category: 'Commands'
      title: string
      subtitle: string
      score: number
      command: CommandEntry
    }
  | {
      key: string
      kind: 'view'
      category: 'Views'
      title: string
      subtitle: string
      score: number
      view: ViewShortcut
    }
  | {
      key: string
      kind: 'action'
      category: 'Actions'
      title: string
      subtitle: string
      score: number
      run: () => void
    }

export function buildGlobalSearchResults(opts: {
  query: string
  sessions?: Session[]
  files?: string[]
  agents?: AgentEntry[]
  tools?: ToolInfo[]
  commands?: CommandEntry[]
  views?: ViewShortcut[]
  onOpenSettings?: (tab?: string) => void
  onOpenTrace?: () => void
  onOpenHelp?: () => void
  onSetTheme?: (theme: 'light' | 'dark' | 'system') => void
  perGroupLimit?: number
  totalLimit?: number
}): GlobalSearchResultItem[] {
  const q = opts.query.trim()
  if (!q) return []

  const perGroup = opts.perGroupLimit ?? 4
  const totalLimit = opts.totalLimit ?? 20
  const lowQ = q.toLowerCase()
  const isCommandQuery = lowQ.startsWith('/')
  const isFileQuery = lowQ.startsWith('@')
  const isViewQuery = lowQ.startsWith('>')
  const cleanQ = q.replace(/^[@/>]+/, '').trim()

  const results: GlobalSearchResultItem[] = []

  if (!isCommandQuery && !isFileQuery) {
    const viewQ = isViewQuery ? cleanQ : q
    const viewHits: GlobalSearchResultItem[] = []
    for (const view of opts.views ?? WORKSPACE_VIEW_SHORTCUTS) {
      const score = viewQ
        ? Math.max(
            fuzzyMatchScore(viewQ, view.label),
            fuzzyMatchScore(viewQ, `${view.description} ${view.keywords ?? ''}`) * 0.7,
          )
        : 20
      if (score > 0) {
        viewHits.push({
          key: `view:${view.id}`,
          kind: 'view',
          category: 'Views',
          title: view.label,
          subtitle: view.description,
          score,
          view,
        })
      }
    }
    viewHits.sort((a, b) => b.score - a.score)
    results.push(...viewHits.slice(0, isViewQuery ? 8 : perGroup))

    const actionEntries: Array<{
      id: string
      title: string
      subtitle: string
      keywords: string
      run?: () => void
    }> = [
      ...(opts.onOpenSettings
        ? [
            {
              id: 'action:settings',
              title: 'Open Settings',
              subtitle: 'Preferences, providers, budgets, and telemetry',
              keywords: 'settings preferences config providers',
              run: () => opts.onOpenSettings?.('general'),
            },
          ]
        : []),
      ...(opts.onOpenTrace
        ? [
            {
              id: 'action:trace',
              title: 'Open Trace & Replay Drawer',
              subtitle: 'Inspect GenAI spans, subagent DAGs, and deterministic trace replay',
              keywords: 'trace replay dag jobs inspect genai otel',
              run: opts.onOpenTrace,
            },
          ]
        : []),
      ...(opts.onOpenHelp
        ? [
            {
              id: 'action:help',
              title: 'Open Help & Keyboard Shortcuts',
              subtitle: 'View keybindings and quick command actions',
              keywords: 'help shortcuts keybindings ?',
              run: opts.onOpenHelp,
            },
          ]
        : []),
      ...(opts.onSetTheme
        ? [
            {
              id: 'action:theme-light',
              title: 'Theme: Light',
              subtitle: 'Switch interface to light appearance',
              keywords: 'theme light appearance mode',
              run: () => opts.onSetTheme?.('light'),
            },
            {
              id: 'action:theme-dark',
              title: 'Theme: Dark',
              subtitle: 'Switch interface to dark appearance',
              keywords: 'theme dark appearance mode',
              run: () => opts.onSetTheme?.('dark'),
            },
            {
              id: 'action:theme-system',
              title: 'Theme: System (Auto)',
              subtitle: 'Follow OS light/dark preference',
              keywords: 'theme system auto appearance',
              run: () => opts.onSetTheme?.('system'),
            },
          ]
        : []),
    ]

    const actionHits: GlobalSearchResultItem[] = []
    for (const act of actionEntries) {
      if (!act.run) continue
      const score = viewQ
        ? Math.max(
            fuzzyMatchScore(viewQ, act.title),
            fuzzyMatchScore(viewQ, `${act.subtitle} ${act.keywords}`) * 0.65,
          )
        : 15
      if (score > 0) {
        actionHits.push({
          key: act.id,
          kind: 'action',
          category: 'Actions',
          title: act.title,
          subtitle: act.subtitle,
          score,
          run: act.run,
        })
      }
    }
    actionHits.sort((a, b) => b.score - a.score)
    results.push(...actionHits.slice(0, isViewQuery ? 6 : perGroup))
  }

  if (!isCommandQuery && !isFileQuery && !isViewQuery) {
    const sessHits: GlobalSearchResultItem[] = []
    for (const session of opts.sessions ?? []) {
      const title = session.title?.trim() || 'Untitled session'
      const s1 = fuzzyMatchScore(q, title)
      const s2 = fuzzyMatchScore(q, `${session.id} ${session.cwd ?? ''}`) * 0.65
      const score = Math.max(s1, s2)
      if (score > 0) {
        sessHits.push({
          key: `session:${session.id}`,
          kind: 'session',
          category: 'Sessions',
          title,
          subtitle: session.cwd || session.id.slice(0, 12),
          score,
          session,
        })
      }
    }
    sessHits.sort((a, b) => b.score - a.score)
    results.push(...sessHits.slice(0, perGroup))
  }

  if (!isCommandQuery && !isViewQuery) {
    const fileQ = isFileQuery ? cleanQ : q
    const fileHits: GlobalSearchResultItem[] = []
    for (const path of opts.files ?? []) {
      const fileName = path.split('/').pop() ?? path
      const score = fileQ
        ? Math.max(fuzzyMatchScore(fileQ, fileName) * 1.05, fuzzyMatchScore(fileQ, path))
        : 10
      if (score > 0) {
        fileHits.push({
          key: `file:${path}`,
          kind: 'file',
          category: 'Files',
          title: fileName,
          subtitle: path,
          score,
          path,
        })
      }
    }
    fileHits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    results.push(...fileHits.slice(0, isFileQuery ? 8 : perGroup))
  }

  if (!isCommandQuery && !isFileQuery && !isViewQuery) {
    const agentHits: GlobalSearchResultItem[] = []
    for (const agent of opts.agents ?? []) {
      const s1 = fuzzyMatchScore(q, agent.name)
      const s2 = fuzzyMatchScore(q, agent.description || '') * 0.6
      const score = Math.max(s1, s2)
      if (score > 0) {
        agentHits.push({
          key: `agent:${agent.name}`,
          kind: 'agent',
          category: 'Agents',
          title: agent.name,
          subtitle: agent.description || `${agent.tools?.length ?? 0} tools`,
          score,
          agent,
        })
      }
    }
    agentHits.sort((a, b) => b.score - a.score)
    results.push(...agentHits.slice(0, perGroup))

    const toolHits: GlobalSearchResultItem[] = []
    for (const tool of opts.tools ?? []) {
      const s1 = fuzzyMatchScore(q, tool.name)
      const s2 = fuzzyMatchScore(q, tool.description || '') * 0.6
      const score = Math.max(s1, s2)
      if (score > 0) {
        toolHits.push({
          key: `tool:${tool.name}`,
          kind: 'tool',
          category: 'Tools',
          title: tool.name,
          subtitle: tool.description || 'Tool capability',
          score,
          tool,
        })
      }
    }
    toolHits.sort((a, b) => b.score - a.score)
    results.push(...toolHits.slice(0, perGroup))
  }

  if (!isFileQuery && !isViewQuery) {
    const cmdQ = cleanQ || q.replace(/^\//, '')
    const cmdHits: GlobalSearchResultItem[] = []
    for (const command of opts.commands ?? []) {
      const nameClean = command.name.replace(/^\//, '')
      const score = cmdQ
        ? Math.max(
            fuzzyMatchScore(cmdQ, nameClean),
            fuzzyMatchScore(cmdQ, command.description) * 0.6,
          )
        : 10
      if (score > 0) {
        cmdHits.push({
          key: `cmd:${command.name}`,
          kind: 'command',
          category: 'Commands',
          title: command.name,
          subtitle: command.description || command.source,
          score,
          command,
        })
      }
    }
    cmdHits.sort((a, b) => b.score - a.score)
    results.push(...cmdHits.slice(0, isCommandQuery ? 8 : perGroup))
  }

  return results.slice(0, totalLimit)
}

export async function downloadSessionTranscript(
  sessionId: string,
  format: 'json' | 'md' = 'md',
): Promise<boolean> {
  try {
    const text = await api.exportSession(sessionId, format)
    if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
      const blob = new Blob([text], {
        type: format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8',
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `mira-${sessionId.slice(0, 8)}.${format === 'json' ? 'json' : 'md'}`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    }
    toast.success(`Exported session (${format.toUpperCase()})`)
    return true
  } catch (err) {
    toast.error(`Export failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

export interface CommandDispatchCallbacks {
  store: AppStore
  settings: SettingsStore
  openSettings?: (tab?: string) => void
  openConnect?: (provider?: string) => void
  openMe?: () => void
  openHelp?: () => void
  openTrace?: () => void
  navigateToChat?: () => void
  focusComposer?: () => void
  openSessionsDrawer?: () => void
  openChangesView?: () => void
}

/**
 * Dispatches a built-in UI/session slash command consistently whether triggered
 * from the Command Palette, Help Overlay, or ChatView composer.
 *
 * Returns `true` if the command was handled as an immediate action or prompt
 * prefill; returns `false` only if it should be sent normally as a user prompt
 * (e.g. a parameterized `/research <topic>`, `/fanout a | b`, `/checkpoint <label>`,
 * `/playbook <id> <prompt>`, or a custom markdown command/skill).
 */
export function dispatchSlashCommand(
  rawText: string,
  callbacks: CommandDispatchCallbacks,
  opts: { fromComposerSubmit?: boolean } = {},
): boolean {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('/')) return false
  const low = trimmed.toLowerCase()
  const { store, settings } = callbacks

  const goChatAndFocus = () => {
    callbacks.navigateToChat?.()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('mira:navigate-workspace', {
          detail: { workspace: 'work', subTab: 'chat' },
        }),
      )
      queueMicrotask(() => {
        callbacks.focusComposer?.()
        window.dispatchEvent(new CustomEvent('mira:focus-composer'))
      })
    }
  }

  if (low === '/new') {
    store.startDraft()
    store.setInput('')
    goChatAndFocus()
    return true
  }

  if (low === '/clear') {
    const hadDraft = store.input().trim().length > 0
    store.setInput('')
    if (!opts.fromComposerSubmit || !hadDraft) {
      store.startDraft()
      toast.info('Started a fresh session draft')
    } else {
      toast.info('Cleared composer draft')
    }
    goChatAndFocus()
    return true
  }

  if (low === '/sessions') {
    if (opts.fromComposerSubmit) store.setInput('')
    callbacks.openSessionsDrawer?.()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mira:open-sessions'))
    }
    return true
  }

  if (low === '/settings') {
    if (opts.fromComposerSubmit) store.setInput('')
    if (callbacks.openSettings) callbacks.openSettings('general')
    else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mira:open-settings', { detail: { tab: 'general' } }))
    }
    return true
  }

  if (low === '/models') {
    if (opts.fromComposerSubmit) store.setInput('')
    if (callbacks.openSettings) callbacks.openSettings('providers')
    else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mira:open-settings', { detail: { tab: 'providers' } }))
    }
    return true
  }

  if (
    low === '/themes' ||
    low.startsWith('/themes ') ||
    low === '/theme' ||
    low.startsWith('/theme ')
  ) {
    if (opts.fromComposerSubmit) store.setInput('')
    const arg = trimmed
      .replace(/^\/themes?\s*/i, '')
      .trim()
      .toLowerCase()
    const order = ['light', 'dark', 'system'] as const
    const next =
      arg === 'light' || arg === 'dark' || arg === 'system'
        ? arg
        : order[(order.indexOf(settings.state.theme) + 1) % order.length]!
    settings.setTheme(next)
    toast.success(`Theme switched to ${next === 'system' ? 'System (Auto)' : next}`)
    return true
  }

  if (low === '/help') {
    if (opts.fromComposerSubmit) store.setInput('')
    if (callbacks.openHelp) callbacks.openHelp()
    else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mira:open-help'))
    }
    return true
  }

  if (low === '/me' || low.startsWith('/me ')) {
    const nextName = trimmed.slice('/me'.length).trim()
    if (opts.fromComposerSubmit) store.setInput('')
    if (!nextName) {
      if (callbacks.openMe) callbacks.openMe()
      else if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mira:open-me'))
      }
    } else {
      void api
        .updateMe({ name: nextName })
        .then((updated) => {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mira:me-updated', { detail: updated }))
          }
          toast.success(`Mira will remember you as ${updated.name}`)
        })
        .catch((err) => {
          toast.error(`Failed to update name: ${err instanceof Error ? err.message : String(err)}`)
        })
    }
    return true
  }

  if (low === '/connect' || low.startsWith('/connect ')) {
    const arg =
      trimmed === '/connect' ? undefined : trimmed.slice('/connect'.length).trim().split(/\s+/)[0]
    if (opts.fromComposerSubmit) store.setInput('')
    if (callbacks.openConnect) callbacks.openConnect(arg)
    else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mira:open-connect', { detail: { provider: arg } }))
    }
    return true
  }

  if (low === '/export' || low.startsWith('/export ')) {
    if (opts.fromComposerSubmit) store.setInput('')
    const sid = store.state.currentId
    if (!sid) {
      toast.info('Select or start a session before exporting')
      return true
    }
    const arg = trimmed.slice('/export'.length).trim().toLowerCase()
    const format = arg === 'json' ? 'json' : 'md'
    void downloadSessionTranscript(sid, format)
    return true
  }

  if (low === '/undo') {
    if (opts.fromComposerSubmit) store.setInput('')
    if (!store.state.currentId) {
      toast.info('Select an active session before undoing changes')
      return true
    }
    void store.undoLastMutation()
    return true
  }

  if (low === '/redo') {
    if (opts.fromComposerSubmit) store.setInput('')
    toast.info('Redo is not available — inspect Checkpoints or Changes to restore snapshots')
    return true
  }

  if (low === '/compact') {
    if (opts.fromComposerSubmit) store.setInput('')
    toast.info('Context compaction runs automatically when conversations approach model limits')
    return true
  }

  if (low === '/share') {
    if (opts.fromComposerSubmit) store.setInput('')
    const sid = store.state.currentId
    if (!sid) {
      toast.info('Select or start a session to copy a link')
      return true
    }
    if (typeof window !== 'undefined') {
      const shareUrl = `${window.location.origin}${window.location.pathname}#/work/${encodeURIComponent(sid)}`
      if (navigator?.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(shareUrl)
          .then(() => toast.success('Copied session link to clipboard'))
          .catch(() => toast.info(`Session link: ${shareUrl}`))
      } else {
        toast.info(`Session link: ${shareUrl}`)
      }
    }
    return true
  }

  if (low === '/unshare') {
    if (opts.fromComposerSubmit) store.setInput('')
    toast.info('Sessions are local to your workspace server (no public link active)')
    return true
  }

  if (!opts.fromComposerSubmit) {
    // Palette / HelpOverlay invocation of parameterized commands or custom skills:
    // insert into composer, switch to Work > Chat, and focus composer.
    const formatted = rawText.endsWith(' ') ? rawText : `${trimmed} `
    store.setInput(formatted)
    goChatAndFocus()
    return true
  }

  return false
}
