// @ts-nocheck
import { createSignal, onMount, onCleanup, For, Show } from 'solid-js'
import { req } from '../api/client'
import { toast } from '../components/Toast'

interface PlaybookSummary {
  id: string
  version: string
  title: string
  category: string
  state: string
  permissionsCap: string
  riskTier?: string
  artifactHash: string
  triggers?: string[]
  pendingRevisions?: number
  requiredChecks?: string[]
}

interface PlaybookRevisionRow {
  id: string
  playbookId: string
  version: string
  state: string
  yamlContent: string
  artifactHash: string
  parentVersion?: string
  createdBy: string
  evidenceJson?: string
  createdAt: number
  updatedAt: number
  baselineVersion?: string | null
  baselineYamlContent?: string | null
}

function stateColor(state: string): string {
  switch (state) {
    case 'approved':
      return 'var(--ok)'
    case 'under_review':
      return 'var(--warn)'
    case 'draft':
      return 'var(--accent)'
    case 'rejected':
    case 'suspended':
      return 'var(--danger)'
    default:
      return 'var(--fg-faint)'
  }
}

function buildLineDiff(baseline: string | null | undefined, proposed: string): Array<{ kind: 'same' | 'add' | 'del'; text: string }> {
  const a = (baseline ?? '').split('\n')
  const b = proposed.split('\n')
  if (!baseline) return b.map((text) => ({ kind: 'add' as const, text }))
  const out: Array<{ kind: 'same' | 'add' | 'del'; text: string }> = []
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i++) {
    const la = a[i]
    const lb = b[i]
    if (la === lb && la !== undefined) {
      out.push({ kind: 'same', text: la })
    } else {
      if (la !== undefined) out.push({ kind: 'del', text: la })
      if (lb !== undefined) out.push({ kind: 'add', text: lb })
    }
  }
  return out
}

