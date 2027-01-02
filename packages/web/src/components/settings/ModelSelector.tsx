import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { ProviderEntry, providerModelId } from '../../api/client'

// ── ModelSelector ────────────────────────────────────────────────────

type KnownModel = {
  id: string
  provider: string
  label: string
  context: string
  pricing: string
  capabilities: string[]
}

function providerDisplayName(raw: string): string {
  const m: Record<string, string> = {
    openrouter: 'OpenRouter',
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google',
    deepseek: 'DeepSeek',
    nvidia: 'NVIDIA',
    ollama: 'Ollama',
    'llama-server': 'llama.cpp',
    'mlx-lm': 'MLX LM',
    lmstudio: 'LM Studio',
    offline: 'Offline Mode',
  }
  return m[raw.toLowerCase()] ?? raw.charAt(0).toUpperCase() + raw.slice(1)
}

function inferCapabilities(id: string): string[] {
  const lower = id.toLowerCase()
  const caps: string[] = []
  if (
    lower.includes('claude') ||
    lower.includes('gpt-4o') ||
    lower.includes('sonnet') ||
    lower.includes('opus') ||
    lower.includes('coder') ||
    lower.includes('deepseek')
  )
    caps.push('coding')
  if (
    lower.includes('reason') ||
    lower.includes('o1') ||
    lower.includes('opus') ||
    lower.includes('deepseek')
  ) {
    if (!caps.includes('reasoning')) caps.push('reasoning')
  }
  if (
    lower.includes('vision') ||
    lower.includes('claude') ||
    lower.includes('gpt-4o') ||
    lower.includes('gemini') ||
    lower.includes('vision')
  ) {
    if (!caps.includes('vision')) caps.push('vision')
  }
  if (
    lower.includes('mini') ||
    lower.includes('haiku') ||
    lower.includes('flash') ||
    lower.includes('speed')
  )
    caps.push('speed')
  // dedupe
  return [...new Set(caps)].slice(0, 3)
}

function inferContext(id: string): string {
  const lower = id.toLowerCase()
  if (lower.includes('gemini-2.5-pro') || lower.includes('gemini-1.5-pro')) return '2M'
  if (lower.includes('gemini-2') || lower.includes('gemini-1.5') || lower.includes('gemini'))
    return '1M'
  if (lower.includes('claude') || lower.includes('o1') || lower.includes('o3-mini')) return '200k'
  if (lower.includes('codestral')) return '256k'
  if (lower.includes('llama-3') || lower.includes('llama3') || lower.includes('glm-5'))
    return '128k'
  if (lower.includes('gpt-4o') || lower.includes('nemotron') || lower.includes('mistral-large'))
    return '128k'
  if (
    lower.includes('deepseek-chat') ||
    lower.includes('deepseek-v3') ||
    lower.includes('mixtral-8x22b')
  )
    return '64k'
  if (lower.includes('deepseek-r1') || lower.includes('qwen') || lower.includes('mistral'))
    return '32k'
  if (lower.includes('phi-3') || lower.includes('phi-4')) return '14k'
  if (
    lower.includes('smollm') ||
    lower.includes('granite') ||
    lower.includes('lfm') ||
    lower.includes('nomic-embed') ||
    lower.includes('bge-m3') ||
    lower.includes('gemma-2')
  ) {
    return '8k'
  }
  if (lower.includes('olmoe')) return '4k'
  if (lower.includes('embeddinggemma')) return '2k'
  if (
    lower.includes('bge-micro') ||
    lower.includes('minilm') ||
    lower.includes('arctic-embed') ||
    lower.includes('gte-small') ||
    lower.includes('bge-small')
  ) {
    return '512'
  }
  if (lower.includes('gpt-4')) return '128k'
  return '—'
}

