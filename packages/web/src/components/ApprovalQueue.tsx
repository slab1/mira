/**
 * ApprovalQueue — the operator's pending approval queue (§18)
 *
 * Authority model: this component is a SURFACE, not an authority. It renders
 * the server's durable pending queue (GET /evolution/approvals) and calls the
 * same authenticated endpoints a curl would (POST /evolution/approve|deny/:id
 * with the operator's bearer token). It owns no approval logic and trusts no
 * client state — identity comes from the caller's credentials server-side.
 */

import { createSignal, createMemo, onMount, onCleanup, Show, For } from 'solid-js'
import { req } from '../api/client'
import { toast } from './Toast'
import {
  ORIGIN_LABEL,
  filterQueue,
  paginate,
  type QueueFilter,
  modelTierTag,
  sortQueue,
  type PendingApproval,
} from './approval-queue-helpers'

function riskColor(risk: string | undefined): string {
  const r = (risk ?? '').toLowerCase()
  if (r === 'high') return 'var(--danger)'
  if (r === 'medium') return 'var(--warn)'
  return 'var(--ok)'
}

function riskTagClass(risk: string | undefined): string {
  const r = (risk ?? '').toLowerCase()
  if (r === 'high') return 'mira-tag pill-danger'
  if (r === 'medium') return 'mira-tag pill-warn'
  return 'mira-tag pill-ok'
}

function diffLineStyle(line: string): Record<string, string> {
  if (line.startsWith('+') && !line.startsWith('+++')) {
    return { color: 'var(--ok)', background: 'var(--ok-soft)', display: 'block', padding: '0 4px' }
  }
  if (line.startsWith('-') && !line.startsWith('---')) {
    return {
      color: 'var(--danger)',
      background: 'var(--danger-soft)',
      display: 'block',
      padding: '0 4px',
    }
  }
  if (
    line.startsWith('@@') ||
    line.startsWith('diff ') ||
    line.startsWith('+++') ||
    line.startsWith('---')
  ) {
    return { color: 'var(--accent)', display: 'block', padding: '0 4px' }
  }
  return { color: 'var(--fg-muted)', display: 'block', padding: '0 4px' }
}

