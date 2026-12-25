import { createMemo, createSignal, onCleanup, onMount, Show, For } from 'solid-js'
import {
  api,
  type BlastRadiusResponse,
  type ChangeEntry,
  type ReviewCoverageManifest,
  type ReviewDisposition,
  type Session,
} from '../api/client'
import type { AppStore } from '../stores/app'
import { DataStateBadge } from '../components/DataState'
import { Card, SectionHeader } from '../components/DesignSystem'
import { DiffViewer } from '../components/MessagePart'
import { ProgressiveDisclosure } from '../components/ProgressiveDisclosure'
import { toast } from '../components/Toast'
import {
  createChangesFeatureStore,
  type ChangeFilterType,
} from '../features/changes'
import { parseUrl, updateUrl } from '../routing/deepLinks'

const SECTION_TITLES: Record<string, string> = {
  changed_files: '1. Changed Files',
  callers_dependents: '2. Callers & Reverse-Import Dependents',
  tool_event_registrations: '3. Tool & Event Registrations',
  adapters_hooks: '4. Adapters & Hooks',
  configuration_schema_migrations: '5. Configuration, Schema & Migrations',
  expected_tests: '6. Expected Tests',
  analysis_limitations: '7. Analysis Limitations',
}

type ManifestSectionId = ReviewCoverageManifest['sections'][number]['id']

function manifestStateColor(st: string): string {
  if (st === 'complete') return 'var(--ok)'
  if (st === 'in_progress') return 'var(--accent)'
  return 'var(--warn)'
}

function changeBadgeTone(c: ChangeEntry): 'success' | 'warning' | 'error' | 'info' | 'muted' {
  if (c.approval === 'approved' || c.approval === 'merged') return 'success'
  if (c.verification === 'FAILED_VERIFICATION') return 'error'
  if (c.verification === 'PARTIALLY_VERIFIED') return 'warning'
  if (c.verification === 'VERIFIED') return 'success'
  if (c.type === 'create') return 'info'
  return 'muted'
}

function changeBadgeLabel(c: ChangeEntry): string {
  if (c.approval) return c.approval
  if (c.verification) return c.verification.toLowerCase().replace(/_/g, ' ')
  return 'unreviewed'
}

