import { For, Show, createSignal, createMemo, createEffect, onCleanup } from 'solid-js'
import type { AppStore } from '../stores/app'
import { api, req, type Part, type Todo } from '../api/client'
import { AutonomyDial, type AutonomyMode } from './AutonomyDial'
import { ScopeTransparency, type LiveGovernanceScope } from './ScopeTransparency'
import { extractReasoningStep, groupEntriesByTodo, mergeActivityEntries } from './activityHelpers'
import { toast } from './Toast'

type PendingEvolutionApproval = {
  id: string
  title?: string
  affectedEngine?: string
  risk?: string
  riskReasons?: string[]
  requestedAt?: number
}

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

  const isReasoning = () => props.entry.type === 'reasoning'
  const reasoningText = () =>
    props.entry.output === undefined || props.entry.output === null
      ? ''
      : String(props.entry.output)

  return (
    <div class="activity-entry-detail">
      {/* Reasoning: show readable prose immediately without JSON escaping or extra click */}
      <Show when={isReasoning()}>
        <Show
          when={reasoningText().trim().length > 0}
          fallback={
            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)' }}>
              (empty reasoning)
            </div>
          }
        >
          <div
            style={{
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg-muted)',
              'line-height': '1.6',
              'white-space': 'pre-wrap',
              'word-break': 'break-word',
            }}
          >
            {reasoningText()}
          </div>
        </Show>
      </Show>

      {/* Level 1: tool summary */}
      <Show when={!isReasoning() && summary()}>
        <div
          style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', 'line-height': '1.5' }}
        >
          {summary()}
        </div>
      </Show>

      {/* Level 2: formatted inputs (non-reasoning entries) */}
      <Show when={!isReasoning() && level() >= 2}>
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
            !isReasoning() &&
            level() === 1 &&
            (props.entry.input !== undefined || props.entry.output !== undefined)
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
        <Show when={isReasoning() && level() === 1}>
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
              {(() => {
                const s = extractReasoningStep(props.entry)
                return s ? `step ${s}` : 'reasoning'
              })()}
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
  /** Opens the one approval queue. Approving happens only there (evidence review + hash). */
  onReviewApprovals?: () => void
}) {
  const [filter, setFilter] = createSignal<FilterType>('all')
  const [liveScope, setLiveScope] = createSignal<LiveGovernanceScope | null>(null)
  const [explicitPolicy, setExplicitPolicy] = createSignal<boolean>(false)
  const [autonomySaving, setAutonomySaving] = createSignal(false)
  const [evoApprovals, setEvoApprovals] = createSignal<PendingEvolutionApproval[]>([])
  const [evoBusyId, setEvoBusyId] = createSignal<string | null>(null)
  const [permBusyId, setPermBusyId] = createSignal<string | null>(null)

  const activeSessionId = () => props.store.state.currentId ?? null

  async function refreshGovernance(sessionId: string | null) {
    if (!sessionId) {
      setLiveScope(null)
      setExplicitPolicy(false)
      return
    }
    try {
      const res = await api.getSessionGovernance(sessionId)
      if (props.store.state.currentId !== sessionId) return
      setLiveScope(res.governance)
      setExplicitPolicy(res.explicit)
    } catch {
      if (props.store.state.currentId !== sessionId) return
      setLiveScope(null)
    }
  }

  async function refreshEvoApprovals() {
    try {
      const res = await req<{ ok: boolean; pending?: PendingEvolutionApproval[] }>(
        '/evolution/approvals',
      )
      setEvoApprovals(Array.isArray(res?.pending) ? res.pending : [])
    } catch {
      // Non-operator or offline: leave list unchanged or empty
      setEvoApprovals([])
    }
  }

  async function handleAutonomyChange(next: AutonomyMode) {
    const sid = activeSessionId()
    if (!sid) return
    const prevScope = liveScope()
    const prevExplicit = explicitPolicy()
    setAutonomySaving(true)
    if (prevScope) {
      setLiveScope({ ...prevScope, autonomyMode: next })
    }
    try {
      const res = await api.setSessionAutonomy(sid, next)
      setLiveScope(res.governance)
      setExplicitPolicy(res.explicit)
      toast(`Autonomy set to ${next} (enforced by server)`, 'success')
    } catch (e) {
      setLiveScope(prevScope)
      setExplicitPolicy(prevExplicit)
      const msg = e instanceof Error ? e.message : String(e)
      toast(`Failed to update autonomy: ${msg.slice(0, 120)}`, 'error')
    } finally {
      setAutonomySaving(false)
    }
  }

  async function handlePermissionDecision(
    toolCallID: string,
    nonce: string,
    decision: 'allow' | 'deny',
  ) {
    setPermBusyId(toolCallID)
    try {
      await props.store.answerPermission(toolCallID, nonce, decision)
      toast(
        decision === 'allow' ? 'Tool permission allowed' : 'Tool permission denied',
        decision === 'allow' ? 'success' : 'warn',
      )
    } finally {
      setPermBusyId(null)
    }
  }

  /** Deny only: approving requires the evidence review + artifact hash in the approval queue. */
  async function handleEvoDecision(id: string, decision: 'deny') {
    setEvoBusyId(id)
    try {
      await req<{ ok: boolean }>(`/evolution/${decision}/${encodeURIComponent(id)}`, {
        method: 'POST',
      })
      toast('Proposal denied', 'warn')
      await refreshEvoApprovals()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast(`Decision failed: ${msg.slice(0, 120)}`, 'error')
      await refreshEvoApprovals()
    } finally {
      setEvoBusyId(null)
    }
  }

  createEffect(() => {
    const sid = activeSessionId()
    void refreshGovernance(sid)
  })

  createEffect(() => {
    if (props.collapsed) return
    void refreshEvoApprovals()
    const timer = window.setInterval(() => void refreshEvoApprovals(), 30_000)
    const onFocus = () => {
      void refreshEvoApprovals()
      void refreshGovernance(activeSessionId())
    }
    window.addEventListener('focus', onFocus)
    onCleanup(() => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    })
  })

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
        const running =
          runningTools.get(tcId) ?? (name ? runningTools.get(`name:${name}`) : undefined)
        if (running) {
          running.status = p.isError === true || p.error !== undefined ? 'error' : 'done'
          running.output = p.result ?? p.error
        }
      } else if (ev.type === 'reasoning_delta') {
        const p = ev.payload as Record<string, unknown>
        const stepKey = String(p.step ?? '0')
        const id = `live-reasoning-${stepKey}`
        const chunkText = String(p.delta ?? p.text ?? '')
        const existingIdx = entries.findIndex((e) => e.id === id)
        if (existingIdx >= 0) {
          const existing = entries[existingIdx]
          existing.output = `${String(existing.output ?? '')}${chunkText}`
          existing.raw = {
            ...(p as Record<string, unknown>),
            step: stepKey,
            toolCallID: `reasoning-step-${stepKey}`,
          } as unknown as Part
        } else {
          let entry = entryCache.get(id)
          const rawPart = {
            ...(p as Record<string, unknown>),
            step: stepKey,
            toolCallID: `reasoning-step-${stepKey}`,
          } as unknown as Part
          if (!entry) {
            entry = {
              id,
              tool: 'reasoning',
              status: 'done',
              output: chunkText,
              timestamp: ev.timestamp,
              type: 'reasoning',
              raw: rawPart,
            }
            entryCache.set(id, entry)
          } else {
            // Reset from scratch each memo pass so re-evaluating liveStreamEvents never doubles text
            entry.output = chunkText
            entry.timestamp = ev.timestamp
            entry.raw = rawPart
          }
          entries.push(entry)
        }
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
          pairedResult?.isError === true || raw.isError === true ? 'error' : 'done'
        const input = raw.input ?? raw.args
        const output = isReasoning
          ? raw.text
          : isCall
            ? (raw.output ?? pairedResult?.result ?? pairedResult?.output)
            : (raw.output ?? raw.result ?? raw.text)
        const timestamp = new Date(m.createdAt).getTime()
        const typeNormalized: ActivityEntry['type'] = isReasoning
          ? 'reasoning'
          : isCall
            ? 'tool_call'
            : 'tool_result'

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
    // Merge live streaming entries (tool calls & reasoning appearing via SSE before message sync)
    return mergeActivityEntries(entries, liveEntries())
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

  // Group entries by todo step using pure chronological distribution helper
  const todos = () => props.store.state.todos
  const grouped = createMemo(() => {
    const t = todos()
    const entries = filteredEntries()
    if (t.length === 0) return null
    return groupEntriesByTodo(t, entries, groupCache)
  })

  const progress = createMemo(() => {
    const t = todos()
    if (t.length === 0) return null
    const done = t.filter((x) => x.status === 'completed').length
    return { done, total: t.length, pct: Math.round((done / t.length) * 100) }
  })

  const pendingPermissionCount = () => props.store.state.pendingPermissions.length
  const totalPendingApprovals = () => pendingPermissionCount() + evoApprovals().length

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
          <div style={{ display: 'flex', 'align-items': 'center', gap: '6px' }}>
            <span class="activity-panel-title">Activity & Governance</span>
            <Show when={totalPendingApprovals() > 0}>
              <button
                type="button"
                class="pill pill-warn"
                onClick={() => setFilter('approval')}
                title="Jump to pending approvals"
                style={{
                  'font-size': 'var(--fs-2xs)',
                  padding: '1px 6px',
                  cursor: 'pointer',
                  border: 'none',
                }}
              >
                {totalPendingApprovals()} pending
              </button>
            </Show>
          </div>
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

        {/* Server-enforced Autonomy & Live Scope Governance Controls */}
        <div
          style={{
            padding: '8px 12px',
            'border-bottom': '1px solid var(--border)',
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
          }}
        >
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '6px',
              'flex-wrap': 'wrap',
            }}
          >
            <span
              style={{
                'font-size': '11px',
                'font-weight': '600',
                color: 'var(--fg-muted)',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
              }}
            >
              Autonomy
            </span>
            <AutonomyDial
              value={liveScope()?.autonomyMode}
              disabled={!activeSessionId() || liveScope()?.role === 'viewer'}
              saving={autonomySaving()}
              onChange={(next) => void handleAutonomyChange(next)}
            />
          </div>
          <ScopeTransparency
            workspace="work"
            liveScope={liveScope()}
            explicitPolicy={explicitPolicy()}
          />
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
                {f.id === 'approval' && totalPendingApprovals() > 0
                  ? ` (${totalPendingApprovals()})`
                  : ''}
              </button>
            )}
          </For>
        </div>

        {/* Timeline & Live Approvals */}
        <div class="activity-timeline scroll">
          <Show when={filter() === 'approval'}>
            <div
              style={{
                padding: '8px 12px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
                'border-bottom': '1px solid var(--border)',
              }}
            >
              <Show when={props.store.state.pendingPermissions.length > 0}>
                <div
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    'font-weight': '700',
                    'text-transform': 'uppercase',
                    color: 'var(--warn)',
                  }}
                >
                  Pending Tool Permissions ({props.store.state.pendingPermissions.length})
                </div>
                <For each={props.store.state.pendingPermissions}>
                  {(perm) => (
                    <div
                      class="card"
                      style={{
                        padding: '8px 10px',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                      }}
                    >
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '600',
                          color: 'var(--fg)',
                        }}
                      >
                        {perm.tool}
                      </div>
                      <Show when={perm.reason}>
                        <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-muted)' }}>
                          {perm.reason}
                        </div>
                      </Show>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          class="btn btn-primary"
                          disabled={permBusyId() === perm.toolCallID}
                          onClick={() =>
                            void handlePermissionDecision(perm.toolCallID, perm.nonce, 'allow')
                          }
                          style={{ 'font-size': 'var(--fs-2xs)', padding: '3px 8px' }}
                        >
                          Allow
                        </button>
                        <button
                          type="button"
                          class="btn btn-ghost"
                          disabled={permBusyId() === perm.toolCallID}
                          onClick={() =>
                            void handlePermissionDecision(perm.toolCallID, perm.nonce, 'deny')
                          }
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            padding: '3px 8px',
                            color: 'var(--danger)',
                          }}
                        >
                          Deny
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </Show>

              <Show when={evoApprovals().length > 0}>
                <div
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    'font-weight': '700',
                    'text-transform': 'uppercase',
                    color: 'var(--accent)',
                  }}
                >
                  Pending Evolution Approvals ({evoApprovals().length})
                </div>
                <For each={evoApprovals()}>
                  {(ap) => (
                    <div
                      class="card"
                      style={{
                        padding: '8px 10px',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                      }}
                    >
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '600',
                          color: 'var(--fg)',
                        }}
                      >
                        {ap.title ?? ap.id}
                      </div>
                      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-muted)' }}>
                        {ap.affectedEngine ?? 'system'} · risk: {ap.risk ?? 'unknown'}
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          class="btn btn-primary"
                          onClick={() => props.onReviewApprovals?.()}
                          disabled={!props.onReviewApprovals}
                          style={{ 'font-size': 'var(--fs-2xs)', padding: '6px 10px' }}
                        >
                          Review &amp; decide
                        </button>
                        <button
                          type="button"
                          class="btn btn-ghost"
                          disabled={evoBusyId() === ap.id}
                          onClick={() => void handleEvoDecision(ap.id, 'deny')}
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            padding: '3px 8px',
                            color: 'var(--danger)',
                          }}
                        >
                          Deny
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </Show>

              <Show when={totalPendingApprovals() === 0 && filteredEntries().length === 0}>
                <div
                  style={{
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-subtle)',
                    padding: '6px 0',
                  }}
                >
                  No pending permissions or operator approvals right now.
                </div>
              </Show>
            </div>
          </Show>

          <Show
            when={derivedEntries().length > 0}
            fallback={
              <Show when={filter() !== 'approval'}>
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
              </Show>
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
