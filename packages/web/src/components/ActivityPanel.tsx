import { For, Show, createSignal, createMemo } from 'solid-js'
import type { AppStore } from '../stores/app'
import type { Part, Todo } from '../api/client'
import { AutonomyDial } from './AutonomyDial'
import { ScopeTransparency } from './ScopeTransparency'

// ── Types ──────────────────────────────────────────────────────────────

type ActivityEntry = {
  id: string
  tool: string
  status: 'running' | 'done' | 'error'
  input?: unknown
  output?: unknown
  elapsedMs?: number
  timestamp: number
  type: 'tool_call' | 'tool_result' | 'reasoning'
  raw: Part
}

type FilterType = 'all' | 'tool_call' | 'reasoning' | 'approval'

// ── Helpers ────────────────────────────────────────────────────────────

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`
}

function toolIcon(tool: string): string {
  const map: Record<string, string> = {
    read: '◫',
    write: '✎',
    edit: '✎',
    patch: '⬡',
    bash: '›',
    grep: '⌕',
    glob: '⬢',
    web: '◯',
    fetch: '◯',
    task: '⬣',
  }
  return map[tool] ?? '⬔'
}

function statusMeta(status: ActivityEntry['status']) {
  switch (status) {
    case 'running':
      return { label: 'running', dotClass: 'activity-step-dot-running', icon: '◷' }
    case 'done':
      return { label: 'done', dotClass: 'activity-step-dot-done', icon: '✓' }
    case 'error':
      return { label: 'error', dotClass: 'activity-step-dot-error', icon: '✕' }
  }
}

// ── Detail disclosure ─────────────────────────────────────────────────

function EntryDetail(props: { entry: ActivityEntry }) {
  const [level, setLevel] = createSignal<1 | 2 | 3>(1)

  const summary = () => {
    const inp = props.entry.input as Record<string, unknown> | undefined
    if (!inp) return ''
    if (props.entry.tool === 'edit' && inp.path)
      return `${String(inp.path)}: ${String(inp.oldString ?? '').slice(0, 60)} → ${String(inp.newString ?? '').slice(0, 60)}`
    if (props.entry.tool === 'write' && inp.path)
      return `${String(inp.path)} (${String(inp.content ?? '').length} chars)`
    if (props.entry.tool === 'bash' && inp.command) return String(inp.command).slice(0, 120)
    if (props.entry.tool === 'read' && inp.path) return String(inp.path)
    if (props.entry.tool === 'grep' && inp.pattern) return `/${String(inp.pattern).slice(0, 60)}/`
    return JSON.stringify(inp).slice(0, 120)
  }

  const jsonStr = (v: unknown) => {
    try {
      return JSON.stringify(v, null, 2)
    } catch {
      return String(v)
    }
  }

  return (
    <div class="activity-entry-detail">
      {/* Level 1: summary */}
      <Show when={summary()}>
        <div
          style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', 'line-height': '1.5' }}
        >
          {summary()}
        </div>
      </Show>

      {/* Level 2: formatted inputs */}
      <Show when={level() >= 2}>
        <Show when={props.entry.input !== undefined}>
          <div>
            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                'font-weight': '600',
                color: 'var(--fg-muted)',
                'margin-bottom': '4px',
                'letter-spacing': '0.04em',
                'text-transform': 'uppercase',
              }}
            >
              Input
            </div>
            <pre class="activity-entry-json">{jsonStr(props.entry.input)}</pre>
          </div>
        </Show>
        <Show when={props.entry.output !== undefined}>
          <div>
            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                'font-weight': '600',
                color: 'var(--fg-muted)',
                'margin-bottom': '4px',
                'letter-spacing': '0.04em',
                'text-transform': 'uppercase',
              }}
            >
              Output
            </div>
            <pre class="activity-entry-json">{jsonStr(props.entry.output)}</pre>
          </div>
        </Show>
      </Show>

      {/* Level 3: raw request/response */}
      <Show when={level() >= 3}>
        <div>
          <div
            style={{
              'font-size': 'var(--fs-2xs)',
              'font-weight': '600',
              color: 'var(--fg-muted)',
              'margin-bottom': '4px',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
            }}
          >
            Raw
          </div>
          <pre class="activity-entry-json">{jsonStr(props.entry.raw)}</pre>
        </div>
      </Show>

      <div class="activity-entry-actions">
        <Show
          when={
            level() === 1 && (props.entry.input !== undefined || props.entry.output !== undefined)
          }
        >
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setLevel(2)}
            style={{
              padding: '3px 8px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-full)',
            }}
          >
            Show details
          </button>
        </Show>
        <Show when={level() === 2}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setLevel(3)}
            style={{
              padding: '3px 8px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-full)',
            }}
          >
            Show raw
          </button>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setLevel(1)}
            style={{
              padding: '3px 8px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-full)',
            }}
          >
            Collapse
          </button>
        </Show>
        <Show when={level() === 3}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setLevel(2)}
            style={{
              padding: '3px 8px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-full)',
            }}
          >
            Hide raw
          </button>
        </Show>
      </div>
    </div>
  )
}

// ── Single entry row ──────────────────────────────────────────────────

function ActivityEntryRow(props: { entry: ActivityEntry; isLast: boolean }) {
  const [open, setOpen] = createSignal(false)
  const meta = () => statusMeta(props.entry.status)

  return (
    <div class="activity-entry">
      <div class="activity-entry-line">
        <div class={`activity-step-dot ${meta().dotClass}`} aria-hidden="true">
          {meta().icon}
        </div>
        <Show when={!props.isLast}>
          <div class="activity-entry-connector" />
        </Show>
      </div>
      <div
        class={`activity-entry-card ${props.entry.status === 'running' ? 'activity-entry-card-running' : ''} ${props.entry.status === 'error' ? 'activity-entry-card-error' : ''}`}
      >
        <button
          type="button"
          class="activity-entry-head"
          onClick={() => setOpen(!open())}
          aria-expanded={open() ? 'true' : 'false'}
        >
          <span style={{ 'font-size': '11px', color: 'var(--fg-subtle)', flex: 'none' }}>
            {toolIcon(props.entry.tool)}
          </span>
          <span class="activity-entry-tool">{props.entry.tool || props.entry.type}</span>
          <Show when={props.entry.type === 'reasoning'}>
            <span
              class="pill"
              style={{
                'font-size': 'var(--fs-2xs)',
                padding: '1px 6px',
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                border: '1px solid var(--accent-border)',
              }}
            >
              reasoning
            </span>
          </Show>
          <Show when={props.entry.elapsedMs !== undefined}>
            <span class="activity-entry-time">{formatElapsed(props.entry.elapsedMs!)}</span>
          </Show>
          <Show when={props.entry.status === 'running'}>
            <span
              class="dot dot-pulse"
              style={{ background: 'var(--warn)', width: '6px', height: '6px', flex: 'none' }}
            />
          </Show>
          <span class={`activity-entry-chevron ${open() ? 'open' : ''}`}>▶</span>
        </button>
        <Show when={open()}>
          <EntryDetail entry={props.entry} />
        </Show>
      </div>
    </div>
  )
}

// ── Step group ────────────────────────────────────────────────────────

function StepGroup(props: { todo: Todo; entries: ActivityEntry[]; index: number; total: number }) {
  const [userExpanded, setUserExpanded] = createSignal<boolean | null>(null)
  const isExpanded = () =>
    userExpanded() ??
    (props.todo.status === 'in_progress' || props.entries.some((e) => e.status === 'running'))

  const done = () => props.todo.status === 'completed'
  const running = () => props.todo.status === 'in_progress'
  const dotClass = () =>
    done() ? 'activity-step-dot-done' : running() ? 'activity-step-dot-running' : ''

  return (
    <div class="activity-step-group">
      <button
        type="button"
        class="activity-step-header"
        onClick={() => setUserExpanded(!isExpanded())}
        aria-expanded={isExpanded() ? 'true' : 'false'}
        style={{
          width: '100%',
          background: 'transparent',
          border: 'none',
          cursor: 'pointer',
          padding: '4px 0',
          'text-align': 'left',
          'font-family': 'inherit',
        }}
      >
        <span class={`activity-step-dot ${dotClass()}`} aria-hidden="true">
          {done() ? '✓' : running() ? '◷' : '○'}
        </span>
        <span
          style={{
            flex: '1',
            'min-width': '0',
            'font-size': 'var(--fs-sm)',
            'font-weight': running() || done() ? '600' : '500',
            color: done() ? 'var(--fg-subtle)' : 'var(--fg)',
            'text-decoration': done() ? 'line-through' : 'none',
            'line-height': '1.4',
          }}
        >
          {props.todo.content}
        </span>
        <span
          style={{
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            'font-family': 'var(--font-mono)',
            flex: 'none',
          }}
        >
          {props.index + 1}/{props.total}
        </span>
        <span
          class={`activity-entry-chevron ${isExpanded() ? 'open' : ''}`}
          style={{ 'font-size': '9px', color: 'var(--fg-faint)' }}
        >
          ▶
        </span>
      </button>
      <Show when={isExpanded()}>
        <Show
          when={props.entries.length > 0}
          fallback={
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                color: 'var(--fg-faint)',
                padding: '4px 0 4px 26px',
              }}
            >
              No tool calls yet
            </div>
          }
        >
          <div style={{ 'padding-left': '4px' }}>
            <For each={props.entries}>
              {(entry, i) => (
                <ActivityEntryRow entry={entry} isLast={i() === props.entries.length - 1} />
              )}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  )
}

// ── Main panel ────────────────────────────────────────────────────────

export function ActivityPanel(props: {
  store: AppStore
  collapsed: boolean
  onToggle: () => void
  width?: number
}) {
  const [filter, setFilter] = createSignal<FilterType>('all')

  // Maintain referential identity across memo runs to prevent Solid <For> from destroying/remounting DOM nodes
  const entryCache = new Map<string, ActivityEntry>()
  const groupCache = new Map<string, { id: string; todo: Todo; entries: ActivityEntry[] }>()

  // Derive live entries from store's liveStreamEvents (SSE events during streaming)
  const liveEntries = createMemo<ActivityEntry[]>(() => {
    const events = props.store.state.liveStreamEvents
    if (events.length === 0) return []
    const entries: ActivityEntry[] = []
    // Track running tools by ID for status transitions
    const runningTools = new Map<string, ActivityEntry>()

    for (const ev of events) {
      if (ev.type === 'step_start') {
        const id = `live-step-${ev.timestamp}`
        let entry = entryCache.get(id)
        if (!entry) {
          entry = {
            id,
            tool: 'step',
            status: 'running',
            timestamp: ev.timestamp,
            type: 'tool_call',
            raw: ev.payload as unknown as Part,
          }
          entryCache.set(id, entry)
        } else {
          entry.status = 'running'
          entry.raw = ev.payload as unknown as Part
        }
        entries.push(entry)
      } else if (ev.type === 'tool_call') {
        const p = ev.payload as Record<string, unknown>
        const tcId = String(p.id ?? p.toolCallID ?? p.name ?? `tool-${ev.timestamp}`)
        const id = `live-tc-${tcId}`
        let entry = entryCache.get(id)
        if (!entry) {
          entry = {
            id,
            tool: String(p.name ?? 'tool'),
            status: 'running',
            input: p.args ?? p.input,
            timestamp: ev.timestamp,
            type: 'tool_call',
            raw: ev.payload as unknown as Part,
          }
          entryCache.set(id, entry)
        } else {
          entry.status = 'running'
          entry.input = p.args ?? p.input
          entry.raw = ev.payload as unknown as Part
        }
        runningTools.set(tcId, entry)
        if (typeof p.name === 'string') runningTools.set(`name:${p.name}`, entry)
        entries.push(entry)
      } else if (ev.type === 'tool_result') {
        const p = ev.payload as Record<string, unknown>
        const tcId = String(p.toolCallID ?? p.id ?? '')
        const name = String(p.name ?? '')
        const running = runningTools.get(tcId) ?? (name ? runningTools.get(`name:${name}`) : undefined)
        if (running) {
          running.status = p.isError === true || p.error !== undefined ? 'error' : 'done'
          running.output = p.result ?? p.error
        }
      } else if (ev.type === 'reasoning_delta') {
        const p = ev.payload as Record<string, unknown>
        const id = `live-reasoning-${String(p.step ?? '0')}-${ev.timestamp}`
        let entry = entryCache.get(id)
        if (!entry) {
          entry = {
            id,
            tool: 'reasoning',
            status: 'done',
            output: p.delta ?? p.text,
            timestamp: ev.timestamp,
            type: 'reasoning',
            raw: ev.payload as unknown as Part,
          }
          entryCache.set(id, entry)
        } else {
          entry.output = p.delta ?? p.text
          entry.raw = ev.payload as unknown as Part
        }
        entries.push(entry)
      } else if (ev.type === 'step_finish') {
        // Mark the most recent step entry as done
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].tool === 'step' && entries[i].status === 'running') {
            entries[i].status = 'done'
            break
          }
        }
      }
    }
    return entries
  })

  // Derive entries from messages' parts (tool_call / tool_result / reasoning)
  const derivedEntries = createMemo<ActivityEntry[]>(() => {
    const msgs = props.store.state.messages
    const entries: ActivityEntry[] = []
    type WirePart = Part & {
      args?: Part['input']
      result?: Part['output']
      isError?: boolean
      toolCallID?: string
    }
    const results = new Map<string, WirePart>()
    const callIds = new Set<string>()

    // First pass: pair results across messages and tool-call/result wire aliases.
    for (const m of msgs) {
      for (const raw of (m.parts ?? []) as WirePart[]) {
        const type = String(raw.type)
        if (raw.toolCallID && (type === 'tool_result' || type === 'tool-result')) {
          results.set(raw.toolCallID, raw)
        }
        if (raw.toolCallID && (type === 'tool_call' || type === 'tool-call' || type === 'tool')) {
          callIds.add(raw.toolCallID)
        }
      }
    }

    for (const m of msgs) {
      if (!m.parts) continue
      for (let pIdx = 0; pIdx < m.parts.length; pIdx++) {
        const raw = m.parts[pIdx] as WirePart
        const type = String(raw.type)
        const isCall = type === 'tool_call' || type === 'tool-call' || type === 'tool'
        const isResult = type === 'tool_result' || type === 'tool-result'
        const isReasoning = type === 'reasoning'
        if (!isCall && !isResult && !isReasoning) continue

        if (isResult && raw.toolCallID && callIds.has(raw.toolCallID)) continue

        const toolName = raw.tool ?? (isReasoning ? 'reasoning' : '')
        const id = `${m.id}-p${pIdx}-${raw.toolCallID ?? ''}`
        const pairedResult = isCall && raw.toolCallID ? results.get(raw.toolCallID) : undefined
        const status: ActivityEntry['status'] =
          (pairedResult?.isError === true || raw.isError === true)
            ? 'error'
            : 'done'
        const input = raw.input ?? raw.args
        const output =
          isReasoning
            ? raw.text
            : isCall
              ? raw.output ?? pairedResult?.result ?? pairedResult?.output
              : raw.output ?? raw.result ?? raw.text
        const timestamp = new Date(m.createdAt).getTime()
        const typeNormalized: ActivityEntry['type'] = isReasoning ? 'reasoning' : isCall ? 'tool_call' : 'tool_result'

        let entry = entryCache.get(id)
        if (entry) {
          entry.tool = toolName
          entry.status = status
          entry.input = input
          entry.output = output
          entry.type = typeNormalized
          entry.raw = raw
        } else {
          entry = {
            id,
            tool: toolName,
            status,
            input,
            output,
            timestamp,
            type: typeNormalized,
            raw,
          }
          entryCache.set(id, entry)
        }
        entries.push(entry)
      }
    }
    // Merge live streaming entries (tool calls appearing via SSE before message sync)
    const live = liveEntries()
    // Deduplicate by tool+input JSON
    const seen = new Set(entries.map((e) => `${e.tool}:${JSON.stringify(e.input)}`))
    for (const le of live) {
      const key = `${le.tool}:${JSON.stringify(le.input)}`
      if (!seen.has(key)) entries.push(le)
    }
    return entries
  })

  // Track streaming tool calls via store's streamText changes
  const isStreaming = () => props.store.state.streaming

  // Current step/model from live SSE events
  const currentStep = createMemo(() => {
    const events = props.store.state.liveStreamEvents
    let step = 0
    let model = ''
    let lastTool = ''
    let tokensOut = 0
    for (const ev of events) {
      if (ev.type === 'step_start') {
        step = ((ev.payload as Record<string, unknown>).step as number) ?? step + 1
        model = String((ev.payload as Record<string, unknown>).model ?? '')
      } else if (ev.type === 'tool_call') {
        lastTool = String((ev.payload as Record<string, unknown>).name ?? '')
      } else if (ev.type === 'step_finish') {
        const usage = (ev.payload as Record<string, unknown>).usage as
          Record<string, unknown> | undefined
        if (usage)
          tokensOut = Number(usage.completionTokens ?? usage.outputTokens ?? 0) || tokensOut
      }
    }
    return { step, model, lastTool, tokensOut }
  })

  const filteredEntries = createMemo(() => {
    const f = filter()
    const all = derivedEntries()
    if (f === 'all') return all
    if (f === 'reasoning') return all.filter((e) => e.type === 'reasoning')
    if (f === 'tool_call')
      return all.filter((e) => e.type === 'tool_call' || e.type === 'tool_result')
    if (f === 'approval') return all.filter((e) => e.raw.denied !== undefined)
    return all
  })

  // Group entries by todo step with stable group object references
  const todos = () => props.store.state.todos
  const grouped = createMemo(() => {
    const t = todos()
    const entries = filteredEntries()
    if (t.length === 0) return null

    // Distribute entries across todos by order with stable group objects
    const groups = t.map((todo) => {
      let g = groupCache.get(todo.id)
      if (g) {
        g.todo = todo
        g.entries = []
      } else {
        g = { id: todo.id, todo, entries: [] }
        groupCache.set(todo.id, g)
      }
      return g
    })

    entries.forEach((e, idx) => {
      const gi = Math.min(idx, groups.length - 1)
      // Prefer in_progress group for latest entries
      const runningIdx = groups.findIndex((g) => g.todo.status === 'in_progress')
      const target = runningIdx >= 0 ? runningIdx : gi
      groups[target].entries.push(e)
    })
    return groups
  })

  const progress = createMemo(() => {
    const t = todos()
    if (t.length === 0) return null
    const done = t.filter((x) => x.status === 'completed').length
    return { done, total: t.length, pct: Math.round((done / t.length) * 100) }
  })

  const FILTERS: Array<{ id: FilterType; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'tool_call', label: 'Tools' },
    { id: 'reasoning', label: 'Reasoning' },
    { id: 'approval', label: 'Approvals' },
  ]

  return (
    <aside
      class={`activity-panel ${props.collapsed ? 'activity-panel-collapsed' : ''} ${!props.collapsed ? 'activity-panel-open' : ''}`}
      aria-label="Activity"
      aria-expanded={props.collapsed ? 'false' : 'true'}
      style={props.collapsed ? {} : props.width ? { width: `${props.width}px` } : {}}
    >
      <Show
        when={!props.collapsed}
        fallback={
          <button
            type="button"
            class="btn btn-ghost"
            onClick={props.onToggle}
            title="Expand activity"
            aria-label="Expand activity panel"
            aria-expanded="false"
            style={{
              flex: '1',
              display: 'flex',
              'flex-direction': 'column',
              'align-items': 'center',
              gap: '10px',
              padding: '12px 0',
              'border-radius': '0',
            }}
          >
            <span style={{ 'font-size': '13px', color: 'var(--fg-muted)' }}>»</span>
            <span
              style={{
                'writing-mode': 'vertical-rl',
                transform: 'rotate(180deg)',
                'font-size': 'var(--fs-2xs)',
                'letter-spacing': '0.08em',
                color: 'var(--fg-subtle)',
              }}
            >
              Activity
            </span>
            <Show when={derivedEntries().length > 0}>
              <span
                class="pill"
                style={{
                  'writing-mode': 'horizontal-tb',
                  transform: 'none',
                  'font-size': 'var(--fs-2xs)',
                  padding: '1px 5px',
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)',
                }}
              >
                {derivedEntries().length}
              </span>
            </Show>
            <Show when={isStreaming()}>
              <span
                class="dot dot-pulse"
                style={{ background: 'var(--warn)', width: '8px', height: '8px' }}
              />
            </Show>
          </button>
        }
      >
        {/* Header */}
        <div class="activity-panel-header">
          <span class="activity-panel-title">Activity & Governance</span>
          <div style={{ display: 'flex', gap: '4px', 'align-items': 'center' }}>
            <Show when={isStreaming()}>
              <span
                class="pill pill-warn"
                style={{ 'font-size': 'var(--fs-2xs)', padding: '1px 6px' }}
              >
                <span
                  class="dot dot-pulse"
                  style={{ background: 'var(--warn)', width: '6px', height: '6px' }}
                />
                live
              </span>
            </Show>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={props.onToggle}
              title="Collapse activity"
              aria-label="Collapse activity panel"
              style={{
                width: '28px',
                height: '28px',
                padding: '0',
                'border-radius': 'var(--r-sm)',
                flex: 'none',
                'min-height': '28px',
              }}
            >
              «
            </button>
          </div>
        </div>

        {/* Zeriq-Inspired Autonomy & Scope Governance Controls */}
        <div style={{ padding: '8px 12px', 'border-bottom': '1px solid var(--border)', display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between' }}>
            <span style={{ 'font-size': '11px', 'font-weight': '600', color: 'var(--fg-muted)', 'text-transform': 'uppercase', 'letter-spacing': '0.04em' }}>Autonomy</span>
            <AutonomyDial />
          </div>
          <ScopeTransparency workspace="work" />
        </div>

        {/* Progress */}
        <Show when={progress()}>
          {(p) => (
            <div class="activity-progress">
              <span
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-subtle)',
                  'font-family': 'var(--font-mono)',
                  flex: 'none',
                }}
              >
                {p().done}/{p().total}
              </span>
              <div
                class="activity-progress-bar"
                role="progressbar"
                aria-valuenow={p().pct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Task progress"
              >
                <div
                  class={`activity-progress-fill ${isStreaming() ? 'activity-progress-fill-running' : ''}`}
                  style={{ width: `${p().pct}%` }}
                />
              </div>
              <span
                style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)', flex: 'none' }}
              >
                {p().pct}%
              </span>
            </div>
          )}
        </Show>

        {/* Filters */}
        <div class="activity-filter-row" role="tablist" aria-label="Activity filters">
          <For each={FILTERS}>
            {(f) => (
              <button
                type="button"
                role="tab"
                aria-selected={filter() === f.id ? 'true' : 'false'}
                class={`activity-filter-btn ${filter() === f.id ? 'active' : ''}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            )}
          </For>
        </div>

        {/* Timeline */}
        <div class="activity-timeline scroll">
          <Show
            when={derivedEntries().length > 0}
            fallback={
              <div class="activity-empty">
                <div class="activity-empty-icon">◈</div>
                <div>No activity yet</div>
                <div
                  style={{
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-faint)',
                    'margin-top': '4px',
                  }}
                >
                  Tool calls and reasoning will appear here as the agent works.
                </div>
              </div>
            }
          >
            <Show
              when={grouped()}
              fallback={
                <div
                  style={{
                    padding: '8px 12px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '2px',
                  }}
                >
                  <For each={filteredEntries()}>
                    {(entry, i) => (
                      <ActivityEntryRow
                        entry={entry}
                        isLast={i() === filteredEntries().length - 1}
                      />
                    )}
                  </For>
                </div>
              }
            >
              {(groups) => (
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                  <For each={groups()}>
                    {(g, idx) => (
                      <StepGroup
                        todo={g.todo}
                        entries={g.entries}
                        index={idx()}
                        total={groups().length}
                      />
                    )}
                  </For>
                  {/* Ungrouped entries (more entries than todos) */}
                  <Show
                    when={
                      filteredEntries().length > 0 &&
                      grouped()!.every((g) => g.entries.length === 0)
                    }
                  >
                    <div
                      style={{
                        padding: '8px 12px',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '2px',
                      }}
                    >
                      <For each={filteredEntries()}>
                        {(entry, i) => (
                          <ActivityEntryRow
                            entry={entry}
                            isLast={i() === filteredEntries().length - 1}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              )}
            </Show>

            {/* Live streaming indicator */}
            <Show when={isStreaming()}>
              <div class="activity-stream-status" aria-label="Agent is working">
                <div class="activity-step-dot activity-step-dot-running" aria-hidden="true">
                  ◷
                </div>
                <div class="streaming-indicator" aria-label="Streaming">
                  <span class="streaming-dot" />
                  <span class="streaming-dot" />
                  <span class="streaming-dot" />
                </div>
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '1px',
                    'min-width': '0',
                  }}
                >
                  <span style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                    {currentStep().lastTool ? `Using ${currentStep().lastTool}` : 'Thinking…'}
                  </span>
                  <Show when={currentStep().model || currentStep().step > 0}>
                    <span
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      {currentStep().model && <span>{currentStep().model}</span>}
                      {currentStep().step > 0 && (
                        <span>
                          {currentStep().model ? ' · ' : ''}step {currentStep().step}
                        </span>
                      )}
                      {currentStep().tokensOut > 0 && <span> · {currentStep().tokensOut} tok</span>}
                    </span>
                  </Show>
                </div>
              </div>
            </Show>
          </Show>
        </div>
      </Show>
    </aside>
  )
}
