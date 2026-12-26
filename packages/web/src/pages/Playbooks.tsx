import { createSignal, onMount, onCleanup, For, Show } from 'solid-js'
import { createSocket, req, type BusEvent } from '../api/client'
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
  approvers?: string[]
  requiredApprovals?: number
  createdAt: number
  updatedAt: number
  baselineVersion?: string | null
  baselineYamlContent?: string | null
}

type ConfirmDecisionState = {
  playbookId: string
  version: string
  action: 'reject' | 'suspend' | 'restore'
  label: string
  initialRationale: string
}

const SECTION_TABS: Array<{
  id: 'registry' | 'detail' | 'approvals' | 'history' | 'proposals'
  label: string
}> = [
  { id: 'registry', label: 'Registry' },
  { id: 'detail', label: 'Playbook Detail' },
  { id: 'approvals', label: 'Approval Center' },
  { id: 'history', label: 'Execution History' },
  { id: 'proposals', label: 'Evolution Proposals' },
]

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

function stateIcon(state: string): string {
  switch (state) {
    case 'approved':
      return '✓'
    case 'under_review':
      return '◔'
    case 'draft':
      return '✎'
    case 'deprecated':
      return '↺'
    case 'suspended':
      return '⏸'
    case 'rejected':
      return '✕'
    default:
      return '●'
  }
}

