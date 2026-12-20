import { createSignal, createEffect, createMemo, For, Show } from 'solid-js'
import type { SettingsStore } from '../stores/settings'
import type { AppStore } from '../stores/app'
import type { CommandEntry } from '../api/client'
import {
  fuzzyScore,
  filterCommands,
  buildPaletteItems,
  type PaletteEntry,
} from './commandHelpers'

export { fuzzyScore, filterCommands, buildPaletteItems, type PaletteEntry }

// ── Global palette (Ctrl+K / Ctrl+P / :) ───────────────────────────

export function CommandPalette(props: {
  settings: SettingsStore
  open: boolean
  onClose: () => void
  onInsert: (text: string) => void
  initialQuery?: string
  store?: AppStore
  files?: string[]
  onNavigateView?: (workspace: string, subTab?: string) => void
  onSelectSession?: (sessionId: string) => void
  onOpenFile?: (path: string) => void
  onOpenTrace?: () => void
  onOpenHelp?: () => void
}) {
  const [query, setQuery] = createSignal('')
  const [selected, setSelected] = createSignal(0)
  let inputRef: HTMLInputElement | undefined
  let listRef: HTMLDivElement | undefined

  const commands = () => props.settings.allCommands()
  const filtered = createMemo(() =>
    buildPaletteItems({
      query: query(),
      commands: commands(),
      sessions: props.store?.state.sessions,
      files: props.files,
      includeViews: Boolean(props.onNavigateView || props.store),
      onNavigateView: props.onNavigateView,
      onOpenTrace: props.onOpenTrace,
      onOpenHelp: props.onOpenHelp,
      onSetTheme: (t) => props.settings.setTheme(t),
    }),
  )

  createEffect(() => {
    if (props.open) {
      setQuery(props.initialQuery ?? '')
      setSelected(0)
      queueMicrotask(() => inputRef?.focus())
      if (commands().length === 0) void props.settings.loadAll()
    }
  })

  createEffect(() => {
    const len = filtered().length
    if (len === 0) {
      setSelected(0)
    } else if (selected() >= len || selected() < 0) {
      setSelected(0)
    }
  })

  createEffect(() => {
    if (!props.open) return
    const idx = selected()
    const el = listRef?.querySelector(`[data-palette-idx="${idx}"]`) as HTMLElement | null
    el?.scrollIntoView?.({ block: 'nearest' })
  })

  const activateItem = (item: PaletteEntry) => {
    if (item.kind === 'command') {
      props.onInsert(item.command.name + ' ')
      props.onClose()
      return
    }
    if (item.kind === 'view') {
      if (props.onNavigateView) {
        props.onNavigateView(item.view.workspace, item.view.subTab)
      } else if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mira:navigate-workspace', {
            detail: { workspace: item.view.workspace, subTab: item.view.subTab },
          }),
        )
      }
      props.onClose()
      return
    }
    if (item.kind === 'action') {
      item.run()
      props.onClose()
      return
    }
    if (item.kind === 'session') {
      if (props.onSelectSession) {
        props.onSelectSession(item.sessionId)
      } else {
        void props.store?.selectSession(item.sessionId)
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('mira:navigate-workspace', {
              detail: { workspace: 'work', subTab: 'chat' },
            }),
          )
        }
      }
      props.onClose()
      return
    }
    if (item.kind === 'file') {
      if (props.onOpenFile) {
        props.onOpenFile(item.path)
      } else if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mira:navigate-workspace', {
            detail: { workspace: 'work', subTab: 'files', filePath: item.path },
          }),
        )
      }
      props.onClose()
    }
  }

  // Keyboard nav inside palette
  const onKeyDown = (e: KeyboardEvent) => {
    const list = filtered()
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (list.length === 0) return
      setSelected((i) => (i + 1 >= list.length ? 0 : i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (list.length === 0) return
      setSelected((i) => (i - 1 < 0 ? list.length - 1 : i - 1))
    } else if (e.key === 'Home' && list.length > 0) {
      e.preventDefault()
      setSelected(0)
    } else if (e.key === 'End' && list.length > 0) {
      e.preventDefault()
      setSelected(list.length - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = list[selected()] ?? list[0]
      if (item) activateItem(item)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (query()) {
        setQuery('')
        setSelected(0)
      } else {
        props.onClose()
      }
    }
  }

  const activeOptionId = () => {
    const list = filtered()
    const item = list[selected()]
    return item ? `palette-opt-${selected()}` : undefined
  }

  return (
    <Show when={props.open}>
      <div
        class="palette-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose()
        }}
      >
        <div
          class="palette"
          role="dialog"
          aria-modal="true"
          aria-label="Command palette"
          onClick={(e) => e.stopPropagation()}
        >
          <div class="palette-input-wrap">
            <span aria-hidden="true" style={{ color: 'var(--fg-faint)', 'font-size': '14px' }}>
              ⌘
            </span>
            <input
              ref={inputRef}
              class="palette-input"
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value)
                setSelected(0)
              }}
              onKeyDown={onKeyDown}
              placeholder="Search commands, views, sessions, or @files…"
              aria-label="Search commands"
              aria-controls="mira-palette-listbox"
              aria-activedescendant={activeOptionId()}
              spellcheck={false}
              autocomplete="off"
            />
            <Show when={query()}>
              <button
                type="button"
                aria-label="Clear command search"
                onClick={() => {
                  setQuery('')
                  setSelected(0)
                  inputRef?.focus()
                }}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--fg-muted)',
                  cursor: 'pointer',
                  padding: '2px 5px',
                  'border-radius': '4px',
                  'font-size': '12px',
                  'line-height': '1',
                }}
              >
                ✕
              </button>
            </Show>
            <span class="palette-kbd">ESC</span>
          </div>

          <div
            ref={listRef}
            id="mira-palette-listbox"
            class="palette-list"
            role="listbox"
            aria-label="Commands"
          >
            <Show
              when={filtered().length > 0}
              fallback={
                <Show
                  when={props.settings.state.loading}
                  fallback={
                    <div class="palette-empty">
                      No matches for “{query()}”. Try{' '}
                      <code style={{ 'font-family': 'var(--font-mono)' }}>/</code> commands,{' '}
                      <code style={{ 'font-family': 'var(--font-mono)' }}>&gt;</code> views, or{' '}
                      <code style={{ 'font-family': 'var(--font-mono)' }}>@</code> files.
                    </div>
                  }
                >
                  <div class="palette-empty">Loading commands…</div>
                </Show>
              }
            >
              <For each={filtered()}>
                {(item, i) => (
                  <button
                    id={`palette-opt-${i()}`}
                    type="button"
                    role="option"
                    data-palette-idx={i()}
                    aria-selected={selected() === i() ? 'true' : 'false'}
                    class="palette-item"
                    onMouseEnter={() => setSelected(i())}
                    onClick={() => activateItem(item)}
                  >
                    <span
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '2px',
                        'min-width': '0',
                      }}
                    >
                      <span
                        class="palette-item-name"
                        style={{
                          'font-family':
                            item.kind === 'command' || item.kind === 'file'
                              ? 'var(--font-mono)'
                              : 'var(--font-sans)',
                        }}
                      >
                        {item.title}
                      </span>
                      <Show when={item.subtitle}>
                        <span class="palette-item-desc">{item.subtitle}</span>
                      </Show>
                    </span>
                    <span
                      style={{
                        display: 'flex',
                        gap: '8px',
                        'align-items': 'center',
                        'flex-shrink': '0',
                      }}
                    >
                      <span
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          'font-family': 'var(--font-mono)',
                          color: 'var(--fg-faint)',
                        }}
                      >
                        {item.category}
                      </span>
                      <span class="palette-kbd">{item.hint}</span>
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </div>

          <div
            style={{
              padding: '8px 12px',
              'border-top': '1px solid var(--border)',
              display: 'flex',
              gap: '8px',
              'align-items': 'center',
              'font-size': 'var(--fs-2xs)',
              color: 'var(--fg-faint)',
            }}
          >
            <span>
              <span class="kbd">↑↓</span> navigate
            </span>
            <span>·</span>
            <span>
              <span class="kbd">↵</span> run
            </span>
            <span>·</span>
            <span>
              <span class="kbd">/</span> cmd · <span class="kbd">&gt;</span> view ·{' '}
              <span class="kbd">@</span> file
            </span>
            <span style={{ 'margin-left': 'auto', 'font-family': 'var(--font-mono)' }}>
              {filtered().length} results
            </span>
          </div>
        </div>
      </div>
    </Show>
  )
}

