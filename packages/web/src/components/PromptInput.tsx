import { For, Show, createSignal, createEffect, createMemo, onCleanup, onMount } from 'solid-js'
import type { SettingsStore } from '../stores/settings'
import type { CommandEntry } from '../api/client'
import { providerModelId, api } from '../api/client'
import { toast } from './Toast'
import {
  MAX_ATTACHMENTS,
  MAX_IMAGE_FILE_BYTES,
  MAX_TEXT_FILE_BYTES,
  MAX_TOTAL_ATTACHMENT_CHARS,
  MAX_AUDIO_BYTES,
  inferAudioMime,
  isAudioFile,
  isImageMimeOrExtension,
  isTextMimeOrExtension,
  formatAttachmentSize,
  attachmentEncodedSize,
  readFileAsDataUrl,
  readFileAsText,
  computeSpeechTranscriptUpdate,
  isProviderConfigured,
  findMissingKeyProvider,
  detectAtMention,
  filterAtFiles,
  normalizeCwdCacheKey,
} from './promptHelpers'

// ── File pill ────────────────────────────────────────────────────────

export type FilePill = {
  path: string
  id?: string
  source?: 'mention' | 'attachment'
  name?: string
  mimeType?: string
  size?: number
  kind?: 'image' | 'text' | 'file'
  textContent?: string
  dataUrl?: string
}

function FilePillChip(props: { pill: FilePill; onRemove: () => void }) {
  const isAttachment = () => props.pill.source === 'attachment'
  const label = () =>
    isAttachment() ? (props.pill.name ?? props.pill.path) : `@${props.pill.path}`
  const sizeBadge = () =>
    isAttachment() && typeof props.pill.size === 'number'
      ? formatAttachmentSize(props.pill.size)
      : ''

  return (
    <span
      data-slot="file-pill"
      data-pill-source={props.pill.source ?? 'mention'}
      style={{
        display: 'inline-flex',
        'align-items': 'center',
        gap: '5px',
        padding: props.pill.kind === 'image' && props.pill.dataUrl ? '2px 8px 2px 4px' : '2px 8px',
        'border-radius': 'var(--r-sm)',
        background: 'var(--accent-soft)',
        border: '1px solid var(--accent-border)',
        color: 'var(--accent)',
        'font-size': 'var(--fs-xs)',
        'font-family': 'var(--font-mono)',
        'font-weight': '500',
        'max-width': '240px',
      }}
    >
      <Show when={props.pill.kind === 'image' && props.pill.dataUrl}>
        <img
          src={props.pill.dataUrl}
          alt={label()}
          style={{
            width: '18px',
            height: '18px',
            'border-radius': 'var(--r-sm)',
            'object-fit': 'cover',
            flex: 'none',
          }}
        />
      </Show>
      <Show when={isAttachment() && !(props.pill.kind === 'image' && props.pill.dataUrl)}>
        <span aria-hidden="true" style={{ 'font-size': '11px' }}>
          📎
        </span>
      </Show>
      <span
        title={label()}
        style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}
      >
        {label()}
      </span>
      <Show when={sizeBadge()}>
        <span style={{ 'font-size': '10px', opacity: '0.75', flex: 'none' }}>{sizeBadge()}</span>
      </Show>
      <button
        type="button"
        onClick={props.onRemove}
        aria-label={`Remove ${label()}`}
        style={{
          background: 'transparent',
          border: 'none',
          cursor: 'pointer',
          color: 'inherit',
          'font-size': '11px',
          padding: '0 2px',
          'line-height': '1',
        }}
      >
        ✕
      </button>
    </span>
  )
}

// ── @ mention autocomplete ───────────────────────────────────────────

const filterFiles = filterAtFiles

function AtMentionAutocomplete(props: {
  query: string
  files: string[]
  selected: number
  onSelect: (path: string) => void
  onClose: () => void
}) {
  const filtered = createMemo(() => filterFiles(props.query, props.files))
  let listRef: HTMLDivElement | undefined
  createEffect(() => {
    const idx = props.selected
    const el = listRef?.querySelector(`[data-at-idx="${idx}"]`) as HTMLElement | null
    el?.scrollIntoView?.({ block: 'nearest' })
  })
  return (
    <Show when={filtered().length > 0}>
      <div
        data-slot="at-autocomplete"
        role="listbox"
        aria-label="File suggestions"
        style={{
          position: 'absolute',
          bottom: 'calc(100% + 8px)',
          left: '0',
          right: '0',
          background: 'var(--bg-canvas)',
          border: '1px solid var(--border-strong)',
          'border-radius': 'var(--r-md)',
          'box-shadow': 'var(--shadow-pop)',
          overflow: 'hidden',
          'z-index': 'var(--z-popover)',
          'max-height': '200px',
          display: 'flex',
          'flex-direction': 'column',
        }}
      >
        <div
          style={{
            padding: '6px 10px',
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            'font-weight': '600',
            'letter-spacing': '0.04em',
            'text-transform': 'uppercase',
            'border-bottom': '1px solid var(--border)',
          }}
        >
          Files · @{props.query || '…'}
        </div>
        <div
          ref={listRef}
          style={{
            overflow: 'auto',
            padding: '4px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '2px',
          }}
        >
          <For each={filtered()}>
            {(file, i) => (
              <button
                type="button"
                role="option"
                data-at-idx={i()}
                aria-selected={props.selected === i() ? 'true' : 'false'}
                onClick={() => props.onSelect(file)}
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '8px',
                  padding: '6px 9px',
                  'border-radius': 'var(--r-sm)',
                  border: '1px solid transparent',
                  background: props.selected === i() ? 'var(--accent-soft)' : 'transparent',
                  'border-color': props.selected === i() ? 'var(--accent-border)' : 'transparent',
                  color: 'var(--fg)',
                  'font-size': 'var(--fs-sm)',
                  'font-family': 'var(--font-mono)',
                  cursor: 'pointer',
                  width: '100%',
                  'text-align': 'left',
                }}
              >
                <span style={{ 'font-size': '11px', color: 'var(--fg-faint)' }}>📄</span>
                <span
                  style={{
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'white-space': 'nowrap',
                  }}
                >
                  {file}
                </span>
              </button>
            )}
          </For>
        </div>
        <div
          style={{
            padding: '6px 10px',
            'border-top': '1px solid var(--border)',
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            display: 'flex',
            gap: '6px',
          }}
        >
          <span>
            <span class="kbd">↑↓</span> nav
          </span>
          <span>·</span>
          <span>
            <span class="kbd">Tab</span> select
          </span>
          <span>·</span>
          <span>
            <span class="kbd">Esc</span> close
          </span>
        </div>
      </div>
    </Show>
  )
}

// ── Model selector ───────────────────────────────────────────────────

