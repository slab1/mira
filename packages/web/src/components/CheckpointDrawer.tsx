import { For, Show, createEffect, createSignal } from 'solid-js'
import {
  api,
  type CheckpointDTO,
  type CheckpointDiffItem,
} from '../api/client'
import { DiffViewer } from './MessagePart'
import { toast } from './Toast'

function kindBadgeStyle(kind: CheckpointDTO['kind']) {
  if (kind === 'pre-restore') {
    return {
      color: 'var(--warn)',
      background: 'var(--warn-soft)',
      border: '1px solid var(--warn-border)',
      label: 'safety backup',
    }
  }
  if (kind === 'auto') {
    return {
      color: 'var(--fg-muted)',
      background: 'var(--bg-app)',
      border: '1px solid var(--border)',
      label: 'auto',
    }
  }
  return {
    color: 'var(--accent)',
    background: 'var(--accent-soft)',
    border: '1px solid var(--accent-border)',
    label: 'checkpoint',
  }
}

export function CheckpointDrawer(props: {
  sessionId: string
  onRestored?: () => void | Promise<void>
  onSelectSession?: (id: string) => void
  onRefreshSessions?: () => void
  onClose: () => void
}) {
  const [checkpoints, setCheckpoints] = createSignal<CheckpointDTO[]>([])
  const [loading, setLoading] = createSignal(false)
  const [creating, setCreating] = createSignal(false)
  const [label, setLabel] = createSignal('')
  const [note, setNote] = createSignal('')
  const [busyId, setBusyId] = createSignal<string | null>(null)
  const [expandedId, setExpandedId] = createSignal<string | null>(null)
  const [diffsById, setDiffsById] = createSignal<Record<string, CheckpointDiffItem[]>>({})
  const [loadingDiffId, setLoadingDiffId] = createSignal<string | null>(null)

  const loadCheckpoints = async () => {
    if (!props.sessionId) return
    setLoading(true)
    try {
      const list = await api.listCheckpoints(props.sessionId)
      setCheckpoints(list)
    } catch (e) {
      toast.error(`Failed to load checkpoints: ${(e as Error).message}`)
    } finally {
      setLoading(false)
    }
  }

  createEffect(() => {
    void props.sessionId
    setExpandedId(null)
    setDiffsById({})
    void loadCheckpoints()
  })

  const handleCreate = async (e?: Event) => {
    e?.preventDefault()
    if (!props.sessionId || creating()) return
    setCreating(true)
    try {
      const created = await api.createCheckpoint(props.sessionId, {
        label: label().trim() || undefined,
        note: note().trim() || undefined,
        kind: 'manual',
      })
      setLabel('')
      setNote('')
      toast.success(`Saved checkpoint "${created.label}"`)
      await loadCheckpoints()
    } catch (err) {
      toast.error(`Create checkpoint failed: ${(err as Error).message}`)
    } finally {
      setCreating(false)
    }
  }

  const toggleInspect = async (chkId: string) => {
    if (expandedId() === chkId) {
      setExpandedId(null)
      return
    }
    setExpandedId(chkId)
    setLoadingDiffId(chkId)
    try {
      const res = await api.getCheckpoint(props.sessionId, chkId, true)
      setDiffsById((prev) => ({ ...prev, [chkId]: res.diffs ?? [] }))
    } catch (err) {
      toast.error(`Inspect failed: ${(err as Error).message}`)
    } finally {
      setLoadingDiffId(null)
    }
  }

  const handleRestore = async (chk: CheckpointDTO, restoreConversation: boolean) => {
    if (!props.sessionId || busyId()) return
    setBusyId(chk.id)
    try {
      const res = await api.restoreCheckpoint(props.sessionId, chk.id, {
        restoreFiles: true,
        restoreConversation,
        createSafetyCheckpoint: true,
      })
      const fileCount = res.restoredFiles.length + res.removedFiles.length
      toast.success(
        `Restored "${chk.label}" (${fileCount} file${fileCount === 1 ? '' : 's'}${
          restoreConversation ? `, ${res.messagesDeleted} later msg(s) trimmed` : ', chat kept'
        })`,
      )
      await props.onRestored?.()
      await loadCheckpoints()
    } catch (err) {
      toast.error(`Restore failed: ${(err as Error).message}`)
    } finally {
      setBusyId(null)
    }
  }

  const handleBranch = async (chk: CheckpointDTO) => {
    if (!props.sessionId || busyId()) return
    setBusyId(chk.id)
    try {
      const res = await api.branchFromCheckpoint(props.sessionId, chk.id, {
        hypothesisLabel: `From: ${chk.label}`,
      })
      toast.success(`Branched from checkpoint "${chk.label}"`)
      props.onRefreshSessions?.()
      props.onSelectSession?.(res.id)
    } catch (err) {
      toast.error(`Branch failed: ${(err as Error).message}`)
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (chk: CheckpointDTO) => {
    if (!props.sessionId || busyId()) return
    setBusyId(chk.id)
    try {
      await api.deleteCheckpoint(props.sessionId, chk.id)
      toast.success(`Deleted checkpoint "${chk.label}"`)
      await loadCheckpoints()
    } catch (err) {
      toast.error(`Delete failed: ${(err as Error).message}`)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div
      role="region"
      aria-label="Session Checkpoints"
      style={{
        display: 'flex',
        'flex-direction': 'column',
        background: 'var(--bg-app)',
        'border-bottom': '1px solid var(--border)',
        'max-height': '64vh',
        overflow: 'auto',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          padding: '10px 14px',
          'border-bottom': '1px solid var(--border)',
          gap: '10px',
          'flex-wrap': 'wrap',
        }}
      >
        <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
          <span style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '700', color: 'var(--fg)' }}>
            ⚑ Checkpoints
          </span>
          <span
            class="tabular-nums"
            style={{
              'font-size': 'var(--fs-2xs)',
              'font-family': 'var(--font-mono)',
              color: 'var(--fg-subtle)',
              padding: '2px 7px',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-sm)',
            }}
          >
            {checkpoints().length} saved
          </span>
        </div>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => void loadCheckpoints()}
            disabled={loading()}
            style={{ padding: '4px 9px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)' }}
          >
            {loading() ? 'Loading…' : '↻ Refresh'}
          </button>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => props.onClose()}
            aria-label="Close checkpoints"
            style={{ padding: '4px 9px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)' }}
          >
            ✕ Close
          </button>
        </div>
      </div>

      {/* Body */}
      <div style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
        {/* Concept note: Checkpoint vs Branch */}
        <div
          style={{
            padding: '8px 11px',
            background: 'var(--bg-surface)',
            border: '1px solid var(--border)',
            'border-radius': 'var(--r-md)',
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-muted)',
            'line-height': '1.5',
          }}
        >
          <strong style={{ color: 'var(--fg)' }}>Checkpoints</strong> bookmark your current timeline (files, chat boundary &amp; todos) so you can restore safely anytime.{' '}
          <strong style={{ color: 'var(--fg)' }}>Branches</strong> fork a parallel child session to explore alternatives and merge results back.
        </div>

        {/* Create Checkpoint Form */}
        <form
          onSubmit={handleCreate}
          style={{
            display: 'flex',
            gap: '8px',
            'flex-wrap': 'wrap',
            'align-items': 'center',
          }}
        >
          <input
            type="text"
            value={label()}
            onInput={(e) => setLabel(e.currentTarget.value)}
            placeholder="Checkpoint label (e.g. Before auth refactor)…"
            style={{
              flex: '1',
              'min-width': '180px',
              padding: '6px 10px',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-sm)',
              color: 'var(--fg)',
              'font-size': 'var(--fs-xs)',
            }}
          />
          <input
            type="text"
            value={note()}
            onInput={(e) => setNote(e.currentTarget.value)}
            placeholder="Optional note…"
            style={{
              flex: '1',
              'min-width': '140px',
              padding: '6px 10px',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-sm)',
              color: 'var(--fg)',
              'font-size': 'var(--fs-xs)',
            }}
          />
          <button
            type="submit"
            class="btn btn-solid"
            disabled={creating()}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            {creating() ? 'Saving…' : '⚑ Save Checkpoint'}
          </button>
        </form>

        {/* Checkpoints List */}
        <Show
          when={checkpoints().length > 0}
          fallback={
            <div
              style={{
                padding: '16px',
                border: '1px dashed var(--border-strong)',
                'border-radius': 'var(--r-md)',
                color: 'var(--fg-faint)',
                'font-size': 'var(--fs-xs)',
                'text-align': 'center',
              }}
            >
              {loading() ? 'Loading checkpoints…' : 'No checkpoints saved in this session yet.'}
            </div>
          }
        >
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <For each={checkpoints()}>
              {(chk) => {
                const badge = () => kindBadgeStyle(chk.kind)
                const isExpanded = () => expandedId() === chk.id
                const diffs = () => diffsById()[chk.id] ?? []
                const changedDiffs = () => diffs().filter((d) => d.status !== 'unchanged')
                const busy = () => busyId() === chk.id
                return (
                  <div
                    class="card"
                    style={{
                      padding: '10px 12px',
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-md)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <span
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          padding: '1px 7px',
                          'border-radius': 'var(--r-full)',
                          'font-weight': '600',
                          color: badge().color,
                          background: badge().background,
                          border: badge().border,
                        }}
                      >
                        {badge().label}
                      </span>
                      <span style={{ 'font-size': 'var(--fs-xs)', 'font-weight': '700', color: 'var(--fg)' }}>
                        {chk.label}
                      </span>
                      <span
                        class="tabular-nums"
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          'font-family': 'var(--font-mono)',
                          color: 'var(--fg-faint)',
                        }}
                      >
                        {new Date(chk.createdAt).toLocaleTimeString()} · {chk.messageCount} msgs · {chk.fileCount} files · {chk.todoCount} todos
                        {chk.gitHead ? ` · @${chk.gitHead}` : ''}
                      </span>
                    </div>

                    <Show when={chk.note}>
                      <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)' }}>
                        {chk.note}
                      </div>
                    </Show>

                    <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center' }}>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={() => void toggleInspect(chk.id)}
                        disabled={loadingDiffId() === chk.id}
                        style={{ padding: '4px 9px', 'font-size': 'var(--fs-2xs)', border: '1px solid var(--border)' }}
                      >
                        {loadingDiffId() === chk.id ? 'Checking…' : isExpanded() ? 'Hide Diff' : 'Inspect Diff'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-solid"
                        disabled={busy()}
                        onClick={() => void handleRestore(chk, true)}
                        title="Restore workspace files, todos, and conversation to this checkpoint (creates a safety backup first)"
                        style={{ padding: '4px 10px', 'font-size': 'var(--fs-2xs)' }}
                      >
                        {busy() ? 'Restoring…' : '↩ Restore All'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        disabled={busy()}
                        onClick={() => void handleRestore(chk, false)}
                        title="Restore only workspace files without trimming chat messages"
                        style={{ padding: '4px 9px', 'font-size': 'var(--fs-2xs)', border: '1px solid var(--border)' }}
                      >
                        Files Only
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        disabled={busy()}
                        onClick={() => void handleBranch(chk)}
                        title="Fork a new parallel branch starting from this checkpoint"
                        style={{ padding: '4px 9px', 'font-size': 'var(--fs-2xs)', border: '1px solid var(--accent-border)', color: 'var(--accent)' }}
                      >
                        ⎇ Branch from here
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        disabled={busy()}
                        onClick={() => void handleDelete(chk)}
                        title="Delete checkpoint"
                        style={{ padding: '4px 8px', 'font-size': 'var(--fs-2xs)', color: 'var(--danger)', 'margin-left': 'auto' }}
                      >
                        Delete
                      </button>
                    </div>

                    <Show when={isExpanded()}>
                      <div
                        style={{
                          'margin-top': '4px',
                          padding: '8px',
                          background: 'var(--bg-app)',
                          border: '1px solid var(--border)',
                          'border-radius': 'var(--r-sm)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '8px',
                        }}
                      >
                        <Show
                          when={changedDiffs().length > 0}
                          fallback={
                            <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                              Workspace files currently match this checkpoint ({diffs().length} file{diffs().length === 1 ? '' : 's'} tracked).
                            </div>
                          }
                        >
                          <For each={changedDiffs()}>
                            {(d) => (
                              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                                <div style={{ display: 'flex', 'justify-content': 'space-between', 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)' }}>
                                  <span style={{ color: 'var(--fg)' }}>{d.path}</span>
                                  <span style={{ color: d.status === 'deleted' ? 'var(--danger)' : 'var(--warn)' }}>
                                    {d.status.replace('_', ' ')}
                                  </span>
                                </div>
                                <DiffViewer
                                  path={d.path}
                                  before={d.checkpointContent ?? '(absent at checkpoint)'}
                                  after={d.currentContent ?? '(deleted on disk)'}
                                />
                              </div>
                            )}
                          </For>
                        </Show>
                      </div>
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
      </div>
    </div>
  )
}
