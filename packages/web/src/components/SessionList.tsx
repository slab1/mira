// @ts-nocheck
import { For, Show, createEffect, createSignal, createMemo, onMount, type JSX } from 'solid-js'
import type { AppStore } from '../stores/app'
import {
  api,
  resolveServerHost,
  sessionParentId,
  type Session,
  type WorkspaceEntry,
} from '../api/client'
import { ConfirmDialog } from './ConfirmDialog'
import { toast } from './Toast'

function serverHost(): string {
  return resolveServerHost('unknown')
}

type StatusInfo = { label: string; color: string; bg: string; border: string; icon: string }

function sessionStatus(session: { id: string }, store: AppStore): StatusInfo {
  const s = store.state
  const isActive = s.currentId === session.id
  const isStreaming = isActive && s.streaming
  const isQueued = (s.queued?.length ?? 0) > 0 && isActive
  if (isStreaming)
    return {
      label: 'streaming',
      color: 'var(--warn)',
      bg: 'var(--warn-soft)',
      border: 'var(--warn-border)',
      icon: '◷',
    }
  if (isQueued)
    return {
      label: 'queued',
      color: 'var(--warn)',
      bg: 'var(--warn-soft)',
      border: 'var(--warn-border)',
      icon: '⏳',
    }
  if (s.error && isActive)
    return {
      label: 'error',
      color: 'var(--danger)',
      bg: 'var(--danger-soft)',
      border: 'var(--danger-border)',
      icon: '⚠',
    }
  if (isActive)
    return {
      label: 'active',
      color: 'var(--ok)',
      bg: 'var(--ok-soft)',
      border: 'var(--ok-border)',
      icon: '●',
    }
  return {
    label: 'idle',
    color: 'var(--fg-faint)',
    bg: 'transparent',
    border: 'var(--border)',
    icon: '○',
  }
}

function projectLabel(
  sess: {
    projectId?: string | null
    cwd?: string | null
    selectedWorkingDirectory?: string | null
    projectContext?: { projectName?: string } | null
  },
  workspaces: WorkspaceEntry[] = [],
): string {
  if (sess.projectContext?.projectName) return sess.projectContext.projectName
  if (sess.projectId) {
    const matched = workspaces.find(
      (w) => w.projectId === sess.projectId || w.id === sess.projectId,
    )
    if (matched?.name) return matched.name
  }
  const dir = sess.selectedWorkingDirectory || sess.cwd
  if (dir) {
    const parts = dir.replace(/\/$/, '').split('/')
    return parts[parts.length - 1] || dir
  }
  if (sess.projectId) return sess.projectId
  return 'default'
}

