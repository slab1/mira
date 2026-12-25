import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js'
import type { AppStore } from '../stores/app'
import type { ChangeEntry } from '../api/client'
import { fetchChanges, revertChange } from '../features/changes'
import { DiffViewer } from './MessagePart'
import { TerminalView } from './TerminalView'
import { WorkspaceExplorer } from './WorkspaceExplorer'
import { toast } from './Toast'
import {
  WORKBENCH_TABS,
  filterQuickChanges,
  formatChangeActionText,
  type WorkbenchTab,
} from './workspaceHelpers'

export function CodingWorkbenchPane(props: {
  store: AppStore
  tab: WorkbenchTab
  onSelectTab: (tab: WorkbenchTab) => void
  onClose: () => void
  onOpenFullChanges: () => void
  cwd?: string
  projectId?: string
  sessionId?: string
  globalSearch?: string
  requestedPath?: string | null
  onRequestedPathHandled?: () => void
  isMobile?: boolean
  onAttachToChat: (path: string) => void
}) {
  const [changes, setChanges] = createSignal<ChangeEntry[]>([])
  const [changesLoading, setChangesLoading] = createSignal(false)
  const [changesError, setChangesError] = createSignal('')
  const [changeQuery, setChangeQuery] = createSignal('')
  const [selectedChangeId, setSelectedChangeId] = createSignal<string | null>(null)
  const [confirmRevertId, setConfirmRevertId] = createSignal<string | null>(null)
  const [revertingId, setRevertingId] = createSignal<string | null>(null)

  const loadRecentChanges = async () => {
    setChangesLoading(true)
    setChangesError('')
    try {
      const list = await fetchChanges({ limit: 50 })
      setChanges(list)
      if (!selectedChangeId() && list.length > 0) {
        setSelectedChangeId(list[0]!.id)
      }
    } catch (err) {
      setChangesError(err instanceof Error ? err.message : 'Failed to load workspace changes')
    } finally {
      setChangesLoading(false)
    }
  }

  createEffect(() => {
    if (props.tab === 'changes') {
      void loadRecentChanges()
    }
  })

  onMount(() => {
    const unsub = props.store.subscribeBus((ev) => {
      if ((ev.type === 'file.edited' || ev.type === 'session.updated') && props.tab === 'changes') {
        void loadRecentChanges()
      }
    })
    onCleanup(unsub)
  })

  const filteredChanges = createMemo(() =>
    filterQuickChanges(changes(), changeQuery(), props.sessionId),
  )

  const selectedChange = createMemo(
    () =>
      filteredChanges().find((c) => c.id === selectedChangeId()) ?? filteredChanges()[0] ?? null,
  )

  const handleRevert = async (entry: ChangeEntry) => {
    setRevertingId(entry.id)
    setConfirmRevertId(null)
    try {
      const res = await revertChange(entry.id)
      toast.success(
        res.action === 'deleted'
          ? `Removed created file ${res.path}`
          : `Restored ${res.path} to pre-change snapshot`,
      )
      await loadRecentChanges()
    } catch (err) {
      toast.error(`Rewind failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setRevertingId(null)
    }
  }

  const paneContent = (
    <aside
      data-slot="coding-workbench-pane"
      aria-label="Coding workbench"
      style={{
        width: props.isMobile ? 'min(92vw, 440px)' : 'clamp(340px, 36vw, 480px)',
        height: '100%',
        background: 'var(--bg-canvas)',
        'border-left': '1px solid var(--border)',
        display: 'flex',
        'flex-direction': 'column',
        'flex-shrink': '0',
        'min-width': '0',
        overflow: 'hidden',
      }}
    >
      {/* Workbench Header + Underline Switcher */}
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          padding: '0 10px 0 12px',
          'border-bottom': '1px solid var(--border)',
          background: 'var(--bg-app)',
          'flex-shrink': '0',
          gap: '8px',
        }}
      >
        <div
          role="tablist"
          aria-label="Workbench tools"
          style={{ display: 'flex', 'align-items': 'center', gap: '2px', 'min-width': '0' }}
        >
          <For each={WORKBENCH_TABS}>
            {(item) => {
              const active = () => props.tab === item.id
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active() ? 'true' : 'false'}
                  title={item.desc}
                  onClick={() => props.onSelectTab(item.id)}
                  style={{
                    padding: '10px 10px',
                    background: 'transparent',
                    border: 'none',
                    'border-bottom': active() ? '2px solid var(--accent)' : '2px solid transparent',
                    color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                    'font-size': '12.5px',
                    'font-weight': active() ? '700' : '500',
                    cursor: 'pointer',
                    'white-space': 'nowrap',
                    'min-height': '40px',
                  }}
                >
                  {item.label}
                </button>
              )
            }}
          </For>
        </div>

        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-shrink': '0' }}>
          <Show when={!props.isMobile}>
            <span class="kbd" style={{ 'font-size': '10px' }}>
              ⌘J
            </span>
          </Show>
          <button
            type="button"
            onClick={() => props.onClose()}
            aria-label="Close coding workbench"
            title="Close workbench (⌘J)"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--fg-muted)',
              cursor: 'pointer',
              width: '32px',
              height: '32px',
              display: 'grid',
              'place-items': 'center',
              'border-radius': '6px',
              'font-size': '14px',
            }}
          >
            ✕
          </button>
        </div>
      </div>

      {/* Workbench Body */}
      <div
        style={{
          flex: '1',
          display: 'flex',
          'flex-direction': 'column',
          overflow: 'hidden',
          'min-height': '0',
        }}
      >
        {/* 1. FILES */}
        <Show when={props.tab === 'files'}>
          <WorkspaceExplorer
            cwd={props.cwd}
            sessionId={props.sessionId}
            globalSearch={props.globalSearch}
            requestedPath={props.requestedPath}
            onRequestedPathHandled={props.onRequestedPathHandled}
            isMobile={true}
            onAttachToChat={props.onAttachToChat}
            onOpenChanges={() => props.onSelectTab('changes')}
          />
        </Show>

        {/* 2. CHANGES */}
        <Show when={props.tab === 'changes'}>
          <div
            style={{
              flex: '1',
              display: 'flex',
              'flex-direction': 'column',
              overflow: 'hidden',
              'min-height': '0',
            }}
          >
            <div
              style={{
                padding: '10px 12px',
                'border-bottom': '1px solid var(--border)',
                display: 'flex',
                'align-items': 'center',
                gap: '8px',
                background: 'var(--bg-canvas)',
                'flex-shrink': '0',
              }}
            >
              <input
                type="search"
                aria-label="Filter changed files"
                placeholder="Filter diffs by path…"
                value={changeQuery()}
                onInput={(e) => setChangeQuery(e.currentTarget.value)}
                style={{
                  flex: '1',
                  'min-width': '0',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  'border-radius': '7px',
                  padding: '6px 9px',
                  color: 'var(--fg)',
                  'font-size': '12px',
                }}
              />
              <button
                type="button"
                onClick={() => void loadRecentChanges()}
                disabled={changesLoading()}
                class="btn btn-ghost"
                style={{
                  padding: '5px 9px',
                  'font-size': '11.5px',
                  border: '1px solid var(--border)',
                  'border-radius': '7px',
                  'min-height': '30px',
                }}
              >
                {changesLoading() ? 'Loading…' : 'Refresh'}
              </button>
              <button
                type="button"
                onClick={() => props.onOpenFullChanges()}
                class="btn btn-ghost"
                title="Open workspace-wide Changes audit ledger & verification manifests"
                aria-label="Open full workspace Changes audit ledger"
                style={{
                  padding: '5px 9px',
                  'font-size': '11.5px',
                  color: 'var(--accent)',
                  'min-height': '30px',
                }}
              >
                Audit ledger →
              </button>
            </div>

            <div
              style={{
                flex: '1',
                overflow: 'auto',
                padding: '10px 12px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              }}
            >
              <Show when={changesError()}>
                <div
                  role="alert"
                  style={{
                    padding: '10px 12px',
                    'border-radius': '8px',
                    border: '1px solid var(--danger-border)',
                    background: 'var(--danger-soft)',
                    color: 'var(--danger)',
                    'font-size': '12px',
                  }}
                >
                  {changesError()}
                </div>
              </Show>

              <Show when={!changesLoading() && filteredChanges().length === 0}>
                <div
                  style={{
                    padding: '24px 14px',
                    'text-align': 'center',
                    border: '1px solid var(--border)',
                    'border-radius': '10px',
                    background: 'var(--bg-surface)',
                    color: 'var(--fg-muted)',
                    'font-size': '12.5px',
                  }}
                >
                  {changeQuery().trim()
                    ? `No changes matching "${changeQuery().trim()}".`
                    : 'No file edits recorded yet. Changes appear here as Mira edits files.'}
                </div>
              </Show>

              <Show when={filteredChanges().length > 0}>
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                  <For each={filteredChanges().slice(0, 20)}>
                    {(entry) => {
                      const active = () => selectedChange()?.id === entry.id
                      return (
                        <button
                          type="button"
                          onClick={() => setSelectedChangeId(entry.id)}
                          aria-pressed={active() ? 'true' : 'false'}
                          style={{
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '2px',
                            padding: '8px 10px',
                            'border-radius': '8px',
                            border: active()
                              ? '1px solid var(--accent-border)'
                              : '1px solid var(--border)',
                            background: active() ? 'var(--accent-soft)' : 'var(--bg-surface)',
                            color: 'var(--fg)',
                            cursor: 'pointer',
                            'text-align': 'left',
                            width: '100%',
                          }}
                        >
                          <div
                            style={{
                              'font-size': '12px',
                              'font-weight': '600',
                              'font-family': 'var(--font-mono)',
                              color: active() ? 'var(--accent)' : 'var(--fg)',
                              overflow: 'hidden',
                              'text-overflow': 'ellipsis',
                              'white-space': 'nowrap',
                            }}
                          >
                            {entry.path}
                          </div>
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              'font-size': '11px',
                              color: 'var(--fg-subtle)',
                            }}
                          >
                            <span>{formatChangeActionText(entry)}</span>
                            <span
                              class="tabular-nums"
                              style={{ 'font-family': 'var(--font-mono)' }}
                            >
                              {entry.createdAt
                                ? new Date(entry.createdAt).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : ''}
                            </span>
                          </div>
                        </button>
                      )
                    }}
                  </For>
                </div>

                <Show when={selectedChange()}>
                  {(cur) => (
                    <div
                      style={{
                        border: '1px solid var(--border)',
                        'border-radius': '10px',
                        background: 'var(--bg-surface)',
                        overflow: 'hidden',
                        display: 'flex',
                        'flex-direction': 'column',
                      }}
                    >
                      <div
                        style={{
                          padding: '8px 10px',
                          'border-bottom': '1px solid var(--border)',
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                          gap: '8px',
                        }}
                      >
                        <span
                          style={{
                            'font-size': '11.5px',
                            'font-family': 'var(--font-mono)',
                            'font-weight': '600',
                            color: 'var(--fg)',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {cur().path}
                        </span>
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '6px',
                            'flex-shrink': '0',
                          }}
                        >
                          <button
                            type="button"
                            class="btn btn-ghost"
                            onClick={() => props.onAttachToChat(cur().path)}
                            style={{
                              padding: '3px 7px',
                              'font-size': '11px',
                              'min-height': '26px',
                            }}
                          >
                            @Attach
                          </button>
                          <Show
                            when={confirmRevertId() === cur().id}
                            fallback={
                              <button
                                type="button"
                                class="btn btn-ghost"
                                disabled={revertingId() === cur().id}
                                onClick={() => setConfirmRevertId(cur().id)}
                                style={{
                                  padding: '3px 7px',
                                  'font-size': '11px',
                                  color: 'var(--danger)',
                                  'min-height': '26px',
                                }}
                              >
                                Rewind
                              </button>
                            }
                          >
                            <button
                              type="button"
                              class="btn btn-solid"
                              disabled={revertingId() === cur().id}
                              onClick={() => void handleRevert(cur())}
                              style={{
                                padding: '3px 8px',
                                'font-size': '11px',
                                background: 'var(--danger)',
                                'min-height': '26px',
                              }}
                            >
                              {revertingId() === cur().id ? 'Rewinding…' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              class="btn btn-ghost"
                              onClick={() => setConfirmRevertId(null)}
                              style={{
                                padding: '3px 7px',
                                'font-size': '11px',
                                'min-height': '26px',
                              }}
                            >
                              Cancel
                            </button>
                          </Show>
                        </div>
                      </div>
                      <div style={{ 'max-height': '320px', overflow: 'auto', padding: '6px' }}>
                        <DiffViewer
                          diff={cur().diff}
                          path={cur().path}
                          before={cur().before}
                          after={cur().after ?? undefined}
                        />
                      </div>
                    </div>
                  )}
                </Show>
              </Show>
            </div>
          </div>
        </Show>

        {/* 3. TERMINAL */}
        <Show when={props.tab === 'terminal'}>
          <div
            style={{
              flex: '1',
              display: 'flex',
              'flex-direction': 'column',
              padding: '10px',
              'min-height': '0',
            }}
          >
            <TerminalView
              open={props.tab === 'terminal'}
              cwd={props.cwd}
              projectId={props.projectId}
            />
          </div>
        </Show>
      </div>
    </aside>
  )

  return (
    <Show
      when={!props.isMobile}
      fallback={
        <div
          role="presentation"
          onClick={() => props.onClose()}
          style={{
            position: 'fixed',
            inset: '0',
            background: 'rgba(0, 0, 0, 0.7)',
            'z-index': 'var(--z-modal)',
            display: 'flex',
            'justify-content': 'flex-end',
          }}
        >
          <div
            role="presentation"
            onClick={(e) => e.stopPropagation()}
            style={{ height: '100%', display: 'flex' }}
          >
            {paneContent}
          </div>
        </div>
      }
    >
      {paneContent}
    </Show>
  )
}