function ModelSelector(props: {
  settings?: SettingsStore
  value?: string
  onSelect?: (model: string) => void
}) {
  const [open, setOpen] = createSignal(false)
  const [search, setSearch] = createSignal('')
  let containerRef: HTMLDivElement | undefined

  const providers = () => props.settings?.state.providers ?? []
  const configModel = () => props.settings?.state.config?.model ?? ''

  // Flatten models grouped by provider, sorting configured/keyed providers first
  const grouped = createMemo(() => {
    const q = search().toLowerCase().trim()
    const keyed: Array<{
      provider: string
      providerId: string
      hasKey: boolean
      models: string[]
    }> = []
    const unkeyed: Array<{
      provider: string
      providerId: string
      hasKey: boolean
      models: string[]
    }> = []
    for (const p of providers()) {
      const models = (p.models ?? [])
        .map(providerModelId)
        .filter((m) => !q || m.toLowerCase().includes(q))
      if (models.length > 0) {
        const hasKey = isProviderConfigured(p)
        const entry = { provider: p.name || p.id, providerId: p.id, hasKey, models }
        if (hasKey) keyed.push(entry)
        else unkeyed.push(entry)
      }
    }
    const groups = [...keyed, ...unkeyed]
    // Also include config model if not in any provider
    if (configModel() && !groups.some((g) => g.models.includes(configModel()))) {
      const match = !q || configModel().toLowerCase().includes(q)
      if (match) {
        groups.unshift({
          provider: 'configured',
          providerId: 'configured',
          hasKey: !findMissingKeyProvider(configModel(), providers()),
          models: [configModel()],
        })
      }
    }
    return groups
  })

  const currentLabel = () => props.value || configModel() || 'auto'
  const currentMissingKey = () => findMissingKeyProvider(currentLabel(), providers())

  createEffect(() => {
    if (!open()) return
    const onDown = (e: MouseEvent) => {
      if (!containerRef?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    })
  })

  return (
    <div ref={containerRef} data-slot="model-selector" style={{ position: 'relative' }}>
      <button
        type="button"
        data-slot="model-selector-trigger"
        onClick={() => setOpen(!open())}
        aria-expanded={open() ? 'true' : 'false'}
        aria-haspopup="listbox"
        title={
          currentMissingKey()
            ? `No API key configured for provider "${currentMissingKey()!.name || currentMissingKey()!.id}"`
            : 'Select model'
        }
        style={{
          display: 'inline-flex',
          'align-items': 'center',
          gap: '6px',
          padding: '4px 8px',
          'font-size': 'var(--fs-xs)',
          border: currentMissingKey() ? '1px solid var(--warn-border)' : '1px solid var(--border)',
          'border-radius': 'var(--r-md)',
          background: open()
            ? 'var(--bg-active)'
            : currentMissingKey()
              ? 'var(--warn-soft)'
              : 'var(--bg-surface)',
          color: currentMissingKey() ? 'var(--warn)' : 'var(--fg-muted)',
          cursor: 'pointer',
          'font-family': 'var(--font-mono)',
          'max-width': '220px',
        }}
      >
        <span
          style={{
            'font-size': '10px',
            color: currentMissingKey() ? 'var(--warn)' : 'var(--accent)',
          }}
        >
          {currentMissingKey() ? '⚠' : '◈'}
        </span>
        <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
          {currentLabel()}
        </span>
        <Show when={currentMissingKey()}>
          <span
            style={{
              'font-size': '9px',
              padding: '0 4px',
              'border-radius': 'var(--r-sm)',
              border: '1px solid var(--warn-border)',
              color: 'var(--warn)',
              flex: 'none',
            }}
          >
            no key
          </span>
        </Show>
        <span
          style={{
            'font-size': '9px',
            color: 'var(--fg-faint)',
            transform: open() ? 'rotate(180deg)' : 'none',
            transition: 'transform var(--dur-fast) var(--ease)',
          }}
        >
          ▾
        </span>
      </button>
      <Show when={open()}>
        <div
          data-slot="model-selector-dropdown"
          role="listbox"
          aria-label="Select model"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 6px)',
            left: '0',
            'min-width': '280px',
            'max-width': '360px',
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-strong)',
            'border-radius': 'var(--r-md)',
            'box-shadow': 'var(--shadow-pop)',
            overflow: 'hidden',
            'z-index': 'var(--z-popover)',
            display: 'flex',
            'flex-direction': 'column',
            'max-height': '320px',
          }}
        >
          <div style={{ padding: '8px', 'border-bottom': '1px solid var(--border)' }}>
            <input
              type="search"
              placeholder="Search models…"
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
              aria-label="Search models"
              style={{
                width: '100%',
                padding: '6px 8px',
                'font-size': 'var(--fs-sm)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                background: 'var(--bg-app)',
                color: 'var(--fg)',
                outline: 'none',
              }}
            />
          </div>
          <div
            style={{
              overflow: 'auto',
              padding: '4px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '4px',
            }}
          >
            <Show
              when={grouped().length > 0}
              fallback={
                <div
                  style={{
                    padding: '12px',
                    'text-align': 'center',
                    'font-size': 'var(--fs-sm)',
                    color: 'var(--fg-faint)',
                  }}
                >
                  No models found
                </div>
              }
            >
              <For each={grouped()}>
                {(group) => (
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        gap: '6px',
                        padding: '4px 8px',
                        'font-size': 'var(--fs-2xs)',
                        'font-weight': '700',
                        color: 'var(--fg-faint)',
                        'letter-spacing': '0.04em',
                        'text-transform': 'uppercase',
                      }}
                    >
                      <span>{group.provider}</span>
                      <Show when={!group.hasKey}>
                        <span
                          style={{
                            'font-size': '9px',
                            'font-weight': '600',
                            'text-transform': 'none',
                            padding: '0 5px',
                            'border-radius': 'var(--r-sm)',
                            background: 'var(--warn-soft)',
                            border: '1px solid var(--warn-border)',
                            color: 'var(--warn)',
                          }}
                        >
                          no key
                        </span>
                      </Show>
                    </div>
                    <For each={group.models}>
                      {(model) => (
                        <button
                          type="button"
                          role="option"
                          aria-selected={currentLabel() === model ? 'true' : 'false'}
                          onClick={() => {
                            props.onSelect?.(model)
                            setOpen(false)
                          }}
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            width: '100%',
                            padding: '6px 8px',
                            'border-radius': 'var(--r-sm)',
                            border: '1px solid transparent',
                            background:
                              currentLabel() === model ? 'var(--accent-soft)' : 'transparent',
                            'border-color':
                              currentLabel() === model ? 'var(--accent-border)' : 'transparent',
                            color:
                              currentLabel() === model
                                ? 'var(--accent)'
                                : group.hasKey
                                  ? 'var(--fg)'
                                  : 'var(--fg-faint)',
                            'font-size': 'var(--fs-sm)',
                            'font-family': 'var(--font-mono)',
                            cursor: 'pointer',
                            'text-align': 'left',
                            opacity: group.hasKey ? '1' : '0.78',
                          }}
                        >
                          <span
                            style={{
                              flex: '1',
                              overflow: 'hidden',
                              'text-overflow': 'ellipsis',
                              'white-space': 'nowrap',
                            }}
                          >
                            {model}
                          </span>
                          <Show when={currentLabel() === model}>
                            <span style={{ 'font-size': '10px', color: 'var(--accent)' }}>✓</span>
                          </Show>
                          <Show when={!group.hasKey}>
                            <span
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                padding: '1px 5px',
                                'border-radius': 'var(--r-sm)',
                                background: 'var(--warn-soft)',
                                border: '1px solid var(--warn-border)',
                                color: 'var(--warn)',
                                flex: 'none',
                              }}
                            >
                              no key
                            </span>
                          </Show>
                          <span
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              padding: '1px 5px',
                              'border-radius': 'var(--r-sm)',
                              background: 'var(--bg-surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--fg-faint)',
                              flex: 'none',
                            }}
                          >
                            {model.includes('sonnet') || model.includes('opus')
                              ? 'reasoning'
                              : model.includes('haiku')
                                ? 'fast'
                                : 'general'}
                          </span>
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  )
}

