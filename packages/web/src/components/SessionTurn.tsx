import { For, Index, Show, createSignal, createMemo, createEffect, onMount, onCleanup } from 'solid-js'
import type { Message, Part } from '../api/client'
import { MessagePartView, DiffViewer } from './MessagePart'
import { MarkdownContent, textForSpeech } from './MarkdownContent'
import {
  activeSpeechId,
  activeSynthesizingId,
  canSpeakMira,
  speakMiraText,
  stopMiraSpeech,
} from '../stores/voice'
import { ProvenancePanel } from './ProvenancePanel'
import { uxMode } from '../stores/uxMode'
import { createStableFlag } from '../hooks/stableFlag'
import {
  extractFilePartMeta,
  extractMessageDisplayText,
  extractMessageTextOnly,
  formatAttachmentSize,
  reconcileLiveToolParts,
  type LiveStreamEvent,
} from './promptHelpers'

import { formatThinkingDuration } from '../stores/chatPrefs'

export { reconcileLiveToolParts, type LiveStreamEvent }

type ChangedFileEntry = {
  path: string
  action: 'Write' | 'Edit' | 'Patch'
  added: number
  removed: number
  diff?: string
  before?: string
  after?: string
}

function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}

function extractTurnFileChanges(assistantMsgs: Message[], toolMsgs: Message[]): ChangedFileEntry[] {
  const byPath = new Map<string, ChangedFileEntry>()
  const allMsgs = [...assistantMsgs, ...toolMsgs]
  for (const msg of allMsgs) {
    for (const part of msg.parts ?? []) {
      if (part.type !== 'tool_call' && part.type !== 'tool_result') continue
      const toolName = String(part.tool || '').toLowerCase()
      if (toolName !== 'write' && toolName !== 'edit' && toolName !== 'patch') continue
      const input = (part.input && typeof part.input === 'object' ? part.input : {}) as Record<
        string,
        unknown
      >
      const rawPath =
        typeof input.path === 'string'
          ? input.path
          : typeof input.file === 'string'
            ? input.file
            : ''
      const filePath = rawPath.trim()
      if (!filePath) continue

      const diffRaw =
        typeof input.diff === 'string'
          ? input.diff
          : typeof input.patch === 'string'
            ? input.patch
            : typeof part.output === 'string' &&
                (part.output.includes('@@') || part.output.includes('+++'))
              ? part.output
              : undefined
      const oldStr = typeof input.oldString === 'string' ? input.oldString : undefined
      const newStr = typeof input.newString === 'string' ? input.newString : undefined
      const contentStr = typeof input.content === 'string' ? input.content : undefined

      let added = 0
      let removed = 0
      if (diffRaw) {
        const stats = countDiffLines(diffRaw)
        added = stats.added
        removed = stats.removed
      } else if (oldStr !== undefined || newStr !== undefined) {
        added = newStr ? newStr.split('\n').length : 0
        removed = oldStr ? oldStr.split('\n').length : 0
      } else if (contentStr !== undefined) {
        added = contentStr.split('\n').length
      }

      const action: ChangedFileEntry['action'] =
        toolName === 'write' ? 'Write' : toolName === 'patch' ? 'Patch' : 'Edit'
      const prev = byPath.get(filePath)
      byPath.set(filePath, {
        path: filePath,
        action: prev ? prev.action : action,
        added: (prev?.added ?? 0) + added,
        removed: (prev?.removed ?? 0) + removed,
        diff: diffRaw ?? prev?.diff,
        before: oldStr ?? prev?.before,
        after: newStr ?? contentStr ?? prev?.after,
      })
    }
  }
  return [...byPath.values()]
}

function shortBasename(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 2) return p
  return `…/${parts.slice(-2).join('/')}`
}

export function deriveLiveStage(
  events: LiveStreamEvent[] | undefined,
  parts: Part[],
): { stage: string; detail?: string; steps: number } {
  const list = events ?? []
  let steps = 0
  let lastTool: { name: string; target?: string } | null = null
  let sawTextAfterTool = false
  let sawReasoning = false

  for (const ev of list) {
    if (ev.type === 'step_start' || ev.type === 'tool_call') steps++
    if (ev.type === 'tool_call') {
      const p = ev.payload ?? {}
      const name = String(p.tool ?? p.name ?? '').toLowerCase()
      const input = (p.input && typeof p.input === 'object' ? p.input : p) as Record<
        string,
        unknown
      >
      const target =
        typeof input.path === 'string'
          ? shortBasename(input.path)
          : typeof input.command === 'string'
            ? input.command.slice(0, 44)
            : typeof input.pattern === 'string'
              ? `/${input.pattern.slice(0, 32)}/`
              : typeof input.url === 'string'
                ? input.url.slice(0, 44)
                : undefined
      lastTool = { name, target }
      sawTextAfterTool = false
    } else if (ev.type === 'tool_result') {
      sawTextAfterTool = false
    } else if (ev.type === 'reasoning') {
      sawReasoning = true
    } else if (ev.type === 'text_delta') {
      sawTextAfterTool = true
    }
  }

  if (!lastTool && parts.length > 0) {
    for (const part of parts) {
      if (part.type === 'tool_call' || part.type === 'reasoning') steps++
      if (part.type === 'tool_call' && part.tool) {
        const inp = (part.input && typeof part.input === 'object' ? part.input : {}) as Record<
          string,
          unknown
        >
        const target =
          typeof inp.path === 'string'
            ? shortBasename(inp.path)
            : typeof inp.command === 'string'
              ? inp.command.slice(0, 44)
              : undefined
        lastTool = { name: part.tool.toLowerCase(), target }
      }
    }
  }

  if (sawTextAfterTool && lastTool) {
    return { stage: 'Synthesizing answer', detail: undefined, steps }
  }
  if (lastTool) {
    const t = lastTool.name
    if (t === 'read' || t === 'glob' || t === 'list') {
      return { stage: 'Reading workspace files', detail: lastTool.target, steps }
    }
    if (t === 'grep' || t === 'search') {
      return { stage: 'Searching codebase', detail: lastTool.target, steps }
    }
    if (t === 'edit' || t === 'write' || t === 'patch') {
      return { stage: 'Editing workspace', detail: lastTool.target, steps }
    }
    if (t === 'bash') {
      return { stage: 'Running command', detail: lastTool.target, steps }
    }
    if (t === 'webfetch' || t === 'web' || t === 'fetch' || t === 'websearch') {
      return { stage: 'Checking external source', detail: lastTool.target, steps }
    }
    return { stage: `Running ${lastTool.name}`, detail: lastTool.target, steps }
  }
  if (sawReasoning) {
    return { stage: 'Planning next steps', steps }
  }
  return { stage: 'Understanding request', steps }
}

