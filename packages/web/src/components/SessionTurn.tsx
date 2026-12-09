import { For, Show, createSignal, createMemo, onCleanup } from 'solid-js'
import type { Message, Part } from '../api/client'
import { MessagePartView } from './MessagePart'
import {
  MarkdownContent,
  speakText,
  speechSynthesisAvailable,
  stopSpeaking,
  textForSpeech,
} from './MarkdownContent'
import { ProvenancePanel } from './ProvenancePanel'
import {
  extractFilePartMeta,
  extractMessageDisplayText,
  extractMessageTextOnly,
  formatAttachmentSize,
} from './promptHelpers'

// ── Types ────────────────────────────────────────────────────────────

export type Turn = {
  id: string
  userMessage: Message | null
  assistantMessages: Message[]
  toolMessages: Message[]
  systemMessages: Message[]
  isStreaming: boolean
  error?: string | null
}

// Group flat messages into turns: each user message starts a new turn,
// subsequent assistant/tool/system messages belong to that turn until next user.
export function groupIntoTurns(messages: Message[], streaming: boolean): Turn[] {
  const turns: Turn[] = []
  let current: Turn | null = null
  let turnIdx = 0

  const flush = () => {
    if (current) turns.push(current)
    current = null
  }

  for (const m of messages) {
    if (m.role === 'user') {
      flush()
      current = {
        id: `turn-${turnIdx++}-${m.id}`,
        userMessage: m,
        assistantMessages: [],
        toolMessages: [],
        systemMessages: [],
        isStreaming: false,
      }
    } else if (m.role === 'assistant') {
      if (!current) {
        current = {
          id: `turn-${turnIdx++}-orphan`,
          userMessage: null,
          assistantMessages: [],
          toolMessages: [],
          systemMessages: [],
          isStreaming: false,
        }
      }
      current.assistantMessages.push(m)
    } else if (m.role === 'tool') {
      if (!current) {
        current = {
          id: `turn-${turnIdx++}-orphan`,
          userMessage: null,
          assistantMessages: [],
          toolMessages: [],
          systemMessages: [],
          isStreaming: false,
        }
      }
      current.toolMessages.push(m)
    } else if (m.role === 'system') {
      if (!current) {
        current = {
          id: `turn-${turnIdx++}-orphan`,
          userMessage: null,
          assistantMessages: [],
          toolMessages: [],
          systemMessages: [],
          isStreaming: false,
        }
      }
      current.systemMessages.push(m)
    }
  }
  if (current) {
    // Mark last turn as streaming if global streaming is true
    if (streaming) current.isStreaming = true
    turns.push(current)
  }
  return turns
}

// ── Sub-components ───────────────────────────────────────────────────

function TurnProgress(props: { streaming: boolean }) {
  return (
    <Show when={props.streaming}>
      <div
        data-slot="turn-progress"
        style={{
          display: 'flex',
          'align-items': 'center',
          gap: '8px',
          padding: '6px 0',
          'font-size': 'var(--fs-xs)',
          color: 'var(--fg-subtle)',
        }}
      >
        <div class="streaming-indicator" aria-label="Generating">
          <span class="streaming-dot" />
          <span class="streaming-dot" />
          <span class="streaming-dot" />
        </div>
        <span>Generating…</span>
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

function CollapsibleTools(props: { parts: Part[]; defaultOpen?: boolean }) {
  const [open, setOpen] = createSignal(props.defaultOpen ?? false)
  const count = () => props.parts.length
  return (
    <div data-slot="turn-tools" style={{ margin: '6px 0' }}>
      <button
        type="button"
        data-slot="turn-tools-trigger"
        onClick={() => setOpen(!open())}
        aria-expanded={open() ? 'true' : 'false'}
        style={{
          display: 'inline-flex',
          'align-items': 'center',
          gap: '6px',
          padding: '4px 8px',
          'font-size': 'var(--fs-xs)',
          border: '1px solid var(--border)',
          'border-radius': 'var(--r-md)',
          background: open() ? 'var(--bg-surface)' : 'transparent',
          color: 'var(--fg-subtle)',
          cursor: 'pointer',
          'font-family': 'inherit',
        }}
      >
        <span
          style={{
            'font-size': '10px',
            transform: open() ? 'rotate(90deg)' : 'none',
            transition: 'transform var(--dur-fast) var(--ease)',
            display: 'inline-block',
          }}
        >
          ▶
        </span>
        {open() ? 'Hide' : 'Show'} details
        <span
          style={{
            'font-size': 'var(--fs-2xs)',
            padding: '1px 6px',
            'border-radius': 'var(--r-full)',
            background: 'var(--accent-soft)',
            color: 'var(--accent)',
            border: '1px solid var(--accent-border)',
            'font-family': 'var(--font-mono)',
          }}
        >
          {count()} tool{count() === 1 ? '' : 's'}
        </span>
      </button>
      <Show when={open()}>
        <div
          data-slot="turn-tools-content"
          style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'margin-top': '8px' }}
        >
          <For each={props.parts}>{(part) => <MessagePartView part={part} />}</For>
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
      <For each={segments()}>
        {(seg) =>
          seg.type === 'code' ? (
            <CodeFence lang={seg.lang ?? ''} code={seg.content} />
          ) : (
            <div
              style={{
                'font-size': 'var(--fs-md)',
                color: 'var(--fg)',
              }}
            >
              <MarkdownContent text={seg.content} />
            </div>
          )
        }
      </For>
    </div>
  )
}