function fmtAge(ts: number | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const ms = Date.now() - ts
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`
  return `${Math.floor(ms / 86_400_000)}d`
}

export function ApprovalQueue(props: { onDecided?: () => void }) {
  const [pending, setPending] = createSignal<PendingApproval[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal('')
  const [expanded, setExpanded] = createSignal<string | null>(null)
  const [busyId, setBusyId] = createSignal<string | null>(null)
  const [activeIndex, setActiveIndex] = createSignal(0)
  const [confirmingId, setConfirmingId] = createSignal<string | null>(null)
  const [announce, setAnnounce] = createSignal('')
  let confirmTimer: number | undefined
  const [filter, setFilter] = createSignal<QueueFilter>({
    risk: 'all',
    reducedOnly: false,
    text: '',
  })
  const [page, setPage] = createSignal(0)
  const [selected, setSelected] = createSignal<Set<string>>(new Set<string>())
  const [bulkConfirm, setBulkConfirm] = createSignal(false)
  const paged = createMemo(() => paginate(filterQueue(pending(), filter()), page()))
  const visible = createMemo(() => paged().items)
  const patchFilter = (patch: Partial<QueueFilter>) => {
    setFilter({ ...filter(), ...patch })
    setPage(0)
    setBulkConfirm(false)
  }
  const toggleSelected = (id: string) => {
    const next = new Set(selected())
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelected(next)
    setBulkConfirm(false)
  }
  /** Bulk DENY only. There is deliberately no bulk approve: each approval is reviewed one by one (D8). */
  async function denySelected(): Promise<void> {
    if (!bulkConfirm()) {
      setBulkConfirm(true)
      return
    }
    const ids = [...selected()]
    setBulkConfirm(false)
    let done = 0
    for (const id of ids) {
      try {
        await req(`/evolution/deny/${encodeURIComponent(id)}`, { method: 'POST' })
        done++
      } catch {
        /* keep going; the refresh below shows what is left */
      }
    }
    setSelected(new Set<string>())
    toast(`Denied ${done} of ${ids.length}`, done === ids.length ? 'warn' : 'error')
    setAnnounce(`${done} proposals denied`)
    await refresh(false)
    props.onDecided?.()
  }

  const clampedIndex = createMemo(() => {
    const len = visible().length
    if (len === 0) return -1
    return Math.min(Math.max(activeIndex(), 0), len - 1)
  })

  async function refresh(silent = false): Promise<void> {
    if (!silent) setLoading(true)
    setError('')
    try {
      const res = await req<{ ok: boolean; pending: PendingApproval[] }>('/evolution/approvals')
      const list = res.pending ?? []
      setPending(sortQueue(list))
      setActiveIndex((idx) => (list.length === 0 ? 0 : Math.min(idx, list.length - 1)))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (!silent) setLoading(false)
    }
  }

  async function decide(
    id: string,
    decision: 'approve' | 'deny',
    expectedHash?: string | null,
  ): Promise<void> {
    setBusyId(id)
    try {
      const init: RequestInit =
        decision === 'approve' && expectedHash
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ expectedHash }),
            }
          : { method: 'POST' }
      await req<{ ok: boolean; approved: boolean; reason?: string }>(
        `/evolution/${decision}/${encodeURIComponent(id)}`,
        init,
      )
      toast(
        decision === 'approve' ? 'Approved by operator' : 'Denied by operator',
        decision === 'approve' ? 'success' : 'warn',
      )
      setAnnounce(decision === 'approve' ? 'Proposal approved' : 'Proposal denied')
      await refresh(false)
      props.onDecided?.()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast(`Decision failed: ${msg.slice(0, 120)}`, 'error')
      // 401 handled globally (token cleared); other errors keep the queue
      await refresh(false)
    } finally {
      setBusyId(null)
    }
  }

  /**
   * Approve is deliberate: the evidence must be open, the artifact hash must exist (so the
   * decision is bound to exactly what was shown), and medium/high risk needs a second click.
   */
  function tryApprove(p: PendingApproval): void {
    if (!p.artifactHash) {
      toast('Cannot approve: this request has no artifact hash to bind your decision to', 'error')
      return
    }
    if (expanded() !== p.id) {
      setExpanded(p.id)
      toast('Review the evidence below, then approve', 'warn')
      return
    }
    const risk = (p.risk ?? '').toLowerCase()
    if (risk !== 'low' && confirmingId() !== p.id) {
      setConfirmingId(p.id)
      window.clearTimeout(confirmTimer)
      confirmTimer = window.setTimeout(() => setConfirmingId(null), 6000)
      return
    }
    setConfirmingId(null)
    void decide(p.id, 'approve', p.artifactHash)
  }

  function handleQueueKeyDown(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
    ) {
      return
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const items = visible()
    if (items.length === 0) return

    const idx = clampedIndex()
    const current = items[idx]
    if (!current) return

    if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(Math.min(idx + 1, items.length - 1))
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(Math.max(idx - 1, 0))
    } else if (e.key === 'e' || (e.key === 'Enter' && target?.tagName !== 'BUTTON')) {
      e.preventDefault()
      setExpanded(expanded() === current.id ? null : current.id)
    } else if (e.key === 'a' && busyId() !== current.id) {
      e.preventDefault()
      tryApprove(current)
    } else if (e.key === 'd' && busyId() !== current.id) {
      e.preventDefault()
      void decide(current.id, 'deny')
    }
  }

  onMount(() => {
    void refresh(false)
    // Poll drives the server's aging tick (checkAging runs on queue reads) and
    // keeps the queue live without a second WebSocket — the surface stays thin.
    const timer = window.setInterval(() => void refresh(true), 30_000)
    const onFocus = () => void refresh(true)
    window.addEventListener('focus', onFocus)
    onCleanup(() => {
      window.clearTimeout(confirmTimer)
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    })
  })

  return (
    <section
      class="card"
      aria-labelledby="approval-queue-title"
      tabIndex={0}
      onKeyDown={handleQueueKeyDown}
      style={{
        padding: '14px',
        display: 'flex',
        'flex-direction': 'column',
        gap: '10px',
        outline: 'none',
      }}
    >
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '8px',
          'flex-wrap': 'wrap',
        }}
      >
        <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
          <div
            id="approval-queue-title"
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
              color: 'var(--fg-muted)',
            }}
          >
            Operator Approval Queue
          </div>
          <Show when={pending().length > 0}>
            <span
              class="mira-tag pill-accent tabular-nums"
              style={{ 'font-size': 'var(--fs-2xs)' }}
            >
              {pending().length} pending
            </span>
          </Show>
        </div>
        <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
          <Show when={pending().length > 0}>
            <span
              style={{
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
                'font-family': 'var(--font-mono)',
              }}
            >
              j/k move · e evidence · a approve (after review) · d deny
            </span>
          </Show>
          <button
            type="button"
            class="btn btn-ghost btn-touch"
            onClick={() => void refresh()}
            disabled={loading()}
            style={{ 'font-size': 'var(--fs-xs)' }}
            aria-label="Refresh approval queue"
          >
            {loading() ? '…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div role="status" aria-live="polite" class="sr-only">
        {announce()}
      </div>

      <Show
        when={!loading() || pending().length > 0}
        fallback={
          <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
            Loading pending approvals…
          </div>
        }
      >
        <Show
          when={pending().length > 0}
          fallback={
            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
              Nothing waiting. Every change needs your approval — none are approved automatically —
              so anything proposed will appear here.
            </div>
          }
        >
          <div
            role="group"
            aria-label="Filter and bulk actions"
            style={{
              display: 'flex',
              'flex-wrap': 'wrap',
              gap: '8px',
              'align-items': 'center',
              'margin-bottom': '8px',
            }}
          >
            <select
              aria-label="Filter by risk"
              value={filter().risk}
              onChange={(e) => patchFilter({ risk: e.currentTarget.value as QueueFilter['risk'] })}
              style={{ 'min-height': '36px' }}
            >
              <option value="all">All risk</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
            <label
              style={{
                'font-size': 'var(--fs-xs)',
                display: 'flex',
                gap: '4px',
                'align-items': 'center',
              }}
            >
              <input
                type="checkbox"
                aria-label="Reduced-tier model only"
                checked={filter().reducedOnly}
                onChange={(e) => patchFilter({ reducedOnly: e.currentTarget.checked })}
              />
              Reduced-tier model only
            </label>
            <input
              type="search"
              aria-label="Search proposals"
              placeholder="Search title, engine, file"
              value={filter().text}
              onInput={(e) => patchFilter({ text: e.currentTarget.value })}
              style={{ 'min-height': '36px', flex: '1 1 140px' }}
            />
            <Show when={selected().size > 0}>
              <button
                type="button"
                class="btn btn-ghost btn-touch"
                onClick={() => void denySelected()}
              >
                {bulkConfirm()
                  ? `Confirm deny ${selected().size}`
                  : `Deny selected (${selected().size})`}
              </button>
            </Show>
          </div>
          <Show when={visible().length === 0}>
            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
              No proposals match these filters.
            </div>
          </Show>
          <For each={visible()}>
            {(p, i) => {
              const isFocused = () => clampedIndex() === i()
              return (
                <div
                  class="flat-row"
                  onFocusIn={() => setActiveIndex(i())}
                  style={{
                    gap: '8px',
                    'border-color': isFocused() ? 'var(--accent-border)' : undefined,
                    background: isFocused() ? 'var(--accent-soft)' : undefined,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <input
                      type="checkbox"
                      aria-label={`Select ${p.title ?? p.id} for bulk deny`}
                      checked={selected().has(p.id)}
                      onChange={() => toggleSelected(p.id)}
                      style={{ width: '20px', height: '20px' }}
                    />
                    <span
                      style={{
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                        flex: '1',
                        color: 'var(--fg)',
                      }}
                    >
                      {p.title ?? p.id}
                    </span>
                    <div class="meta-inline tabular-nums">
                      <span
                        class={riskTagClass(p.risk)}
                        style={{ color: riskColor(p.risk), 'font-weight': '600' }}
                      >
                        {p.risk ?? 'unknown'} risk
                      </span>
                      <Show when={p.level !== undefined}>
                        <span aria-hidden="true">·</span>
                        <span>L{p.level}</span>
                      </Show>
                      <Show when={p.affectedEngine}>
                        <span aria-hidden="true">·</span>
                        <span>{p.affectedEngine}</span>
                      </Show>
                      <Show when={p.riskScore !== undefined}>
                        <span aria-hidden="true">·</span>
                        <span>score {p.riskScore?.toFixed(2)}</span>
                      </Show>
                      <span aria-hidden="true">·</span>
                      <span title={p.requestedAt ? new Date(p.requestedAt).toLocaleString() : ''}>
                        waiting {fmtAge(p.requestedAt)}
                      </span>
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      gap: '6px',
                      'flex-wrap': 'wrap',
                      'font-size': 'var(--fs-2xs)',
                    }}
                  >
                    <span class="mira-tag" title={p.origin?.createdBy}>
                      {ORIGIN_LABEL[p.origin?.kind ?? 'unknown']}
                    </span>
                    <Show when={modelTierTag(p)}>
                      <span class="mira-tag pill-warn" style={{ 'font-weight': '600' }}>
                        written by a {modelTierTag(p)} model
                      </span>
                    </Show>
                  </div>
                  {/* Above-the-fold scope & risk context */}
                  <Show when={p.targetFile || (p.riskReasons && p.riskReasons.length > 0)}>
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                        'font-size': 'var(--fs-xs)',
                      }}
                    >
                      <Show when={p.targetFile}>
                        <span
                          class="mira-tag"
                          style={{
                            'font-family': 'var(--font-mono)',
                            'font-size': 'var(--fs-2xs)',
                            color: 'var(--fg-muted)',
                          }}
                        >
                          {p.targetFile}
                        </span>
                      </Show>
                      <Show when={p.riskReasons && p.riskReasons.length > 0}>
                        <span style={{ color: 'var(--fg-muted)' }}>
                          {(p.risk ?? '').toLowerCase() === 'high'
                            ? p.riskReasons!.join(' · ')
                            : p.riskReasons![0]}
                          <Show
                            when={
                              (p.risk ?? '').toLowerCase() !== 'high' && p.riskReasons!.length > 1
                            }
                          >
                            {` (+${p.riskReasons!.length - 1} more in evidence)`}
                          </Show>
                        </span>
                      </Show>
                    </div>
                  </Show>

                  {/* Two-person rule progress — one operator cannot approve twice */}
                  <Show when={(p.requiredApprovals ?? 1) > 1}>
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--warn)',
                        'font-variant-numeric': 'tabular-nums',
                      }}
                    >
                      two-person rule: {p.approvers?.length ?? 0} of {p.requiredApprovals} operator
                      approvals
                      <Show when={(p.approvers ?? []).length > 0}>
                        {' '}
                        ({p.approvers?.join(', ')})
                      </Show>
                    </div>
                  </Show>

                  {/* Evidence at decision time — the operator decides on THIS */}
                  <div
                    style={{
                      display: 'flex',
                      gap: '8px',
                      'align-items': 'center',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <button
                      type="button"
                      class="btn btn-solid btn-touch"
                      disabled={busyId() === p.id || !p.artifactHash}
                      title={
                        p.artifactHash ? undefined : 'No artifact hash: approval cannot be bound'
                      }
                      onClick={() => tryApprove(p)}
                      aria-label={`Approve ${p.title ?? p.id}`}
                      style={{ padding: '10px 16px', 'font-size': 'var(--fs-xs)' }}
                    >
                      {busyId() === p.id
                        ? '…'
                        : confirmingId() === p.id
                          ? `Confirm approve (${p.risk ?? 'unknown'} risk)`
                          : expanded() === p.id
                            ? 'Approve'
                            : 'Review & approve'}
                    </button>
                    <button
                      type="button"
                      class="btn btn-danger-ghost btn-touch"
                      disabled={busyId() === p.id}
                      onClick={() => void decide(p.id, 'deny')}
                      aria-label={`Deny ${p.title ?? p.id}`}
                      style={{ padding: '10px 16px', 'font-size': 'var(--fs-xs)' }}
                    >
                      Deny
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-touch"
                      style={{ 'font-size': 'var(--fs-2xs)', padding: '5px 10px' }}
                      onClick={() => setExpanded(expanded() === p.id ? null : p.id)}
                      aria-expanded={expanded() === p.id}
                    >
                      {expanded() === p.id ? 'Hide evidence' : 'View evidence'}
                    </button>
                  </div>

                  <Show when={expanded() === p.id}>
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                      <Show when={p.targetFile || p.artifactHash}>
                        <div
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            color: 'var(--fg-muted)',
                            'font-family': 'var(--font-mono)',
                            display: 'flex',
                            gap: '10px',
                            'flex-wrap': 'wrap',
                          }}
                        >
                          <Show when={p.targetFile}>
                            <span>file: {p.targetFile}</span>
                          </Show>
                          <Show when={p.artifactHash}>
                            <span title={p.artifactHash ?? ''}>
                              hash: {p.artifactHash?.slice(0, 12)}…
                            </span>
                          </Show>
                        </div>
                      </Show>
                      <Show when={p.change}>
                        <pre
                          style={{
                            margin: 0,
                            padding: '8px 6px',
                            'font-size': 'var(--fs-2xs)',
                            'font-family': 'var(--font-mono)',
                            background: 'var(--bg-app)',
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-sm)',
                            'overflow-x': 'auto',
                            'max-height': '220px',
                            'line-height': '1.5',
                          }}
                        >
                          <For each={(p.change ?? '').split('\n')}>
                            {(line) => <span style={diffLineStyle(line)}>{line || ' '}</span>}
                          </For>
                        </pre>
                      </Show>
                      <ul
                        style={{
                          margin: 0,
                          'padding-left': '18px',
                          'font-size': 'var(--fs-2xs)',
                          color: 'var(--fg-subtle)',
                        }}
                      >
                        <For each={p.riskReasons ?? []}>{(r) => <li>{r}</li>}</For>
                        <Show when={(p.riskReasons ?? []).length === 0}>
                          <li>no risk reasons recorded</li>
                        </Show>
                      </ul>
                    </div>
                  </Show>
                </div>
              )
            }}
          </For>
          <Show when={paged().pages > 1}>
            <div
              style={{
                display: 'flex',
                gap: '8px',
                'align-items': 'center',
                'justify-content': 'center',
              }}
            >
              <button
                type="button"
                class="btn btn-ghost btn-touch"
                disabled={paged().page === 0}
                onClick={() => setPage(paged().page - 1)}
              >
                Previous
              </button>
              <span class="tabular-nums" style={{ 'font-size': 'var(--fs-xs)' }}>
                Page {paged().page + 1} of {paged().pages}
              </span>
              <button
                type="button"
                class="btn btn-ghost btn-touch"
                disabled={paged().page >= paged().pages - 1}
                onClick={() => setPage(paged().page + 1)}
              >
                Next
              </button>
            </div>
          </Show>
        </Show>
      </Show>

      <Show when={error()}>
        <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--danger)' }}>{error()}</div>
      </Show>

      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-subtle)' }}>
        Identity comes from your session token server-side — this panel holds no authority of its
        own. Approvals are logged as "human operator" decisions.
      </div>
    </section>
  )
}