export { groupIntoTurns, type Turn } from './turns'
import { groupIntoTurns, type Turn } from './turns'

// ── Sub-components ───────────────────────────────────────────────────

function TurnProgress(props: {
  streaming: boolean
  liveEvents?: LiveStreamEvent[]
  parts: Part[]
}) {
  const info = createMemo(() => deriveLiveStage(props.liveEvents, props.parts))
  // Debounced at both edges: never paints for an instant start, and does not blink out/in
  // when the stream hands over between steps.
  const visible = createStableFlag(() => props.streaming, { showDelayMs: 120, hideDelayMs: 150 })
  return (
    <Show when={visible()}>
      <div data-slot="turn-progress" class="mira-live-stage" role="status" aria-live="polite">
        <div class="streaming-indicator" aria-label="Working">
          <span class="streaming-dot" />
          <span class="streaming-dot" />
          <span class="streaming-dot" />
        </div>
        <span style={{ color: 'var(--fg)', 'font-weight': '600' }}>{info().stage}</span>
        <Show when={info().detail}>
          <span
            style={{
              'font-family': 'var(--font-mono)',
              'font-size': 'var(--fs-2xs)',
              color: 'var(--fg-muted)',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
          >
            {info().detail}
          </span>
        </Show>
        <Show when={info().steps > 0}>
          <span
            class="tabular-nums"
            style={{
              'margin-left': 'auto',
              'font-family': 'var(--font-mono)',
              'font-size': 'var(--fs-2xs)',
              color: 'var(--fg-subtle)',
              'flex-shrink': '0',
            }}
          >
            Step {info().steps}
          </span>
        </Show>
      </div>
    </Show>
  )
}

function TurnError(props: { message: string; onDismiss?: () => void; onRetry?: () => void }) {
  return (
    <div
      data-slot="turn-error"
      role="alert"
      style={{
        display: 'flex',
        'flex-direction': 'column',
        gap: '8px',
        padding: '10px 12px',
        background: 'var(--danger-soft)',
        border: '1px solid var(--danger-border)',
        'border-radius': 'var(--r-md)',
        'font-size': 'var(--fs-sm)',
        color: 'var(--danger)',
      }}
    >
      <span style={{ 'font-weight': '600' }}>⚠ {props.message}</span>
      <div style={{ display: 'flex', gap: '6px' }}>
        <Show when={props.onRetry}>
          <button
            type="button"
            class="btn btn-solid"
            onClick={props.onRetry}
            style={{ padding: '4px 10px', 'font-size': 'var(--fs-xs)' }}
          >
            Retry
          </button>
        </Show>
        <Show when={props.onDismiss}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={props.onDismiss}
            style={{
              padding: '4px 10px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
            }}
          >
            Dismiss
          </button>
        </Show>
      </div>
    </div>
  )
}

function CollapsibleTools(props: {
  parts: Part[]
  defaultOpen?: boolean
  streaming?: boolean
  hasAnswerText?: boolean
}) {
  const [open, setOpen] = createSignal(props.defaultOpen ?? false)
  let userToggled = false
  let thinkingStartedAt: number | null = null
  const [elapsedMs, setElapsedMs] = createSignal(0)
  const [finalDurationMs, setFinalDurationMs] = createSignal<number | null>(null)
  let timer: number | undefined

  const stopTimer = () => {
    if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }

  const hasReasoning = createMemo(() => props.parts.some((p) => p.type === 'reasoning'))
  const isActivelyThinking = createMemo(
    () => Boolean(props.streaming && hasReasoning() && !props.hasAnswerText),
  )

  createEffect(() => {
    const active = isActivelyThinking()
    if (active) {
      if (thinkingStartedAt === null) thinkingStartedAt = Date.now()
      setElapsedMs(Date.now() - thinkingStartedAt)
      if (timer === undefined && typeof window !== 'undefined') {
        timer = window.setInterval(() => {
          if (thinkingStartedAt !== null) {
            setElapsedMs(Date.now() - thinkingStartedAt)
          }
        }, 250)
      }
      if (!userToggled) setOpen(true)
    } else {
      stopTimer()
      if (thinkingStartedAt !== null) {
        const dur = Date.now() - thinkingStartedAt
        if (dur >= 100) setFinalDurationMs(dur)
        thinkingStartedAt = null
      }
      // Auto-collapse once final answer text begins or streaming completes (unless user clicked manually).
      if (!userToggled) setOpen(false)
    }
  })

  onCleanup(stopTimer)

  const summary = createMemo(() => {
    const toolNames: string[] = []
    let toolCount = 0
    let reasoningCount = 0
    for (const p of props.parts) {
      if (p.type === 'tool_call') {
        toolCount++
        if (p.tool && !toolNames.includes(p.tool)) toolNames.push(p.tool)
      } else if (p.type === 'reasoning') {
        reasoningCount++
      }
    }
    if (isActivelyThinking()) {
      return `Thinking · ${formatThinkingDuration(elapsedMs())}…`
    }
    const dur = finalDurationMs()
    const durLabel = dur !== null ? ` for ${formatThinkingDuration(dur)}` : ''
    if (toolCount > 0) {
      const preview = toolNames.slice(0, 3).join(', ')
      const more = toolNames.length > 3 ? ` +${toolNames.length - 3}` : ''
      const base = `Used ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}${preview ? ` (${preview}${more})` : ''}`
      return dur !== null && reasoningCount > 0 ? `${base} · thought${durLabel}` : base
    }
    const total = reasoningCount || props.parts.length
    if (dur !== null) {
      return `Thought${durLabel} · ${total} ${total === 1 ? 'step' : 'steps'}`
    }
    return `Thought through ${total} ${total === 1 ? 'step' : 'steps'}`
  })
  return (
    <div
      data-slot="turn-tools"
      class="ai-studio-thinking"
      data-thinking-active={isActivelyThinking() ? 'true' : 'false'}
    >
      <button
        type="button"
        data-slot="turn-tools-trigger"
        class="ai-studio-thinking-trigger"
        onClick={() => {
          userToggled = true
          setOpen(!open())
        }}
        aria-expanded={open() ? 'true' : 'false'}
      >
        <span
          style={{
            'font-size': '10px',
            color: 'var(--accent)',
            transform: open() ? 'rotate(90deg)' : 'none',
            transition: 'transform var(--dur-fast) var(--ease)',
            display: 'inline-block',
          }}
        >
          ▶
        </span>
        <span style={{ 'font-weight': '600', color: 'var(--fg)' }}>{summary()}</span>
        <span
          style={{ color: 'var(--fg-faint)', 'font-size': 'var(--fs-2xs)', 'margin-left': 'auto' }}
        >
          {open() ? 'Hide trace' : 'Inspect trace'}
        </span>
      </button>
      <Show when={open()}>
        <div data-slot="turn-tools-content" class="ai-studio-thinking-content">
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <For each={props.parts}>{(part) => <MessagePartView part={part} />}</For>
          </div>
        </div>
      </Show>
    </div>
  )
}

function TurnChangesSummary(props: { changes: ChangedFileEntry[]; onUndoTurn?: () => void }) {
  const [expanded, setExpanded] = createSignal(false)
  const [selectedPath, setSelectedPath] = createSignal<string | null>(null)
  const totals = createMemo(() => {
    let added = 0
    let removed = 0
    for (const c of props.changes) {
      added += c.added
      removed += c.removed
    }
    return { added, removed }
  })
  const activeEntry = createMemo(() => {
    const p = selectedPath() ?? props.changes[0]?.path
    return props.changes.find((c) => c.path === p) ?? props.changes[0]
  })
  return (
    <div data-slot="turn-changes-summary" class="mira-turn-changes">
      <div class="mira-turn-changes-header">
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            gap: '8px',
            'flex-wrap': 'wrap',
            'min-width': '0',
          }}
        >
          <span style={{ 'font-weight': '600', color: 'var(--fg)', 'font-size': 'var(--fs-xs)' }}>
            <span class="tabular-nums">{props.changes.length}</span>{' '}
            {props.changes.length === 1 ? 'file changed' : 'files changed'}
          </span>
          <span
            class="tabular-nums"
            style={{
              display: 'inline-flex',
              gap: '6px',
              'font-family': 'var(--font-mono)',
              'font-size': 'var(--fs-2xs)',
              'font-weight': '600',
            }}
          >
            <Show when={totals().added > 0}>
              <span style={{ color: 'var(--ok)' }}>+{totals().added}</span>
            </Show>
            <Show when={totals().removed > 0}>
              <span style={{ color: 'var(--danger)' }}>−{totals().removed}</span>
            </Show>
          </span>
          <span
            style={{
              'font-family': 'var(--font-mono)',
              'font-size': 'var(--fs-2xs)',
              color: 'var(--fg-subtle)',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
          >
            {props.changes
              .slice(0, 3)
              .map((c) => shortBasename(c.path))
              .join(' · ')}
            {props.changes.length > 3 ? ` +${props.changes.length - 3}` : ''}
          </span>
        </div>
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-shrink': '0' }}>
          <button
            type="button"
            class="msg-action-btn"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded() ? 'true' : 'false'}
            aria-label={expanded() ? 'Hide file diffs' : 'Review file diffs'}
            style={{ color: expanded() ? 'var(--accent)' : undefined }}
          >
            {expanded() ? 'Hide diff' : 'Review diff'}
          </button>
          <button
            type="button"
            class="msg-action-btn"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent('mira:navigate-workspace', {
                  detail: { workspace: 'changes' },
                }),
              )
            }
            aria-label="Open full Changes audit ledger"
            title="Inspect all workspace changes and manifests"
          >
            Changes ↗
          </button>
          <Show when={props.onUndoTurn}>
            <button
              type="button"
              class="msg-action-btn"
              onClick={() => props.onUndoTurn?.()}
              aria-label="Undo this turn's file changes (keep messages)"
              title="Revert this turn's file changes without deleting messages"
            >
              ↩ Undo files
            </button>
          </Show>
        </div>
      </div>
      <Show when={expanded()}>
        <div
          style={{
            'border-top': '1px solid var(--border)',
            padding: '8px 10px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
            background: 'var(--bg-app)',
          }}
        >
          <Show when={props.changes.length > 1}>
            <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '4px' }}>
              <For each={props.changes}>
                {(ch) => {
                  const isSel = () => (activeEntry()?.path ?? '') === ch.path
                  return (
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => setSelectedPath(ch.path)}
                      aria-label={`Inspect diff for ${ch.path}`}
                      style={{
                        'font-family': 'var(--font-mono)',
                        background: isSel() ? 'var(--accent-soft)' : 'var(--bg-surface)',
                        color: isSel() ? 'var(--accent)' : 'var(--fg-muted)',
                        border: isSel()
                          ? '1px solid var(--accent-border)'
                          : '1px solid var(--border)',
                      }}
                    >
                      {shortBasename(ch.path)}
                    </button>
                  )
                }}
              </For>
            </div>
          </Show>
          <Show when={activeEntry()}>
            {(entry) => (
              <DiffViewer
                path={entry().path}
                diff={entry().diff}
                before={entry().before}
                after={entry().after}
              />
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}

function CopyButton(props: { text: string; onCopy?: (text: string) => void }) {
  const [copied, setCopied] = createSignal(false)
  let timer: number | undefined
  onCleanup(() => {
    if (timer) clearTimeout(timer)
  })
  return (
    <button
      type="button"
      class="msg-action-btn"
      onClick={() => {
        void navigator.clipboard.writeText(props.text)
        props.onCopy?.(props.text)
        setCopied(true)
        if (timer) clearTimeout(timer)
        timer = window.setTimeout(() => setCopied(false), 1400)
      }}
      aria-label={copied() ? 'Copied to clipboard' : 'Copy message'}
      style={{ color: copied() ? 'var(--ok)' : undefined }}
    >
      {copied() ? '✓ Copied' : '⧉ Copy'}
    </button>
  )
}

function AssistantTurnActions(props: {
  message: Message
  msgText: string
  isPinned: boolean
  isStreamingLatest: boolean
  onCopy?: (text: string) => void
  onPin?: (id: string) => void
  onBranch?: (msg: Message) => void
  onCheckpoint?: (msg: Message) => void
  onFanout?: (msg: Message) => void
  onResearchFromTurn?: (msg: Message) => void
}) {
  const [moreOpen, setMoreOpen] = createSignal(false)
  let rootRef: HTMLDivElement | undefined

  onMount(() => {
    const onDocDown = (e: MouseEvent) => {
      if (moreOpen() && rootRef && !rootRef.contains(e.target as Node)) {
        setMoreOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && moreOpen()) setMoreOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    window.addEventListener('keydown', onKey)
    onCleanup(() => {
      document.removeEventListener('mousedown', onDocDown)
      window.removeEventListener('keydown', onKey)
    })
  })

  const hasMoreItems = () =>
    Boolean(
      props.onPin ||
      props.onBranch ||
      props.onCheckpoint ||
      (props.onFanout && uxMode() !== 'beginner') ||
      props.onResearchFromTurn,
    )

  return (
    <div
      ref={rootRef}
      class="msg-actions"
      data-slot="turn-assistant-actions"
      // Reserve the row while the latest message streams (hidden, not unmounted) so it
      // appearing at the end of the turn does not shift the layout.
      style={{ position: 'relative', visibility: props.isStreamingLatest ? 'hidden' : 'visible' }}
    >
      <CopyButton text={props.msgText} onCopy={props.onCopy} />
      <button
        type="button"
        class="msg-action-btn"
        data-slot="turn-trace-chip"
        onClick={() => {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mira:open-trace'))
          }
        }}
        aria-label="Open trace — why this answer?"
        title="Why this answer? Inspect trace, spans, and deterministic replay for this session"
      >
        Why?
      </button>
      <Show when={textForSpeech(props.msgText)}>
        <SpeakButton text={props.msgText} disabled={props.isStreamingLatest} />
      </Show>
      <Show when={hasMoreItems()}>
        <div style={{ position: 'relative', display: 'inline-flex' }}>
          <button
            type="button"
            class="msg-action-btn"
            onClick={() => setMoreOpen((v) => !v)}
            aria-label="More turn actions"
            aria-haspopup="menu"
            aria-expanded={moreOpen() ? 'true' : 'false'}
          >
            •••
          </button>
          <Show when={moreOpen()}>
            <div role="menu" aria-label="More turn actions" class="mira-more-menu">
              <Show when={props.onPin}>
                <button
                  type="button"
                  role="menuitem"
                  class="mira-more-menu-item"
                  onClick={() => {
                    setMoreOpen(false)
                    props.onPin?.(props.message.id)
                  }}
                >
                  {props.isPinned ? 'Unpin message' : 'Pin message'}
                </button>
              </Show>
              <Show when={props.onBranch}>
                <button
                  type="button"
                  role="menuitem"
                  class="mira-more-menu-item"
                  onClick={() => {
                    setMoreOpen(false)
                    props.onBranch?.(props.message)
                  }}
                >
                  Branch from here
                </button>
              </Show>
              <Show when={props.onCheckpoint}>
                <button
                  type="button"
                  role="menuitem"
                  class="mira-more-menu-item"
                  onClick={() => {
                    setMoreOpen(false)
                    props.onCheckpoint?.(props.message)
                  }}
                >
                  Save checkpoint
                </button>
              </Show>
              <Show when={props.onFanout && uxMode() !== 'beginner'}>
                <button
                  type="button"
                  role="menuitem"
                  class="mira-more-menu-item"
                  onClick={() => {
                    setMoreOpen(false)
                    props.onFanout?.(props.message)
                  }}
                >
                  Fan out parallel tracks
                </button>
              </Show>
              <Show when={props.onResearchFromTurn}>
                <button
                  type="button"
                  role="menuitem"
                  class="mira-more-menu-item"
                  onClick={() => {
                    setMoreOpen(false)
                    props.onResearchFromTurn?.(props.message)
                  }}
                >
                  Research this topic
                </button>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  )
}

// ── Fenced content (streaming-aware) ─────────────────────────────────

function CodeFence(props: { lang: string; code: string }) {
  const [copied, setCopied] = createSignal(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {}
  }
  return (
    <div
      data-slot="code-fence"
      style={{
        margin: '8px 0',
        padding: '0',
        overflow: 'hidden',
        border: '1px solid var(--border-strong)',
        'border-radius': 'var(--r-md)',
        background: 'var(--bg-surface)',
      }}
    >
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          padding: '6px 10px',
          background: 'var(--bg-app)',
          'border-bottom': '1px solid var(--border)',
          gap: '8px',
        }}
      >
        <span
          style={{
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            'font-family': 'var(--font-mono)',
            'text-transform': 'uppercase',
            'letter-spacing': '0.04em',
          }}
        >
          {props.lang || 'code'}
        </span>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={() => void copy()}
          title="Copy code"
          aria-label="Copy code"
          style={{
            padding: '2px 8px',
            'font-size': 'var(--fs-xs)',
            border: '1px solid var(--border)',
            'border-radius': 'var(--r-full)',
            'min-height': '28px',
          }}
        >
          {copied() ? '✓ copied' : '⧉ copy'}
        </button>
      </div>
      <pre
        style={{
          margin: '0',
          padding: '10px 12px',
          'white-space': 'pre',
          overflow: 'auto',
          'font-family': 'var(--font-mono)',
          'font-size': 'var(--fs-xs)',
          'line-height': '1.6',
          color: 'var(--fg)',
        }}
      >
        <code>{props.code}</code>
      </pre>
    </div>
  )
}