function extractYamlList(raw: string, key: string): string[] {
  const inline = raw.match(new RegExp(`^\\s*${key}:\\s*\\[([^\\]]*)\\]`, 'm'))
  if (inline) {
    return inline[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  const block = raw.match(new RegExp(`^([ \\t]*)${key}:\\s*\\n((?:\\1[ \\t]+-.*\\n?)*)`, 'm'))
  if (!block) return []
  return block[2]
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*-\s*/, '')
        .trim()
        .replace(/^['"]|['"]$/g, ''),
    )
    .filter(Boolean)
}

function parseYamlSummary(raw: string | null | undefined): {
  permissionsCap?: string
  riskTier?: string
  deniedTools?: string[]
  bashAllowlist?: string[]
} {
  if (!raw) return {}
  const capMatch = raw.match(/^\s*permissionsCap:\s*['"]?([a-zA-Z0-9_-]+)['"]?/m)
  const riskMatch = raw.match(/^\s*riskTier:\s*['"]?([a-zA-Z0-9_-]+)['"]?/m)
  return {
    permissionsCap: capMatch?.[1],
    riskTier: riskMatch?.[1],
    deniedTools: extractYamlList(raw, 'deniedTools'),
    bashAllowlist: extractYamlList(raw, 'bashAllowlist'),
  }
}

function buildLineDiff(
  baseline: string | null | undefined,
  proposed: string,
): Array<{ kind: 'same' | 'add' | 'del'; text: string }> {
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
  const [fetchError, setFetchError] = createSignal<string>('')
  const [callerRole, setCallerRole] = createSignal<string>('operator')
  const [viewerNotice, setViewerNotice] = createSignal<string>('')
  const [subTab, setSubTab] = createSignal<
    'registry' | 'detail' | 'approvals' | 'history' | 'proposals'
  >('registry')
  const [detailTab, setDetailTab] = createSignal<
    'overview' | 'preflight' | 'toolbox' | 'proof' | 'versions'
  >('overview')
  const [search, setSearch] = createSignal<string>('')
  const [stateFilter, setStateFilter] = createSignal<string>('all')
  const [modeFilter, setModeFilter] = createSignal<string>('all')

  // Governance action state
  const [rationales, setRationales] = createSignal<Record<string, string>>({})
  const [rationaleErrors, setRationaleErrors] = createSignal<Record<string, string>>({})
  const [busyDecision, setBusyDecision] = createSignal<string | null>(null)
  const [confirmDecision, setConfirmDecision] = createSignal<ConfirmDecisionState | null>(null)
  const [confirmRationale, setConfirmRationale] = createSignal<string>('')
  const [showProposeForm, setShowProposeForm] = createSignal(false)
  const [proposeYaml, setProposeYaml] = createSignal('')
  const [proposeSubmitting, setProposeSubmitting] = createSignal(false)
  const [synthBusy, setSynthBusy] = createSignal(false)

  const isViewer = () => callerRole() === 'viewer' || Boolean(viewerNotice())

  const fetchAll = async () => {
    setLoading(true)
    setFetchError('')
    try {
      // Tolerant load: one failing endpoint (e.g. execution history) must not blank
      // the whole page — mirror the Evolution page's allSettled pattern so each
      // section degrades independently and the rest still renders.
      const [regRes, pendingRes, histRes, propRes] = await Promise.allSettled([
        req<{ ok: boolean; playbooks: PlaybookSummary[]; callerRole?: string }>('/playbooks'),
        req<{ ok: boolean; pending: PlaybookRevisionRow[] }>('/playbooks/approvals/pending'),
        req<{ ok: boolean; history: any[] }>('/playbooks/history/executions'),
        req<{ ok: boolean; proposals: PlaybookRevisionRow[] }>('/playbooks/proposals/list'),
      ])
      const reg = regRes.status === 'fulfilled' ? regRes.value : null
      const pending = pendingRes.status === 'fulfilled' ? pendingRes.value : null
      const hist = histRes.status === 'fulfilled' ? histRes.value : null
      const prop = propRes.status === 'fulfilled' ? propRes.value : null

      if (reg?.ok && Array.isArray(reg.playbooks)) {
        setPlaybooks(reg.playbooks)
        if (reg.callerRole) setCallerRole(reg.callerRole)
        const currentId = selectedId()
        const knownIds = new Set([
          ...reg.playbooks.map((p) => p.id),
          ...(pending?.pending ?? []).map((r) => r.playbookId),
          ...(prop?.proposals ?? []).map((r) => r.playbookId),
        ])
        if ((!currentId || !knownIds.has(currentId)) && reg.playbooks.length > 0) {
          setSelectedId(reg.playbooks[0].id)
        }
      }
      if (pending?.ok && Array.isArray(pending.pending)) {
        setPendingApprovals(pending.pending)
      }
      if (hist?.ok && Array.isArray(hist.history)) {
        setHistoryRows(hist.history)
      }
      if (prop?.ok && Array.isArray(prop.proposals)) {
        setProposals(prop.proposals)
      }

      const failed = [regRes, pendingRes, histRes, propRes].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      )
      if (failed.length > 0) {
        const msg = (failed[0]!.reason as Error)?.message ?? 'request failed'
        setFetchError(msg)
        toast.error(`Some playbook data failed to load: ${msg}`)
      }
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

  const syncFromRoute = (): boolean => {
    const rawHash = (window.location.hash || '')
      .replace(/^#\/?/, '')
      .split('?')[0]
      .replace(/\/+$/, '')
    const pathParts = (window.location.pathname || '').split('/').filter(Boolean)
    const sectionTabIds = new Set(['approvals', 'proposals', 'history', 'registry', 'detail'])
    let target = ''
    if (rawHash.startsWith('playbooks/')) {
      target = rawHash.slice('playbooks/'.length)
    } else if (rawHash.startsWith('playbook/')) {
      target = rawHash.slice('playbook/'.length)
    } else if (sectionTabIds.has(rawHash)) {
      target = rawHash
    } else if (pathParts[0] === 'playbooks' && pathParts.length > 1) {
      target = pathParts.slice(1).join('/')
    }

    target = target.replace(/^\/+|\/+$/g, '')
    if (!target) return false

    if (
      target === 'approvals' ||
      target === 'proposals' ||
      target === 'history' ||
      target === 'registry'
    ) {
      setSubTab(target)
      return false
    }
    if (target === 'detail') {
      setSubTab('detail')
      const currentId = selectedId()
      if (currentId && selectedDetail()?.playbook?.id !== currentId) {
        void fetchDetail(currentId)
        return true
      }
      return false
    }
    const rawId = target.startsWith('detail/') ? target.slice('detail/'.length) : target
    let pid = rawId
    try {
      pid = decodeURIComponent(rawId)
    } catch {
      pid = rawId
    }
    pid = pid.trim()
    if (!pid) {
      setSubTab('detail')
      return false
    }
    setSelectedId(pid)
    void fetchDetail(pid)
    setSubTab('detail')
    return true
  }

  onMount(() => {
    void fetchAll().then(() => {
      const fetched = syncFromRoute()
      if (
        !fetched &&
        selectedId() &&
        subTab() === 'detail' &&
        selectedDetail()?.playbook?.id !== selectedId()
      ) {
        void fetchDetail(selectedId()!)
      }
    })

    const onHashChange = () => syncFromRoute()
    window.addEventListener('hashchange', onHashChange)

    const onOpenPlaybook = (e: Event) => {
      const detail = (e as CustomEvent<{ playbookId?: string; tab?: string }>).detail
      if (
        detail?.tab &&
        ['registry', 'detail', 'approvals', 'history', 'proposals'].includes(detail.tab)
      ) {
        setSubTab(detail.tab as any)
      }
      if (detail?.playbookId) {
        setSelectedId(detail.playbookId)
        void fetchDetail(detail.playbookId)
        setSubTab('detail')
      }
    }
    window.addEventListener('mira:open-playbook', onOpenPlaybook)

    // Live governance: the server publishes `playbook.governance` on every
    // proposal/decision, so refresh instead of forcing a manual reload.
    const sock = createSocket({
      event: (ev: BusEvent) => {
        if (ev.type === 'playbook.governance') void fetchAll()
      },
    })
    sock.connect()

    onCleanup(() => {
      window.removeEventListener('hashchange', onHashChange)
      window.removeEventListener('mira:open-playbook', onOpenPlaybook)
      sock.disconnect()
    })
  })

  const filtered = () => {
    const q = search().toLowerCase()
    return playbooks().filter((p) => {
      if (stateFilter() !== 'all' && p.state !== stateFilter()) return false
      if (modeFilter() !== 'all' && p.permissionsCap !== modeFilter()) return false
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

  const onTabKeyDown = (e: KeyboardEvent) => {
    const order = SECTION_TABS.map((t) => t.id)
    const idx = order.indexOf(subTab())
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % order.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = order.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      const nextTab = order[nextIdx]
      setSubTab(nextTab)
      const nextHash =
        nextTab === 'detail' && selectedId()
          ? `/playbooks/detail/${encodeURIComponent(selectedId()!)}`
          : `/playbooks/${nextTab}`
      window.location.hash = nextHash
      document.querySelector<HTMLButtonElement>(`[data-pb-tab="${nextTab}"]`)?.focus()
    }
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
      const msg = (e as Error).message
      if (
        msg.includes('403') ||
        msg.toLowerCase().includes('forbidden') ||
        msg.toLowerCase().includes('viewer')
      ) {
        setViewerNotice(
          'Read-only role: server-side governance forbids proposing or approving playbook revisions (403).',
        )
      }
      toast.error(`Proposal rejected: ${msg}`)
    } finally {
      setProposeSubmitting(false)
    }
  }

  const handleSynthesizeFromProofs = async (id: string) => {
    setSynthBusy(true)
    try {
      const res = await req<{
        ok: boolean
        revision?: { version: string }
        parentVersion?: string
      }>(`/playbooks/${encodeURIComponent(id)}/proposals/synthesize`, {
        method: 'POST',
        body: JSON.stringify({ submitForReview: true }),
      })
      toast.success(
        `Drafted ${id}@${res?.revision?.version ?? 'next'} from failed proof bundles (from v${res?.parentVersion ?? '?'})`,
      )
      await Promise.all([fetchAll(), fetchDetail(id)])
      setSubTab('approvals')
    } catch (e) {
      const msg = (e as Error).message
      if (
        msg.includes('403') ||
        msg.toLowerCase().includes('forbidden') ||
        msg.toLowerCase().includes('viewer')
      ) {
        setViewerNotice(
          'Read-only role: server-side governance forbids synthesizing playbook proposals (403).',
        )
      }
      toast.error(`Synthesis failed: ${msg}`)
    } finally {
      setSynthBusy(false)
    }
  }

  const handleDecision = async (
    playbookId: string,
    version: string,
    action: 'approve' | 'request_changes' | 'reject' | 'suspend' | 'restore',
    explicitRationale?: string,
  ) => {
    const key = `${playbookId}@${version}`
    const rationale = (explicitRationale ?? rationales()[key] ?? '').trim()
    if (!rationale) {
      setRationaleErrors((prev) => ({
        ...prev,
        [key]: 'Governance decision requires a non-empty rationale.',
      }))
      const input = Array.from(
        document.querySelectorAll<HTMLInputElement>('[data-pb-rationale]'),
      ).find((el) => el.getAttribute('data-pb-rationale') === key)
      input?.focus()
      return false
    }
    setRationaleErrors((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setBusyDecision(`${key}:${action}`)
    try {
      const res = await req<{
        pendingSecondApproval?: boolean
        approvers?: string[]
        requiredApprovals?: number
      }>(
        `/playbooks/${encodeURIComponent(playbookId)}/revisions/${encodeURIComponent(version)}/decision`,
        {
          method: 'POST',
          body: JSON.stringify({ action, rationale }),
        },
      )
      if (res?.pendingSecondApproval) {
        toast.success(
          `Playbook ${key}: first approval recorded (${res.approvers?.length ?? 1}/${res.requiredApprovals ?? 2}); awaiting second operator`,
        )
      } else {
        toast.success(`Playbook ${key}: ${action} recorded`)
      }
      setRationales((prev) => ({ ...prev, [key]: '' }))
      setRationaleErrors((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      await fetchAll()
      if (selectedId() === playbookId) await fetchDetail(playbookId)
      return true
    } catch (e) {
      const msg = (e as Error).message
      if (
        msg.includes('403') ||
        msg.toLowerCase().includes('forbidden') ||
        msg.toLowerCase().includes('viewer')
      ) {
        setViewerNotice(
          'Read-only role: governance decisions require an authorized operator or admin (403 server-enforced).',
        )
      }
      toast.error(`Governance action failed: ${msg}`)
      return false
    } finally {
      setBusyDecision(null)
    }
  }

  const openConfirmDecision = (
    playbookId: string,
    version: string,
    action: 'reject' | 'suspend' | 'restore',
    label: string,
  ) => {
    const key = `${playbookId}@${version}`
    setConfirmRationale((rationales()[key] ?? '').trim())
    setConfirmDecision({
      playbookId,
      version,
      action,
      label,
      initialRationale: (rationales()[key] ?? '').trim(),
    })
  }

  const submitConfirmedDecision = async () => {
    const c = confirmDecision()
    if (!c) return
    const ok = await handleDecision(c.playbookId, c.version, c.action, confirmRationale())
    if (ok) {
      setConfirmDecision(null)
      setConfirmRationale('')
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
                <div
                  style={{
                    'font-size': 'var(--fs-lg)',
                    'font-weight': '700',
                    'letter-spacing': '-0.02em',
                  }}
                >
                  MIRA OPERATIONAL PLAYBOOKS & PROOF
                </div>
                <div
                  style={{
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-subtle)',
                    'line-height': '1.4',
                  }}
                >
                  Git-tracked YAML procedures · Adaptive pre-flight gates · Narrow-only toolbox caps
                  · Deterministic proof bundles
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                <span
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    'font-family': 'var(--font-mono)',
                    color: 'var(--fg-faint)',
                    'font-variant-numeric': 'tabular-nums',
                  }}
                >
                  {playbooks().filter((p) => p.state === 'approved').length} approved ·{' '}
                  {pendingApprovals().length} pending
                </span>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => {
                    void fetchAll()
                    if (selectedId()) void fetchDetail(selectedId()!)
                  }}
                  style={{
                    padding: '6px 10px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--border)',
                  }}
                >
                  ↻ Refresh
                </button>
              </div>
            </div>

            {/* Five interface sections with keyboard arrow-key navigation */}
            <div
              role="tablist"
              aria-label="Playbooks sections"
              onKeyDown={onTabKeyDown}
              style={{
                display: 'flex',
                gap: '6px',
                'flex-wrap': 'wrap',
                'border-top': '1px solid var(--border)',
                'padding-top': '10px',
              }}
            >
              <For each={SECTION_TABS}>
                {(t) => {
                  const active = () => subTab() === t.id
                  const label = () =>
                    t.id === 'approvals'
                      ? `Approval Center (${pendingApprovals().length})`
                      : t.id === 'history'
                        ? `Execution History (${historyRows().length})`
                        : t.id === 'proposals'
                          ? `Evolution Proposals (${proposals().length})`
                          : t.label
                  return (
                    <button
                      type="button"
                      role="tab"
                      data-pb-tab={t.id}
                      id={`pb-tab-${t.id}`}
                      aria-selected={active() ? 'true' : 'false'}
                      aria-controls={`pb-panel-${t.id}`}
                      tabIndex={active() ? 0 : -1}
                      onClick={() => {
                        setSubTab(t.id)
                        const nextHash =
                          t.id === 'detail' && selectedId()
                            ? `/playbooks/detail/${encodeURIComponent(selectedId()!)}`
                            : `/playbooks/${t.id}`
                        window.location.hash = nextHash
                      }}
                      style={{
                        padding: '6px 12px',
                        'border-radius': 'var(--r-md)',
                        border: active()
                          ? '1px solid var(--accent-border)'
                          : '1px solid transparent',
                        background: active() ? 'var(--accent-soft)' : 'transparent',
                        color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                        'font-size': 'var(--fs-xs)',
                        'font-weight': active() ? 700 : 500,
                        cursor: 'pointer',
                      }}
                    >
                      {label()}
                    </button>
                  )
                }}
              </For>
            </div>
          </div>

          <Show when={isViewer()}>
            <div
              role="status"
              data-slot="viewer-readonly-notice"
              style={{
                padding: '10px 14px',
                border: '1px solid var(--warn-border)',
                background: 'var(--warn-soft)',
                'border-radius': 'var(--r-md)',
                'font-size': 'var(--fs-xs)',
                color: 'var(--fg)',
              }}
            >
              {viewerNotice() ||
                'Read-only access (viewer role): you can inspect playbooks, revisions, and proof bundles, while governance proposals and approvals remain disabled and 403 server-enforced.'}
            </div>
          </Show>

          <Show when={fetchError()}>
            <div
              role="alert"
              style={{
                padding: '10px 14px',
                border: '1px solid var(--danger-border)',
                background: 'var(--bg-surface)',
                'border-radius': 'var(--r-md)',
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '10px',
                'font-size': 'var(--fs-xs)',
                color: 'var(--danger)',
              }}
            >
              <span>Unable to load Playbooks registry: {fetchError()}</span>
              <button
                type="button"
                class="btn btn-ghost"
                onClick={() => void fetchAll()}
                style={{
                  padding: '4px 10px',
                  'font-size': 'var(--fs-xs)',
                  border: '1px solid var(--border)',
                }}
              >
                ↻ Retry
              </button>
            </div>
          </Show>

          {/* Section 1: Registry */}
          <Show when={subTab() === 'registry'}>
            <div
              id="pb-panel-registry"
              role="tabpanel"
              aria-labelledby="pb-tab-registry"
              class="card"
              style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}
            >
              <div
                style={{
                  display: 'flex',
                  gap: '10px',
                  'align-items': 'center',
                  'flex-wrap': 'wrap',
                }}
              >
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
                  aria-label="Filter by state"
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
                <select
                  aria-label="Filter by permission mode"
                  value={modeFilter()}
                  onChange={(e) => setModeFilter(e.currentTarget.value)}
                  style={{
                    padding: '8px 10px',
                    'border-radius': 'var(--r-md)',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-app)',
                    color: 'var(--fg)',
                    'font-size': 'var(--fs-xs)',
                  }}
                >
                  <option value="all">All Modes</option>
                  <option value="readonly">Read-only</option>
                  <option value="restricted">Restricted execution</option>
                  <option value="standard">Standard</option>
                </select>
              </div>

              <Show when={loading()}>
                <div
                  style={{
                    display: 'grid',
                    'grid-template-columns': 'repeat(auto-fit, minmax(300px, 1fr))',
                    gap: '12px',
                  }}
                >
                  <For each={[1, 2, 3, 4]}>
                    {() => (
                      <div
                        class="skeleton"
                        style={{ height: '96px', 'border-radius': 'var(--r-md)' }}
                      />
                    )}
                  </For>
                </div>
              </Show>

              <Show when={!loading() && filtered().length === 0}>
                <div
                  style={{
                    padding: '24px',
                    color: 'var(--fg-faint)',
                    'text-align': 'center',
                    'font-size': 'var(--fs-xs)',
                    display: 'flex',
                    'flex-direction': 'column',
                    'align-items': 'center',
                    gap: '8px',
                  }}
                >
                  <span>No matching playbooks for the active search or filters.</span>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => {
                      setSearch('')
                      setStateFilter('all')
                      setModeFilter('all')
                    }}
                    style={{
                      padding: '5px 12px',
                      'font-size': 'var(--fs-xs)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    Reset filters
                  </button>
                </div>
              </Show>

              <Show when={!loading() && filtered().length > 0}>
                <div
                  style={{
                    display: 'grid',
                    'grid-template-columns': 'repeat(auto-fit, minmax(300px, 1fr))',
                    gap: '12px',
                  }}
                >
                  <For each={filtered()}>
                    {(p) => (
                      <div
                        class="card"
                        tabIndex={0}
                        onClick={() => {
                          setSelectedId(p.id)
                          void fetchDetail(p.id)
                          setSubTab('detail')
                          window.location.hash = `/playbooks/${p.id}`
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setSelectedId(p.id)
                            void fetchDetail(p.id)
                            setSubTab('detail')
                            window.location.hash = `/playbooks/${p.id}`
                          }
                        }}
                        style={{
                          padding: '14px',
                          cursor: 'pointer',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '8px',
                          border:
                            selectedId() === p.id
                              ? '1px solid var(--accent-border)'
                              : '1px solid var(--border)',
                          background: 'var(--bg-surface)',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'center',
                            gap: '8px',
                          }}
                        >
                          <span
                            style={{
                              'font-weight': 700,
                              'font-size': 'var(--fs-sm)',
                              color: 'var(--fg)',
                            }}
                          >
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
                            {stateIcon(p.state)} {p.state}
                          </span>
                        </div>
                        <div
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            color: 'var(--fg-subtle)',
                            'font-family': 'var(--font-mono)',
                            'font-variant-numeric': 'tabular-nums',
                          }}
                        >
                          {p.id} · v{p.version} ·{' '}
                          {p.permissionsCap === 'readonly'
                            ? 'Read-only'
                            : p.permissionsCap === 'restricted'
                              ? 'Restricted execution'
                              : p.permissionsCap}{' '}
                          · risk:{p.riskTier ?? 'low'}
                        </div>
                        <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-muted)' }}>
                          Proof: {(p.requiredChecks ?? []).join(' · ')}
                        </div>
                        <div
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            color: 'var(--fg-faint)',
                            'font-family': 'var(--font-mono)',
                          }}
                        >
                          sha256:{p.artifactHash?.slice(0, 12)}
                          <Show when={(p.pendingRevisions ?? 0) > 0}>
                            {' '}
                            · {p.pendingRevisions} pending revision
                          </Show>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          {/* Section 2: Playbook Detail */}
          <Show when={subTab() === 'detail'}>
            <div
              id="pb-panel-detail"
              role="tabpanel"
              aria-labelledby="pb-tab-detail"
              class="card"
              style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '14px' }}
            >
              <Show
                when={selectedDetail()?.playbook ? selectedDetail() : null}
                fallback={
                  <div
                    style={{
                      color: 'var(--fg-faint)',
                      padding: '24px',
                      'text-align': 'center',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    Select a playbook from the Registry.
                  </div>
                }
              >
                {(d) => {
                  const pb = () => d().playbook
                  return (
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}>
                      <div
                        style={{
                          display: 'flex',
                          'justify-content': 'space-between',
                          'align-items': 'flex-start',
                          'flex-wrap': 'wrap',
                          gap: '10px',
                        }}
                      >
                        <div>
                          <h2
                            style={{ 'font-size': 'var(--fs-md)', 'font-weight': 700, margin: 0 }}
                          >
                            {pb().title}
                          </h2>
                          <div
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              'font-family': 'var(--font-mono)',
                              color: 'var(--fg-subtle)',
                              'margin-top': '4px',
                            }}
                          >
                            {pb().id} · v{pb().version} ·{' '}
                            <span style={{ color: stateColor(pb().state), 'font-weight': 700 }}>
                              {stateIcon(pb().state)} {pb().state}
                            </span>{' '}
                            · {pb().toolbox.permissionsCap} · risk:{pb().preflight.riskTier}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                          <button
                            type="button"
                            class="btn btn-ghost"
                            disabled={isViewer()}
                            onClick={() => setShowProposeForm(!showProposeForm())}
                            style={{
                              padding: '6px 10px',
                              'font-size': 'var(--fs-xs)',
                              border: '1px solid var(--accent-border)',
                              color: 'var(--accent)',
                            }}
                          >
                            {showProposeForm() ? 'Cancel Proposal' : '+ Propose Revision'}
                          </button>
                          <Show when={pb().state === 'approved'}>
                            <button
                              type="button"
                              class="btn btn-danger-ghost"
                              disabled={busyDecision() !== null || isViewer()}
                              onClick={() =>
                                openConfirmDecision(
                                  pb().id,
                                  pb().version,
                                  'suspend',
                                  `Suspend ${pb().id}@${pb().version}`,
                                )
                              }
                              style={{
                                padding: '6px 10px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--danger-border)',
                              }}
                            >
                              Suspend Version
                            </button>
                          </Show>
                        </div>
                      </div>

                      {/* Inspector sub-tabs */}
                      <div
                        role="tablist"
                        aria-label="Playbook detail sections"
                        style={{
                          display: 'flex',
                          gap: '6px',
                          'flex-wrap': 'wrap',
                          'border-bottom': '1px solid var(--border)',
                          'padding-bottom': '8px',
                        }}
                      >
                        <For
                          each={[
                            { id: 'overview', label: 'Instructions & Steps' },
                            { id: 'preflight', label: 'Preflight Rules' },
                            { id: 'toolbox', label: 'Toolbox Envelope' },
                            { id: 'proof', label: 'Proof Criteria' },
                            {
                              id: 'versions',
                              label: `Versions & Audit (${(d().revisions ?? []).length})`,
                            },
                          ]}
                        >
                          {(st) => {
                            const active = () => detailTab() === st.id
                            return (
                              <button
                                type="button"
                                role="tab"
                                aria-selected={active() ? 'true' : 'false'}
                                onClick={() => setDetailTab(st.id as any)}
                                style={{
                                  padding: '4px 10px',
                                  'border-radius': 'var(--r-sm)',
                                  border: active()
                                    ? '1px solid var(--accent-border)'
                                    : '1px solid transparent',
                                  background: active() ? 'var(--accent-soft)' : 'transparent',
                                  color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                                  'font-size': 'var(--fs-xs)',
                                  'font-weight': active() ? 700 : 500,
                                  cursor: 'pointer',
                                }}
                              >
                                {st.label}
                              </button>
                            )
                          }}
                        </For>
                      </div>

                      <Show when={showProposeForm()}>
                        <div
                          style={{
                            padding: '12px',
                            border: '1px solid var(--accent-border)',
                            'border-radius': 'var(--r-md)',
                            background: 'var(--bg-app)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '8px',
                          }}
                        >
                          <div style={{ 'font-size': 'var(--fs-xs)', 'font-weight': 700 }}>
                            Propose New Semantic Version (Approved v{pb().version} remains
                            immutable)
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
                          <div
                            style={{ display: 'flex', 'justify-content': 'flex-end', gap: '8px' }}
                          >
                            <button
                              type="button"
                              class="btn btn-primary"
                              disabled={proposeSubmitting() || isViewer()}
                              onClick={() => void handlePropose(pb().id)}
                              style={{ padding: '6px 14px', 'font-size': 'var(--fs-xs)' }}
                            >
                              {proposeSubmitting()
                                ? 'Validating & Submitting…'
                                : 'Submit for Review'}
                            </button>
                          </div>
                        </div>
                      </Show>

                      <Show when={detailTab() === 'overview'}>
                        <p
                          style={{
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                            margin: 0,
                            'line-height': 1.5,
                          }}
                        >
                          {pb().instructions}
                        </p>
                        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                          <div
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              'font-weight': 700,
                              'text-transform': 'uppercase',
                              color: 'var(--fg-muted)',
                            }}
                          >
                            Procedure Steps
                          </div>
                          <For each={pb().steps ?? []}>
                            {(st: any, idx) => (
                              <div
                                style={{
                                  padding: '8px 10px',
                                  border: '1px solid var(--border)',
                                  'border-radius': 'var(--r-sm)',
                                  background: 'var(--bg-app)',
                                }}
                              >
                                <div style={{ 'font-size': 'var(--fs-xs)', 'font-weight': 700 }}>
                                  {idx() + 1}. {st.title}
                                </div>
                                <div
                                  style={{
                                    'font-size': 'var(--fs-2xs)',
                                    color: 'var(--fg-subtle)',
                                    'margin-top': '2px',
                                  }}
                                >
                                  {st.instructions}
                                </div>
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>

                      <Show when={detailTab() === 'preflight'}>
                        <div
                          style={{
                            padding: '12px',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-md)',
                            background: 'var(--bg-app)',
                            'font-size': 'var(--fs-2xs)',
                            'font-family': 'var(--font-mono)',
                            color: 'var(--fg-subtle)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '6px',
                          }}
                        >
                          <div>riskTier: {pb().preflight.riskTier}</div>
                          <div>dimensions: {pb().preflight.dimensions.join(', ')}</div>
                          <div>
                            requiredFields:{' '}
                            {pb()
                              .preflight.requiredFields.map(
                                (r: any) => `${r.key}(L${r.levelIfMissing})`,
                              )
                              .join(', ') || 'none'}
                          </div>
                          <div>explainStopTemplate: {pb().preflight.explainStopTemplate}</div>
                        </div>
                      </Show>

                      <Show when={detailTab() === 'toolbox'}>
                        <div
                          style={{
                            padding: '12px',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-md)',
                            background: 'var(--bg-app)',
                            'font-size': 'var(--fs-2xs)',
                            'font-family': 'var(--font-mono)',
                            color: 'var(--fg-subtle)',
                            'line-height': 1.6,
                          }}
                        >
                          <div>
                            permissionsCap: {pb().toolbox.permissionsCap} · leanProfile:{' '}
                            {String(pb().toolbox.leanProfile)}
                          </div>
                          <div>allowed: {pb().toolbox.allowedTools.join(', ') || 'all'}</div>
                          <div>denied: {pb().toolbox.deniedTools.join(', ') || 'none'}</div>
                          <div>
                            bashAllowlist: {pb().toolbox.bashAllowlist.join(', ') || 'none'}
                          </div>
                          <div>
                            pathAllowlist:{' '}
                            {pb().toolbox.pathAllowlist.join(', ') || 'workspace-wide'}
                          </div>
                          <div>
                            caps: calls={pb().toolbox.budgetCaps?.maxToolCalls ?? 'default'} · wall=
                            {pb().toolbox.budgetCaps?.maxWallClockMs ?? 'default'}ms · cost=$
                            {pb().toolbox.budgetCaps?.maxCostUSD ?? 'default'}
                          </div>
                        </div>
                      </Show>

                      <Show when={detailTab() === 'proof'}>
                        <div
                          style={{
                            padding: '12px',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-md)',
                            background: 'var(--bg-app)',
                            'font-size': 'var(--fs-2xs)',
                            'font-family': 'var(--font-mono)',
                            color: 'var(--fg-subtle)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '6px',
                          }}
                        >
                          <div>requiredChecks: {pb().proof.requiredChecks.join(', ')}</div>
                          <div>
                            failMissionOnUnverified: {String(pb().proof.failMissionOnUnverified)}
                          </div>
                          <div>canonical sha256: {d().artifactHash}</div>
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
                      </Show>

                      <Show when={detailTab() === 'versions'}>
                        <Show when={(d().revisions ?? []).length > 0}>
                          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                            <div
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                'font-weight': 700,
                                'text-transform': 'uppercase',
                                color: 'var(--fg-muted)',
                              }}
                            >
                              Immutable Revision Ledger ({d().revisions.length})
                            </div>
                            <For each={d().revisions}>
                              {(rev: PlaybookRevisionRow) => (
                                <div
                                  style={{
                                    display: 'flex',
                                    'justify-content': 'space-between',
                                    'align-items': 'center',
                                    'flex-wrap': 'wrap',
                                    gap: '8px',
                                    padding: '7px 10px',
                                    border: '1px solid var(--border)',
                                    'border-radius': 'var(--r-sm)',
                                    'font-size': 'var(--fs-2xs)',
                                    'font-family': 'var(--font-mono)',
                                  }}
                                >
                                  <span>
                                    v{rev.version} ·{' '}
                                    <strong style={{ color: stateColor(rev.state) }}>
                                      {stateIcon(rev.state)} {rev.state}
                                    </strong>{' '}
                                    · by {rev.createdBy} · sha:{rev.artifactHash.slice(0, 10)}
                                  </span>
                                  <Show
                                    when={rev.state === 'deprecated' || rev.state === 'suspended'}
                                  >
                                    <button
                                      type="button"
                                      class="btn btn-ghost"
                                      disabled={busyDecision() !== null || isViewer()}
                                      onClick={() =>
                                        openConfirmDecision(
                                          rev.playbookId,
                                          rev.version,
                                          'restore',
                                          `Restore ${rev.playbookId}@${rev.version}`,
                                        )
                                      }
                                      style={{
                                        padding: '3px 8px',
                                        'font-size': 'var(--fs-2xs)',
                                        border: '1px solid var(--border)',
                                      }}
                                    >
                                      Restore Version
                                    </button>
                                  </Show>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>

                        <Show when={(d().auditTrail ?? []).length > 0}>
                          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                            <div
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                'font-weight': 700,
                                'text-transform': 'uppercase',
                                color: 'var(--fg-muted)',
                              }}
                            >
                              Governance Audit Log ({d().auditTrail.length})
                            </div>
                            <For each={d().auditTrail}>
                              {(au: any) => (
                                <div
                                  style={{
                                    padding: '8px 10px',
                                    border: '1px solid var(--border)',
                                    'border-radius': 'var(--r-sm)',
                                    background: 'var(--bg-app)',
                                    'font-size': 'var(--fs-2xs)',
                                    'font-family': 'var(--font-mono)',
                                    display: 'flex',
                                    'flex-direction': 'column',
                                    gap: '3px',
                                  }}
                                >
                                  <div
                                    style={{
                                      display: 'flex',
                                      'justify-content': 'space-between',
                                      'flex-wrap': 'wrap',
                                      gap: '6px',
                                    }}
                                  >
                                    <span>
                                      <strong>{au.action}</strong> · v{au.version} ({au.fromState} →{' '}
                                      {au.toState}) · actor:{au.actorId} ({au.actorRole})
                                    </span>
                                    <span style={{ color: 'var(--fg-faint)' }}>
                                      {au.signature ? 'HMAC-signed · ' : ''}
                                      {new Date(au.createdAt).toLocaleString()}
                                    </span>
                                  </div>
                                  <div
                                    style={{
                                      color: 'var(--fg-subtle)',
                                      'font-family': 'var(--font-sans)',
                                    }}
                                  >
                                    {au.rationale}
                                  </div>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      </Show>
                    </div>
                  )
                }}
              </Show>
            </div>
          </Show>

          {/* Section 3: Approval Center */}
          <Show when={subTab() === 'approvals'}>
            <div
              id="pb-panel-approvals"
              role="tabpanel"
              aria-labelledby="pb-tab-approvals"
              class="card"
              style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}
            >
              <div style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)' }}>
                Playbook Approval Center
              </div>
              <p style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', margin: 0 }}>
                Side-by-side version comparison, security impact review, quorum enforcement, and
                rationale-logged decisions.
              </p>
              <Show
                when={pendingApprovals().length > 0}
                fallback={
                  <div
                    style={{
                      padding: '16px',
                      background: 'var(--bg-app)',
                      border: '1px dashed var(--border)',
                      'border-radius': 'var(--r-md)',
                      'text-align': 'center',
                      color: 'var(--fg-faint)',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    No pending approvals. All active playbooks are verified.
                  </div>
                }
              >
                <For each={pendingApprovals()}>
                  {(rev) => {
                    const key = () => `${rev.playbookId}@${rev.version}`
                    const diffLines = () => buildLineDiff(rev.baselineYamlContent, rev.yamlContent)
                    const baseMeta = () => parseYamlSummary(rev.baselineYamlContent)
                    const propMeta = () => parseYamlSummary(rev.yamlContent)
                    const capEscalated = () =>
                      baseMeta().permissionsCap &&
                      propMeta().permissionsCap &&
                      baseMeta().permissionsCap !== propMeta().permissionsCap
                    return (
                      <div
                        style={{
                          padding: '14px',
                          border: '1px solid var(--border)',
                          'border-radius': 'var(--r-md)',
                          background: 'var(--bg-app)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '10px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'flex-wrap': 'wrap',
                            gap: '8px',
                          }}
                        >
                          <div style={{ 'font-size': 'var(--fs-sm)', 'font-weight': 700 }}>
                            {rev.playbookId} · v{rev.version}
                          </div>
                          <div
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              'font-family': 'var(--font-mono)',
                              color: stateColor(rev.state),
                            }}
                          >
                            {stateIcon(rev.state)} {rev.state} · author: {rev.createdBy} ·
                            approvals: {(rev.approvers ?? []).length}/{rev.requiredApprovals ?? 1}
                          </div>
                        </div>

                        {/* Version comparison & security impact summary */}
                        <div
                          style={{
                            display: 'grid',
                            'grid-template-columns': 'repeat(auto-fit, minmax(220px, 1fr))',
                            gap: '8px',
                            'font-size': 'var(--fs-2xs)',
                            'font-family': 'var(--font-mono)',
                          }}
                        >
                          <div
                            style={{
                              padding: '8px',
                              border: '1px solid var(--border)',
                              'border-radius': 'var(--r-sm)',
                              background: 'var(--bg-surface)',
                            }}
                          >
                            <div style={{ color: 'var(--fg-faint)' }}>Existing Approved</div>
                            <div>
                              {rev.baselineVersion ? `v${rev.baselineVersion}` : 'none'} · cap:
                              {baseMeta().permissionsCap ?? '—'} · risk:{baseMeta().riskTier ?? '—'}
                            </div>
                          </div>
                          <div
                            style={{
                              padding: '8px',
                              border: '1px solid var(--border)',
                              'border-radius': 'var(--r-sm)',
                              background: 'var(--bg-surface)',
                            }}
                          >
                            <div style={{ color: 'var(--fg-faint)' }}>Proposed Revision</div>
                            <div>
                              v{rev.version} · cap:{propMeta().permissionsCap ?? '—'} · risk:
                              {propMeta().riskTier ?? '—'}
                              <Show when={capEscalated()}>
                                {' · '}
                                <span style={{ color: 'var(--warn)', 'font-weight': 700 }}>
                                  permission impact
                                </span>
                              </Show>
                            </div>
                          </div>
                        </div>

                        <div
                          style={{
                            'max-height': '240px',
                            overflow: 'auto',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-sm)',
                            background: 'var(--bg-surface)',
                            padding: '8px',
                            'font-family': 'var(--font-mono)',
                            'font-size': 'var(--fs-2xs)',
                          }}
                        >
                          <For each={diffLines()}>
                            {(line) => (
                              <div
                                style={{
                                  color:
                                    line.kind === 'add'
                                      ? 'var(--ok)'
                                      : line.kind === 'del'
                                        ? 'var(--danger)'
                                        : 'var(--fg-faint)',
                                  'white-space': 'pre-wrap',
                                }}
                              >
                                {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}
                                {line.text}
                              </div>
                            )}
                          </For>
                        </div>

                        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                          <div
                            style={{
                              display: 'flex',
                              gap: '8px',
                              'flex-wrap': 'wrap',
                              'align-items': 'center',
                            }}
                          >
                            <input
                              type="text"
                              data-pb-rationale={key()}
                              aria-label={`Governance rationale for ${rev.playbookId} version ${rev.version}`}
                              aria-invalid={rationaleErrors()[key()] ? 'true' : undefined}
                              placeholder="Required governance rationale..."
                              value={rationales()[key()] ?? ''}
                              onInput={(e) => {
                                const val = e.currentTarget.value
                                setRationales((prev) => ({ ...prev, [key()]: val }))
                                if (val.trim() && rationaleErrors()[key()]) {
                                  setRationaleErrors((prev) => {
                                    const next = { ...prev }
                                    delete next[key()]
                                    return next
                                  })
                                }
                              }}
                              disabled={isViewer()}
                              style={{
                                flex: '1',
                                'min-width': '220px',
                                padding: '7px 10px',
                                'border-radius': 'var(--r-sm)',
                                border: rationaleErrors()[key()]
                                  ? '1px solid var(--danger-border)'
                                  : '1px solid var(--border)',
                                background: 'var(--bg-surface)',
                                color: 'var(--fg)',
                                'font-size': 'var(--fs-xs)',
                              }}
                            />
                            <button
                              type="button"
                              class="btn btn-primary"
                              disabled={
                                busyDecision() !== null ||
                                isViewer() ||
                                !(rationales()[key()] ?? '').trim()
                              }
                              title={
                                !(rationales()[key()] ?? '').trim()
                                  ? 'Enter a governance rationale first'
                                  : undefined
                              }
                              onClick={() =>
                                void handleDecision(rev.playbookId, rev.version, 'approve')
                              }
                              style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
                            >
                              Approve & Promote
                            </button>
                            <button
                              type="button"
                              class="btn btn-ghost"
                              disabled={
                                busyDecision() !== null ||
                                isViewer() ||
                                !(rationales()[key()] ?? '').trim()
                              }
                              title={
                                !(rationales()[key()] ?? '').trim()
                                  ? 'Enter a governance rationale first'
                                  : undefined
                              }
                              onClick={() =>
                                void handleDecision(rev.playbookId, rev.version, 'request_changes')
                              }
                              style={{
                                padding: '6px 10px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--border)',
                              }}
                            >
                              Request Changes
                            </button>
                            <button
                              type="button"
                              class="btn btn-danger-ghost"
                              disabled={busyDecision() !== null || isViewer()}
                              onClick={() =>
                                openConfirmDecision(
                                  rev.playbookId,
                                  rev.version,
                                  'reject',
                                  `Reject ${rev.playbookId}@${rev.version}`,
                                )
                              }
                              style={{
                                padding: '6px 10px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--danger-border)',
                              }}
                            >
                              Reject
                            </button>
                          </div>
                          <Show when={rationaleErrors()[key()]}>
                            <div
                              role="alert"
                              style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--danger)' }}
                            >
                              {rationaleErrors()[key()]}
                            </div>
                          </Show>
                          <Show
                            when={
                              !isViewer() &&
                              !rationaleErrors()[key()] &&
                              !(rationales()[key()] ?? '').trim()
                            }
                          >
                            <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                              Enter an audit rationale to enable Approve &amp; Promote or Request
                              Changes.
                            </div>
                          </Show>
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
            <div
              id="pb-panel-history"
              role="tabpanel"
              aria-labelledby="pb-tab-history"
              class="card"
              style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}
            >
              <div style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)' }}>
                Playbook Execution History
              </div>
              <p style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)', margin: 0 }}>
                Mission sessions bound to versioned playbooks with preflight gate levels and
                independent proof verdicts.
              </p>
              <Show
                when={historyRows().length > 0}
                fallback={
                  <div
                    style={{
                      padding: '16px',
                      background: 'var(--bg-app)',
                      border: '1px dashed var(--border)',
                      'border-radius': 'var(--r-md)',
                      'text-align': 'center',
                      color: 'var(--fg-faint)',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    Execution records appear here after missions run with bound playbooks.
                  </div>
                }
              >
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                  <For each={historyRows()}>
                    {(row) => (
                      <div
                        style={{
                          display: 'flex',
                          'justify-content': 'space-between',
                          'align-items': 'center',
                          'flex-wrap': 'wrap',
                          gap: '8px',
                          padding: '10px 12px',
                          border: '1px solid var(--border)',
                          'border-radius': 'var(--r-sm)',
                          background: 'var(--bg-app)',
                          'font-size': 'var(--fs-2xs)',
                          'font-family': 'var(--font-mono)',
                        }}
                      >
                        <div>
                          <span style={{ 'font-weight': 700, color: 'var(--fg)' }}>
                            {row.playbookId}@{row.playbookVersion}
                          </span>
                          {' · '}sha:{row.playbookHash?.slice(0, 10) ?? '—'}
                          {' · '}gate:L{row.gateLevel ?? 0}
                          {' · '}mutations:{row.mutatingCount ?? 0}
                        </div>
                        <div style={{ display: 'flex', gap: '10px', 'align-items': 'center' }}>
                          <span
                            style={{
                              'font-weight': 700,
                              color: row.verdict === 'VERIFIED' ? 'var(--ok)' : 'var(--danger)',
                            }}
                          >
                            {row.verdict ?? 'UNVERIFIED'}
                          </span>
                          <a
                            href={`#/missions/${encodeURIComponent(row.sessionID)}`}
                            onClick={(e) => {
                              e.preventDefault()
                              window.dispatchEvent(
                                new CustomEvent('mira:navigate-workspace', {
                                  detail: { workspace: 'missions', path: row.sessionID },
                                }),
                              )
                            }}
                            style={{ color: 'var(--accent)', 'text-decoration': 'none' }}
                          >
                            Mission {row.sessionID.slice(0, 8)} →
                          </a>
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
            <div
              id="pb-panel-proposals"
              role="tabpanel"
              aria-labelledby="pb-tab-proposals"
              class="card"
              style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}
            >
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'flex-wrap': 'wrap',
                  gap: '8px',
                }}
              >
                <div>
                  <div style={{ 'font-weight': 700, 'font-size': 'var(--fs-sm)' }}>
                    Evolution Proposals
                  </div>
                  <p
                    style={{
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-subtle)',
                      margin: '2px 0 0 0',
                    }}
                  >
                    Proposed playbook revisions tracked independently from active approved
                    procedures until human governance approves.
                  </p>
                </div>
                <Show when={selectedId()}>
                  {(pid) => (
                    <button
                      type="button"
                      class="btn btn-ghost"
                      disabled={isViewer() || synthBusy()}
                      onClick={() => void handleSynthesizeFromProofs(pid())}
                      style={{
                        padding: '6px 12px',
                        'font-size': 'var(--fs-xs)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      {synthBusy() ? 'Synthesizing…' : `Draft from Failed Proofs (${pid()})`}
                    </button>
                  )}
                </Show>
              </div>
              <Show
                when={proposals().length > 0}
                fallback={
                  <div
                    style={{
                      padding: '16px',
                      background: 'var(--bg-app)',
                      border: '1px dashed var(--border)',
                      'border-radius': 'var(--r-md)',
                      'text-align': 'center',
                      color: 'var(--fg-faint)',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    No playbook proposals recorded yet. Use "Draft from Failed Proofs" or "Propose
                    Revision" inside Playbook Detail to draft a new version.
                  </div>
                }
              >
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <For each={proposals()}>
                    {(prop) => (
                      <div
                        style={{
                          display: 'flex',
                          'justify-content': 'space-between',
                          'align-items': 'center',
                          'flex-wrap': 'wrap',
                          gap: '8px',
                          padding: '10px 12px',
                          border: '1px solid var(--border)',
                          'border-radius': 'var(--r-sm)',
                          background: 'var(--bg-app)',
                        }}
                      >
                        <div>
                          <div style={{ 'font-size': 'var(--fs-xs)', 'font-weight': 700 }}>
                            {prop.playbookId} · v{prop.version}
                            <Show when={prop.parentVersion}>
                              <span style={{ color: 'var(--fg-faint)', 'font-weight': 400 }}>
                                {' '}
                                (from v{prop.parentVersion})
                              </span>
                            </Show>
                          </div>
                          <div
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              'font-family': 'var(--font-mono)',
                              color: 'var(--fg-subtle)',
                              'margin-top': '2px',
                            }}
                          >
                            state:{' '}
                            <span style={{ color: stateColor(prop.state) }}>
                              {stateIcon(prop.state)} {prop.state}
                            </span>{' '}
                            · author: {prop.createdBy} · sha:{prop.artifactHash.slice(0, 10)}
                          </div>
                        </div>
                        <Show when={prop.state === 'draft' || prop.state === 'under_review'}>
                          <button
                            type="button"
                            class="btn btn-ghost"
                            onClick={() => setSubTab('approvals')}
                            style={{
                              padding: '5px 10px',
                              'font-size': 'var(--fs-xs)',
                              border: '1px solid var(--accent-border)',
                              color: 'var(--accent)',
                            }}
                          >
                            Send to Approval Center →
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

      {/* Confirmation dialog requiring rationale before Reject, Suspend, or Restore */}
      <Show when={confirmDecision()}>
        {(c) => (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="pb-confirm-title"
            style={{
              position: 'fixed',
              inset: '0',
              background: 'rgba(0, 0, 0, 0.55)',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'center',
              padding: '16px',
              'z-index': 1200,
            }}
          >
            <div
              class="card"
              style={{
                width: 'min(440px, 100%)',
                padding: '16px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-strong)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              }}
            >
              <div
                id="pb-confirm-title"
                style={{ 'font-size': 'var(--fs-sm)', 'font-weight': 700 }}
              >
                Confirm Governance Action: {c().label}
              </div>
              <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                Provide a non-empty audit rationale for {c().action} on {c().playbookId}@
                {c().version}.
              </div>
              <textarea
                rows={3}
                value={confirmRationale()}
                onInput={(e) => setConfirmRationale(e.currentTarget.value)}
                placeholder="Enter required audit rationale..."
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  'border-radius': 'var(--r-sm)',
                  border: '1px solid var(--border)',
                  background: 'var(--bg-app)',
                  color: 'var(--fg)',
                  'font-size': 'var(--fs-xs)',
                }}
              />
              <div style={{ display: 'flex', 'justify-content': 'flex-end', gap: '8px' }}>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => setConfirmDecision(null)}
                  style={{
                    padding: '6px 12px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--border)',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class={c().action === 'restore' ? 'btn btn-primary' : 'btn btn-danger-ghost'}
                  disabled={!confirmRationale().trim() || busyDecision() !== null}
                  onClick={() => void submitConfirmedDecision()}
                  style={{
                    padding: '6px 12px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--danger-border)',
                  }}
                >
                  Confirm {c().action}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