function SpeakButton(props: { text: string; disabled?: boolean }) {
  const [speaking, setSpeaking] = createSignal(false)
  let utterance: SpeechSynthesisUtterance | null = null

  const toggle = () => {
    if (speaking()) {
      stopSpeaking(setSpeaking, utterance)
      utterance = null
      return
    }
    const text = textForSpeech(props.text)
    if (!text || !speechSynthesisAvailable()) return
    utterance = speakText(text, setSpeaking)
  }

  onCleanup(() => {
    if (utterance) stopSpeaking(setSpeaking, utterance)
  })

  return (
    <button
      type="button"
      class="msg-action-btn"
      onClick={toggle}
      disabled={props.disabled || !speechSynthesisAvailable() || !textForSpeech(props.text)}
      aria-label={speaking() ? 'Stop audio playback' : 'Listen to response'}
      aria-pressed={speaking()}
      title={
        !speechSynthesisAvailable()
          ? 'Audio playback is not supported in this browser'
          : props.disabled
            ? 'Audio is available after the response finishes'
            : undefined
      }
    >
      {speaking() ? '■ Stop audio' : '🔊 Listen'}
    </button>
  )
}

// ── SessionTurn ──────────────────────────────────────────────────────

export function SessionTurn(props: {
  turn: Turn
  onCopy?: (text: string) => void
  onBranch?: (msg: Message) => void
  onCheckpoint?: (msg: Message) => void
  onFanout?: (msg: Message) => void
  onResearchFromTurn?: (msg: Message) => void
  onRewind?: (msg: Message) => void
  onPin?: (id: string) => void
  pinnedIds?: Set<string>
}) {
  const turn = () => props.turn
  const userMsg = () => turn().userMessage
  const assistantMsgs = () => turn().assistantMessages
  const toolMsgs = () => turn().toolMessages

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
        animation: 'fade-up var(--dur-med) var(--ease) both',
      }}
    >
      {/* User message */}
      <Show when={userMsg()}>
        {(um) => {
          const m = um()
          const isPinned = () => props.pinnedIds?.has(m.id) ?? false
          const userText = () => extractMessageTextOnly(m)
          const fileParts = () => (m.parts ?? []).filter((p) => p.type === 'file')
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
                You · {timeOf(m)}
                {m.queued ? ' · ⏳ queued' : ''}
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
                <Show when={props.onPin}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    onClick={() => props.onPin?.(m.id)}
                    aria-label={isPinned() ? 'Unpin' : 'Pin'}
                  >
                    {isPinned() ? 'Unpin' : '📌 Pin'}
                  </button>
                </Show>
                <Show when={props.onBranch}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    onClick={() => props.onBranch?.(m)}
                    aria-label="Branch"
                  >
                    ⎇ Branch
                  </button>
                </Show>
                <button
                  type="button"
                  class="msg-action-btn"
                  onClick={() => {
                    void navigator.clipboard.writeText(contentOf(m))
                    props.onCopy?.(contentOf(m))
                  }}
                  aria-label="Copy"
                >
                  ⧉ Copy
                </button>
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
                  <Show when={msgToolParts().length > 0}>
                    <span style={{ 'font-family': 'var(--font-mono)', color: 'var(--fg-subtle)' }}>
                      {msgToolParts().length} tool call{msgToolParts().length === 1 ? '' : 's'} →
                      Activity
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

                {/* Tool parts inline (collapsible) */}
                <Show when={msgToolParts().length > 0}>
                  <CollapsibleTools parts={msgToolParts()} defaultOpen={false} />
                </Show>

                {/* Citations + memory provenance (expandable sources) */}
                <Show when={m.provenance && m.provenance.length > 0}>
                  <ProvenancePanel message={m} />
                </Show>

                {/* Actions */}
                <div class="msg-actions" data-slot="turn-assistant-actions">
                  <Show when={props.onPin}>
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => props.onPin?.(m.id)}
                      aria-label={isPinned() ? 'Unpin' : 'Pin'}
                    >
                      {isPinned() ? 'Unpin' : '📌 Pin'}
                    </button>
                  </Show>
                  <Show when={props.onBranch}>
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => props.onBranch?.(m)}
                      aria-label="Branch"
                    >
                      ⎇ Branch
                    </button>
                  </Show>
                  <Show when={props.onCheckpoint}>
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => props.onCheckpoint?.(m)}
                      aria-label="Save checkpoint"
                    >
                      ⚑ Checkpoint
                    </button>
                  </Show>
                  <Show when={props.onFanout}>
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => props.onFanout?.(m)}
                      aria-label="Fan out parallel branches"
                    >
                      ⑂ Fan Out
                    </button>
                  </Show>
                  <Show when={props.onResearchFromTurn}>
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => props.onResearchFromTurn?.(m)}
                      aria-label="Research online from turn"
                    >
                      🌐 Research
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="msg-action-btn"
                    onClick={() => {
                      void navigator.clipboard.writeText(msgText())
                      props.onCopy?.(msgText())
                    }}
                    aria-label="Copy"
                  >
                    ⧉ Copy
                  </button>
                  <Show when={textForSpeech(msgText())}>
                    <SpeakButton text={msgText()} disabled={isLatestStreamingMessage()} />
                  </Show>
                  <Show when={props.onRewind}>
                    <button
                      type="button"
                      class="msg-action-btn"
                      onClick={() => props.onRewind?.(m)}
                      aria-label="Rewind"
                    >
                      ↩ Rewind
                    </button>
                  </Show>
                </div>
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

      {/* Progress indicator */}
      <TurnProgress streaming={turn().isStreaming} />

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
  error?: string | null
  onCopy?: (text: string) => void
  onBranch?: (msg: Message) => void
  onCheckpoint?: (msg: Message) => void
  onFanout?: (msg: Message) => void
  onResearchFromTurn?: (msg: Message) => void
  onRewind?: (msg: Message) => void
  onPin?: (id: string) => void
  pinnedIds?: Set<string>
  onClearError?: () => void
}) {
  const turns = createMemo(() => groupIntoTurns(props.messages, props.streaming))

  // Attach error to last turn if present
  const turnsWithError = createMemo(() => {
    const t = turns()
    if (!props.error || t.length === 0) return t
    const last = t[t.length - 1]!
    return [...t.slice(0, -1), { ...last, error: props.error }]
  })

  return (
    <div
      data-slot="turn-list"
      style={{ display: 'flex', 'flex-direction': 'column', gap: 'var(--sp-5)' }}
    >
      <For each={turnsWithError()}>
        {(turn) => (
          <SessionTurn
            turn={turn}
            onCopy={props.onCopy}
            onBranch={props.onBranch}
            onCheckpoint={props.onCheckpoint}
            onFanout={props.onFanout}
            onResearchFromTurn={props.onResearchFromTurn}
            onRewind={props.onRewind}
            onPin={props.onPin}
            pinnedIds={props.pinnedIds}
          />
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