function FencedContent(props: { text: string; streaming?: boolean }) {
  const segments = createMemo(() => {
    const text = props.text ?? ''
    if (props.streaming) {
      const openCount = (text.match(/```/g) || []).length
      if (openCount % 2 === 1) {
        const lastFence = text.lastIndexOf('```')
        const before = text.slice(0, lastFence)
        const tail = text.slice(lastFence)
        const re = /```(\w*)\n([\s\S]*?)```/g
        const out: Array<{ type: 'text' | 'code'; content: string; lang?: string }> = []
        let last = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(before)) !== null) {
          if (m.index > last) out.push({ type: 'text', content: before.slice(last, m.index) })
          out.push({ type: 'code', content: m[2], lang: m[1] || '' })
          last = re.lastIndex
        }
        if (last < before.length) out.push({ type: 'text', content: before.slice(last) })
        out.push({ type: 'text', content: tail })
        if (out.length === 0) out.push({ type: 'text', content: text })
        return out
      }
    }
    if (!text.includes('```')) return [{ type: 'text' as const, content: text }]
    const re = /```(\w*)\n([\s\S]*?)```/g
    const out: Array<{ type: 'text' | 'code'; content: string; lang?: string }> = []
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out.push({ type: 'text', content: text.slice(last, m.index) })
      out.push({ type: 'code', content: m[2], lang: m[1] || '' })
      last = re.lastIndex
    }
    if (last < text.length) out.push({ type: 'text', content: text.slice(last) })
    if (out.length === 0) out.push({ type: 'text', content: text })
    return out
  })
  return (
    <div
      data-slot="fenced-content"
      style={{ display: 'flex', 'flex-direction': 'column', gap: '0' }}
    >
      <Index each={segments()}>
        {(seg) => (
          <Show
            when={seg().type === 'code'}
            fallback={
              <div
                style={{
                  'font-size': 'var(--fs-md)',
                  color: 'var(--fg)',
                }}
              >
                <MarkdownContent text={seg().content} />
              </div>
            }
          >
            <CodeFence lang={seg().lang ?? ''} code={seg().content} />
          </Show>
        )}
      </Index>
    </div>
  )
}

