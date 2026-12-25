/**
 * NeedsYouInbox — unified human-in-the-loop triage drawer.
 *
 * Aggregates everything awaiting a human decision into one place:
 *   - pending operator approvals (GET /evolution/approvals, same surface as ApprovalQueue)
 *   - governance proposals still in a pending state
 *   - live chat prompts (pending questions / tool permissions from the app store)
 *
 * The top-bar button shows the combined badge count and opens a focus-trapped
 * drawer. Nothing here holds authority: approvals still POST through the same
 * authenticated endpoints in ApprovalQueue, and the server remains fail-closed.
 */

import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { req, type PatchProposal } from '../api/client'
import { ApprovalQueue } from './ApprovalQueue'
import { Icon } from './Icon'
import { useFocusTrap } from '../hooks/useFocusTrap'

type PendingApprovalLite = {
  id: string
  title?: string
  risk?: string
}

const isPendingProposal = (p: PatchProposal) =>
  p.state === 'PROPOSED' || p.state.endsWith('_PENDING')

export function NeedsYouInbox(props: {
  proposals: () => PatchProposal[]
  pendingInteractionCount?: () => number
  evolutionVisible?: () => boolean
  onOpenEvolution: () => void
  onOpenWork?: () => void
}) {
  const [open, setOpen] = createSignal(false)
  const [approvals, setApprovals] = createSignal<PendingApprovalLite[]>([])
  const [loading, setLoading] = createSignal(true)
  const [errorMsg, setErrorMsg] = createSignal('')
  let drawerRef: HTMLDivElement | undefined

  const pendingProposals = createMemo(() => (props.proposals?.() ?? []).filter(isPendingProposal))
  const interactions = () => props.pendingInteractionCount?.() ?? 0
  const total = () => approvals().length + pendingProposals().length + interactions()

  async function refresh(silent = false): Promise<void> {
    if (!silent) setLoading(true)
    setErrorMsg('')
    try {
      const res = await req<{ ok: boolean; pending: PendingApprovalLite[] }>('/evolution/approvals')
      setApprovals(Array.isArray(res?.pending) ? res.pending : [])
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    } finally {
      if (!silent) setLoading(false)
    }
  }

  const close = () => setOpen(false)
  const toggle = () => {
    const next = !open()
    setOpen(next)
    if (next) void refresh(true)
  }

  useFocusTrap(open, () => drawerRef, close)

  onMount(() => {
    void refresh(true)
    const timer = window.setInterval(() => void refresh(true), 30_000)
    const onFocus = () => void refresh(true)
    window.addEventListener('focus', onFocus)
    onCleanup(() => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    })
  })

  const totalLabel = () => {
    const n = total()
    if (n === 0) return 'Needs you — nothing pending'
    return `Needs you — ${n} pending item${n === 1 ? '' : 's'}`
  }

  return (
    <>
      <button
        type="button"
        class="mira-header-icon-btn"
        data-slot="needs-you-trigger"
        onClick={toggle}
        aria-label={totalLabel()}
        aria-haspopup="dialog"
        aria-expanded={open() ? 'true' : 'false'}
        title={totalLabel()}
        style={{ position: 'relative', color: total() > 0 ? 'var(--accent)' : undefined }}
      >
        <Icon name="inbox" size={15} />
        <Show when={total() > 0}>
          <span
            class="tabular-nums"
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: '-4px',
              right: '-4px',
              background: 'var(--danger)',
              color: '#ffffff',
              'font-size': '10px',
              'font-weight': '800',
              'min-width': '16px',
              height: '16px',
              padding: '0 4px',
              'border-radius': '5px',
              display: 'grid',
              'place-items': 'center',
              border: '2px solid var(--bg-app)',
            }}
          >
            {total() > 99 ? '99+' : total()}
          </span>
        </Show>
      </button>

      <Show when={open()}>
        <div
          role="presentation"
          onClick={close}
          style={{
            position: 'fixed',
            inset: '0',
            background: 'rgba(0, 0, 0, 0.55)',
            'z-index': 'var(--z-scrim)',
          }}
        />
        <aside
          ref={drawerRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="needs-you-title"
          data-slot="needs-you-inbox"
          style={{
            position: 'fixed',
            top: '0',
            right: '0',
            bottom: '0',
            width: 'min(480px, 100vw)',
            display: 'flex',
            'flex-direction': 'column',
            background: 'var(--bg-canvas)',
            'border-left': '1px solid var(--border)',
            'box-shadow': 'var(--shadow-pop)',
            'z-index': 'var(--z-drawer)',
          }}
        >
          <header
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: '10px',
              padding: '14px 16px',
              'border-bottom': '1px solid var(--border)',
              'flex-shrink': '0',
            }}
          >
            <span
              style={{
                width: '34px',
                height: '34px',
                display: 'grid',
                'place-items': 'center',
                'border-radius': 'var(--r-md)',
                background: total() > 0 ? 'var(--accent-soft)' : 'var(--bg-surface)',
                color: total() > 0 ? 'var(--accent)' : 'var(--fg-muted)',
                border: '1px solid var(--border)',
                flex: 'none',
              }}
            >
              <Icon name="inbox" size={18} />
            </span>
            <div style={{ flex: '1', 'min-width': '0' }}>
              <div
                id="needs-you-title"
                style={{
                  'font-size': 'var(--fs-lg)',
                  'font-weight': '800',
                  'line-height': 'var(--lh-tight)',
                }}
              >
                Needs you
              </div>
              <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                Approvals, proposals, and live prompts in one review queue
              </div>
            </div>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => void refresh()}
              disabled={loading()}
              aria-label="Refresh needs-you queue"
              style={{ 'font-size': 'var(--fs-xs)', 'min-height': '32px' }}
            >
              {loading() ? '…' : 'Refresh'}
            </button>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={close}
              aria-label="Close needs-you inbox"
              style={{ 'font-size': 'var(--fs-xs)', 'min-height': '32px' }}
            >
              Close
            </button>
          </header>

          <div
            class="scroll"
            style={{
              flex: '1',
              'overflow-y': 'auto',
              padding: '14px 16px 22px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '12px',
            }}
          >
            <Show when={errorMsg()}>
              <div class="alert alert-error" role="status" style={{ 'font-size': 'var(--fs-xs)' }}>
                Could not load pending approvals: {errorMsg()}
              </div>
            </Show>

            <Show
              when={total() > 0 || loading()}
              fallback={
                <div
                  class="card"
                  style={{
                    padding: '22px 16px',
                    display: 'flex',
                    'flex-direction': 'column',
                    'align-items': 'center',
                    gap: '8px',
                    'text-align': 'center',
                  }}
                >
                  <span
                    style={{
                      width: '40px',
                      height: '40px',
                      display: 'grid',
                      'place-items': 'center',
                      'border-radius': '50%',
                      background: 'var(--ok-soft)',
                      color: 'var(--ok)',
                    }}
                  >
                    <Icon name="inbox" size={20} />
                  </span>
                  <div style={{ 'font-weight': '700', 'font-size': 'var(--fs-md)' }}>
                    You&apos;re all caught up
                  </div>
                  <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                    Nothing is waiting for a human decision. New approvals, proposals, or agent
                    questions will appear here with a badge.
                  </div>
                </div>
              }
            >
              {/* Live chat prompts */}
              <Show when={interactions() > 0}>
                <section
                  class="card"
                  style={{
                    padding: '12px 14px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '700',
                      'letter-spacing': '0.04em',
                      'text-transform': 'uppercase',
                      color: 'var(--fg-muted)',
                    }}
                  >
                    Agent prompts
                    <span class="mira-tag pill-accent tabular-nums">{interactions()}</span>
                  </div>
                  <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                    The active chat is waiting on a question or tool permission from you.
                  </div>
                  <div>
                    <button
                      type="button"
                      class="btn btn-solid"
                      onClick={() => {
                        props.onOpenWork?.()
                        close()
                      }}
                    >
                      Open Work chat
                    </button>
                  </div>
                </section>
              </Show>

              {/* Approvals */}
              <Show when={approvals().length > 0 || loading()}>
                <ApprovalQueue onDecided={() => void refresh(true)} />
              </Show>

              {/* Pending proposals */}
              <Show when={pendingProposals().length > 0}>
                <section
                  class="card"
                  aria-labelledby="needs-you-proposals-title"
                  style={{
                    padding: '14px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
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
                    <div
                      id="needs-you-proposals-title"
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        'font-size': 'var(--fs-xs)',
                        'font-weight': '700',
                        'letter-spacing': '0.04em',
                        'text-transform': 'uppercase',
                        color: 'var(--fg-muted)',
                      }}
                    >
                      Proposals awaiting gates
                      <span class="mira-tag pill-accent tabular-nums">
                        {pendingProposals().length}
                      </span>
                    </div>
                    <button
                      type="button"
                      class="btn btn-outline"
                      onClick={() => {
                        props.onOpenEvolution()
                        close()
                      }}
                      style={{ 'font-size': 'var(--fs-xs)' }}
                    >
                      {props.evolutionVisible?.() === false
                        ? 'Open in Expert mode'
                        : 'Open Evolution'}
                    </button>
                  </div>
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <For each={pendingProposals().slice(0, 4)}>
                      {(p) => (
                        <div
                          class="flat-row"
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
                            padding: '6px 8px',
                            'border-radius': 'var(--r-sm)',
                            background: 'var(--bg-surface)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <span
                            style={{
                              'font-size': 'var(--fs-sm)',
                              color: 'var(--fg)',
                              'min-width': '0',
                              overflow: 'hidden',
                              'text-overflow': 'ellipsis',
                              'white-space': 'nowrap',
                            }}
                          >
                            {p.reason || p.targetFile || p.id}
                          </span>
                          <span
                            class="mira-tag tabular-nums"
                            style={{ 'font-size': 'var(--fs-2xs)', 'flex-shrink': '0' }}
                          >
                            {p.state}
                          </span>
                        </div>
                      )}
                    </For>
                    <Show when={pendingProposals().length > 4}>
                      <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                        +{pendingProposals().length - 4} more in Evolution
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>
            </Show>

            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
                'line-height': 'var(--lh-normal)',
                padding: '4px 2px 0',
              }}
            >
              Fail-closed governance: nothing consequential runs until a human decision is recorded
              server-side. Approvals use the same authenticated endpoints as Evolution.
            </div>
          </div>
        </aside>
      </Show>
    </>
  )
}