// ── Agent selector ────────────────────────────────────────────────────

function AgentSelector(props: { value?: string; onSelect?: (agent: string) => void }) {
  const [open, setOpen] = createSignal(false)
  let containerRef: HTMLDivElement | undefined

  const lanes = [
    { id: 'general', label: 'general', icon: '◈', desc: 'General Partner' },
    { id: 'code', label: 'code', icon: '⌨', desc: 'Coding & Implementation' },
    { id: 'ask', label: 'ask', icon: '?', desc: 'Q&A & Explanations' },
    { id: 'plan', label: 'plan', icon: '▤', desc: 'Architecture & Planning' },
    { id: 'explorer', label: 'explorer', icon: '⌕', desc: 'Search & Discovery' },
    { id: 'fixer', label: 'fixer', icon: '⚒', desc: 'Bug & Error Fixing' },
    { id: 'review', label: 'review', icon: '◎', desc: 'Code Review' },
    { id: 'debug', label: 'debug', icon: '◷', desc: 'Deep Diagnostics' },
    { id: 'architect', label: 'architect', icon: '⬢', desc: 'System Design' },
    { id: 'security', label: 'security', icon: '⬣', desc: 'Security & Audit' },
  ]

  const currentLane = () => lanes.find((l) => l.id === (props.value || 'general')) ?? lanes[0]

  createEffect(() => {
    if (!open()) return
    const onDown = (e: MouseEvent) => {
      if (!containerRef?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    })
  })

  return (
    <div ref={containerRef} data-slot="agent-selector" style={{ position: 'relative' }}>
      <button
        type="button"
        data-slot="agent-selector-trigger"
        onClick={() => setOpen(!open())}
        aria-expanded={open() ? 'true' : 'false'}
        aria-haspopup="listbox"
        title="Select agent lane"
        style={{
          display: 'inline-flex',
          'align-items': 'center',
          gap: '6px',
          padding: '4px 8px',
          'font-size': 'var(--fs-xs)',
          border: '1px solid var(--border)',
          'border-radius': 'var(--r-md)',
          background: open() ? 'var(--bg-active)' : 'var(--bg-surface)',
          color: 'var(--fg-muted)',
          cursor: 'pointer',
          'font-family': 'var(--font-mono)',
        }}
      >
        <span style={{ 'font-size': '11px' }}>{currentLane().icon}</span>
        <span>{currentLane().label}</span>
        <span style={{ 'font-size': '9px', color: 'var(--fg-faint)' }}>▾</span>
      </button>
      <Show when={open()}>
        <div
          data-slot="agent-selector-dropdown"
          role="listbox"
          aria-label="Select agent lane"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 6px)',
            left: '0',
            width: '220px',
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-strong)',
            'border-radius': 'var(--r-md)',
            'box-shadow': 'var(--shadow-pop)',
            overflow: 'hidden',
            'z-index': 'var(--z-popover)',
            display: 'flex',
            'flex-direction': 'column',
            padding: '4px',
            gap: '2px',
          }}
        >
          <For each={lanes}>
            {(lane) => (
              <button
                type="button"
                role="option"
                aria-selected={currentLane().id === lane.id ? 'true' : 'false'}
                onClick={() => {
                  props.onSelect?.(lane.id)
                  setOpen(false)
                }}
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '8px',
                  width: '100%',
                  padding: '6px 8px',
                  'border-radius': 'var(--r-sm)',
                  border: '1px solid transparent',
                  background: currentLane().id === lane.id ? 'var(--accent-soft)' : 'transparent',
                  color: currentLane().id === lane.id ? 'var(--accent)' : 'var(--fg)',
                  'font-size': 'var(--fs-xs)',
                  'font-family': 'var(--font-mono)',
                  cursor: 'pointer',
                  'text-align': 'left',
                }}
              >
                <span>{lane.icon}</span>
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1',
                    'min-width': '0',
                  }}
                >
                  <span style={{ 'font-weight': '600' }}>{lane.label}</span>
                  <span style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)' }}>
                    {lane.desc}
                  </span>
                </div>
                <Show when={currentLane().id === lane.id}>
                  <span style={{ 'font-size': '10px', color: 'var(--accent)' }}>✓</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

// ── PromptInput ──────────────────────────────────────────────────────