function SpeakButton(props: { text: string; disabled?: boolean }) {
  const speechId = `turn-${Math.random().toString(36).slice(2, 10)}`
  const speaking = () => activeSpeechId() === speechId
  const synthesizing = () => activeSynthesizingId() === speechId
  const active = () => speaking() || synthesizing()

  const toggle = () => {
    if (active()) {
      stopMiraSpeech(speechId)
      return
    }
    const text = textForSpeech(props.text)
    if (!text || !canSpeakMira()) return
    void speakMiraText(speechId, props.text)
  }

  onCleanup(() => {
    if (active()) stopMiraSpeech(speechId)
  })

  return (
    <button
      type="button"
      class="msg-action-btn"
      onClick={toggle}
      disabled={props.disabled || !canSpeakMira() || !textForSpeech(props.text)}
      aria-label={
        synthesizing()
          ? 'Generating voice audio'
          : speaking()
            ? 'Stop audio playback'
            : 'Listen to response'
      }
      aria-pressed={active()}
      title={
        !canSpeakMira()
          ? 'Audio playback is not available'
          : props.disabled
            ? 'Audio is available after the response finishes'
            : undefined
      }
    >
      {synthesizing() ? '… Audio' : speaking() ? '■ Stop audio' : '🔊 Listen'}
    </button>
  )
}