// ── Inline slash autocomplete (for ChatView composer) ──────────────

export function SlashAutocomplete(props: {
  query: string
  commands: CommandEntry[]
  selected?: number
  loading?: boolean
  onSelect: (name: string) => void
  onClose: () => void
}) {
  const filtered = () => filterCommands(props.query, props.commands)
  const selected = () => props.selected ?? 0
  let listRef: HTMLDivElement | undefined

  createEffect(() => {
    const idx = selected()
    const el = listRef?.querySelector(`[data-slash-idx="${idx}"]`) as HTMLElement | null
    el?.scrollIntoView?.({ block: 'nearest' })
  })

  return (
    <Show when={props.query.startsWith('/')}>
      <div class="slash-dropdown" role="listbox" aria-label="Slash commands">
        <Show
          when={filtered().length > 0}
          fallback={
            <div class="palette-empty" style={{ padding: '12px' }}>
              {props.loading ? 'Loading slash commands…' : `No commands match “${props.query}”.`}
            </div>
          }
        >
          <div ref={listRef} class="slash-list">
            <For each={filtered().slice(0, 8)}>
              {(cmd, i) => (
                <button
                  type="button"
                  role="option"
                  data-slash-idx={i()}
                  aria-selected={selected() === i() ? 'true' : 'false'}
                  class="slash-item"
                  onClick={() => props.onSelect(cmd.name)}
                >
                  <span
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '1px',
                      'min-width': '0',
                      'text-align': 'left',
                    }}
                  >
                    <span
                      style={{
                        'font-family': 'var(--font-mono)',
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                        color: 'var(--fg)',
                      }}
                    >
                      {cmd.name}
                    </span>
                    <Show when={cmd.description}>
                      <span
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-subtle)',
                          'white-space': 'nowrap',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'max-width': '36ch',
                        }}
                      >
                        {cmd.description}
                      </span>
                    </Show>
                  </span>
                  <span
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      'font-family': 'var(--font-mono)',
                      color: 'var(--fg-faint)',
                      'flex-shrink': '0',
                    }}
                  >
                    {cmd.source}
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>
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
            <span class="kbd">Tab</span> complete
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