// Minimal typing for the browser Web Speech API (not in lib.dom for all targets).
interface SpeechResultEvent {
  resultIndex: number
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>
}
interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((ev: SpeechResultEvent) => void) | null
  onerror: ((ev: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}
type SpeechWindow = {
  SpeechRecognition?: new () => SpeechRecognitionLike
  webkitSpeechRecognition?: new () => SpeechRecognitionLike
}

export function PromptInput(props: {
  value: string
  onInput: (value: string) => void
  onSubmit: () => void
  onQueue?: () => void
  onStop?: () => void
  streaming?: boolean
  disabled?: boolean
  placeholder?: string
  settings?: SettingsStore
  slashCommands?: CommandEntry[]
  selectedModel?: string
  onModelSelect?: (model: string) => void
  selectedAgent?: string
  onAgentSelect?: (agent: string) => void
  filePills?: FilePill[]
  onRemovePill?: (index: number) => void
  onAddPill?: (pill: string | FilePill) => void
  cwd?: string | null
  researchMode?: 'off' | 'quick-grounded' | 'deep-investigation'
  onResearchModeChange?: (mode: 'off' | 'quick-grounded' | 'deep-investigation') => void
  onTextareaRef?: (el: HTMLTextAreaElement) => void
}) {
  let textareaRef: HTMLTextAreaElement | undefined
  let fileInputRef: HTMLInputElement | undefined
  let audioFileInputRef: HTMLInputElement | undefined
  const [isListening, setIsListening] = createSignal(false)
  const [isTranscribing, setIsTranscribing] = createSignal(false)
  const [voiceAvailable, setVoiceAvailable] = createSignal(false)
  const [isDragging, setIsDragging] = createSignal(false)
  let disposed = false
  // Set when server transcription fails for a non-config reason (quota, model, network);
  // the next dictation uses browser speech recognition instead of recording into the same failure.
  let serverVoiceFailed = false
  let startingVoice = false
  let speechRec: SpeechRecognitionLike | null = null
  let mediaRecorder: MediaRecorder | null = null
  let mediaStream: MediaStream | null = null
  let audioChunks: BlobPart[] = []
  let speechBaseText = ''
  let speechCommittedFinal = ''
  let speechFinalCount = 0
  let audioCtx: AudioContext | null = null
  let silenceMonitorTimer: number | undefined
  let peakLevel = 0
  let silenceSampleCount = 0

  const refreshVoiceStatus = async (): Promise<boolean> => {
    try {
      const res = await api.voiceStatus()
      if (disposed) return false
      const available = Boolean(res?.available)
      setVoiceAvailable(available)
      return available
    } catch {
      return voiceAvailable()
    }
  }

  onMount(() => {
    void refreshVoiceStatus()
    const onTokenChange = () => {
      void refreshVoiceStatus()
    }
    window.addEventListener('mira:token-change', onTokenChange)
    onCleanup(() => {
      window.removeEventListener('mira:token-change', onTokenChange)
    })
  })

  const stopSilenceMonitor = () => {
    if (silenceMonitorTimer !== undefined) {
      window.clearInterval(silenceMonitorTimer)
      silenceMonitorTimer = undefined
    }
    if (audioCtx) {
      try {
        void audioCtx.close()
      } catch {}
      audioCtx = null
    }
    silenceSampleCount = 0
  }

  const stopMediaTracks = () => {
    stopSilenceMonitor()
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop()
        } catch {}
      }
      mediaStream = null
    }
  }

  onCleanup(() => {
    disposed = true
    try {
      speechRec?.stop()
    } catch {}
    if (mediaRecorder) {
      mediaRecorder.ondataavailable = null
      mediaRecorder.onstop = null
      try {
        if (mediaRecorder.state !== 'inactive') {
          mediaRecorder.stop()
        }
      } catch {}
      mediaRecorder = null
    }
    audioChunks = []
    stopMediaTracks()
  })

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onloadend = () => {
        const res = String(reader.result ?? '')
        const idx = res.indexOf('base64,')
        resolve(idx >= 0 ? res.slice(idx + 7) : res)
      }
      reader.onerror = () => reject(reader.error ?? new Error('Failed to read audio'))
      reader.readAsDataURL(blob)
    })

  const appendTranscript = (text: string) => {
    if (disposed) return
    const clean = text.trim()
    if (!clean) return
    const cur = props.value
    const sep = cur && !/\s$/.test(cur) ? ' ' : ''
    props.onInput(`${cur}${sep}${clean}`)
    queueMicrotask(() => {
      textareaRef?.focus()
      autoGrow()
    })
  }

  const transcribeAudioBlob = async (
    blob: Blob,
    rawMime: string,
    wasSilent = false,
    filename?: string,
  ) => {
    if (disposed) return
    if (blob.size < 256) {
      toast.info('Audio clip too short to transcribe.')
      return
    }
    if (blob.size > MAX_AUDIO_BYTES) {
      toast.warn(
        'Audio clip exceeds 3.5 MB upload limit. Please use a shorter recording or smaller file.',
      )
      return
    }
    const mimeType = inferAudioMime(filename, rawMime)
    const ext =
      mimeType.split('/')[1] === 'mpeg'
        ? 'mp3'
        : mimeType.split('/')[1] === 'mp4'
          ? 'm4a'
          : mimeType.split('/')[1] || 'webm'
    const safeFilename = filename || `recording.${ext}`
    setIsTranscribing(true)
    try {
      const audioBase64 = await blobToBase64(blob)
      if (disposed) return
      const res = await api.transcribeVoice({
        audioBase64,
        mimeType,
        filename: safeFilename,
        language: navigator.language || 'en-US',
      })
      if (disposed) return
      if (res.ok && res.text?.trim()) {
        serverVoiceFailed = false
        appendTranscript(res.text)
      } else if (wasSilent) {
        toast.withAction(
          'Microphone captured only silence. Check your mic input device or upload an audio clip.',
          'Upload Audio',
          () => audioFileInputRef?.click(),
          'warn',
          8000,
        )
      } else {
        toast.withAction(
          'No speech detected in audio. Try speaking closer to the mic or upload an audio clip.',
          'Upload Audio',
          () => audioFileInputRef?.click(),
          'info',
          7000,
        )
      }
    } catch (err) {
      if (disposed) return
      const msg = (err as Error).message ?? String(err)
      if (msg.includes('501') || msg.includes('NO_VOICE_PROVIDER')) {
        setVoiceAvailable(false)
        toast.warn(
          'Server voice provider unavailable — using browser speech recognition next time.',
        )
      } else {
        // Keep the recording so a transient failure does not lose what the user said.
        serverVoiceFailed = true
        toast.withAction(
          `Transcription failed: ${msg}`,
          'Retry',
          () => void transcribeAudioBlob(blob, rawMime, wasSilent, filename),
          'error',
          10000,
        )
      }
    } finally {
      if (!disposed) setIsTranscribing(false)
    }
  }

  const isMicPolicyBlocked = (): boolean => {
    try {
      const doc = document as Document & {
        permissionsPolicy?: { allowsFeature?: (f: string) => boolean }
        featurePolicy?: { allowsFeature?: (f: string) => boolean }
      }
      const policy = doc.permissionsPolicy ?? doc.featurePolicy
      if (policy && typeof policy.allowsFeature === 'function') {
        return !policy.allowsFeature('microphone')
      }
    } catch {}
    return false
  }

  const notifyMicUnavailable = (kind: 'denied' | 'missing') => {
    const msg =
      kind === 'missing'
        ? 'No microphone detected.'
        : 'Microphone access is blocked or denied. Allow mic permission in browser settings.'
    if (voiceAvailable()) {
      toast.withAction(
        `${msg} You can also upload an audio clip.`,
        'Upload Audio',
        () => audioFileInputRef?.click(),
        'warn',
        8000,
      )
    } else {
      toast.warn(msg)
    }
  }

  const startSpeechFallback = () => {
    if (disposed) return
    if (isMicPolicyBlocked()) {
      notifyMicUnavailable('denied')
      return
    }
    const SpeechRec =
      (window as unknown as SpeechWindow).SpeechRecognition ||
      (window as unknown as SpeechWindow).webkitSpeechRecognition
    if (!SpeechRec) {
      toast.warn(
        'Voice dictation requires a Gemini/OpenAI API key on the server or browser SpeechRecognition.',
      )
      return
    }
    try {
      speechBaseText = props.value.trimEnd()
      speechCommittedFinal = ''
      speechFinalCount = 0
      speechRec = new SpeechRec()
      speechRec.continuous = true
      speechRec.interimResults = true
      speechRec.lang = navigator.language || 'en-US'
      speechRec.onresult = (ev: SpeechResultEvent) => {
        if (disposed || !ev?.results) return
        const next = computeSpeechTranscriptUpdate(
          speechBaseText,
          speechCommittedFinal,
          speechFinalCount,
          ev.results,
        )
        speechCommittedFinal = next.committedFinal
        speechFinalCount = next.finalCount
        if (next.nextValue) {
          props.onInput(next.nextValue)
          queueMicrotask(autoGrow)
        }
      }
      speechRec.onerror = (ev: { error?: string }) => {
        if (disposed) return
        setIsListening(false)
        const err = String(ev?.error ?? '')
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          notifyMicUnavailable('denied')
        } else if (err === 'audio-capture') {
          notifyMicUnavailable('missing')
        } else if (err && err !== 'no-speech' && err !== 'aborted') {
          toast.warn(`Speech recognition failed: ${err}`)
        }
      }
      speechRec.onend = () => {
        if (!disposed) setIsListening(false)
        speechRec = null
      }
      speechRec.start()
      setIsListening(true)
    } catch (e) {
      setIsListening(false)
      toast.warn(`Voice recognition failed: ${(e as Error).message}`)
    }
  }

  const startServerRecording = async () => {
    if (disposed) return
    if (isMicPolicyBlocked()) {
      notifyMicUnavailable('denied')
      return
    }
    try {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
      } catch (constraintErr) {
        const cname = (constraintErr as Error)?.name ?? ''
        if (cname === 'OverconstrainedError' || cname === 'ConstraintNotSatisfiedError') {
          mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true })
        } else {
          throw constraintErr
        }
      }
      if (disposed) {
        stopMediaTracks()
        return
      }

      peakLevel = 0
      silenceSampleCount = 0
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        if (AudioCtx) {
          audioCtx = new AudioCtx()
          void audioCtx.resume().catch(() => {})
          const source = audioCtx.createMediaStreamSource(mediaStream)
          const analyser = audioCtx.createAnalyser()
          analyser.fftSize = 1024
          source.connect(analyser)
          const sampleBuf = new Float32Array(analyser.fftSize)
          silenceMonitorTimer = window.setInterval(() => {
            if (!audioCtx || audioCtx.state !== 'running') return
            silenceSampleCount += 1
            analyser.getFloatTimeDomainData(sampleBuf)
            for (let i = 0; i < sampleBuf.length; i++) {
              const abs = Math.abs(sampleBuf[i])
              if (abs > peakLevel) peakLevel = abs
            }
          }, 100)
        }
      } catch {}

      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ]
      const mimeType =
        preferredTypes.find(
          (t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t),
        ) || ''
      audioChunks = []
      mediaRecorder = mimeType
        ? new MediaRecorder(mediaStream, { mimeType })
        : new MediaRecorder(mediaStream)
      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunks.push(ev.data)
      }
      mediaRecorder.onstop = async () => {
        const recMime = mediaRecorder?.mimeType || mimeType || 'audio/webm'
        const chunks = audioChunks.slice()
        audioChunks = []
        const recordedPeak = peakLevel
        const hadSilenceSamples = silenceSampleCount > 0
        stopMediaTracks()
        if (disposed) return
        setIsListening(false)

        if (chunks.length === 0) return
        const blob = new Blob(chunks, { type: recMime })
        const wasSilent = hadSilenceSamples && recordedPeak < 0.0003
        await transcribeAudioBlob(blob, recMime, wasSilent)
      }
      mediaRecorder.start(250)
      setIsListening(true)
    } catch (err) {
      stopMediaTracks()
      if (disposed) return
      setIsListening(false)
      const name = (err as Error)?.name ?? ''
      if (
        name === 'NotAllowedError' ||
        name === 'PermissionDeniedError' ||
        name === 'SecurityError'
      ) {
        notifyMicUnavailable('denied')
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        notifyMicUnavailable('missing')
      } else {
        // Fallback to browser SpeechRecognition if MediaRecorder fails
        startSpeechFallback()
      }
    }
  }

  const toggleVoice = async () => {
    if (isTranscribing()) return
    if (isListening()) {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        try {
          mediaRecorder.stop()
        } catch {
          stopMediaTracks()
          setIsListening(false)
        }
        return
      }
      try {
        speechRec?.stop()
      } catch {}
      setIsListening(false)
      return
    }

    if (startingVoice) return
    startingVoice = true
    let available = false
    try {
      available = voiceAvailable() || (await refreshVoiceStatus())
    } finally {
      startingVoice = false
    }
    if (disposed) return
    const canRecord =
      available &&
      !serverVoiceFailed &&
      typeof MediaRecorder !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia
    if (canRecord) {
      void startServerRecording()
    } else {
      startSpeechFallback()
    }
  }

  const attachFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList)
    if (files.length === 0) return

    const existingAttachments = (props.filePills ?? []).filter((p) => p.source === 'attachment')
    let attachmentCount = existingAttachments.length
    let totalEncodedChars = existingAttachments.reduce(
      (sum, p) => sum + attachmentEncodedSize(p),
      0,
    )

    for (const file of files) {
      if (isAudioFile(file.type || '', file.name)) {
        const available = voiceAvailable() || (await refreshVoiceStatus())
        if (available) {
          void transcribeAudioBlob(file, file.type, false, file.name)
        } else {
          toast.warn(`Audio file "${file.name}" requires a voice provider key to transcribe.`)
        }
        continue
      }

      if (attachmentCount >= MAX_ATTACHMENTS) {
        toast.warn(`Maximum of ${MAX_ATTACHMENTS} attachments allowed per message.`)
        break
      }

      const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const mimeType = file.type || 'application/octet-stream'

      if (isImageMimeOrExtension(mimeType, file.name)) {
        if (file.size > MAX_IMAGE_FILE_BYTES) {
          toast.warn(`Image "${file.name}" exceeds 2.5 MB limit and was skipped.`)
          continue
        }
        try {
          const dataUrl = await readFileAsDataUrl(file)
          if (disposed) return
          if (totalEncodedChars + dataUrl.length > MAX_TOTAL_ATTACHMENT_CHARS) {
            toast.warn(`Attachments exceed 3.5 MB total payload limit; "${file.name}" skipped.`)
            continue
          }
          totalEncodedChars += dataUrl.length
          attachmentCount++
          props.onAddPill?.({
            id,
            path: file.name,
            source: 'attachment',
            name: file.name,
            mimeType: mimeType.startsWith('image/') ? mimeType : 'image/png',
            size: file.size,
            kind: 'image',
            dataUrl,
          })
        } catch (err) {
          toast.error(`Failed to read "${file.name}": ${(err as Error).message}`)
        }
        continue
      }

      if (isTextMimeOrExtension(mimeType, file.name)) {
        if (file.size > MAX_TEXT_FILE_BYTES) {
          toast.warn(`Text file "${file.name}" exceeds 250 KB limit and was skipped.`)
          continue
        }
        try {
          const textContent = await readFileAsText(file)
          if (disposed) return
          if (totalEncodedChars + textContent.length > MAX_TOTAL_ATTACHMENT_CHARS) {
            toast.warn(`Attachments exceed 3.5 MB total payload limit; "${file.name}" skipped.`)
            continue
          }
          totalEncodedChars += textContent.length
          attachmentCount++
          props.onAddPill?.({
            id,
            path: file.name,
            source: 'attachment',
            name: file.name,
            mimeType: mimeType === 'application/octet-stream' ? 'text/plain' : mimeType,
            size: file.size,
            kind: 'text',
            textContent,
          })
        } catch (err) {
          toast.error(`Failed to read "${file.name}": ${(err as Error).message}`)
        }
        continue
      }

      if (file.size > MAX_IMAGE_FILE_BYTES) {
        toast.warn(`File "${file.name}" exceeds 2.5 MB limit and was skipped.`)
        continue
      }
      attachmentCount++
      props.onAddPill?.({
        id,
        path: file.name,
        source: 'attachment',
        name: file.name,
        mimeType,
        size: file.size,
        kind: 'file',
      })
      toast.info(`Attached "${file.name}" metadata (binary file content is not uploaded).`)
    }
  }

  const handleFileUpload = (e: Event & { currentTarget: HTMLInputElement }) => {
    const files = e.currentTarget.files
    if (!files || files.length === 0) return
    const copy = Array.from(files)
    e.currentTarget.value = ''
    void attachFiles(copy)
  }

  const handlePaste = (e: ClipboardEvent) => {
    const dt = e.clipboardData
    if (!dt) return
    const pasted: File[] = []
    if (dt.items) {
      for (let i = 0; i < dt.items.length; i++) {
        const item = dt.items[i]
        if (item?.kind === 'file') {
          const f = item.getAsFile()
          if (f) pasted.push(f)
        }
      }
    }
    if (pasted.length === 0 && dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const f = dt.files[i]
        if (f) pasted.push(f)
      }
    }
    if (pasted.length === 0) return
    e.preventDefault()
    const normalized = pasted.map((f, idx) => {
      if (f.name && f.name !== 'image.png' && f.name !== 'blob') return f
      const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
      return new File([f], `screenshot-${Date.now()}-${idx + 1}.${ext}`, {
        type: f.type || 'image/png',
      })
    })
    void attachFiles(normalized)
  }

  const handleDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types && !Array.from(e.dataTransfer.types).includes('Files')) return
    e.preventDefault()
    if (!isDragging()) setIsDragging(true)
  }

  const handleDragLeave = (e: DragEvent) => {
    const cur = e.currentTarget as HTMLElement
    const rel = e.relatedTarget as Node | null
    if (rel && cur.contains(rel)) return
    setIsDragging(false)
  }

  const handleDrop = (e: DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    const files = e.dataTransfer?.files
    if (files && files.length > 0) {
      void attachFiles(files)
    }
  }

  const hasContent = () => props.value.trim().length > 0 || (props.filePills?.length ?? 0) > 0

  const [atQuery, setAtQuery] = createSignal('')
  const [atIndex, setAtIndex] = createSignal(0)
  const [atVisible, setAtVisible] = createSignal(false)
  const [atDismissed, setAtDismissed] = createSignal(false)
  const [researchMenuOpen, setResearchMenuOpen] = createSignal(false)
  let researchMenuRef: HTMLDivElement | undefined
  // Empty initial state — real files are fetched from the server on focus/mount.
  // MOCK_FILES removed: showing placeholder paths to users is a UX bug.
  const [workspaceFiles, setWorkspaceFiles] = createSignal<string[]>([])
  let workspaceFetchedForCwd: string | null = null
  let workspaceFetching: Promise<void> | null = null
  const readStoredWorkspace = () => {
    try {
      return localStorage.getItem('mira.selectedWorkspace') || undefined
    } catch {
      return undefined
    }
  }
  const resolveCwd = () => {
    if (props.cwd?.trim()) return props.cwd.trim()
    return readStoredWorkspace()
  }
  const effectiveCwdKey = () => normalizeCwdCacheKey(props.cwd, readStoredWorkspace())
  const fetchWorkspaceFiles = (forceCwd?: string | null, forceRefresh = false) => {
    const cwd = forceCwd !== undefined ? forceCwd?.trim() || undefined : resolveCwd()
    if (!cwd) {
      setWorkspaceFiles([])
      workspaceFetchedForCwd = null
      return Promise.resolve()
    }
    const cacheKey = cwd
    if (!forceRefresh && workspaceFetchedForCwd === cacheKey && workspaceFiles().length > 0) {
      return Promise.resolve()
    }
    if (workspaceFetching) return workspaceFetching
    workspaceFetching = api
      .getWorkspaceTree(cwd)
      .then((files) => {
        setWorkspaceFiles(files)
        workspaceFetchedForCwd = files.length > 0 ? cacheKey : null
      })
      .catch(() => {
        workspaceFetchedForCwd = null
      })
      .finally(() => {
        workspaceFetching = null
      })
    return workspaceFetching
  }
  onMount(() => {
    void fetchWorkspaceFiles()
    const onTreeChanged = () => {
      workspaceFetchedForCwd = null
      void fetchWorkspaceFiles(undefined, true)
    }
    const onDocDown = (e: MouseEvent) => {
      if (researchMenuOpen() && researchMenuRef && !researchMenuRef.contains(e.target as Node)) {
        setResearchMenuOpen(false)
      }
    }
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && researchMenuOpen()) setResearchMenuOpen(false)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('mira:workspace-tree-changed', onTreeChanged)
      document.addEventListener('mousedown', onDocDown)
      window.addEventListener('keydown', onDocKey)
      onCleanup(() => {
        window.removeEventListener('mira:workspace-tree-changed', onTreeChanged)
        document.removeEventListener('mousedown', onDocDown)
        window.removeEventListener('keydown', onDocKey)
      })
    }
  })
  createEffect(() => {
    if (atVisible()) void fetchWorkspaceFiles()
  })
  createEffect(() => {
    const nextKey = effectiveCwdKey()
    if (nextKey !== workspaceFetchedForCwd && workspaceFetchedForCwd !== null) {
      workspaceFetchedForCwd = null
      void fetchWorkspaceFiles(nextKey === '__default__' ? undefined : nextKey, true)
    }
  })

  const syncAtFromSelection = () => {
    const el = textareaRef
    if (!el) return
    const val = el.value
    const cursor = el.selectionStart ?? val.length
    const at = detectAtMention(val, cursor)
    if (at !== null && !atDismissed()) {
      setAtQuery(at)
      setAtVisible(true)
      setAtIndex(0)
    } else if (at === null) {
      setAtVisible(false)
    }
  }

  const handleInput = (e: InputEvent & { currentTarget: HTMLTextAreaElement }) => {
    const val = e.currentTarget.value
    const cursor = e.currentTarget.selectionStart ?? val.length
    props.onInput(val)
    const at = detectAtMention(val, cursor)
    if (at !== null && !atDismissed()) {
      setAtQuery(at)
      setAtVisible(true)
      setAtIndex(0)
    } else {
      setAtVisible(false)
    }
    autoGrow()
  }

  createEffect(() => {
    // Reset dismissed when @ is no longer present
    const v = props.value
    if (!v.includes('@')) setAtDismissed(false)
  })

  const handleAtSelect = (path: string) => {
    const val = props.value
    const cursor = textareaRef?.selectionStart ?? val.length
    const before = val.slice(0, cursor)
    const atIdx = before.lastIndexOf('@')
    let nextCursor: number | null = null
    if (atIdx !== -1) {
      const after = val.slice(cursor)
      const inserted = `@${path} `
      const next = before.slice(0, atIdx) + inserted + after
      nextCursor = atIdx + inserted.length
      props.onInput(next)
    }
    props.onAddPill?.(path)
    setAtVisible(false)
    setAtDismissed(false)
    textareaRef?.focus()
    queueMicrotask(() => {
      autoGrow()
      if (nextCursor !== null && textareaRef) {
        textareaRef.setSelectionRange?.(nextCursor, nextCursor)
      }
    })
  }

  const atFiltered = createMemo(() => filterFiles(atQuery(), workspaceFiles()))

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return

    if (atVisible() && atFiltered().length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setAtIndex((i) => Math.min(i + 1, atFiltered().length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setAtIndex((i) => Math.max(i - 1, 0))
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        const pick = atFiltered()[atIndex()]
        if (pick) {
          e.preventDefault()
          handleAtSelect(pick)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setAtVisible(false)
        setAtDismissed(true)
        return
      }
    }

    // Slash handling is done by parent; just handle submit
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      props.onSubmit()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !(atVisible() && atFiltered().length > 0)) {
      const v = props.value.trimStart()
      if (!v.startsWith('/') || v.includes(' ')) {
        e.preventDefault()
        props.onSubmit()
      }
    }
  }

  const autoGrow = () => {
    const el = textareaRef
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 160) + 'px'
  }

  return (
    <div
      data-slot="prompt-input"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        display: 'flex',
        'flex-direction': 'column',
        gap: '6px',
        position: 'relative',
        outline: isDragging() ? '1.5px dashed var(--accent)' : 'none',
        'outline-offset': '4px',
        'border-radius': 'var(--r-md)',
      }}
    >
      {/* File pills */}
      <Show when={(props.filePills ?? []).length > 0}>
        <div
          data-slot="file-pills"
          style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center' }}
        >
          <For each={props.filePills ?? []}>
            {(pill, i) => <FilePillChip pill={pill} onRemove={() => props.onRemovePill?.(i())} />}
          </For>
        </div>
      </Show>

      {/* @ autocomplete */}
      <Show when={atVisible() && atFiltered().length > 0 && !atDismissed()}>
        <AtMentionAutocomplete
          query={atQuery()}
          files={workspaceFiles()}
          selected={atIndex()}
          onSelect={handleAtSelect}
          onClose={() => {
            setAtVisible(false)
            setAtDismissed(true)
          }}
        />
      </Show>

      {/* Textarea */}
      <textarea
        ref={(el) => {
          textareaRef = el
          props.onTextareaRef?.(el)
        }}
        data-slot="prompt-textarea"
        value={props.value}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onKeyUp={(e) => {
          if (
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'Home' ||
            e.key === 'End'
          ) {
            syncAtFromSelection()
          }
        }}
        onClick={syncAtFromSelection}
        onPaste={handlePaste}
        onFocus={() => fetchWorkspaceFiles()}
        placeholder={
          props.researchMode && props.researchMode !== 'off'
            ? `Live Online Research (${props.researchMode === 'deep-investigation' ? 'Deep Plan' : 'Quick Grounded'}) — ask anything to search the web…`
            : (props.placeholder ??
              'Ask Mira anything…  ( / commands · @ files · paste screenshots · ⌘K )')
        }
        aria-label="Message Mira"
        aria-autocomplete="list"
        rows={1}
        style={{ 'min-height': '24px', 'max-height': '165px' }}
      />

      {/* Bottom bar: model selector + agent selector + send */}
      <div
        data-slot="prompt-actions"
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '10px',
        }}
      >
        <div
          class="mira-prompt-tools"
          style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}
        >
          <ModelSelector
            settings={props.settings}
            value={props.selectedModel}
            onSelect={props.onModelSelect}
          />
          <AgentSelector value={props.selectedAgent} onSelect={props.onAgentSelect} />
          <Show when={props.onResearchModeChange}>
            <div ref={researchMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                onClick={() => setResearchMenuOpen((v) => !v)}
                title="Choose live web research mode"
                aria-label="Choose live web research mode"
                aria-haspopup="menu"
                aria-expanded={researchMenuOpen() ? 'true' : 'false'}
                style={{
                  display: 'inline-flex',
                  'align-items': 'center',
                  gap: '5px',
                  padding: '4px 9px',
                  'font-size': 'var(--fs-xs)',
                  border:
                    props.researchMode && props.researchMode !== 'off'
                      ? '1px solid var(--accent-border)'
                      : '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                  background:
                    props.researchMode && props.researchMode !== 'off'
                      ? 'var(--accent-soft)'
                      : 'var(--bg-surface)',
                  color:
                    props.researchMode && props.researchMode !== 'off'
                      ? 'var(--accent)'
                      : 'var(--fg-muted)',
                  'font-weight': props.researchMode && props.researchMode !== 'off' ? '600' : '500',
                  cursor: 'pointer',
                  'min-height': '32px',
                }}
              >
                <span aria-hidden="true">🌐</span>
                <span>
                  {props.researchMode === 'deep-investigation'
                    ? 'Deep Research'
                    : props.researchMode === 'quick-grounded'
                      ? 'Web Search'
                      : 'Research'}
                </span>
                <span aria-hidden="true" style={{ 'font-size': '9px', opacity: '0.75' }}>
                  ▾
                </span>
              </button>
              <Show when={researchMenuOpen()}>
                <div
                  role="menu"
                  aria-label="Research mode"
                  style={{
                    position: 'absolute',
                    bottom: 'calc(100% + 6px)',
                    left: '0',
                    width: '240px',
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border-strong)',
                    'border-radius': 'var(--r-md)',
                    'box-shadow': 'var(--shadow-pop)',
                    padding: '5px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '3px',
                    'z-index': 'var(--z-menu)',
                  }}
                >
                  {(
                    [
                      {
                        id: 'off',
                        label: 'Off',
                        desc: 'Standard workspace & coding chat',
                      },
                      {
                        id: 'quick-grounded',
                        label: 'Web Search',
                        desc: 'Fast live web-grounded answers',
                      },
                      {
                        id: 'deep-investigation',
                        label: 'Deep Research',
                        desc: 'Multi-step plan with approval',
                      },
                    ] as const
                  ).map((opt) => {
                    const active = () => (props.researchMode ?? 'off') === opt.id
                    return (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={active() ? 'true' : 'false'}
                        onClick={() => {
                          props.onResearchModeChange?.(opt.id)
                          setResearchMenuOpen(false)
                        }}
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          'align-items': 'flex-start',
                          gap: '2px',
                          padding: '7px 9px',
                          'border-radius': 'var(--r-sm)',
                          border: active()
                            ? '1px solid var(--accent-border)'
                            : '1px solid transparent',
                          background: active() ? 'var(--accent-soft)' : 'transparent',
                          color: active() ? 'var(--accent)' : 'var(--fg)',
                          cursor: 'pointer',
                          'text-align': 'left',
                          width: '100%',
                        }}
                      >
                        <span style={{ 'font-size': 'var(--fs-xs)', 'font-weight': '600' }}>
                          {opt.label} {active() ? '✓' : ''}
                        </span>
                        <span style={{ 'font-size': '10.5px', color: 'var(--fg-subtle)' }}>
                          {opt.desc}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </Show>
            </div>
          </Show>

          {/* Attachment File Input Button */}
          <button
            type="button"
            onClick={() => fileInputRef?.click()}
            title="Attach files or screenshots (@pill)"
            aria-label="Attach files"
            style={{
              display: 'inline-flex',
              'align-items': 'center',
              gap: '5px',
              padding: '4px 9px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              background: 'var(--bg-surface)',
              color: 'var(--fg-muted)',
              cursor: 'pointer',
              'min-height': '32px',
            }}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
            <span>Attach</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            tabIndex={-1}
            aria-label="Choose files to attach"
            style={{ display: 'none' }}
            onChange={handleFileUpload}
          />

          {/* Voice Recognition Dictation Button */}
          <button
            type="button"
            disabled={isTranscribing()}
            onClick={() => void toggleVoice()}
            title={
              isTranscribing()
                ? 'Transcribing audio…'
                : isListening()
                  ? 'Stop recording & transcribe'
                  : voiceAvailable()
                    ? 'Record voice note (Server AI transcription)'
                    : 'Start voice dictation (Speech-to-text)'
            }
            aria-label={
              isTranscribing()
                ? 'Transcribing audio'
                : isListening()
                  ? 'Stop voice dictation'
                  : 'Start voice recognition'
            }
            aria-pressed={isListening() ? 'true' : 'false'}
            style={{
              display: 'inline-flex',
              'align-items': 'center',
              gap: '5px',
              padding: '4px 9px',
              'font-size': 'var(--fs-xs)',
              border: isListening()
                ? '1px solid var(--danger)'
                : isTranscribing()
                  ? '1px solid var(--accent-border)'
                  : '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              background: isListening()
                ? 'var(--danger-soft)'
                : isTranscribing()
                  ? 'var(--accent-soft)'
                  : 'var(--bg-surface)',
              color: isListening()
                ? 'var(--danger)'
                : isTranscribing()
                  ? 'var(--accent)'
                  : 'var(--fg-muted)',
              cursor: isTranscribing() ? 'wait' : 'pointer',
              'font-weight': isListening() || isTranscribing() ? '700' : '500',
              'min-height': '32px',
            }}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" x2="12" y1="19" y2="22" />
            </svg>
            <span>{isTranscribing() ? 'Transcribing…' : isListening() ? 'Stop' : 'Voice'}</span>
          </button>
        </div>
        <Show
          when={!props.streaming}
          fallback={
            <div style={{ display: 'flex', gap: '8px', flex: 'none' }}>
              <Show when={props.onQueue}>
                <button
                  type="button"
                  data-slot="prompt-queue"
                  class="btn btn-warn-ghost"
                  disabled={!hasContent()}
                  onClick={() => props.onQueue?.()}
                  title="Queue this message — it runs after the current turn"
                  aria-label="Queue message"
                  style={{
                    padding: '7px 12px',
                    'font-size': 'var(--fs-sm)',
                    'border-radius': 'var(--r-md)',
                    'min-height': '36px',
                  }}
                >
                  <span class="prompt-btn-glyph">↵</span>
                  <span class="prompt-btn-label">Queue</span>
                </button>
              </Show>
              <button
                type="button"
                data-slot="prompt-stop"
                class="btn btn-danger-ghost"
                onClick={() => props.onStop?.()}
                title="Stop the current response"
                aria-label="Stop response"
                style={{
                  padding: '7px 12px',
                  'font-size': 'var(--fs-sm)',
                  'border-radius': 'var(--r-md)',
                  'min-height': '36px',
                }}
              >
                <span class="prompt-btn-glyph">■</span>
                <span class="prompt-btn-label">Stop</span>
              </button>
            </div>
          }
        >
          <button
            type="button"
            data-slot="prompt-send"
            class="btn btn-solid"
            disabled={!hasContent() || props.disabled}
            onClick={() => props.onSubmit()}
            aria-label="Send message"
            style={{
              padding: '7px 16px',
              'font-size': 'var(--fs-sm)',
              flex: 'none',
              'min-height': '36px',
            }}
          >
            Send ↵
          </button>
        </Show>
      </div>
    </div>
  )
}