// ── SessionTurn ──────────────────────────────────────────────────────

export function SessionTurn(props: {
  turn: Turn
  liveStreamEvents?: LiveStreamEvent[]
  onCopy?: (text: string) => void
  onBranch?: (msg: Message) => void
  onCheckpoint?: (msg: Message) => void
  onFanout?: (msg: Message) => void
  onResearchFromTurn?: (msg: Message) => void
  onRewind?: (msg: Message) => void
  onUndoFiles?: (msg: Message) => void
  onPin?: (id: string) => void
  pinnedIds?: Set<string>
}) {
  const turn = () => props.turn
  const userMsg = () => turn().userMessage
  const assistantMsgs = () => turn().assistantMessages
  const toolMsgs = () => turn().toolMessages
  const turnChanges = createMemo(() => extractTurnFileChanges(assistantMsgs(), toolMsgs()))
  const allTurnParts = createMemo(() => {
    const out: Part[] = []
    for (const m of assistantMsgs()) {
      if (m.parts) out.push(...m.parts)
    }
    for (const m of toolMsgs()) {
      if (m.parts) out.push(...m.parts)
    }
    return out
  })

  const timeOf = (m: Message) => new Date(m.createdAt).toLocaleTimeString()
  const contentOf = (m: Message) => extractMessageDisplayText(m)

  return (
    <div
      data-slot="turn"
      data-turn-id={turn().id}
      data-streaming={turn().isStreaming ? 'true' : 'false'}
      style={{
        display: 'flex',
        'flex-direction': 'column',
        gap: 'var(--sp-3)',
      }}
    >
      {/* User message */}
      <Show when={userMsg()}>
        {(um) => {
          const isPinned = () => props.pinnedIds?.has(um().id) ?? false
          const userText = () => extractMessageTextOnly(um())
          const fileParts = () => (um().parts ?? []).filter((p) => p.type === 'file')
          return (
            <div
              data-slot="turn-user"
              class="msg-in"
              style={{ display: 'flex', 'flex-direction': 'column', 'align-items': 'flex-end' }}
            >
              <span
                data-slot="turn-user-meta"
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'margin-bottom': '3px',
                }}
              >
                You · {timeOf(um())}
                {um().queued ? ' · ⏳ queued' : ''}
                <Show when={isPinned()}>
                  <span class="msg-pinned-badge" style={{ 'margin-left': '6px' }}>
                    📌 pinned
                  </span>
                </Show>
              </span>
              <div
                data-slot="turn-user-bubble"
                style={{
                  'max-width': 'min(100%, 56ch)',
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  'border-radius': 'var(--r-lg)',
                  'border-top-right-radius': 'var(--r-sm)',
                  padding: '9px 13px',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '8px',
                }}
              >
                <Show when={fileParts().length > 0}>
                  <div
                    data-slot="turn-user-attachments"
                    style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '8px' }}
                  >
                    <For each={fileParts()}>
                      {(fp) => {
                        const meta = extractFilePartMeta(fp)
                        return (
                          <Show
                            when={meta.kind === 'image' && meta.dataUrl}
                            fallback={
                              <span
                                data-slot="attachment-chip"
                                style={{
                                  display: 'inline-flex',
                                  'align-items': 'center',
                                  gap: '5px',
                                  padding: '3px 8px',
                                  'border-radius': 'var(--r-md)',
                                  background: 'var(--bg-surface)',
                                  border: '1px solid var(--border)',
                                  'font-size': 'var(--fs-xs)',
                                  'font-family': 'var(--font-mono)',
                                  color: 'var(--fg)',
                                }}
                              >
                                <span aria-hidden="true">📎</span>
                                <span>{meta.name}</span>
                                <Show when={typeof meta.size === 'number'}>
                                  <span style={{ color: 'var(--fg-subtle)', 'font-size': '10px' }}>
                                    ({formatAttachmentSize(meta.size!)})
                                  </span>
                                </Show>
                              </span>
                            }
                          >
                            <div
                              data-slot="attachment-image"
                              style={{
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '4px',
                                'max-width': '240px',
                              }}
                            >
                              <img
                                src={meta.dataUrl}
                                alt={meta.name}
                                style={{
                                  'max-width': '240px',
                                  'max-height': '180px',
                                  'border-radius': 'var(--r-md)',
                                  border: '1px solid var(--border)',
                                  'object-fit': 'contain',
                                  background: 'var(--bg-canvas)',
                                }}
                              />
                              <span
                                style={{
                                  'font-size': '10px',
                                  'font-family': 'var(--font-mono)',
                                  color: 'var(--fg-subtle)',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                  'white-space': 'nowrap',
                                }}
                              >
                                {meta.name}
                                {typeof meta.size === 'number'
                                  ? ` · ${formatAttachmentSize(meta.size)}`
                                  : ''}
                              </span>
                            </div>
                          </Show>
                        )
                      }}
                    </For>
                  </div>
                </Show>
                <Show when={userText()}>
                  <FencedContent text={userText()} />
                </Show>
              </div>
              <div class="msg-actions" data-slot="turn-user-actions">
                <CopyButton text={contentOf(um())} onCopy={props.onCopy} />
                <Show when={props.onPin}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    onClick={() => props.onPin?.(um().id)}
                    aria-label={isPinned() ? 'Unpin' : 'Pin'}
                  >
                    {isPinned() ? 'Unpin' : '📌 Pin'}
                  </button>
                </Show>
                <Show when={props.onRewind}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    onClick={() => props.onRewind?.(um())}
                    aria-label="Rewind to this message and edit prompt"
                    title="Rewind workspace & conversation to this turn and restore your prompt to edit"
                  >
                    ↩ Rewind
                  </button>
                </Show>
                <Show when={props.onBranch && uxMode() !== 'beginner'}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    onClick={() => props.onBranch?.(um())}
                    aria-label="Branch"
                  >
                    ⎇ Branch
                  </button>
                </Show>
              </div>
            </div>
          )
        }}
      </Show>

      {/* Assistant messages */}
      <For each={assistantMsgs()}>
        {(m) => {
          const isPinned = () => props.pinnedIds?.has(m.id) ?? false
          const hasText = () => !!(m.content || m.parts?.some((p) => p.text))
          const isLatestStreamingMessage = () =>
            turn().isStreaming && assistantMsgs()[assistantMsgs().length - 1]?.id === m.id
          const msgToolParts = () =>
            m.parts?.filter(
              (p) => p.type === 'tool_call' || p.type === 'tool_result' || p.type === 'reasoning',
            ) ?? []
          const displayToolParts = () =>
            isLatestStreamingMessage()
              ? reconcileLiveToolParts(msgToolParts(), props.liveStreamEvents)
              : msgToolParts()
          const traceMetaLabel = () => {
            let calls = 0
            let reasoningSteps = 0
            for (const p of displayToolParts()) {
              if (p.type === 'tool_call') calls++
              else if (p.type === 'reasoning') reasoningSteps++
            }
            const segments: string[] = []
            if (calls > 0) segments.push(`${calls} tool call${calls === 1 ? '' : 's'}`)
            if (reasoningSteps > 0)
              segments.push(`${reasoningSteps} reasoning step${reasoningSteps === 1 ? '' : 's'}`)
            if (segments.length === 0) return ''
            return `${segments.join(' · ')} → Activity`
          }
          const msgText = () => contentOf(m)
          return (
            <div
              data-slot="turn-assistant"
              class="msg-in"
              style={{ display: 'flex', gap: '10px', 'align-items': 'flex-start' }}
            >
              <div
                data-slot="turn-avatar"
                aria-hidden="true"
                style={{
                  width: '22px',
                  height: '22px',
                  'border-radius': '7px',
                  background: 'var(--grad-brand)',
                  display: 'grid',
                  'place-items': 'center',
                  color: 'var(--on-accent)',
                  'font-size': '11px',
                  flex: 'none',
                  'margin-top': '2px',
                }}
              >
                ✦
              </div>
              <div style={{ flex: '1', 'min-width': '0', 'max-width': '82ch' }}>
                <div
                  data-slot="turn-assistant-meta"
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                    'margin-bottom': '3px',
                    display: 'flex',
                    'align-items': 'center',
                    gap: '8px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span>Mira · {timeOf(m)}</span>
                  <Show when={isPinned()}>
                    <span class="msg-pinned-badge">📌 pinned</span>
                  </Show>
                  <Show when={traceMetaLabel()}>
                    <span style={{ 'font-family': 'var(--font-mono)', color: 'var(--fg-subtle)' }}>
                      {traceMetaLabel()}
                    </span>
                  </Show>
                </div>

                {/* Text content */}
                <Show when={hasText()}>
                  <FencedContent text={msgText()} streaming={turn().isStreaming} />
                </Show>

                {/* Streaming caret */}
                <Show when={turn().isStreaming && hasText()}>
                  <span
                    class="caret"
                    aria-hidden="true"
                    style={{
                      display: 'inline-block',
                      width: '8px',
                      height: '14px',
                      background: 'var(--accent)',
                      'margin-left': '2px',
                      'vertical-align': 'text-bottom',
                    }}
                  />
                </Show>

                {/* Tool & reasoning parts inline (collapsible + live thinking timer) */}
                <Show when={displayToolParts().length > 0}>
                  <CollapsibleTools
                    parts={displayToolParts()}
                    defaultOpen={false}
                    streaming={isLatestStreamingMessage()}
                    hasAnswerText={hasText()}
                  />
                </Show>

                {/* Citations + memory provenance (expandable sources) */}
                <Show when={m.provenance && m.provenance.length > 0}>
                  <ProvenancePanel message={m} />
                </Show>

                {/* Actions */}
                <AssistantTurnActions
                  message={m}
                  msgText={msgText()}
                  isPinned={isPinned()}
                  isStreamingLatest={isLatestStreamingMessage()}
                  onCopy={props.onCopy}
                  onPin={props.onPin}
                  onBranch={props.onBranch}
                  onCheckpoint={props.onCheckpoint}
                  onFanout={props.onFanout}
                  onResearchFromTurn={props.onResearchFromTurn}
                />
              </div>
            </div>
          )
        }}
      </For>

      {/* Tool-role messages (compact) */}
      <Show when={toolMsgs().length > 0 && assistantMsgs().length === 0}>
        <For each={toolMsgs()}>
          {(m) => (
            <div
              data-slot="turn-tool"
              class="msg-in"
              style={{ display: 'flex', gap: '10px', 'align-items': 'flex-start', opacity: '0.7' }}
            >
              <div
                aria-hidden="true"
                style={{
                  width: '22px',
                  height: '22px',
                  'border-radius': '7px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-strong)',
                  display: 'grid',
                  'place-items': 'center',
                  color: 'var(--fg-muted)',
                  'font-size': '11px',
                  flex: 'none',
                  'margin-top': '2px',
                }}
              >
                ⚙
              </div>
              <div style={{ flex: '1', 'min-width': '0' }}>
                <div
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                    'margin-bottom': '3px',
                  }}
                >
                  Tool · {timeOf(m)} → see Activity
                </div>
                <pre
                  style={{
                    margin: '0',
                    'white-space': 'pre-wrap',
                    'word-break': 'break-word',
                    'font-family': 'var(--font-mono)',
                    'font-size': 'var(--fs-xs)',
                    'line-height': '1.55',
                    color: 'var(--fg-muted)',
                  }}
                >
                  {contentOf(m).slice(0, 300)}
                  {contentOf(m).length > 300 ? '…' : ''}
                </pre>
              </div>
            </div>
          )}
        </For>
      </Show>

      {/* System messages */}
      <For each={turn().systemMessages}>
        {(m) => (
          <div
            data-slot="turn-system"
            class="msg-in"
            role="note"
            style={{
              'align-self': 'center',
              'max-width': '60ch',
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg-subtle)',
              'text-align': 'center',
              padding: '2px 0',
            }}
          >
            {contentOf(m)}
          </div>
        )}
      </For>

      {/* Per-turn modified files summary + inline diff + undo */}
      <Show when={!turn().isStreaming && turnChanges().length > 0}>
        <TurnChangesSummary
          changes={turnChanges()}
          onUndoTurn={
            props.onUndoFiles && (userMsg() || assistantMsgs()[0])
              ? () => props.onUndoFiles?.(userMsg() ?? assistantMsgs()[0]!)
              : props.onRewind && userMsg()
                ? () => props.onRewind?.(userMsg()!)
                : undefined
          }
        />
      </Show>

      {/* Progress indicator */}
      <TurnProgress
        streaming={turn().isStreaming}
        liveEvents={props.liveStreamEvents}
        parts={allTurnParts()}
      />

      {/* Error */}
      <Show when={turn().error}>
        <TurnError message={turn().error!} />
      </Show>
    </div>
  )
}