export default function ChangesPage(props: { store?: AppStore }) {
  const initialLink = typeof window !== 'undefined' ? parseUrl() : { workspace: 'changes', resourceId: null }
  const initialChangeId =
    initialLink.workspace === 'changes' && initialLink.resourceId ? initialLink.resourceId : null

  const changesStore = createChangesFeatureStore(initialChangeId)
  const [confirmRevertId, setConfirmRevertId] = createSignal<string | null>(null)
  const [impactByPath, setImpactByPath] = createSignal<Record<string, BlastRadiusResponse>>({})
  const [impactLoadingPath, setImpactLoadingPath] = createSignal<string | null>(null)

  const analyzeImpact = async (filePath: string) => {
    setImpactLoadingPath(filePath)
    try {
      const res = await api.getWorkspaceImpact(filePath)
      setImpactByPath((prev) => ({ ...prev, [filePath]: res }))
    } catch (e) {
      toast.error(`Blast-radius analysis failed: ${(e as Error).message}`)
    } finally {
      setImpactLoadingPath(null)
    }
  }

  // Review Completeness Manifest state
  const [sessions, setSessions] = createSignal<Session[]>([])
  const [selectedSessionId, setSelectedSessionId] = createSignal<string>('')
  const [manifest, setManifest] = createSignal<ReviewCoverageManifest | null>(null)
  const [generatingManifest, setGeneratingManifest] = createSignal(false)

  const sessionTitleById = createMemo(() => {
    const map = new Map<string, string>()
    for (const s of sessions()) {
      map.set(s.id, s.title || s.id.slice(0, 8))
    }
    return map
  })

  const loadManifestForSession = async (sid: string) => {
    if (!sid) return
    try {
      const res = await api.getSessionReviewManifest(sid)
      setManifest(res.latest ?? null)
    } catch {
      setManifest(null)
    }
  }

  const handleGenerateManifest = async () => {
    const sid = selectedSessionId()
    if (!sid) {
      toast.error('Select a session first to generate a Review Completeness Manifest')
      return
    }
    setGeneratingManifest(true)
    try {
      const m = await api.generateReviewManifest(sid)
      setManifest(m)
      toast.success('Generated 7-section Review Completeness Manifest')
    } catch (e) {
      toast.error(`Manifest generation failed: ${(e as Error).message}`)
    } finally {
      setGeneratingManifest(false)
    }
  }

  const handleUpdateSectionDisposition = async (
    sectionId: ManifestSectionId,
    disposition: ReviewDisposition,
  ) => {
    const cur = manifest()
    if (!cur) return
    try {
      const updated = await api.updateReviewManifest(cur.id, {
        section: { id: sectionId, disposition },
      })
      setManifest(updated)
    } catch (e) {
      toast.error(`Update failed: ${(e as Error).message}`)
    }
  }

  const refreshAll = async () => {
    const [, sessList] = await Promise.all([
      changesStore.loadChanges(100),
      api.listSessions().catch(() => [] as Session[]),
    ])
    setSessions(sessList)
    if (!selectedSessionId() && sessList.length > 0) {
      const firstId = sessList[0]!.id
      setSelectedSessionId(firstId)
      void loadManifestForSession(firstId)
    } else if (selectedSessionId()) {
      void loadManifestForSession(selectedSessionId())
    }
  }

  const handleConfirmRevert = async (c: ChangeEntry) => {
    setConfirmRevertId(null)
    try {
      const res = await changesStore.revertChangeById(c.id)
      const msg =
        res.action === 'deleted'
          ? `Removed created file ${res.path}`
          : `Restored ${res.path} to pre-change snapshot`
      toast.success(msg)
      if (typeof window !== 'undefined' && changesStore.state().selectedChangeId === null) {
        const current = parseUrl()
        if (current.workspace === 'changes' && current.resourceId === c.id) {
          updateUrl('changes', null)
        }
      }
    } catch (e) {
      toast.error(`Rewind failed: ${(e as Error).message}`)
    }
  }

  onMount(() => {
    void refreshAll()
    if (props.store) {
      const unsub = props.store.subscribeBus((ev) => {
        if (ev.type === 'session.updated' || ev.type === 'file.edited') {
          void changesStore.loadChanges(100)
        }
      })
      onCleanup(unsub)
    }
  })

  const filterChips: Array<{ id: ChangeFilterType; label: () => string }> = [
    { id: 'all', label: () => `All (${changesStore.stats().total})` },
    { id: 'create', label: () => `Created (${changesStore.stats().creates})` },
    { id: 'update', label: () => `Updated (${changesStore.stats().updates})` },
  ]

  return (
    <div
      style={{
        flex: '1',
        display: 'flex',
        'flex-direction': 'column',
        overflow: 'auto',
        background: 'var(--bg-canvas)',
        padding: '18px 14px 28px',
      }}
    >
      <div
        style={{
          'max-width': '1100px',
          margin: '0 auto',
          width: '100%',
          display: 'flex',
          'flex-direction': 'column',
          gap: '14px',
        }}
      >
        <Card padding="14px 16px" style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'flex-wrap': 'wrap' }}>
          <div
            style={{
              width: '28px',
              height: '28px',
              'border-radius': '8px',
              background: 'var(--grad-brand)',
              display: 'grid',
              'place-items': 'center',
              color: 'var(--on-accent)',
              'font-weight': '800',
              'font-size': '14px',
            }}
            aria-hidden="true"
          >
            C
          </div>
          <div style={{ flex: '1', 'min-width': '160px' }}>
            <div style={{ 'font-size': 'var(--fs-lg)', 'font-weight': '700' }}>Changes</div>
            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
              Workspace-wide audit ledger — unified diff, snapshot provenance, and file-level rewind
            </div>
          </div>
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('mira:navigate-workspace', {
                    detail: { workspace: 'work', subTab: 'chat' },
                  }),
                )
              }
              title="Return to Work chat & Coding Workbench"
              style={{
                padding: '5px 10px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                'min-height': '32px',
              }}
            >
              ← Work
            </button>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => void refreshAll()}
              disabled={changesStore.operationalState() === 'loading'}
              style={{
                padding: '5px 10px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                'min-height': '32px',
              }}
            >
              ↻ Refresh
            </button>
            <DataStateBadge state={changesStore.operationalState()} />
          </div>
        </Card>

        <Show when={changesStore.error()}>
          <div class="card" style={{ padding: '12px 16px', color: 'var(--danger)' }}>
            Error: {changesStore.error()}
          </div>
        </Show>

        <Show when={changesStore.operationalState() === 'loading'}>
          <Card padding="16px" style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
            <div class="skeleton" style={{ height: '18px', width: '35%' }} />
            <div class="skeleton" style={{ height: '48px', width: '100%' }} />
            <div class="skeleton" style={{ height: '48px', width: '100%' }} />
          </Card>
        </Show>

        <Show when={changesStore.changes().length === 0 && changesStore.operationalState() === 'empty'}>
          <div class="card" style={{ padding: '20px', color: 'var(--fg-muted)', 'text-align': 'center', 'font-size': 'var(--fs-xs)' }}>
            No file changes recorded in this workspace yet.
          </div>
        </Show>

        {/* Review Completeness Manifest & Candidate Hash Verification */}
        <Card padding="16px" style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
          <SectionHeader
            title="Review Completeness Manifest"
            sub="7-section coverage ledger across git diff, CodeGraph dependents, registrations & workspace fingerprint"
            right={
              <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                <select
                  value={selectedSessionId()}
                  onChange={(e) => {
                    const id = e.currentTarget.value
                    setSelectedSessionId(id)
                    void loadManifestForSession(id)
                  }}
                  style={{
                    padding: '5px 8px',
                    'border-radius': 'var(--r-sm)',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--fg)',
                    'font-size': 'var(--fs-xs)',
                    'max-width': '220px',
                  }}
                  aria-label="Session for review manifest"
                >
                  <For each={sessions()}>
                    {(s) => <option value={s.id}>{s.title || s.id.slice(0, 8)}</option>}
                  </For>
                </select>
                <button
                  type="button"
                  class="btn btn-solid"
                  disabled={generatingManifest() || !selectedSessionId()}
                  onClick={() => void handleGenerateManifest()}
                  style={{ padding: '5px 12px', 'font-size': 'var(--fs-xs)' }}
                >
                  {generatingManifest() ? 'Generating…' : 'Generate Manifest'}
                </button>
              </div>
            }
          />

          <Show
            when={manifest()}
            fallback={
              <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                No review completeness manifest recorded for this session yet. Click Generate Manifest to fingerprint the candidate workspace and map all 7 review surfaces.
              </div>
            }
          >
            {(m) => (
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                <div
                  class="tabular-nums"
                  style={{
                    display: 'flex',
                    gap: '10px',
                    'flex-wrap': 'wrap',
                    'font-size': 'var(--fs-xs)',
                    'font-family': 'var(--font-mono)',
                    color: 'var(--fg-subtle)',
                  }}
                >
                  <span style={{ color: manifestStateColor(m().state), 'font-weight': '600' }}>
                    ● {m().state}
                  </span>
                  <span>·</span>
                  <span>{(m().diff?.changedFiles ?? []).length} changed files</span>
                  <span>·</span>
                  <span>{(m().items ?? []).length} tracked items</span>
                  <span>·</span>
                  <span>{m().graph?.indexedFiles ?? 0} CodeGraph files</span>
                  <Show when={m().candidateHash}>
                    <span>·</span>
                    <span title={m().candidateHash}>fp:{m().candidateHash?.slice(0, 12)}</span>
                  </Show>
                </div>

                <Show when={(m().blockers ?? []).length > 0}>
                  <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--warn)' }}>
                    Remaining: {(m().blockers ?? []).join(' · ')}
                  </div>
                </Show>

                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                  <For each={m().sections ?? []}>
                    {(sec) => (
                      <div
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                          gap: '10px',
                          padding: '8px 10px',
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border)',
                          'border-radius': 'var(--r-sm)',
                          'font-size': 'var(--fs-xs)',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <div style={{ flex: '1', 'min-width': '220px' }}>
                          <div style={{ 'font-weight': '600', color: 'var(--fg)' }}>
                            {SECTION_TITLES[sec.id] ?? sec.id}
                          </div>
                          <div style={{ color: 'var(--fg-subtle)', 'margin-top': '2px' }}>
                            {(sec.candidatePaths ?? []).length > 0
                              ? (sec.candidatePaths ?? []).slice(0, 4).join(', ') +
                                ((sec.candidatePaths ?? []).length > 4
                                  ? ` (+${(sec.candidatePaths ?? []).length - 4} more)`
                                  : '')
                              : sec.reason || 'No candidate files'}
                          </div>
                        </div>
                        <select
                          value={sec.disposition}
                          onChange={(e) =>
                            void handleUpdateSectionDisposition(
                              sec.id,
                              e.currentTarget.value as ReviewDisposition,
                            )
                          }
                          aria-label={`Disposition for ${sec.id}`}
                          style={{
                            padding: '4px 8px',
                            background: 'var(--bg-app)',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-sm)',
                            color: 'var(--fg)',
                            'font-size': 'var(--fs-xs)',
                          }}
                        >
                          <option value="pending">pending</option>
                          <option value="inspected">inspected</option>
                          <option value="tested">tested</option>
                          <option value="not_applicable">not_applicable</option>
                          <option value="unresolved">unresolved</option>
                        </select>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            )}
          </Show>
        </Card>

        {/* Changes list — Filter Toolbar + Progressive Disclosure + DiffViewer + Rewind */}
        <Show when={changesStore.changes().length > 0}>
          <Card padding="0">
            <div
              style={{
                padding: '12px 16px',
                'border-bottom': '1px solid var(--border)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              }}
            >
              <SectionHeader
                title="Change History"
                sub={`${changesStore.stats().filtered} matching · showing ${changesStore.visibleChanges().length} of ${changesStore.stats().total}`}
                right={
                  <Show when={changesStore.hasHidden()}>
                    <button
                      type="button"
                      onClick={() => changesStore.toggleShowAll()}
                      style={{
                        padding: '4px 10px',
                        'border-radius': 'var(--r-sm)',
                        border: '1px solid var(--border-strong)',
                        background: 'var(--bg-surface)',
                        color: 'var(--fg-muted)',
                        'font-size': 'var(--fs-xs)',
                        'font-weight': '600',
                        cursor: 'pointer',
                      }}
                    >
                      {changesStore.state().showAll
                        ? 'Show less'
                        : `Show all ${changesStore.filteredChanges().length}`}
                    </button>
                  </Show>
                }
              />

              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                }}
              >
                <div style={{ display: 'inline-flex', gap: '4px' }} role="group" aria-label="Filter by change type">
                  <For each={filterChips}>
                    {(chip) => {
                      const active = () => changesStore.state().filterType === chip.id
                      return (
                        <button
                          type="button"
                          onClick={() => changesStore.setFilter(chip.id)}
                          aria-pressed={active()}
                          style={{
                            padding: '4px 9px',
                            'border-radius': 'var(--r-sm)',
                            border: active()
                              ? '1px solid var(--accent-border)'
                              : '1px solid var(--border)',
                            background: active() ? 'var(--accent-soft)' : 'var(--bg-surface)',
                            color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '600',
                            cursor: 'pointer',
                          }}
                        >
                          {chip.label()}
                        </button>
                      )
                    }}
                  </For>
                </div>

                <input
                  type="search"
                  value={changesStore.state().searchQuery}
                  onInput={(e) => changesStore.setSearchQuery(e.currentTarget.value)}
                  placeholder="Filter by file path or agent…"
                  aria-label="Filter changes by path or agent"
                  style={{
                    flex: '1',
                    'min-width': '180px',
                    padding: '5px 9px',
                    'border-radius': 'var(--r-sm)',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--fg)',
                    'font-size': 'var(--fs-xs)',
                  }}
                />

                <Show when={sessions().length > 0}>
                  <select
                    value={changesStore.state().sessionFilter}
                    onChange={(e) => changesStore.setSessionFilter(e.currentTarget.value)}
                    aria-label="Filter changes by session"
                    style={{
                      padding: '5px 8px',
                      'border-radius': 'var(--r-sm)',
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      color: 'var(--fg)',
                      'font-size': 'var(--fs-xs)',
                      'max-width': '200px',
                    }}
                  >
                    <option value="">All sessions</option>
                    <For each={sessions()}>
                      {(s) => <option value={s.id}>{s.title || s.id.slice(0, 8)}</option>}
                    </For>
                  </select>
                </Show>
              </div>
            </div>

            <Show
              when={changesStore.visibleChanges().length > 0}
              fallback={
                <div
                  style={{
                    padding: '18px',
                    color: 'var(--fg-muted)',
                    'text-align': 'center',
                    'font-size': 'var(--fs-xs)',
                  }}
                >
                  No changes match the active filters.
                </div>
              }
            >
              <For each={changesStore.visibleChanges()}>
                {(c) => {
                  const isReverting = () => changesStore.revertingId() === c.id
                  const isConfirming = () => confirmRevertId() === c.id
                  const isSelected = () => changesStore.state().selectedChangeId === c.id
                  return (
                    <ProgressiveDisclosure
                      title={c.path}
                      metric={c.type}
                      badgeLabel={changeBadgeLabel(c)}
                      badgeTone={changeBadgeTone(c)}
                      defaultOpen={isSelected()}
                    >
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '10px',
                          'font-size': 'var(--fs-xs)',
                        }}
                      >
                        <DiffViewer
                          path={c.path}
                          diff={c.diff}
                          before={c.before}
                          after={c.after ?? undefined}
                        />

                        {/* Metadata row — honest values only */}
                        <div
                          style={{
                            display: 'flex',
                            gap: '14px',
                            'flex-wrap': 'wrap',
                            color: 'var(--fg-subtle)',
                          }}
                        >
                          <span>Agent: {c.agent ?? 'not recorded'}</span>
                          <span>
                            Session:{' '}
                            {c.sessionId
                              ? (sessionTitleById().get(c.sessionId) ?? c.sessionId.slice(0, 8))
                              : 'not recorded'}
                          </span>
                          <span>
                            Tools:{' '}
                            {Array.isArray(c.tools) && c.tools.length > 0
                              ? c.tools.join(', ')
                              : 'not recorded'}
                          </span>
                          <span>Tests: {c.tests ?? 'not recorded'}</span>
                          <span>Verification: {c.verification ?? 'unverified'}</span>
                        </div>

                        {/* Snapshot, timestamp, and Rewind action */}
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '10px',
                            'flex-wrap': 'wrap',
                            'padding-top': '4px',
                            'border-top': '1px solid var(--border)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              gap: '12px',
                              'flex-wrap': 'wrap',
                              color: 'var(--fg-faint)',
                              'font-family': 'var(--font-mono)',
                            }}
                          >
                            <span>Snapshot: {c.snapshot ?? c.id}</span>
                            <span>Rollback: {c.rollback ?? 'unavailable'}</span>
                            <span>{new Date(c.createdAt).toLocaleString()}</span>
                          </div>

                          <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                            <button
                              type="button"
                              class="btn btn-ghost"
                              disabled={impactLoadingPath() === c.path}
                              onClick={() => void analyzeImpact(c.path)}
                              style={{
                                padding: '4px 10px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--border-strong)',
                                'border-radius': 'var(--r-sm)',
                                color: 'var(--accent)',
                              }}
                            >
                              {impactLoadingPath() === c.path ? 'Analyzing…' : 'Analyze Blast Radius'}
                            </button>

                            <Show when={c.rollback === 'available'}>
                              <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                              <Show
                                when={isConfirming()}
                                fallback={
                                  <button
                                    type="button"
                                    class="btn btn-ghost"
                                    disabled={isReverting()}
                                    onClick={() => setConfirmRevertId(c.id)}
                                    style={{
                                      padding: '4px 10px',
                                      'font-size': 'var(--fs-xs)',
                                      border: '1px solid var(--border-strong)',
                                      'border-radius': 'var(--r-sm)',
                                      color: 'var(--warn)',
                                    }}
                                  >
                                    {isReverting()
                                      ? 'Rewinding…'
                                      : c.type === 'create'
                                        ? '↩ Rewind (Delete Created File)'
                                        : '↩ Rewind to Pre-Change'}
                                  </button>
                                }
                              >
                                <span style={{ color: 'var(--warn)', 'font-weight': '600' }}>
                                  {c.type === 'create'
                                    ? 'Delete this newly created file?'
                                    : 'Restore pre-change snapshot on disk?'}
                                </span>
                                <button
                                  type="button"
                                  class="btn btn-solid"
                                  disabled={isReverting()}
                                  onClick={() => void handleConfirmRevert(c)}
                                  style={{
                                    padding: '4px 10px',
                                    'font-size': 'var(--fs-xs)',
                                    background: 'var(--danger)',
                                    color: '#fff',
                                  }}
                                >
                                  {isReverting() ? 'Rewinding…' : 'Confirm Rewind'}
                                </button>
                                <button
                                  type="button"
                                  class="btn btn-ghost"
                                  onClick={() => setConfirmRevertId(null)}
                                  style={{
                                    padding: '4px 8px',
                                    'font-size': 'var(--fs-xs)',
                                    border: '1px solid var(--border)',
                                    'border-radius': 'var(--r-sm)',
                                  }}
                                >
                                  Cancel
                                </button>
                                </Show>
                              </div>
                            </Show>
                          </div>
                        </div>

                        <Show when={impactByPath()[c.path]}>
                          {(imp) => (
                            <div class="mira-impact-panel tabular-nums">
                              <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' }}>
                                <span style={{ 'font-weight': '700', color: 'var(--fg)' }}>
                                  CodeGraph Blast Radius · risk:{' '}
                                  <span
                                    style={{
                                      color:
                                        imp().riskTier === 'high'
                                          ? 'var(--danger)'
                                          : imp().riskTier === 'medium'
                                            ? 'var(--warn)'
                                            : 'var(--ok)',
                                    }}
                                  >
                                    {imp().riskTier.toUpperCase()}
                                  </span>
                                </span>
                                <span class="mira-meta-inline">
                                  {imp().impactedProdFiles.length} prod dependents · {imp().impactedTestFiles.length} test suites
                                </span>
                              </div>
                              <Show when={imp().impactedProdFiles.length > 0}>
                                <div class="mira-meta-inline">
                                  Impacted files:{' '}
                                  {imp()
                                    .impactedProdFiles.slice(0, 6)
                                    .map((f) => `${f.file} (d=${f.distance})`)
                                    .join(', ')}
                                </div>
                              </Show>
                              <Show when={imp().impactedTestFiles.length > 0}>
                                <div class="mira-meta-inline">
                                  Impacted tests:{' '}
                                  {imp()
                                    .impactedTestFiles.slice(0, 5)
                                    .map((f) => f.file)
                                    .join(', ')}
                                </div>
                              </Show>
                              <Show when={imp().recommendedTestCommand}>
                                <div style={{ 'font-family': 'var(--font-mono)', color: 'var(--fg-muted)' }}>
                                  Suggested check: <code>{imp().recommendedTestCommand}</code>
                                </div>
                              </Show>
                            </div>
                          )}
                        </Show>
                      </div>
                    </ProgressiveDisclosure>
                  )
                }}
              </For>
            </Show>
          </Card>
        </Show>
      </div>
    </div>
  )
}