export default function PlaybooksPage(_props: { store?: any }) {
  const [playbooks, setPlaybooks] = createSignal<PlaybookSummary[]>([])
  const [selectedId, setSelectedId] = createSignal<string | null>('repository-audit')
  const [selectedDetail, setSelectedDetail] = createSignal<any | null>(null)
  const [pendingApprovals, setPendingApprovals] = createSignal<PlaybookRevisionRow[]>([])
  const [historyRows, setHistoryRows] = createSignal<any[]>([])
  const [proposals, setProposals] = createSignal<PlaybookRevisionRow[]>([])
  const [loading, setLoading] = createSignal<boolean>(true)
  const [subTab, setSubTab] = createSignal<'registry' | 'detail' | 'approvals' | 'history' | 'proposals'>('registry')
  const [search, setSearch] = createSignal<string>('')
  const [stateFilter, setStateFilter] = createSignal<string>('all')

  // Governance action state
  const [rationales, setRationales] = createSignal<Record<string, string>>({})
  const [busyDecision, setBusyDecision] = createSignal<string | null>(null)
  const [showProposeForm, setShowProposeForm] = createSignal(false)
  const [proposeYaml, setProposeYaml] = createSignal('')
  const [proposeSubmitting, setProposeSubmitting] = createSignal(false)

  const fetchAll = async () => {
    setLoading(true)
    try {
      const [regRes, pendingRes, histRes, propRes] = await Promise.all([
        req<{ ok: boolean; playbooks: PlaybookSummary[] }>('/playbooks'),
        req<{ ok: boolean; pending: PlaybookRevisionRow[] }>('/playbooks/approvals/pending'),
        req<{ ok: boolean; history: any[] }>('/playbooks/history/executions'),
        req<{ ok: boolean; proposals: PlaybookRevisionRow[] }>('/playbooks/proposals/list'),
      ])
      if (regRes?.ok && Array.isArray(regRes.playbooks)) {
        setPlaybooks(regRes.playbooks)
        if (!selectedId() && regRes.playbooks.length > 0) {
          setSelectedId(regRes.playbooks[0].id)
        }
      }
      if (pendingRes?.ok && Array.isArray(pendingRes.pending)) {
        setPendingApprovals(pendingRes.pending)
      }
      if (histRes?.ok && Array.isArray(histRes.history)) {
        setHistoryRows(histRes.history)
      }
      if (propRes?.ok && Array.isArray(propRes.proposals)) {
        setProposals(propRes.proposals)
      }
    } catch (e) {
      toast.error(`Failed to load playbooks: ${(e as Error).message}`)
    } finally {
      setLoading(false)
    }
  }

  const fetchDetail = async (id: string) => {
    try {
      const res = await req<{
        ok: boolean
        playbook: any
        yamlContent: string
        artifactHash: string
        revisions: PlaybookRevisionRow[]
        auditTrail: any[]
      }>(`/playbooks/${encodeURIComponent(id)}`)
      if (res?.ok) {
        setSelectedDetail(res)
        setProposeYaml(res.yamlContent || '')
      }
    } catch (e) {
      toast.error(`Failed to load playbook detail: ${(e as Error).message}`)
    }
  }

  const syncFromRoute = () => {
    const rawHash = (window.location.hash || '').replace(/^#\/?/, '')
    const pathParts = (window.location.pathname || '').split('/').filter(Boolean)
    let target = ''
    if (rawHash.startsWith('playbooks/')) {
      target = rawHash.slice('playbooks/'.length)
    } else if (rawHash.startsWith('playbook/')) {
      target = rawHash.slice('playbook/'.length)
    } else if (rawHash) {
      target = rawHash
    } else if (pathParts[0] === 'playbooks' && pathParts.length > 1) {
      target = pathParts.slice(1).join('/')
    }

    if (!target) return

    if (target === 'approvals') {
      setSubTab('approvals')
    } else if (target === 'proposals') {
      setSubTab('proposals')
    } else if (target === 'history') {
      setSubTab('history')
    } else if (target === 'registry') {
      setSubTab('registry')
    } else if (target.startsWith('detail/')) {
      const pid = target.slice('detail/'.length)
      if (pid) {
        setSelectedId(pid)
        void fetchDetail(pid)
        setSubTab('detail')
      }
    } else {
      setSelectedId(target)
      void fetchDetail(target)
      setSubTab('detail')
    }
  }

  onMount(() => {
    void fetchAll().then(() => {
      syncFromRoute()
      if (selectedId() && subTab() === 'detail') {
        void fetchDetail(selectedId()!)
      }
    })

    const onHashChange = () => syncFromRoute()
    window.addEventListener('hashchange', onHashChange)

    const onOpenPlaybook = (e: Event) => {
      const detail = (e as CustomEvent<{ playbookId?: string; tab?: string }>).detail
      if (detail?.tab && ['registry', 'detail', 'approvals', 'history', 'proposals'].includes(detail.tab)) {
        setSubTab(detail.tab as any)
      }
      if (detail?.playbookId) {
        setSelectedId(detail.playbookId)
        void fetchDetail(detail.playbookId)
        setSubTab('detail')
      }
    }
    window.addEventListener('mira:open-playbook', onOpenPlaybook)

    onCleanup(() => {
      window.removeEventListener('hashchange', onHashChange)
      window.removeEventListener('mira:open-playbook', onOpenPlaybook)
    })
  })

  const filtered = () => {
    const q = search().toLowerCase()
    return playbooks().filter((p) => {
      if (stateFilter() !== 'all' && p.state !== stateFilter()) return false
      if (
        q &&
        !p.title.toLowerCase().includes(q) &&
        !p.id.toLowerCase().includes(q) &&
        !(p.triggers ?? []).some((t) => t.toLowerCase().includes(q))
      ) {
        return false
      }
      return true
    })
  }

  const handlePropose = async (id: string) => {
    const yamlContent = proposeYaml().trim()
    if (!yamlContent) {
      toast.error('Enter YAML content for the new revision')
      return
    }
    setProposeSubmitting(true)
    try {
      const detail = selectedDetail()
      await req(`/playbooks/${encodeURIComponent(id)}/proposals`, {
        method: 'POST',
        body: JSON.stringify({
          yamlContent,
          parentVersion: detail?.playbook?.version,
          submitForReview: true,
        }),
      })
      toast.success(`Submitted revision proposal for ${id}`)
      setShowProposeForm(false)
      await Promise.all([fetchAll(), fetchDetail(id)])
      setSubTab('approvals')
    } catch (e) {
      toast.error(`Proposal rejected: ${(e as Error).message}`)
    } finally {
      setProposeSubmitting(false)
    }
  }

  const handleDecision = async (
    playbookId: string,
    version: string,
    action: 'approve' | 'request_changes' | 'reject' | 'suspend' | 'restore',
  ) => {
    const key = `${playbookId}@${version}`
    const rationale = (rationales()[key] ?? '').trim()
    if (!rationale) {
      toast.error('Governance decision requires a non-empty rationale')
      return
    }
    setBusyDecision(`${key}:${action}`)
    try {
      await req(
        `/playbooks/${encodeURIComponent(playbookId)}/revisions/${encodeURIComponent(version)}/decision`,
        {
          method: 'POST',
          body: JSON.stringify({ action, rationale }),
        },
      )
      toast.success(`Playbook ${key}: ${action} recorded`)
      setRationales((prev) => ({ ...prev, [key]: '' }))
      await fetchAll()
      if (selectedId() === playbookId) await fetchDetail(playbookId)
    } catch (e) {
      toast.error(`Governance action failed: ${(e as Error).message}`)
    } finally {
      setBusyDecision(null)
    }
  }

  return (
    <div
      data-slot="playbooks-page"
      style={{
        flex: '1',
        display: 'flex',
        'flex-direction': 'column',
        overflow: 'auto',
        background: 'var(--bg-canvas)',
        'min-width': '0',
      }}
    >
      <div class="scroll" style={{ flex: '1', overflow: 'auto', padding: '18px 14px 28px' }}>
        <div
          style={{
            'max-width': '1100px',
            margin: '0 auto',
            display: 'flex',
            'flex-direction': 'column',
            gap: '14px',
          }}
        >
          {/* Header */}
          <div
            class="card"
            style={{
              padding: '14px 16px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '10px',
              background: 'var(--bg-surface)',
            }}
          >
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '10px',
                'flex-wrap': 'wrap',
                'justify-content': 'space-between',
              }}
            >
              <div>
                <div style={{ 'font-size': 'var(--fs-lg)', 'font-weight': '700', 'letter-spacing': '-0.02em' }}>
                  MIRA OPERATIONAL PLAYBOOKS & PROOF
                </div>
                <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', 'line-height': '1.4' }}>
                  Git-tracked YAML procedures · Adaptive pre-flight gates · Narrow-only toolbox caps · Deterministic proof bundles
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                <span style={{ 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)', color: 'var(--fg-faint)', 'font-variant-numeric': 'tabular-nums' }}>
                  {playbooks().filter((p) => p.state === 'approved').length} approved · {pendingApprovals().length} pending
                </span>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => {
                    void fetchAll()
                    if (selectedId()) void fetchDetail(selectedId()!)
                  }}
                  style={{ padding: '6px 10px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--border)' }}
                >
                  ↻ Refresh
                </button>
              </div>
            </div>

            {/* Five interface sections */}
            <div
              role="tablist"
              aria-label="Playbooks sections"
              style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'border-top': '1px solid var(--border)', 'padding-top': '10px' }}
            >
              <For
                each={[
                  { id: 'registry', label: 'Registry' },
                  { id: 'detail', label: 'Playbook Detail' },
                  { id: 'approvals', label: `Approval Center (${pendingApprovals().length})` },
                  { id: 'history', label: `Execution History (${historyRows().length})` },
                  { id: 'proposals', label: `Evolution Proposals (${proposals().length})` },
                ]}
              >
                {(t) => {
                  const active = () => subTab() === t.id
                  return (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active() ? 'true' : 'false'}
                      onClick={() => {
                        setSubTab(t.id as any)
                        window.location.hash = `/playbooks/${t.id}`
                      }}
                      style={{
                        padding: '6px 12px',
                        'border-radius': 'var(--r-md)',
                        border: active() ? '1px solid var(--accent-border)' : '1px solid transparent',
                        background: active() ? 'var(--accent-soft)' : 'transparent',
                        color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                        'font-size': 'var(--fs-xs)',
                        'font-weight': active() ? 700 : 500,
                        cursor: 'pointer',
                      }}
                    >
                      {t.label}
                    </button>
                  )
                }}
              </For>
            </div>
          </div>

          {/* Section 1: Registry */}
          <Show when={subTab() === 'registry'}>
            <div class="card" style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
              <div style={{ display: 'flex', gap: '10px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                <input
                  type="text"
                  placeholder="Search by id, title, or trigger..."
                  value={search()}
                  onInput={(e) => setSearch(e.currentTarget.value)}
                  style={{
                    flex: '1',
                    'min-width': '220px',
                    padding: '8px 12px',
                    'border-radius': 'var(--r-md)',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-app)',
                    color: 'var(--fg)',
                    'font-size': 'var(--fs-xs)',
                  }}
                />
                <select
                  value={stateFilter()}
                  onChange={(e) => setStateFilter(e.currentTarget.value)}
                  style={{
                    padding: '8px 10px',
                    'border-radius': 'var(--r-md)',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-app)',
                    color: 'var(--fg)',
                    'font-size': 'var(--fs-xs)',
                  }}
                >
                  <option value="all">All States</option>
                  <option value="approved">Approved</option>
                  <option value="under_review">Under Review</option>
                  <option value="draft">Draft</option>
                  <option value="deprecated">Deprecated</option>
                  <option value="suspended">Suspended</option>
                  <option value="rejected">Rejected</option>
                </select>
              </div>

              <Show when={!loading() && filtered().length === 0}>
                <div style={{ padding: '24px', color: 'var(--fg-faint)', 'text-align': 'center', 'font-size': 'var(--fs-xs)' }}>
                  No playbooks match the current filter.
                </div>
              </Show>

              <div style={{ display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(300px, 1fr))', gap: '12px' }}>
                <For each={filtered()}>
                  {(p) => (
                    <div
                      class="card"
                      onClick={() => {
                        setSelectedId(p.id)
                        void fetchDetail(p.id)
                        setSubTab('detail')
                        window.location.hash = `/playbooks/${p.id}`
                      }}
                      style={{
                        padding: '14px',
                        cursor: 'pointer',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '8px',
                        border: selectedId() === p.id ? '1px solid var(--accent-border)' : '1px solid var(--border)',
                        background: 'var(--bg-surface)',
                      }}
                    >
                      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' }}>
                        <span style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                          {p.title}
                        </span>
                        <span
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            'font-weight': 700,
                            color: stateColor(p.state),
                            'font-family': 'var(--font-mono)',
                          }}
                        >
                          ● {p.state}
                        </span>
                      </div>
                      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)', 'font-family': 'var(--font-mono)', 'font-variant-numeric': 'tabular-nums' }}>
                        {p.id} · v{p.version} · {p.permissionsCap} · risk:{p.riskTier ?? 'low'}
                      </div>
                      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-muted)' }}>
                        Proof: {(p.requiredChecks ?? []).join(' · ')}
                      </div>
                      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)', 'font-family': 'var(--font-mono)' }}>
                        sha256:{p.artifactHash?.slice(0, 12)}
                        <Show when={(p.pendingRevisions ?? 0) > 0}>
                          {' '}· {p.pendingRevisions} pending revision
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          {/* Section 2: Playbook Detail */}
          <Show when={subTab() === 'detail'}>
            <div class="card" style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '14px' }}>
              <Show
                when={selectedDetail()?.playbook}
                fallback={
                  <div style={{ color: 'var(--fg-faint)', padding: '24px', 'text-align': 'center', 'font-size': 'var(--fs-xs)' }}>
                    Select a playbook from the Registry.
                  </div>
                }
              >
                {(d) => {
                  const pb = () => d().playbook
                  const revKey = () => `${pb().id}@${pb().version}`
                  return (
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}>
                      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'flex-start', 'flex-wrap': 'wrap', gap: '10px' }}>
                        <div>
                          <h2 style={{ 'font-size': 'var(--fs-md)', 'font-weight': 700, margin: 0 }}>
                            {pb().title}
                          </h2>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)', color: 'var(--fg-subtle)', 'margin-top': '4px' }}>
                            {pb().id} · v{pb().version} · <span style={{ color: stateColor(pb().state), 'font-weight': 700 }}>{pb().state}</span> · {pb().toolbox.permissionsCap} · risk:{pb().preflight.riskTier}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                          <button
                            type="button"
                            class="btn btn-ghost"
                            onClick={() => setShowProposeForm(!showProposeForm())}
                            style={{ padding: '6px 10px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--accent-border)', color: 'var(--accent)' }}
                          >
                            {showProposeForm() ? 'Cancel Proposal' : '+ Propose Revision'}
                          </button>
                          <Show when={pb().state === 'approved'}>
                            <button
                              type="button"
                              class="btn btn-danger-ghost"
                              disabled={busyDecision() !== null}
                              onClick={() => {
                                setRationales((prev) => ({
                                  ...prev,
                                  [revKey()]: prev[revKey()] || 'Suspended via governance console',
                                }))
                                void handleDecision(pb().id, pb().version, 'suspend')
                              }}
                              style={{ padding: '6px 10px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--danger-border)' }}
                            >
                              Suspend Version
                            </button>
                          </Show>
                        </div>
                      </div>

                      <p style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', margin: 0, 'line-height': 1.5 }}>
                        {pb().instructions}
                      </p>

                      <Show when={showProposeForm()}>
                        <div style={{ padding: '12px', border: '1px solid var(--accent-border)', 'border-radius': 'var(--r-md)', background: 'var(--bg-app)', display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                          <div style={{ 'font-size': 'var(--fs-xs)', 'font-weight': 700 }}>
                            Propose New Semantic Version (Approved v{pb().version} remains immutable)
                          </div>
                          <textarea
                            value={proposeYaml()}
                            onInput={(e) => setProposeYaml(e.currentTarget.value)}
                            rows={12}
                            style={{
                              width: '100%',
                              padding: '10px',
                              'font-family': 'var(--font-mono)',
                              'font-size': 'var(--fs-2xs)',
                              background: 'var(--bg-surface)',
                              color: 'var(--fg)',
                              border: '1px solid var(--border)',
                              'border-radius': 'var(--r-sm)',
                            }}
                          />
                          <div style={{ display: 'flex', 'justify-content': 'flex-end', gap: '8px' }}>
                            <button
                              type="button"
                              class="btn btn-primary"
                              disabled={proposeSubmitting()}
                              onClick={() => void handlePropose(pb().id)}
                              style={{ padding: '6px 14px', 'font-size': 'var(--fs-xs)' }}
                            >
                              {proposeSubmitting() ? 'Validating & Submitting…' : 'Submit for Review'}
                            </button>
                          </div>
                        </div>
                      </Show>

                      {/* Preflight, Toolbox, Steps, Proof Grid */}
                      <div style={{ display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' }}>
                        <div style={{ padding: '12px', border: '1px solid var(--border)', 'border-radius': 'var(--r-md)', background: 'var(--bg-app)' }}>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-weight': 700, 'text-transform': 'uppercase', color: 'var(--fg-muted)', 'margin-bottom': '6px' }}>
                            Toolbox Contract (Narrow-Only)
                          </div>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)', color: 'var(--fg-subtle)', 'line-height': 1.6 }}>
                            <div>allowed: {pb().toolbox.allowedTools.join(', ') || 'all'}</div>
                            <div>denied: {pb().toolbox.deniedTools.join(', ') || 'none'}</div>
                            <div>bashAllowlist: {pb().toolbox.bashAllowlist.join(', ') || 'none'}</div>
                            <div>
                              caps: calls={pb().toolbox.budgetCaps?.maxToolCalls ?? 'default'} · cost=${pb().toolbox.budgetCaps?.maxCostUSD ?? 'default'}
                            </div>
                          </div>
                        </div>

                        <div style={{ padding: '12px', border: '1px solid var(--border)', 'border-radius': 'var(--r-md)', background: 'var(--bg-app)' }}>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-weight': 700, 'text-transform': 'uppercase', color: 'var(--fg-muted)', 'margin-bottom': '6px' }}>
                            Preflight & Proof Gates
                          </div>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)', color: 'var(--fg-subtle)', 'line-height': 1.6 }}>
                            <div>dimensions: {pb().preflight.dimensions.join(', ')}</div>
                            <div>requiredFields: {pb().preflight.requiredFields.map((r: any) => `${r.key}(L${r.levelIfMissing})`).join(', ') || 'none'}</div>
                            <div>proofChecks: {pb().proof.requiredChecks.join(', ')}</div>
                          </div>
                        </div>
                      </div>

                      {/* Ordered Steps */}
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                        <div style={{ 'font-size': 'var(--fs-2xs)', 'font-weight': 700, 'text-transform': 'uppercase', color: 'var(--fg-muted)' }}>
                          Procedure Steps
                        </div>
                        <For each={pb().steps ?? []}>
                          {(st: any, idx) => (
                            <div style={{ padding: '8px 10px', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)', background: 'var(--bg-app)' }}>
                              <div style={{ 'font-size': 'var(--fs-xs)', 'font-weight': 700 }}>
                                {idx() + 1}. {st.title}
                              </div>
                              <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)', 'margin-top': '2px' }}>
                                {st.instructions}
                              </div>
                            </div>
                          )}
                        </For>
                      </div>

                      {/* Revisions & Audit History */}
                      <Show when={(d().revisions ?? []).length > 0}>
                        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-weight': 700, 'text-transform': 'uppercase', color: 'var(--fg-muted)' }}>
                            Revision Ledger ({d().revisions.length})
                          </div>
                          <For each={d().revisions}>
                            {(rev: PlaybookRevisionRow) => (
                              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', padding: '7px 10px', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)', 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)' }}>
                                <span>
                                  v{rev.version} · <strong style={{ color: stateColor(rev.state) }}>{rev.state}</strong> · by {rev.createdBy} · sha:{rev.artifactHash.slice(0, 10)}
                                </span>
                                <Show when={rev.state === 'deprecated' || rev.state === 'suspended'}>
                                  <button
                                    type="button"
                                    class="btn btn-ghost"
                                    onClick={() => {
                                      setRationales((prev) => ({
                                        ...prev,
                                        [`${rev.playbookId}@${rev.version}`]: 'Restored from governance ledger',
                                      }))
                                      void handleDecision(rev.playbookId, rev.version, 'restore')
                                    }}
                                    style={{ padding: '3px 8px', 'font-size': 'var(--fs-2xs)', border: '1px solid var(--border)' }}
                                  >
                                    Restore
                                  </button>
                                </Show>
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>

                      <div>
                        <div style={{ 'font-size': 'var(--fs-2xs)', 'font-weight': 700, 'text-transform': 'uppercase', color: 'var(--fg-muted)', 'margin-bottom': '4px' }}>
                          Canonical YAML Source (Git Canonical · sha256:{d().artifactHash?.slice(0, 12)})
                        </div>
                        <pre
                          style={{
                            padding: '12px',
                            background: 'var(--bg-app)',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-md)',
                            'font-family': 'var(--font-mono)',
                            'font-size': 'var(--fs-2xs)',
                            overflow: 'auto',
                            'max-height': '320px',
                            color: 'var(--fg)',
                          }}
                        >
                          {d().yamlContent}
                        </pre>
                      </div>
                    </div>
                  )
                }}
              </Show>
            </div>
          </Show>

          {/* Section 3: Approval Center */}
          <Show when={subTab() === 'approvals'}>
            <div class="card" style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
              <div style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)' }}>Playbook Approval Center</div>
              <p style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', margin: 0 }}>
                Review YAML diffs, enforce two-person governance & rationale logging, and promote or reject proposed revisions.
              </p>
              <Show
                when={pendingApprovals().length > 0}
                fallback={
                  <div style={{ padding: '16px', background: 'var(--bg-app)', border: '1px dashed var(--border)', 'border-radius': 'var(--r-md)', 'text-align': 'center', color: 'var(--fg-faint)', 'font-size': 'var(--fs-xs)' }}>
                    No pending playbook revisions awaiting approval. All active playbooks are verified.
                  </div>
                }
              >
                <For each={pendingApprovals()}>
                  {(rev) => {
                    const key = () => `${rev.playbookId}@${rev.version}`
                    const diffLines = () => buildLineDiff(rev.baselineYamlContent, rev.yamlContent)
                    return (
                      <div style={{ padding: '14px', border: '1px solid var(--border)', 'border-radius': 'var(--r-md)', background: 'var(--bg-app)', display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                        <div style={{ display: 'flex', 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '8px' }}>
                          <div style={{ 'font-size': 'var(--fs-sm)', 'font-weight': 700 }}>
                            {rev.playbookId} · v{rev.version}
                          </div>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)', color: stateColor(rev.state) }}>
                            ● {rev.state} · author: {rev.createdBy} · baseline: {rev.baselineVersion ?? 'none'}
                          </div>
                        </div>

                        <div style={{ 'max-height': '240px', overflow: 'auto', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)', background: 'var(--bg-surface)', padding: '8px', 'font-family': 'var(--font-mono)', 'font-size': 'var(--fs-2xs)' }}>
                          <For each={diffLines()}>
                            {(line) => (
                              <div
                                style={{
                                  color: line.kind === 'add' ? 'var(--ok)' : line.kind === 'del' ? 'var(--danger)' : 'var(--fg-faint)',
                                  'white-space': 'pre-wrap',
                                }}
                              >
                                {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}
                                {line.text}
                              </div>
                            )}
                          </For>
                        </div>

                        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' }}>
                          <input
                            type="text"
                            placeholder="Required governance rationale..."
                            value={rationales()[key()] ?? ''}
                            onInput={(e) => setRationales((prev) => ({ ...prev, [key()]: e.currentTarget.value }))}
                            style={{
                              flex: '1',
                              'min-width': '220px',
                              padding: '7px 10px',
                              'border-radius': 'var(--r-sm)',
                              border: '1px solid var(--border)',
                              background: 'var(--bg-surface)',
                              color: 'var(--fg)',
                              'font-size': 'var(--fs-xs)',
                            }}
                          />
                          <button
                            type="button"
                            class="btn btn-primary"
                            disabled={busyDecision() !== null}
                            onClick={() => void handleDecision(rev.playbookId, rev.version, 'approve')}
                            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            class="btn btn-ghost"
                            disabled={busyDecision() !== null}
                            onClick={() => void handleDecision(rev.playbookId, rev.version, 'request_changes')}
                            style={{ padding: '6px 10px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--border)' }}
                          >
                            Request Changes
                          </button>
                          <button
                            type="button"
                            class="btn btn-danger-ghost"
                            disabled={busyDecision() !== null}
                            onClick={() => void handleDecision(rev.playbookId, rev.version, 'reject')}
                            style={{ padding: '6px 10px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--danger-border)' }}
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    )
                  }}
                </For>
              </Show>
            </div>
          </Show>

          {/* Section 4: Execution History */}
          <Show when={subTab() === 'history'}>
            <div class="card" style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
              <div style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)' }}>Playbook Execution History</div>
              <p style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', margin: 0 }}>
                Mission sessions bound to versioned playbooks with preflight gate levels and independent proof verdicts.
              </p>
              <Show
                when={historyRows().length > 0}
                fallback={
                  <div style={{ padding: '16px', background: 'var(--bg-app)', border: '1px dashed var(--border)', 'border-radius': 'var(--r-md)', 'text-align': 'center', color: 'var(--fg-faint)', 'font-size': 'var(--fs-xs)' }}>
                    Execution records appear here after missions run with bound playbooks.
                  </div>
                }
              >
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                  <For each={historyRows()}>
                    {(row) => (
                      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'flex-wrap': 'wrap', gap: '8px', padding: '10px 12px', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)', background: 'var(--bg-app)', 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)' }}>
                        <div>
                          <span style={{ 'font-weight': 700, color: 'var(--fg)' }}>{row.playbookId}@{row.playbookVersion}</span>
                          {' · '}session:{row.sessionID.slice(0, 12)}
                          {' · '}gate:L{row.gateLevel ?? 0}
                          {' · '}mutations:{row.mutatingCount ?? 0}
                        </div>
                        <div style={{ display: 'flex', gap: '10px', 'align-items': 'center' }}>
                          <span style={{ 'font-weight': 700, color: row.verdict === 'VERIFIED' ? 'var(--ok)' : 'var(--danger)' }}>
                            {row.verdict ?? 'UNVERIFIED'}
                          </span>
                          <span style={{ color: 'var(--fg-faint)' }}>
                            {new Date(row.createdAt).toLocaleString()}
                          </span>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          {/* Section 5: Evolution Proposals */}
          <Show when={subTab() === 'proposals'}>
            <div class="card" style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
              <div style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)' }}>Evolution Proposals</div>
              <p style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', margin: 0 }}>
                Proposed playbook revisions tracked independently from active approved procedures until human governance approves.
              </p>
              <Show
                when={proposals().length > 0}
                fallback={
                  <div style={{ padding: '16px', background: 'var(--bg-app)', border: '1px dashed var(--border)', 'border-radius': 'var(--r-md)', 'text-align': 'center', color: 'var(--fg-faint)', 'font-size': 'var(--fs-xs)' }}>
                    No playbook proposals recorded yet. Use "Propose Revision" inside Playbook Detail to draft a new version.
                  </div>
                }
              >
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <For each={proposals()}>
                    {(prop) => (
                      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'flex-wrap': 'wrap', gap: '8px', padding: '10px 12px', border: '1px solid var(--border)', 'border-radius': 'var(--r-sm)', background: 'var(--bg-app)' }}>
                        <div>
                          <div style={{ 'font-size': 'var(--fs-xs)', 'font-weight': 700 }}>
                            {prop.playbookId} · v{prop.version}
                            <Show when={prop.parentVersion}>
                              <span style={{ color: 'var(--fg-faint)', 'font-weight': 400 }}> (from v{prop.parentVersion})</span>
                            </Show>
                          </div>
                          <div style={{ 'font-size': 'var(--fs-2xs)', 'font-family': 'var(--font-mono)', color: 'var(--fg-subtle)', 'margin-top': '2px' }}>
                            state: <span style={{ color: stateColor(prop.state) }}>{prop.state}</span> · author: {prop.createdBy} · sha:{prop.artifactHash.slice(0, 10)}
                          </div>
                        </div>
                        <Show when={prop.state === 'draft' || prop.state === 'under_review'}>
                          <button
                            type="button"
                            class="btn btn-ghost"
                            onClick={() => setSubTab('approvals')}
                            style={{ padding: '5px 10px', 'font-size': 'var(--fs-xs)', border: '1px solid var(--accent-border)', color: 'var(--accent)' }}
                          >
                            Inspect & Decide →
                          </button>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </div>
  )
}