// ── Turn list ────────────────────────────────────────────────────────

export function TurnList(props: {
  messages: Message[]
  streaming: boolean
  liveStreamEvents?: LiveStreamEvent[]
  todos?: Array<{ id: string; content: string; status: string }>
  error?: string | null
  onCopy?: (text: string) => void
  onBranch?: (msg: Message) => void
  onCheckpoint?: (msg: Message) => void
  onFanout?: (msg: Message) => void
  onResearchFromTurn?: (msg: Message) => void
  onRewind?: (msg: Message) => void
  onUndoFiles?: (msg: Message) => void
  onPin?: (id: string) => void
  pinnedIds?: Set<string>
  onClearError?: () => void
}) {
  const turns = createMemo(() => groupIntoTurns(props.messages, props.streaming))

  const planSummary = createMemo(() => {
    const items = (props.todos ?? []).filter((t) => t.status !== 'cancelled')
    if (items.length === 0) return null
    const completed = items.filter((t) => t.status === 'completed').length
    const active =
      items.find((t) => t.status === 'in_progress') ?? items.find((t) => t.status === 'pending')
    const pct = Math.round((completed / items.length) * 100)
    return { total: items.length, completed, active, pct }
  })

  // Attach error to last turn if present
  const turnsWithError = createMemo(() => {
    const t = turns()
    if (!props.error || t.length === 0) return t
    const last = t[t.length - 1]!
    return [...t.slice(0, -1), { ...last, error: props.error }]
  })

  // Key <For> by primitive turn IDs so streamed chunks, message reconciliation,
  // or streaming/error toggles update turns in-place without unmounting/remounting
  // the entire chat DOM tree.
  const turnsById = createMemo(() => {
    const map = new Map<string, Turn>()
    for (const t of turnsWithError()) map.set(t.id, t)
    return map
  })
  const turnIds = createMemo(() => turnsWithError().map((t) => t.id), undefined, {
    equals: (prev, next) => prev.length === next.length && prev.every((id, i) => id === next[i]),
  })
  const lastTurnId = () => {
    const ids = turnIds()
    return ids.length > 0 ? ids[ids.length - 1] : undefined
  }

  const [visibleLimit, setVisibleLimit] = createSignal(50)
  const visibleTurnIds = createMemo(() => {
    const ids = turnIds()
    const limit = visibleLimit()
    if (ids.length <= limit) return ids
    return ids.slice(ids.length - limit)
  })
  const hiddenTurnCount = () => Math.max(0, turnIds().length - visibleTurnIds().length)

  return (
    <div
      data-slot="turn-list"
      style={{ display: 'flex', 'flex-direction': 'column', gap: 'var(--sp-5)' }}
    >
      <Show when={planSummary()}>
        {(plan) => (
          <div class="mira-plan-strip tabular-nums" aria-label="Execution plan progress">
            <div class="mira-plan-strip-head">
              <span
                style={{
                  'font-weight': '600',
                  color: 'var(--fg)',
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  'white-space': 'nowrap',
                }}
              >
                {plan().active ? `Plan · ${plan().active!.content}` : 'Plan completed'}
              </span>
              <span class="mira-meta-inline" style={{ 'flex-shrink': '0' }}>
                {plan().completed}/{plan().total} ({plan().pct}%)
              </span>
            </div>
            <div class="mira-plan-progress-track" aria-hidden="true">
              <div class="mira-plan-progress-fill" style={{ width: `${plan().pct}%` }} />
            </div>
          </div>
        )}
      </Show>
      <Show when={hiddenTurnCount() > 0}>
        <div style={{ display: 'flex', 'justify-content': 'center' }}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setVisibleLimit((n) => n + 50)}
            aria-label={`Show ${hiddenTurnCount()} earlier turns`}
            style={{
              padding: '5px 12px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              color: 'var(--fg-muted)',
            }}
          >
            Show {Math.min(50, hiddenTurnCount())} earlier turns ({hiddenTurnCount()} hidden)
          </button>
        </div>
      </Show>
      <For each={visibleTurnIds()}>
        {(turnId) => (
          <Show when={turnsById().get(turnId)}>
            {(t) => (
              <SessionTurn
                turn={t()}
                liveStreamEvents={turnId === lastTurnId() ? props.liveStreamEvents : undefined}
                onCopy={props.onCopy}
                onBranch={props.onBranch}
                onCheckpoint={props.onCheckpoint}
                onFanout={props.onFanout}
                onResearchFromTurn={props.onResearchFromTurn}
                onRewind={props.onRewind}
                onUndoFiles={props.onUndoFiles}
                onPin={props.onPin}
                pinnedIds={props.pinnedIds}
              />
            )}
          </Show>
        )}
      </For>
      {/* Typing indicator when streaming but no assistant message yet */}
      <Show
        when={
          props.streaming &&
          turns().length > 0 &&
          turns()[turns().length - 1]!.assistantMessages.length === 0
        }
      >
        <div
          data-slot="turn-typing"
          class="msg-in"
          style={{ display: 'flex', gap: '4px', padding: '4px 0 0 32px' }}
          aria-label="Mira is responding"
        >
          <div class="streaming-indicator">
            <span class="streaming-dot" />
            <span class="streaming-dot" />
            <span class="streaming-dot" />
          </div>
        </div>
      </Show>
    </div>
  )
}