export function ModelSelector(props: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  label: string
  id: string
  providers: ProviderEntry[]
}) {
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [highlight, setHighlight] = createSignal(0)
  const [customMode, setCustomMode] = createSignal(false)
  const [customValue, setCustomValue] = createSignal(props.value)

  let wrapperRef!: HTMLDivElement
  let inputRef!: HTMLInputElement
  let listRef!: HTMLDivElement
  let customInputRef!: HTMLInputElement

  // Sync customValue when external value changes
  createEffect(() => {
    setCustomValue(props.value)
    // if value is not in known/provider list, keep customMode hint but don't auto-open
    if (props.value && !customMode()) {
      setQuery('')
    }
  })

  // Live-only model list: providers are the source of truth.
  // Keeping KNOWN_MODELS as non-authoritative reference would re-introduce stale fallback;
  // we render only what GET /providers and config.model actually expose.
  const allModels = createMemo(() => {
    const seen = new Set<string>()
    const out: KnownModel[] = []
    for (const p of props.providers) {
      const models = p.models ?? []
      for (const m of models) {
        const mid = providerModelId(m)
        if (!mid || seen.has(mid)) continue
        seen.add(mid)
        const provider = providerDisplayName(mid.split('/')[0] ?? p.id)
        out.push({
          id: mid,
          provider,
          label: mid.split('/').pop() ?? mid,
          context: inferContext(mid),
          pricing: '—',
          capabilities: inferCapabilities(mid),
        })
      }
    }
    if (out.length === 0) {
      for (const p of props.providers) {
        const id = (p.id || '').trim()
        if (!id || seen.has(id)) continue
        seen.add(id)
        out.push({
          id,
          provider: providerDisplayName(id),
          label: id,
          context: '—',
          pricing: '—',
          capabilities: [],
        })
      }
    }
    const cur = props.value.trim()
    if (cur && !seen.has(cur)) {
      const provider = providerDisplayName(cur.split('/')[0] ?? 'Custom')
      out.push({
        id: cur,
        provider,
        label: cur.split('/').pop() ?? cur,
        context: inferContext(cur),
        pricing: 'custom',
        capabilities: inferCapabilities(cur),
      })
    }
    return out
  })

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase()
    if (!q) return allModels()
    return allModels().filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q),
    )
  })

  const grouped = createMemo(() => {
    const map = new Map<string, KnownModel[]>()
    for (const m of filtered()) {
      const g = m.provider
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push(m)
    }
    // Sort groups: OpenRouter first, then alphabetical
    const order = ['OpenRouter', 'Anthropic', 'OpenAI', 'Google', 'DeepSeek']
    const entries = [...map.entries()]
    entries.sort((a, b) => {
      const ai = order.indexOf(a[0])
      const bi = order.indexOf(b[0])
      if (ai !== -1 && bi !== -1) return ai - bi
      if (ai !== -1) return -1
      if (bi !== -1) return 1
      return a[0].localeCompare(b[0])
    })
    return entries
  })

  // Flat list for keyboard navigation (includes custom sentinel at end)
  const flatList = createMemo(() => filtered())

  const listboxId = () => `${props.id}-listbox`

  const close = () => {
    setOpen(false)
    setHighlight(0)
  }

  const selectModel = (id: string) => {
    props.onChange(id)
    setQuery('')
    setCustomMode(false)
    close()
    // keep focus on input
    queueMicrotask(() => inputRef?.focus())
  }

  const handleCustomConfirm = () => {
    const v = customValue().trim()
    if (v) props.onChange(v)
    setCustomMode(false)
    close()
  }

  // Click outside to close
  createEffect(() => {
    if (!open() && !customMode()) return
    const onDocClick = (e: MouseEvent) => {
      if (!wrapperRef) return
      if (wrapperRef.contains(e.target as Node)) return
      close()
      if (customMode()) setCustomMode(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (customMode()) {
          setCustomMode(false)
        } else {
          close()
          inputRef?.focus()
        }
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    onCleanup(() => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    })
  })

  // Scroll highlighted into view
  createEffect(() => {
    if (!open()) return
    const idx = highlight()
    const el = listRef?.querySelector(`[data-idx="${idx}"]`) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest' })
  })

  return (
    <div class="settings-field">
      <label for={props.id} class="settings-label">
        {props.label}
      </label>
      <div ref={(el) => (wrapperRef = el)} style={{ position: 'relative' }}>
        <div style={{ position: 'relative', display: 'flex', 'align-items': 'center' }}>
          <input
            ref={(el) => (inputRef = el)}
            id={props.id}
            class="input"
            role="combobox"
            aria-expanded={open() ? 'true' : 'false'}
            aria-controls={listboxId()}
            aria-autocomplete="list"
            aria-activedescendant={open() ? `${props.id}-opt-${highlight()}` : undefined}
            value={open() ? query() : props.value}
            onFocus={() => {
              setOpen(true)
              setQuery('')
              setHighlight(0)
            }}
            onInput={(e) => {
              const v = e.currentTarget.value
              setQuery(v)
              setOpen(true)
              setHighlight(0)
              // if user types, exit custom mode
              if (customMode()) setCustomMode(false)
            }}
            onKeyDown={(e) => {
              const len = flatList().length
              const total = len + 1 // +1 for Custom option
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                if (!open()) {
                  setOpen(true)
                  return
                }
                setHighlight((h) => (h + 1) % total)
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                if (!open()) {
                  setOpen(true)
                  return
                }
                setHighlight((h) => (h - 1 + total) % total)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                if (!open()) {
                  setOpen(true)
                  return
                }
                const h = highlight()
                if (h < len) {
                  const m = flatList()[h]
                  if (m) selectModel(m.id)
                } else {
                  // Custom
                  setCustomMode(true)
                  setCustomValue(query().trim() || props.value)
                  setOpen(false)
                  queueMicrotask(() => customInputRef?.focus())
                }
              } else if (e.key === 'Escape') {
                if (open()) {
                  e.preventDefault()
                  e.stopPropagation()
                  close()
                } else if (customMode()) {
                  e.preventDefault()
                  setCustomMode(false)
                }
              }
            }}
            onClick={() => {
              if (!open()) {
                setOpen(true)
                setQuery('')
              }
            }}
            placeholder={props.placeholder}
            spellcheck={false}
            autocomplete="off"
          />
          <button
            type="button"
            aria-label="Toggle model list"
            aria-expanded={open() ? 'true' : 'false'}
            aria-controls={listboxId()}
            onClick={() => {
              if (open()) close()
              else {
                setOpen(true)
                setQuery('')
                setHighlight(0)
                inputRef?.focus()
              }
            }}
            style={{
              position: 'absolute',
              right: '6px',
              top: '50%',
              transform: 'translateY(-50%)',
              width: '28px',
              height: '28px',
              display: 'grid',
              'place-items': 'center',
              border: 'none',
              background: 'transparent',
              color: 'var(--fg-subtle)',
              cursor: 'pointer',
              'border-radius': 'var(--r-sm)',
              'font-size': '12px',
            }}
          >
            ▾
          </button>
        </div>

        <Show when={open()}>
          <div
            ref={(el) => (listRef = el)}
            id={listboxId()}
            role="listbox"
            aria-label={`${props.label} options`}
            style={{
              position: 'absolute',
              top: 'calc(100% + 6px)',
              left: '0',
              right: '0',
              'max-height': '320px',
              overflow: 'auto',
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border-strong)',
              'border-radius': 'var(--r-md)',
              'box-shadow': 'var(--shadow-pop)',
              'z-index': 'var(--z-popover)',
              padding: '6px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '8px',
            }}
          >
            <Show
              when={filtered().length > 0}
              fallback={
                <div
                  style={{
                    padding: '12px',
                    'text-align': 'center',
                    color: 'var(--fg-faint)',
                    'font-size': 'var(--fs-sm)',
                  }}
                >
                  No models match "{query()}"
                </div>
              }
            >
              <For each={grouped()}>
                {([provider, models]) => (
                  <div>
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        'font-weight': '700',
                        'letter-spacing': '0.06em',
                        'text-transform': 'uppercase',
                        color: 'var(--fg-faint)',
                        padding: '4px 8px 2px',
                      }}
                    >
                      {provider}
                    </div>
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                      <For each={models}>
                        {(m) => {
                          const idx = () => flatList().indexOf(m)
                          const isSelected = () => props.value === m.id
                          const isHighlighted = () => highlight() === idx()
                          return (
                            <button
                              type="button"
                              role="option"
                              id={`${props.id}-opt-${idx()}`}
                              data-idx={idx()}
                              aria-selected={isSelected() ? 'true' : 'false'}
                              onClick={() => selectModel(m.id)}
                              onMouseEnter={() => setHighlight(idx())}
                              style={{
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '3px',
                                padding: '8px 10px',
                                'border-radius': 'var(--r-sm)',
                                border: isHighlighted()
                                  ? '1px solid var(--accent-border)'
                                  : '1px solid transparent',
                                background: isHighlighted()
                                  ? 'var(--accent-soft)'
                                  : isSelected()
                                    ? 'var(--bg-surface)'
                                    : 'transparent',
                                cursor: 'pointer',
                                'text-align': 'left',
                                width: '100%',
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  'align-items': 'center',
                                  gap: '6px',
                                  'flex-wrap': 'wrap',
                                }}
                              >
                                <span
                                  style={{
                                    'font-family': 'var(--font-mono)',
                                    'font-size': 'var(--fs-xs)',
                                    'font-weight': '600',
                                    color: 'var(--fg)',
                                    'word-break': 'break-all',
                                  }}
                                >
                                  {m.id}
                                </span>
                                <Show when={isSelected()}>
                                  <span style={{ color: 'var(--ok)', 'font-size': '11px' }}>✓</span>
                                </Show>
                                <span
                                  style={{
                                    'font-size': 'var(--fs-2xs)',
                                    padding: '1px 6px',
                                    'border-radius': 'var(--r-full)',
                                    background: 'var(--bg-surface)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--fg-subtle)',
                                    'font-weight': '600',
                                  }}
                                >
                                  {m.provider}
                                </span>
                              </div>
                              <div
                                style={{
                                  display: 'flex',
                                  gap: '6px',
                                  'align-items': 'center',
                                  'flex-wrap': 'wrap',
                                }}
                              >
                                <span
                                  style={{
                                    'font-size': 'var(--fs-2xs)',
                                    color: 'var(--fg-faint)',
                                    'font-family': 'var(--font-mono)',
                                  }}
                                >
                                  {m.context} ctx
                                </span>
                                <span
                                  style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}
                                >
                                  ·
                                </span>
                                <span
                                  style={{
                                    'font-size': 'var(--fs-2xs)',
                                    color: 'var(--fg-faint)',
                                    'font-family': 'var(--font-mono)',
                                  }}
                                >
                                  {m.pricing} /1k
                                </span>
                                <For each={m.capabilities}>
                                  {(cap) => (
                                    <span
                                      style={{
                                        'font-size': '9px',
                                        padding: '1px 5px',
                                        'border-radius': 'var(--r-full)',
                                        background:
                                          cap === 'coding'
                                            ? 'var(--ok-soft)'
                                            : cap === 'reasoning'
                                              ? 'var(--accent-soft)'
                                              : cap === 'vision'
                                                ? 'var(--warn-soft)'
                                                : 'var(--bg-active)',
                                        border: `1px solid ${cap === 'coding' ? 'var(--ok-border)' : cap === 'reasoning' ? 'var(--accent-border)' : cap === 'vision' ? 'var(--warn-border)' : 'var(--border)'}`,
                                        color:
                                          cap === 'coding'
                                            ? 'var(--ok)'
                                            : cap === 'reasoning'
                                              ? 'var(--accent)'
                                              : cap === 'vision'
                                                ? 'var(--warn)'
                                                : 'var(--fg-subtle)',
                                        'font-weight': '600',
                                        'text-transform': 'uppercase',
                                        'letter-spacing': '0.04em',
                                      }}
                                    >
                                      {cap}
                                    </span>
                                  )}
                                </For>
                              </div>
                            </button>
                          )
                        }}
                      </For>
                    </div>
                  </div>
                )}
              </For>
            </Show>

            {/* Custom option */}
            <div
              style={{
                'border-top': '1px solid var(--border)',
                'margin-top': '4px',
                'padding-top': '6px',
              }}
            >
              <button
                type="button"
                role="option"
                id={`${props.id}-opt-${flatList().length}`}
                data-idx={flatList().length}
                aria-selected="false"
                onClick={() => {
                  setCustomMode(true)
                  setCustomValue(query().trim() || props.value)
                  setOpen(false)
                  queueMicrotask(() => customInputRef?.focus())
                }}
                onMouseEnter={() => setHighlight(flatList().length)}
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '8px',
                  padding: '8px 10px',
                  'border-radius': 'var(--r-sm)',
                  border:
                    highlight() === flatList().length
                      ? '1px solid var(--accent-border)'
                      : '1px solid transparent',
                  background:
                    highlight() === flatList().length ? 'var(--accent-soft)' : 'transparent',
                  cursor: 'pointer',
                  width: '100%',
                  'text-align': 'left',
                }}
              >
                <span
                  style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '600', color: 'var(--fg)' }}
                >
                  ✎ Custom
                </span>
                <span style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-faint)' }}>
                  — enter any model ID
                </span>
              </button>
            </div>
          </div>
        </Show>

        <Show when={customMode()}>
          <div
            style={{
              display: 'flex',
              gap: '8px',
              'align-items': 'center',
              'margin-top': '8px',
              padding: '8px',
              background: 'var(--bg-app)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
            }}
          >
            <input
              ref={(el) => (customInputRef = el)}
              class="input"
              value={customValue()}
              onInput={(e) => setCustomValue(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleCustomConfirm()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setCustomMode(false)
                }
              }}
              placeholder="provider/model-id — e.g. openrouter/anthropic/claude-sonnet-4"
              spellcheck={false}
              autocomplete="off"
              aria-label={`${props.label} custom value`}
              style={{ flex: '1' }}
            />
            <button
              type="button"
              class="btn btn-solid"
              onClick={handleCustomConfirm}
              style={{ padding: '7px 12px', 'font-size': 'var(--fs-sm)', 'min-height': '36px' }}
            >
              Use
            </button>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setCustomMode(false)}
              style={{ padding: '7px 10px', 'font-size': 'var(--fs-sm)' }}
            >
              Cancel
            </button>
          </div>
        </Show>

        <span
          class="settings-hint"
          style={{ display: 'block', 'margin-top': customMode() ? '6px' : '4px' }}
        >
          {props.id === 'settings-model'
            ? 'Primary model for turns. Format: provider/model-id.'
            : 'Used for context compaction and summaries.'}
        </span>
      </div>
    </div>
  )
}
