/**
 * ApprovalQueue — the operator's pending approval queue (§18)
 *
 * Authority model: this component is a SURFACE, not an authority. It renders
 * the server's durable pending queue (GET /evolution/approvals) and calls the
 * same authenticated endpoints a curl would (POST /evolution/approve|deny/:id
 * with the operator's bearer token). It owns no approval logic and trusts no
 * client state — identity comes from the caller's credentials server-side.
 */

import { createSignal, onMount, onCleanup, Show, For } from 'solid-js'
import { req } from '../api/client'
import { toast } from './Toast'

type PendingApproval = {
  id: string
  title?: string
  affectedEngine?: string
  targetFile?: string | null
  change?: string
  artifactHash?: string | null
  risk?: string
  riskScore?: number
  riskReasons?: string[]
  level?: number
  requestedAt?: number
  approvers?: string[]
  requiredApprovals?: number
}

function riskColor(risk: string | undefined): string {
  const r = (risk ?? '').toLowerCase()
  if (r === 'high') return 'var(--danger)'
  if (r === 'medium') return 'var(--warn)'
  return 'var(--ok)'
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

  async function refresh(silent = false): Promise<void> {
    if (!silent) setLoading(true)
    setError('')
    try {
      const res = await req<{ ok: boolean; pending: PendingApproval[] }>('/evolution/approvals')
      setPending(res.pending ?? [])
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

  onMount(() => {
    void refresh(false)
    // Poll drives the server's aging tick (checkAging runs on queue reads) and
    // keeps the queue live without a second WebSocket — the surface stays thin.
    const timer = window.setInterval(() => void refresh(true), 30_000)
    const onFocus = () => void refresh(true)
    window.addEventListener('focus', onFocus)
    onCleanup(() => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    })
  })

  return (
    <section
      class="card"
      aria-labelledby="approval-queue-title"
      style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
    >
      <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between' }}>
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
        <button
          class="btn btn-ghost"
          onClick={() => void refresh()}
          disabled={loading()}
          style={{ 'font-size': 'var(--fs-xs)' }}
          aria-label="Refresh approval queue"
        >
          {loading() ? '…' : 'Refresh'}
        </button>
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
              Nothing awaiting operator decision — the pipeline is fail-closed, so anything that
              needs you will appear here.
            </div>
          }
        >
          <For each={pending()}>
            {(p) => (
              <div class="flat-row" style={{ gap: '8px' }}>
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: '8px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '600', flex: '1' }}>
                    {p.title ?? p.id}
                  </span>
                  <div class="meta-inline">
                    <span style={{ color: riskColor(p.risk), 'font-weight': '600' }}>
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

                {/* Two-person rule progress — one operator cannot approve twice */}
                <Show when={(p.requiredApprovals ?? 1) > 1}>
                  <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--warn)', 'font-variant-numeric': 'tabular-nums' }}>
                    two-person rule: {p.approvers?.length ?? 0} of {p.requiredApprovals} operator
                    approvals
                    <Show when={(p.approvers ?? []).length > 0}> ({p.approvers?.join(', ')})</Show>
                  </div>
                </Show>

                {/* Evidence at decision time — the operator decides on THIS */}
                <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                  <button
                    type="button"
                    class="btn btn-solid"
                    disabled={busyId() === p.id}
                    onClick={() => void decide(p.id, 'approve', p.artifactHash)}
                    aria-label={`Approve ${p.title ?? p.id}`}
                    style={{ padding: '6px 14px', 'font-size': 'var(--fs-xs)' }}
                  >
                    {busyId() === p.id ? '…' : 'Approve'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger-ghost"
                    disabled={busyId() === p.id}
                    onClick={() => void decide(p.id, 'deny')}
                    aria-label={`Deny ${p.title ?? p.id}`}
                    style={{ padding: '6px 14px', 'font-size': 'var(--fs-xs)' }}
                  >
                    Deny
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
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
                          'font-family': 'var(--font-mono, monospace)',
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
                          padding: '8px',
                          'font-size': 'var(--fs-2xs)',
                          'font-family': 'var(--font-mono, monospace)',
                          background: 'var(--surface-sunken, rgba(0,0,0,0.06))',
                          'border-radius': '6px',
                          'overflow-x': 'auto',
                          'max-height': '200px',
                        }}
                      >
                        {p.change}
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
            )}
          </For>
        </Show>
      </Show>

      <Show when={error()}>
        <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--danger)' }}>{error()}</div>
      </Show>

      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
        Identity comes from your session token server-side — this panel holds no authority of its
        own. Approvals are logged as "human operator" decisions.
      </div>
    </section>
  )
}