/** Download a session export via Blob — `.json` envelope or `.md` transcript. */
async function downloadSessionExport(id: string, format: 'json' | 'md'): Promise<void> {
  try {
    const text = await api.exportSession(id, format)
    const blob = new Blob([text], {
      type: format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `mira-${id.slice(0, 8)}.${format === 'json' ? 'json' : 'md'}`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    toast.success('Export downloaded')
  } catch (e) {
    toast.error(`Export failed: ${(e as Error).message}`)
  }
}

/**
 * Per-session export menu — one hover-reveal trigger (same pattern as the
 * pin/delete overlays) opening a small menu with `.json` + `.md` downloads.
 * Rendered as a sibling of `.session-main` (never nested inside the <button>).
 */
function SessionExportMenu(props: { sessionId: string; title: string }) {
  const [open, setOpen] = createSignal(false)
  let trigger: HTMLButtonElement | undefined

  const close = (refocus: boolean) => {
    setOpen(false)
    if (refocus) trigger?.focus()
  }

  const download = (format: 'json' | 'md') => {
    setOpen(false)
    void downloadSessionExport(props.sessionId, format)
  }

  // Training opt-in: undefined until loaded, so the item never shows a guess.
  const [training, setTraining] = createSignal<boolean | undefined>(undefined)
  const [trainingBusy, setTrainingBusy] = createSignal(false)

  createEffect(() => {
    if (!open()) return
    setTraining(undefined)
    api
      .getTrainingApproval(props.sessionId)
      .then((r) => setTraining(r.approved))
      .catch(() => setTraining(undefined))
  })

  const toggleTraining = async () => {
    const current = training()
    if (current === undefined || trainingBusy()) return
    setTrainingBusy(true)
    try {
      const r = await api.setTrainingApproval(props.sessionId, !current)
      setTraining(r.approved)
      toast.success(
        r.approved
          ? 'Session may now be used to train models (secrets are redacted on export)'
          : 'Session removed from training use',
      )
    } catch (e) {
      toast.error(`Could not update training use: ${(e as Error).message}`)
    } finally {
      setTrainingBusy(false)
    }
  }

  return (
    <>
      <button
        ref={(el) => (trigger = el)}
        type="button"
        class="session-export-btn btn btn-ghost"
        onClick={() => setOpen((v) => !v)}
        title={`Export "${props.title}" (.json envelope or .md transcript)`}
        aria-label={`Export session ${props.title}`}
        aria-haspopup="menu"
        aria-expanded={open() ? 'true' : 'false'}
      >
        ⤓
      </button>
      <Show when={open()}>
        <button
          type="button"
          class="session-export-scrim"
          aria-hidden="true"
          tabindex={-1}
          onClick={() => close(false)}
        />
        <div
          class="session-export-menu"
          role="menu"
          aria-label={`Export ${props.title}`}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              close(true)
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            class="btn btn-ghost"
            onClick={() => download('json')}
          >
            Download .json envelope
          </button>
          <button
            type="button"
            role="menuitem"
            class="btn btn-ghost"
            onClick={() => download('md')}
          >
            Download .md transcript
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={training() ? 'true' : 'false'}
            class="btn btn-ghost"
            disabled={training() === undefined || trainingBusy()}
            title="Lets an admin include this session, redacted, in model training data. Off by default."
            onClick={() => void toggleTraining()}
          >
            {training() ? '☑' : '☐'} Allow use for model training
          </button>
        </div>
      </Show>
    </>
  )
}

function toEpochMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (/^\d{10,}$/.test(trimmed)) return Number(trimmed)
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export function SessionList(props: {
  store: AppStore
  open?: boolean
  width?: number
  onAfterSelect?: (id: string) => void
  addWorkspaceOpen?: boolean
  onAddWorkspaceOpenChange?: (open: boolean) => void
  workspacePathDraft?: string
  onWorkspacePathDraftChange?: (path: string) => void
}) {
  const s = () => props.store.state
  const [confirmDelete, setConfirmDelete] = createSignal<{ id: string; title: string } | null>(null)
  const [search, setSearch] = createSignal('')
  const [statusFilter, setStatusFilter] = createSignal<'all' | 'active' | 'idle'>('all')
  const [projectFilter, setProjectFilter] = createSignal<string>('all')
  const [groupByProject, setGroupByProject] = createSignal(false)
  const [pinned, setPinned] = createSignal<Set<string>>(
    (() => {
      try {
        const raw = localStorage.getItem('mira.pinnedSessions')
        return new Set<string>(raw ? (JSON.parse(raw) as string[]) : [])
      } catch {
        return new Set<string>()
      }
    })(),
  )

  const togglePin = (id: string) => {
    setPinned((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      try {
        localStorage.setItem('mira.pinnedSessions', JSON.stringify([...next]))
      } catch {}
      return next
    })
  }

  // ── Project & Workspace switcher (P2-2) ────────────────────────
  const workspaces = () => props.store.workspaces()
  const selectedProjectEntry = createMemo(() => {
    const path = props.store.selectedWorkspacePath()
    const pid = props.store.selectedProjectId()
    return workspaces().find(
      (w) => (path && w.path === path) || (pid && (w.projectId === pid || w.id === pid)),
    )
  })
  const selectedWorkspace = () => {
    const p = props.store.selectedWorkspacePath()
    if (p) return p
    const pid = props.store.selectedProjectId()
    if (pid) {
      const m = selectedProjectEntry()
      if (m?.path) return m.path
    }
    return ''
  }
  const workspaceLoading = () => props.store.workspacesLoading()
  const [localAddWorkspace, setLocalAddWorkspace] = createSignal(false)
  const [localWorkspacePath, setLocalWorkspacePath] = createSignal('')
  const showAddWorkspace = () =>
    props.addWorkspaceOpen !== undefined ? props.addWorkspaceOpen : localAddWorkspace()
  const setShowAddWorkspace = (next: boolean) => {
    setLocalAddWorkspace(next)
    props.onAddWorkspaceOpenChange?.(next)
  }
  const newWorkspacePath = () =>
    props.workspacePathDraft !== undefined ? props.workspacePathDraft : localWorkspacePath()
  const setNewWorkspacePath = (next: string) => {
    setLocalWorkspacePath(next)
    props.onWorkspacePathDraftChange?.(next)
  }
  const [registeringWorkspace, setRegisteringWorkspace] = createSignal(false)
  let projectSelectRef: HTMLSelectElement | undefined
  let addWorkspaceInputRef: HTMLInputElement | undefined
  let registerProjectBtnRef: HTMLButtonElement | undefined

  const loadWorkspaces = () => props.store.loadWorkspaces()
  onMount(() => {
    if (!props.store.workspacesLoaded()) {
      void loadWorkspaces()
    }
  })

  createEffect(() => {
    const val = selectedWorkspace()
    workspaces()
    if (projectSelectRef && projectSelectRef.value !== val) {
      projectSelectRef.value = val
    }
  })

  const handleWorkspaceChange = (path: string) => {
    if (!path) {
      props.store.setActiveProjectSelection({ projectId: '', path: '', targetFolder: '' })
      return
    }
    const matched = workspaces().find((w) => w.path === path)
    props.store.setActiveProjectSelection({
      projectId: matched?.projectId ?? matched?.id ?? '',
      path,
    })
  }

  const handleAddWorkspace = async () => {
    const p = newWorkspacePath().trim()
    if (registeringWorkspace()) return
    if (!p) {
      toast.error('Enter a project folder path')
      queueMicrotask(() => addWorkspaceInputRef?.focus())
      return
    }
    setRegisteringWorkspace(true)
    try {
      const res = await props.store.registerWorkspace(p)
      setNewWorkspacePath('')
      setShowAddWorkspace(false)
      toast.success(`Project registered: ${res.workspace.name}`)
      queueMicrotask(() => projectSelectRef?.focus())
    } catch (e) {
      toast.error(`Register project failed: ${(e as Error).message}`)
      queueMicrotask(() => addWorkspaceInputRef?.focus())
    } finally {
      setRegisteringWorkspace(false)
    }
  }

  const handleSelectSession = (id: string) => {
    void props.store.selectSession(id)
    props.onAfterSelect?.(id)
  }

  const handleCreateSession = () => {
    props.store.startDraft()
    props.onAfterSelect?.('')
  }

  // ── Session import (P2-2) ────────────────────────────────────
  let fileInput: HTMLInputElement | undefined

  const handleImportFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    let envelope: unknown
    try {
      envelope = JSON.parse(await file.text())
    } catch {
      toast.error(`Import failed: "${file.name}" is not valid JSON`)
      return
    }
    try {
      const res = await api.importSession(envelope)
      await props.store.loadSessions()
      if (res?.id) {
        await props.store.selectSession(res.id).catch(() => {})
        props.onAfterSelect?.(res.id)
      }
      toast.success('Session imported')
    } catch (e) {
      toast.error(`Import failed: ${(e as Error).message}`)
    }
  }

  const availableProjects = createMemo(() => {
    const wsList = workspaces()
    const set = new Set<string>()
    for (const sess of s().sessions) set.add(projectLabel(sess, wsList))
    return [...set].sort()
  })

  const filtered = createMemo(() => {
    const q = search().toLowerCase().trim()
    const sf = statusFilter()
    const pf = projectFilter()
    const wsList = workspaces()
    let list = s().sessions
    if (q) {
      list = list.filter(
        (sess) =>
          (sess.title ?? '').toLowerCase().includes(q) ||
          sess.id.toLowerCase().includes(q) ||
          (sess.model ?? '').toLowerCase().includes(q) ||
          (sess.agent ?? '').toLowerCase().includes(q) ||
          (sess.projectId ?? '').toLowerCase().includes(q) ||
          (sess.selectedWorkingDirectory ?? '').toLowerCase().includes(q) ||
          (sess.cwd ?? '').toLowerCase().includes(q) ||
          projectLabel(sess, wsList).toLowerCase().includes(q),
      )
    }
    if (sf !== 'all') {
      list = list.filter((sess) => {
        const st = sessionStatus(sess, props.store)
        if (sf === 'active')
          return st.label === 'active' || st.label === 'streaming' || st.label === 'queued'
        return st.label === 'idle'
      })
    }
    if (pf !== 'all') {
      list = list.filter((sess) => projectLabel(sess, wsList) === pf)
    }
    // Pinned first, then by updatedAt desc
    const pinSet = pinned()
    return [...list].sort((a, b) => {
      const aPinned = pinSet.has(a.id)
      const bPinned = pinSet.has(b.id)
      if (aPinned && !bPinned) return -1
      if (!aPinned && bPinned) return 1
      return toEpochMs(b.updatedAt || b.createdAt) - toEpochMs(a.updatedAt || a.createdAt)
    })
  })

  const grouped = createMemo(() => {
    if (!groupByProject()) return null
    const wsList = workspaces()
    const map = new Map<
      string,
      typeof filtered extends () => infer T ? (T extends Array<infer U> ? U[] : never) : never
    >()
    for (const sess of filtered()) {
      const key = projectLabel(sess, wsList)
      const arr = map.get(key) ?? []
      arr.push(sess as never)
      map.set(key, arr)
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
  })

  const [expandedParents, setExpandedParents] = createSignal<Record<string, boolean>>({})
  const toggleExpandParent = (id: string) => {
    setExpandedParents((prev) => ({ ...prev, [id]: prev[id] === undefined ? false : !prev[id] }))
  }

  const treeData = createMemo(() => {
    const list = filtered()
    const isFlatFilter =
      Boolean(search().trim()) || statusFilter() !== 'all' || projectFilter() !== 'all'
    if (isFlatFilter) {
      return { roots: list, children: new Map<string, Session[]>() }
    }
    const ids = new Set(list.map((sess) => sess.id))
    const children = new Map<string, Session[]>()
    const roots: Session[] = []
    for (const sess of list) {
      const pid = sessionParentId(sess)
      if (pid && pid !== sess.id && ids.has(pid)) {
        const arr = children.get(pid) ?? []
        arr.push(sess)
        children.set(pid, arr)
      } else {
        roots.push(sess)
      }
    }
    return { roots, children }
  })

  const hasDescendant = (
    rootId: string,
    targetId: string | null,
    seen = new Set<string>(),
  ): boolean => {
    if (!targetId || seen.has(rootId)) return false
    seen.add(rootId)
    const kids = treeData().children.get(rootId) ?? []
    for (const k of kids) {
      if (k.id === targetId || hasDescendant(k.id, targetId, seen)) return true
    }
    return false
  }

  const isParentExpanded = (parentId: string) => {
    const explicit = expandedParents()[parentId]
    if (explicit !== undefined) return explicit
    // Auto-expand when active session is inside this subtree
    return s().currentId === parentId || hasDescendant(parentId, s().currentId)
  }

  const costLabel = (sess: {
    costUsd?: number | null
    tokensIn?: number | null
    tokensOut?: number | null
  }) => {
    if (sess.costUsd != null && sess.costUsd > 0) return `$${sess.costUsd.toFixed(4)}`
    if (sess.tokensIn != null || sess.tokensOut != null)
      return `${sess.tokensIn ?? 0}in/${sess.tokensOut ?? 0}out`
    return null
  }

  return (
    <aside
      class={`mira-sidebar${props.open ? ' mira-sidebar-open' : ''}`}
      style={{
        width: props.width ? `${props.width}px` : '280px',
        'flex-shrink': '0',
        display: 'flex',
        'flex-direction': 'column',
        'border-right': '1px solid var(--border)',
        background: 'var(--bg-app)',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      {/* header */}
      <div
        style={{
          padding: 'var(--sp-3) var(--sp-4)',
          'border-bottom': '1px solid var(--border)',
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: 'var(--sp-2)',
        }}
      >
        <div style={{ display: 'flex', 'align-items': 'center', gap: '9px' }}>
          <div class="logo-tile">M</div>
          <span
            style={{
              'font-weight': '700',
              'font-size': 'var(--fs-md)',
              'letter-spacing': '-0.02em',
            }}
          >
            Mira
          </span>
          <span class="pill">web</span>
        </div>
        <span
          title={s().connected ? 'WebSocket connected' : 'Disconnected — retrying'}
          aria-label={s().connected ? 'Connected' : 'Disconnected'}
          style={{ display: 'inline-flex' }}
        >
          <span
            class={`dot ${s().connected ? 'dot-pulse' : ''}`}
            style={{
              width: '8px',
              height: '8px',
              background: s().connected ? 'var(--ok)' : 'var(--danger)',
              'box-shadow': s().connected ? '0 0 8px var(--ok-soft)' : 'none',
            }}
          />
        </span>
      </div>

      {/* actions */}
      <div
        style={{
          padding: 'var(--sp-3)',
          'border-bottom': '1px solid var(--border)',
          display: 'flex',
          'flex-direction': 'column',
          gap: '8px',
          'flex-shrink': '0',
          'max-height': '72%',
          'overflow-y': 'auto',
        }}
      >
        {/* Active Project & Folder switcher */}
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
          <label
            style={{
              'font-size': 'var(--fs-2xs)',
              'font-weight': '600',
              color: 'var(--fg-subtle)',
              'text-transform': 'uppercase',
              'letter-spacing': '0.04em',
            }}
          >
            Active Project
          </label>
          <div style={{ display: 'flex', gap: '4px', 'align-items': 'center' }}>
            <select
              ref={projectSelectRef}
              value={selectedWorkspace()}
              onChange={(e) => handleWorkspaceChange(e.currentTarget.value)}
              aria-label="Select active project"
              style={{
                flex: '1',
                padding: '6px 8px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                background: 'var(--bg-surface)',
                color: 'var(--fg)',
                'min-width': '0',
              }}
            >
              <option value="">No project selected (unbound)…</option>
              <Show
                when={
                  selectedWorkspace() && !workspaces().some((w) => w.path === selectedWorkspace())
                }
              >
                <option value={selectedWorkspace()}>
                  {selectedProjectEntry()?.name || selectedWorkspace()} — {selectedWorkspace()}
                </option>
              </Show>
              <For each={workspaces()}>
                {(w) => (
                  <option value={w.path}>
                    {w.name}
                    {w.branch ? ` (${w.branch})` : ''} — {w.path}
                  </option>
                )}
              </For>
            </select>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => void loadWorkspaces()}
              disabled={workspaceLoading()}
              title="Discover and refresh projects"
              aria-label="Refresh projects"
              style={{ padding: '4px 6px', 'font-size': 'var(--fs-xs)', 'min-height': '28px' }}
            >
              ↻
            </button>
          </div>
          <Show when={selectedWorkspace()}>
            <input
              type="text"
              placeholder="Target folder (e.g. src/components)"
              value={props.store.selectedTargetFolder()}
              onInput={(e) => props.store.setSelectedTargetFolder(e.currentTarget.value)}
              aria-label="Target folder within project"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck={false}
              style={{
                width: '100%',
                'min-width': '0',
                padding: '4px 8px',
                'font-size': 'var(--fs-xs)',
                'font-family': 'var(--font-mono)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                background: 'var(--bg-surface)',
                color: 'var(--fg)',
              }}
            />
          </Show>
          <Show when={showAddWorkspace()}>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void handleAddWorkspace()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setShowAddWorkspace(false)
                  queueMicrotask(() => registerProjectBtnRef?.focus())
                }
              }}
              style={{ display: 'flex', gap: '4px', 'min-width': '0', 'align-items': 'center' }}
            >
              <input
                ref={(el) => {
                  addWorkspaceInputRef = el
                  queueMicrotask(() => el.focus())
                }}
                type="text"
                placeholder="/path/to/repo"
                value={newWorkspacePath()}
                readOnly={registeringWorkspace()}
                aria-busy={registeringWorkspace() ? 'true' : 'false'}
                autocomplete="off"
                autocorrect="off"
                autocapitalize="off"
                spellcheck={false}
                onInput={(e) => setNewWorkspacePath(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleAddWorkspace()
                  }
                }}
                aria-label="New project path"
                style={{
                  flex: '1',
                  'min-width': '0',
                  width: '100%',
                  padding: '4px 8px',
                  'font-size': 'var(--fs-xs)',
                  'font-family': 'var(--font-mono)',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                  background: 'var(--bg-surface)',
                  color: 'var(--fg)',
                }}
              />
              <button
                type="submit"
                class="btn btn-solid"
                disabled={registeringWorkspace() || !newWorkspacePath().trim()}
                style={{ padding: '4px 8px', 'font-size': 'var(--fs-xs)' }}
              >
                {registeringWorkspace() ? '…' : 'Add'}
              </button>
              <button
                type="button"
                class="btn btn-ghost"
                aria-label="Cancel registering project"
                onClick={() => {
                  setShowAddWorkspace(false)
                  queueMicrotask(() => registerProjectBtnRef?.focus())
                }}
                style={{ padding: '4px 6px', 'font-size': 'var(--fs-xs)' }}
              >
                ✕
              </button>
            </form>
          </Show>
          <Show when={!showAddWorkspace()}>
            <button
              ref={registerProjectBtnRef}
              type="button"
              class="btn btn-ghost"
              onClick={() => {
                setShowAddWorkspace(true)
                queueMicrotask(() => addWorkspaceInputRef?.focus())
              }}
              style={{
                padding: '4px 8px',
                'font-size': 'var(--fs-2xs)',
                border: '1px dashed var(--border)',
                'border-radius': 'var(--r-md)',
                color: 'var(--fg-subtle)',
              }}
            >
              ＋ Register project
            </button>
          </Show>
          <Show when={selectedWorkspace()}>
            <span
              style={{
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
                'font-family': 'var(--font-mono)',
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'white-space': 'nowrap',
              }}
              title={`${selectedProjectEntry()?.projectId ?? ''} · ${selectedWorkspace()}`}
            >
              {selectedProjectEntry()?.name ?? 'Project'}
              {selectedProjectEntry()?.branch ? ` · ${selectedProjectEntry()?.branch}` : ''}
              {props.store.selectedTargetFolder() ? ` / ${props.store.selectedTargetFolder()}` : ''}
            </span>
          </Show>
        </div>

        <button
          type="button"
          class="btn btn-solid"
          onClick={handleCreateSession}
          style={{ width: '100%', padding: '8px 12px', 'font-size': 'var(--fs-sm)' }}
        >
          ＋ New draft
        </button>

        {/* Search */}
        <div class="session-search" role="search">
          <span aria-hidden="true" style={{ color: 'var(--fg-faint)', 'font-size': '12px' }}>
            ⌕
          </span>
          <input
            type="search"
            placeholder="Search sessions…"
            value={search()}
            onInput={(e) => setSearch(e.currentTarget.value)}
            aria-label="Search sessions"
          />
          <Show when={search()}>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setSearch('')}
              aria-label="Clear search"
              style={{ padding: '2px 6px', 'font-size': 'var(--fs-xs)', 'min-height': '24px' }}
            >
              ✕
            </button>
          </Show>
        </div>

        {/* Status filter */}
        <div style={{ display: 'flex', gap: '4px' }} role="tablist" aria-label="Filter by status">
          <For each={['all', 'active', 'idle'] as const}>
            {(f) => (
              <button
                type="button"
                role="tab"
                aria-selected={statusFilter() === f ? 'true' : 'false'}
                class="btn btn-ghost"
                onClick={() => setStatusFilter(f)}
                style={{
                  flex: '1',
                  padding: '4px 6px',
                  'font-size': 'var(--fs-2xs)',
                  'font-weight': '600',
                  'text-transform': 'capitalize',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-full)',
                  background: statusFilter() === f ? 'var(--accent-soft)' : 'transparent',
                  color: statusFilter() === f ? 'var(--accent)' : 'var(--fg-subtle)',
                  'border-color': statusFilter() === f ? 'var(--accent-border)' : 'var(--border)',
                }}
              >
                {f}
              </button>
            )}
          </For>
        </div>

        {/* Project filter */}
        <Show when={availableProjects().length > 1}>
          <div style={{ display: 'flex', gap: '4px', 'align-items': 'center' }}>
            <select
              value={projectFilter()}
              onChange={(e) => setProjectFilter(e.currentTarget.value)}
              aria-label="Filter by project"
              style={{
                flex: '1',
                padding: '4px 8px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                background: 'var(--bg-surface)',
                color: 'var(--fg)',
              }}
            >
              <option value="all">All projects</option>
              <For each={availableProjects()}>{(p) => <option value={p}>{p}</option>}</For>
            </select>
          </div>
        </Show>

        {/* Group by project toggle */}
        <label
          style={{
            display: 'flex',
            'align-items': 'center',
            gap: '6px',
            'font-size': 'var(--fs-xs)',
            color: 'var(--fg-subtle)',
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={groupByProject()}
            onChange={(e) => setGroupByProject(e.currentTarget.checked)}
            aria-label="Group by project"
          />
          Group by project
        </label>

        <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => void props.store.loadSessions()}
            disabled={s().loading}
            aria-busy={s().loading ? 'true' : 'false'}
            title="Refresh sessions"
            style={{
              flex: '1',
              padding: '5px 8px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
            }}
          >
            {s().loading ? '…' : '↻ Refresh'}
          </button>
          <span
            style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)', padding: '0 4px' }}
            role="status"
          >
            {filtered().length}/{s().sessions.length}
          </span>
        </div>

        {/* Import session from a .json envelope (P2-2) */}
        <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => fileInput?.click()}
            title="Import a session from a .json envelope file"
            style={{
              flex: '1',
              padding: '5px 8px',
              'font-size': 'var(--fs-xs)',
              border: '1px dashed var(--border)',
              'border-radius': 'var(--r-md)',
              color: 'var(--fg-subtle)',
            }}
          >
            ⤒ Import session (.json)
          </button>
          <input
            ref={(el) => (fileInput = el)}
            type="file"
            accept=".json,application/json"
            aria-label="Import session file"
            style={{ display: 'none' }}
            onChange={(e) => void handleImportFile(e.currentTarget)}
          />
        </div>
      </div>

      {/* list */}
      <div class="scroll" style={{ flex: '1', padding: 'var(--sp-2)' }}>
        <Show
          when={!s().loading}
          fallback={
            <div
              style={{ display: 'flex', 'flex-direction': 'column', gap: '8px', padding: '4px' }}
              aria-label="Loading sessions"
            >
              {[0, 1, 2, 3].map(() => (
                <div class="skeleton" style={{ height: '64px', 'border-radius': 'var(--r-md)' }} />
              ))}
            </div>
          }
        >
          <Show
            when={filtered().length > 0}
            fallback={
              <Show
                when={s().sessions.length > 0}
                fallback={
                  <div
                    style={{
                      margin: 'var(--sp-4) var(--sp-2)',
                      padding: 'var(--sp-5) var(--sp-4)',
                      border: '1px dashed var(--border-strong)',
                      'border-radius': 'var(--r-lg)',
                      'text-align': 'center',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                      'align-items': 'center',
                    }}
                  >
                    <div
                      style={{
                        width: '36px',
                        height: '36px',
                        'border-radius': 'var(--r-md)',
                        background: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        display: 'grid',
                        'place-items': 'center',
                        color: 'var(--accent)',
                        'font-size': '16px',
                      }}
                    >
                      ✦
                    </div>
                    <div>
                      <div
                        style={{
                          'font-size': 'var(--fs-sm)',
                          'font-weight': '600',
                          color: 'var(--fg)',
                        }}
                      >
                        No sessions yet
                      </div>
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-subtle)',
                          'margin-top': '3px',
                        }}
                      >
                        Open a draft to pick a working folder and message Mira.
                      </div>
                    </div>
                    <button
                      type="button"
                      class="btn btn-outline"
                      onClick={handleCreateSession}
                      style={{ padding: '6px 12px', 'font-size': 'var(--fs-sm)' }}
                    >
                      ＋ New draft
                    </button>
                  </div>
                }
              >
                <div
                  style={{
                    padding: '12px',
                    'text-align': 'center',
                    'font-size': 'var(--fs-sm)',
                    color: 'var(--fg-faint)',
                    'line-height': '1.5',
                  }}
                >
                  No sessions match "{search()}"
                  {statusFilter() !== 'all' ? ` · ${statusFilter()}` : ''}.
                </div>
              </Show>
            }
          >
            <Show
              when={grouped()}
              fallback={
                <div
                  role="list"
                  style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}
                >
                  {(() => {
                    const renderNode = (
                      sess: Session,
                      depth: number,
                      visited: Set<string>,
                    ): JSX.Element => {
                      const nextVisited = new Set(visited)
                      nextVisited.add(sess.id)
                      const active = () => s().currentId === sess.id
                      const isPinned = () => pinned().has(sess.id)
                      const st = () => sessionStatus(sess, props.store)
                      const cost = () => costLabel(sess)
                      const proj = () => projectLabel(sess, workspaces())
                      const kids = () =>
                        depth < 6
                          ? (treeData().children.get(sess.id) ?? []).filter(
                              (c) => !nextVisited.has(c.id),
                            )
                          : []
                      const expanded = () => isParentExpanded(sess.id)
                      const pid = sessionParentId(sess)
                      return (
                        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                          <div class={`session-row ${active() ? 'active' : ''}`} role="listitem">
                            <button
                              type="button"
                              class="session-main"
                              aria-current={active() ? 'true' : undefined}
                              onClick={() => handleSelectSession(sess.id)}
                            >
                              {/* Status + pin row */}
                              <div
                                style={{
                                  display: 'flex',
                                  'align-items': 'center',
                                  gap: '6px',
                                  'margin-bottom': '4px',
                                  'flex-wrap': 'wrap',
                                }}
                              >
                                <span
                                  class="pill"
                                  style={{
                                    'font-size': 'var(--fs-2xs)',
                                    padding: '1px 6px',
                                    background: st().bg,
                                    color: st().color,
                                    border: `1px solid ${st().border}`,
                                    gap: '4px',
                                  }}
                                >
                                  <span
                                    class={`dot ${st().label === 'streaming' ? 'dot-pulse' : ''}`}
                                    style={{ background: st().color, width: '6px', height: '6px' }}
                                  />
                                  {st().label}
                                </span>
                                <span
                                  class="pill"
                                  title={(sess as { cwd?: string | null }).cwd ?? proj()}
                                  style={{
                                    'font-size': 'var(--fs-2xs)',
                                    padding: '1px 6px',
                                    'font-family': 'var(--font-mono)',
                                    background: 'var(--bg-surface)',
                                    border: '1px solid var(--border)',
                                  }}
                                >
                                  {proj()}
                                </span>
                                <Show when={sess.agent}>
                                  <span
                                    class="pill"
                                    style={{
                                      'font-size': 'var(--fs-2xs)',
                                      padding: '1px 6px',
                                      'font-family': 'var(--font-mono)',
                                    }}
                                  >
                                    {sess.agent}
                                  </span>
                                </Show>
                                <Show when={pid && depth === 0}>
                                  <span
                                    class="pill"
                                    title={`Child of ${pid}`}
                                    style={{
                                      'font-size': 'var(--fs-2xs)',
                                      padding: '1px 6px',
                                      'font-family': 'var(--font-mono)',
                                      color: 'var(--fg-faint)',
                                    }}
                                  >
                                    ↳ child
                                  </span>
                                </Show>
                                <Show when={kids().length > 0}>
                                  <span
                                    role="button"
                                    tabIndex={0}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      toggleExpandParent(sess.id)
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault()
                                        e.stopPropagation()
                                        toggleExpandParent(sess.id)
                                      }
                                    }}
                                    title={
                                      expanded()
                                        ? 'Collapse child sessions'
                                        : 'Expand child sessions'
                                    }
                                    style={{
                                      'font-size': 'var(--fs-2xs)',
                                      padding: '1px 6px',
                                      'font-family': 'var(--font-mono)',
                                      'border-radius': 'var(--r-sm)',
                                      border: '1px solid var(--accent-border)',
                                      background: 'var(--accent-soft)',
                                      color: 'var(--accent)',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    {expanded() ? '▾' : '▸'} {kids().length} sub
                                  </span>
                                </Show>
                                <Show when={isPinned()}>
                                  <span
                                    style={{ 'font-size': '10px', color: 'var(--accent)' }}
                                    title="Pinned"
                                  >
                                    📌
                                  </span>
                                </Show>
                              </div>
                              <span
                                style={{
                                  display: 'block',
                                  'font-size': 'var(--fs-sm)',
                                  'font-weight': active() ? '600' : '500',
                                  color: active() ? 'var(--fg)' : 'var(--fg-muted)',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                  'white-space': 'nowrap',
                                }}
                              >
                                {sess.title || `Session ${sess.id.slice(0, 6)}`}
                              </span>
                              <span
                                style={{
                                  display: 'block',
                                  'margin-top': '3px',
                                  'font-size': 'var(--fs-2xs)',
                                  color: 'var(--fg-subtle)',
                                }}
                              >
                                {sess.model || 'default'} ·{' '}
                                {new Date(
                                  toEpochMs(sess.updatedAt || sess.createdAt),
                                ).toLocaleString()}
                              </span>
                              <span
                                style={{
                                  display: 'block',
                                  'margin-top': '2px',
                                  'font-family': 'var(--font-mono)',
                                  'font-size': 'var(--fs-2xs)',
                                  color: 'var(--fg-faint)',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                  'white-space': 'nowrap',
                                }}
                              >
                                {sess.id}
                              </span>
                              <Show when={cost()}>
                                {(() => {
                                  const cap = props.store.state.costCap?.perSession
                                  const over = cap != null && (sess.costUsd ?? 0) >= cap
                                  return (
                                    <span
                                      title={
                                        over
                                          ? `Budget cap $${cap} exceeded`
                                          : cap
                                            ? `Cap $${cap}`
                                            : undefined
                                      }
                                      style={{
                                        display: 'inline-flex',
                                        'align-items': 'center',
                                        gap: '4px',
                                        'margin-top': '4px',
                                        'font-family': 'var(--font-mono)',
                                        'font-size': 'var(--fs-2xs)',
                                        color: over ? 'var(--danger)' : 'var(--fg-subtle)',
                                        background: over
                                          ? 'color-mix(in srgb, var(--danger) 10%, var(--bg-surface))'
                                          : 'var(--bg-surface)',
                                        border: `1px solid ${over ? 'var(--danger-border)' : 'var(--border)'}`,
                                        'border-radius': 'var(--r-full)',
                                        padding: '1px 6px',
                                      }}
                                    >
                                      {cost()}
                                      {over ? ' ⚠' : ''}
                                    </span>
                                  )
                                })()}
                              </Show>
                            </button>
                            <SessionExportMenu
                              sessionId={sess.id}
                              title={sess.title || sess.id.slice(0, 6)}
                            />
                            {/* Pin button */}
                            <button
                              type="button"
                              class={`session-pin-btn ${isPinned() ? 'pinned' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                togglePin(sess.id)
                              }}
                              title={isPinned() ? 'Unpin session' : 'Pin session'}
                              aria-label={isPinned() ? 'Unpin session' : 'Pin session'}
                              aria-pressed={isPinned() ? 'true' : 'false'}
                              style={{ position: 'absolute', top: '8px', right: '32px' }}
                            >
                              📌
                            </button>
                            <button
                              type="button"
                              class="session-del btn btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation()
                                setConfirmDelete({
                                  id: sess.id,
                                  title: sess.title || sess.id.slice(0, 6),
                                })
                              }}
                              title="Delete session"
                              aria-label={`Delete session ${sess.title || sess.id.slice(0, 6)}`}
                              style={{
                                width: '28px',
                                height: '28px',
                                'min-height': '28px',
                                'min-width': '28px',
                              }}
                            >
                              ×
                            </button>
                          </div>
                          <Show when={kids().length > 0 && expanded()}>
                            <div
                              role="list"
                              aria-label={`Sub-sessions of ${sess.title || sess.id.slice(0, 6)}`}
                              style={{
                                'margin-left': '14px',
                                'padding-left': '8px',
                                'border-left': '1px solid var(--border)',
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '4px',
                              }}
                            >
                              <For each={kids()}>
                                {(child) => renderNode(child, depth + 1, nextVisited)}
                              </For>
                            </div>
                          </Show>
                        </div>
                      )
                    }
                    return (
                      <For each={treeData().roots}>
                        {(sess) => renderNode(sess, 0, new Set<string>())}
                      </For>
                    )
                  })()}
                </div>
              }
            >
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
                <For each={grouped()!}>
                  {([project, sessions]) => (
                    <div>
                      <div
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          'font-weight': '700',
                          color: 'var(--fg-subtle)',
                          'text-transform': 'uppercase',
                          'letter-spacing': '0.04em',
                          padding: '4px 4px 6px',
                          'border-bottom': '1px solid var(--border)',
                          'margin-bottom': '6px',
                        }}
                      >
                        {project} · {sessions.length}
                      </div>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                        <For each={sessions}>
                          {(sess) => {
                            const active = () => s().currentId === sess.id
                            const isPinned = () => pinned().has(sess.id)
                            const st = () => sessionStatus(sess, props.store)
                            const cost = () => costLabel(sess)
                            const proj = () => projectLabel(sess, workspaces())
                            return (
                              <div
                                class={`session-row ${active() ? 'active' : ''}`}
                                role="listitem"
                              >
                                <button
                                  type="button"
                                  class="session-main"
                                  aria-current={active() ? 'true' : undefined}
                                  onClick={() => handleSelectSession(sess.id)}
                                >
                                  <div
                                    style={{
                                      display: 'flex',
                                      'align-items': 'center',
                                      gap: '6px',
                                      'margin-bottom': '4px',
                                      'flex-wrap': 'wrap',
                                    }}
                                  >
                                    <span
                                      class="pill"
                                      style={{
                                        'font-size': 'var(--fs-2xs)',
                                        padding: '1px 6px',
                                        background: st().bg,
                                        color: st().color,
                                        border: `1px solid ${st().border}`,
                                        gap: '4px',
                                      }}
                                    >
                                      <span
                                        class={`dot ${st().label === 'streaming' ? 'dot-pulse' : ''}`}
                                        style={{
                                          background: st().color,
                                          width: '6px',
                                          height: '6px',
                                        }}
                                      />
                                      {st().label}
                                    </span>
                                    <span
                                      class="pill"
                                      title={(sess as { cwd?: string | null }).cwd ?? proj()}
                                      style={{
                                        'font-size': 'var(--fs-2xs)',
                                        padding: '1px 6px',
                                        'font-family': 'var(--font-mono)',
                                        background: 'var(--bg-surface)',
                                        border: '1px solid var(--border)',
                                      }}
                                    >
                                      {proj()}
                                    </span>
                                    <Show when={sess.agent}>
                                      <span
                                        class="pill"
                                        style={{
                                          'font-size': 'var(--fs-2xs)',
                                          padding: '1px 6px',
                                          'font-family': 'var(--font-mono)',
                                        }}
                                      >
                                        {sess.agent}
                                      </span>
                                    </Show>
                                    <Show when={isPinned()}>
                                      <span
                                        style={{ 'font-size': '10px', color: 'var(--accent)' }}
                                        title="Pinned"
                                      >
                                        📌
                                      </span>
                                    </Show>
                                  </div>
                                  <span
                                    style={{
                                      display: 'block',
                                      'font-size': 'var(--fs-sm)',
                                      'font-weight': active() ? '600' : '500',
                                      color: active() ? 'var(--fg)' : 'var(--fg-muted)',
                                      overflow: 'hidden',
                                      'text-overflow': 'ellipsis',
                                      'white-space': 'nowrap',
                                    }}
                                  >
                                    {sess.title || `Session ${sess.id.slice(0, 6)}`}
                                  </span>
                                  <span
                                    style={{
                                      display: 'block',
                                      'margin-top': '3px',
                                      'font-size': 'var(--fs-2xs)',
                                      color: 'var(--fg-subtle)',
                                    }}
                                  >
                                    {sess.model || 'default'} ·{' '}
                                    {new Date(
                                      toEpochMs(sess.updatedAt || sess.createdAt),
                                    ).toLocaleString()}
                                  </span>
                                  <span
                                    style={{
                                      display: 'block',
                                      'margin-top': '2px',
                                      'font-family': 'var(--font-mono)',
                                      'font-size': 'var(--fs-2xs)',
                                      color: 'var(--fg-faint)',
                                      overflow: 'hidden',
                                      'text-overflow': 'ellipsis',
                                      'white-space': 'nowrap',
                                    }}
                                  >
                                    {sess.id}
                                  </span>
                                  <Show when={cost()}>
                                    {(() => {
                                      const cap = props.store.state.costCap?.perSession
                                      const over = cap != null && (sess.costUsd ?? 0) >= cap
                                      return (
                                        <span
                                          title={
                                            over
                                              ? `Budget cap $${cap} exceeded`
                                              : cap
                                                ? `Cap $${cap}`
                                                : undefined
                                          }
                                          style={{
                                            display: 'inline-flex',
                                            'align-items': 'center',
                                            gap: '4px',
                                            'margin-top': '4px',
                                            'font-family': 'var(--font-mono)',
                                            'font-size': 'var(--fs-2xs)',
                                            color: over ? 'var(--danger)' : 'var(--fg-subtle)',
                                            background: over
                                              ? 'color-mix(in srgb, var(--danger) 10%, var(--bg-surface))'
                                              : 'var(--bg-surface)',
                                            border: `1px solid ${over ? 'var(--danger-border)' : 'var(--border)'}`,
                                            'border-radius': 'var(--r-full)',
                                            padding: '1px 6px',
                                          }}
                                        >
                                          {cost()}
                                          {over ? ' ⚠' : ''}
                                        </span>
                                      )
                                    })()}
                                  </Show>
                                </button>
                                <SessionExportMenu
                                  sessionId={sess.id}
                                  title={sess.title || sess.id.slice(0, 6)}
                                />
                                <button
                                  type="button"
                                  class={`session-pin-btn ${isPinned() ? 'pinned' : ''}`}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    togglePin(sess.id)
                                  }}
                                  title={isPinned() ? 'Unpin session' : 'Pin session'}
                                  aria-label={isPinned() ? 'Unpin session' : 'Pin session'}
                                  aria-pressed={isPinned() ? 'true' : 'false'}
                                  style={{ position: 'absolute', top: '8px', right: '32px' }}
                                >
                                  📌
                                </button>
                                <button
                                  type="button"
                                  class="session-del btn btn-ghost"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setConfirmDelete({
                                      id: sess.id,
                                      title: sess.title || sess.id.slice(0, 6),
                                    })
                                  }}
                                  title="Delete session"
                                  aria-label={`Delete session ${sess.title || sess.id.slice(0, 6)}`}
                                  style={{
                                    width: '28px',
                                    height: '28px',
                                    'min-height': '28px',
                                    'min-width': '28px',
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                            )
                          }}
                        </For>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </Show>
      </div>

      <Show when={s().error}>
        <div
          class="alert"
          role="alert"
          style={{
            margin: '0 var(--sp-3) var(--sp-2)',
            padding: '8px 10px',
            'font-size': 'var(--fs-xs)',
          }}
        >
          ⚠ {s().error}
          <button
            type="button"
            onClick={() => props.store.clearError()}
            class="alert-close btn btn-ghost"
            aria-label="Dismiss error"
            style={{
              'margin-left': '8px',
              padding: '2px 6px',
              'font-size': 'var(--fs-xs)',
              'min-height': '28px',
            }}
          >
            ×
          </button>
        </div>
      </Show>

      <div
        style={{
          padding: '9px var(--sp-3)',
          'border-top': '1px solid var(--border)',
          color: 'var(--fg-faint)',
          'font-size': 'var(--fs-2xs)',
          display: 'flex',
          'justify-content': 'space-between',
          'font-family': 'var(--font-mono)',
        }}
      >
        <span>Mira Web · SolidJS</span>
        <span
          title={
            s().connected
              ? `Connected to ${serverHost()}`
              : `Offline — cannot reach ${serverHost()}`
          }
          style={{
            color: s().connected ? 'var(--fg-faint)' : 'var(--danger)',
            'text-decoration': s().connected ? 'none' : 'line-through',
            display: 'inline-flex',
            'align-items': 'center',
            gap: '4px',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: '6px',
              height: '6px',
              'border-radius': '50%',
              background: s().connected ? 'var(--ok)' : 'var(--danger)',
            }}
          />
          {serverHost()}
        </span>
      </div>
      <ConfirmDialog
        open={() => confirmDelete() !== null}
        title="Delete session?"
        message={
          confirmDelete()
            ? `This will permanently delete "${confirmDelete()!.title}" and all its messages. This cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          const item = confirmDelete()
          setConfirmDelete(null)
          if (item) {
            void props.store
              .deleteSession(item.id)
              .then(() => toast.success('Session deleted'))
              .catch((e) => toast.error(`Delete failed: ${(e as Error).message}`))
          }
        }}
        onCancel={() => setConfirmDelete(null)}
      />
    </aside>
  )
}
