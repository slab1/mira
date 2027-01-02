import { Show, For } from 'solid-js'
import { safeHttpHref } from '../../components/researchHelpers'
import { canAdvance, fmtProposalTime, severityTextColor, stateTextColor } from './helpers'
import type { PatchProposal, ProposalState } from '../../api/client'

export function ProposalsSection(props: {
  actionBusy: () => string | null
  proposals: () => PatchProposal[]
  proposalsLoading: () => boolean
  proposalsUnavailable: () => boolean
  stateFilter: () => string
  setStateFilter: (v: string) => void
  proposalStates: () => ProposalState[]
  visibleProposals: () => PatchProposal[]
  loadProposals: () => unknown
  advanceOne: (p: PatchProposal) => unknown
  promoteOne: (p: PatchProposal) => unknown
  rollbackOne: (p: PatchProposal) => unknown
}) {
  const {
    actionBusy,
    proposals,
    proposalsLoading,
    proposalsUnavailable,
    stateFilter,
    setStateFilter,
    proposalStates,
    visibleProposals,
    loadProposals,
    advanceOne,
    promoteOne,
    rollbackOne,
  } = props
  return (
    <>
      <section
        class="card"
        aria-labelledby="proposals-title"
        style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'flex-start',
            'justify-content': 'space-between',
            gap: '10px',
            'flex-wrap': 'wrap',
          }}
        >
          <div>
            <div
              id="proposals-title"
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                'letter-spacing': '0.04em',
                'text-transform': 'uppercase',
                color: 'var(--fg-muted)',
              }}
            >
              Proposals
            </div>
            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
                'line-height': '1.5',
                'margin-top': '2px',
              }}
            >
              Code-patch PRs: Propose → Benchmark → Security → Canary → Promote (opens PR) ·
              rollback always available
            </div>
          </div>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => void loadProposals()}
            disabled={proposalsLoading()}
            aria-busy={proposalsLoading() ? 'true' : 'false'}
            style={{
              padding: '6px 10px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              'min-height': '32px',
            }}
          >
            ↻ Refresh
          </button>
        </div>

        <Show when={!proposalsUnavailable()}>
          {/* State filter — pill tabs; only states present get a pill (no dead tabs) */}
          <Show when={!proposalsLoading() || proposals().length > 0}>
            <div
              role="group"
              aria-label="Filter proposals by state"
              style={{
                display: 'flex',
                gap: '6px',
                'flex-wrap': 'wrap',
                'align-items': 'center',
              }}
            >
              <button
                type="button"
                class={`pill pill-btn ${stateFilter() === '' ? 'pill-accent' : ''}`}
                aria-pressed={stateFilter() === '' ? 'true' : 'false'}
                onClick={() => setStateFilter('')}
                style={{ 'font-size': 'var(--fs-2xs)' }}
              >
                All <span style={{ 'font-family': 'var(--font-mono)' }}>{proposals().length}</span>
              </button>
              <For each={proposalStates()}>
                {(s) => (
                  <button
                    type="button"
                    class={`pill pill-btn ${stateFilter() === s ? 'pill-accent' : ''}`}
                    aria-pressed={stateFilter() === s ? 'true' : 'false'}
                    onClick={() => setStateFilter(stateFilter() === s ? '' : s)}
                    style={{ 'font-size': 'var(--fs-2xs)' }}
                  >
                    {s}{' '}
                    <span style={{ 'font-family': 'var(--font-mono)' }}>
                      {proposals().filter((p) => p.state === s).length}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>

          {/* Loading — skeleton only before first data, rows stay put on refresh */}
          <Show when={proposalsLoading() && proposals().length === 0}>
            <div
              style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}
              aria-hidden="true"
            >
              <div class="skeleton" style={{ height: '64px' }} />
              <div class="skeleton" style={{ height: '64px' }} />
            </div>
          </Show>

          {/* Empty state */}
          <Show when={!proposalsLoading() && visibleProposals().length === 0}>
            <div
              style={{
                padding: '16px 12px',
                'text-align': 'center',
                'font-size': 'var(--fs-xs)',
                color: 'var(--fg-faint)',
                background: 'var(--bg-app)',
                border: '1px dashed var(--border)',
                'border-radius': 'var(--r-md)',
              }}
            >
              {stateFilter() ? `No proposals in ${stateFilter()}` : 'No proposals yet'}
            </div>
          </Show>

          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              'border-top': '1px solid var(--border)',
              'min-height': '48px',
            }}
            role="list"
            aria-label="Patch proposals"
          >
            <For each={visibleProposals()}>
              {(p) => {
                const anyBusy = () => actionBusy() !== null
                const mine = (k: string) => actionBusy() === `${k}:${p.id}`
                return (
                  <div
                    role="listitem"
                    class="flat-row"
                    style={{
                      padding: '10px 2px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                      'min-height': '56px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                        'justify-content': 'space-between',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '3px',
                          'min-width': '0',
                          flex: '1',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            'flex-wrap': 'wrap',
                            'min-width': '0',
                          }}
                        >
                          <span
                            style={{
                              'font-family': 'var(--font-mono)',
                              'font-size': 'var(--fs-xs)',
                              'font-weight': '700',
                              color: 'var(--fg)',
                            }}
                          >
                            {p.id}
                          </span>
                          <span
                            title={p.targetFile ?? 'no target file'}
                            style={{
                              'font-family': 'var(--font-mono)',
                              'font-size': 'var(--fs-2xs)',
                              color: 'var(--fg-subtle)',
                              'max-width': '300px',
                              overflow: 'hidden',
                              'text-overflow': 'ellipsis',
                              'white-space': 'nowrap',
                            }}
                          >
                            {p.targetFile ?? '—'}
                          </span>
                        </div>
                        <div class="meta-inline">
                          <span
                            style={{
                              color: severityTextColor(p.severity),
                              'font-weight': '600',
                            }}
                          >
                            {p.severity || '—'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>score {Number.isFinite(p.score) ? p.score : '—'}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            style={{
                              color: stateTextColor(p.state),
                              'font-weight': '600',
                            }}
                            aria-label={`State ${p.state ?? 'unknown'}`}
                          >
                            {p.state ?? 'UNKNOWN'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{fmtProposalTime(p.createdAt)}</span>
                        </div>
                      </div>
                      <div
                        role="group"
                        aria-label={`Actions for proposal ${p.id}`}
                        style={{
                          display: 'flex',
                          gap: '6px',
                          'flex-wrap': 'wrap',
                          'align-items': 'center',
                        }}
                      >
                        <button
                          type="button"
                          class="btn btn-outline"
                          onClick={() => void advanceOne(p)}
                          disabled={anyBusy() || !canAdvance(p.state)}
                          aria-busy={mine('advance') ? 'true' : 'false'}
                          title={
                            canAdvance(p.state)
                              ? `POST /evolution/proposals/${p.id}/advance`
                              : `Cannot advance from ${p.state}`
                          }
                          style={{
                            padding: '7px 12px',
                            'font-size': 'var(--fs-xs)',
                            'min-height': '36px',
                          }}
                        >
                          {mine('advance') ? 'Advancing…' : 'Advance'}
                        </button>
                        <Show when={p.state === 'CANARY_PASSED'}>
                          <button
                            type="button"
                            class="btn btn-solid"
                            onClick={() => void promoteOne(p)}
                            disabled={anyBusy()}
                            aria-busy={mine('promote') ? 'true' : 'false'}
                            title={`POST /evolution/proposals/${p.id}/promote`}
                            style={{
                              padding: '7px 12px',
                              'font-size': 'var(--fs-xs)',
                              'min-height': '36px',
                            }}
                          >
                            {mine('promote') ? 'Promoting…' : 'Promote'}
                          </button>
                        </Show>
                        <Show when={p.state === 'PROMOTED'}>
                          <button
                            type="button"
                            class="btn btn-danger-ghost"
                            onClick={() => void rollbackOne(p)}
                            disabled={anyBusy()}
                            aria-busy={mine('rollback') ? 'true' : 'false'}
                            title={`POST /evolution/proposals/${p.id}/rollback — prompts for a reason`}
                            style={{
                              padding: '7px 12px',
                              'font-size': 'var(--fs-xs)',
                              'min-height': '36px',
                            }}
                          >
                            {mine('rollback') ? 'Rolling back…' : 'Rollback'}
                          </button>
                        </Show>
                      </div>
                    </div>
                    <Show when={Boolean(p.reason)}>
                      <div
                        title={p.reason}
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          color: 'var(--fg-muted)',
                          'line-height': '1.5',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        {p.reason}
                      </div>
                    </Show>
                    <Show when={safeHttpHref(p.prUrl)}>
                      {(href) => (
                        <a
                          href={href()}
                          target="_blank"
                          rel="noreferrer noopener"
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            color: 'var(--accent)',
                            'font-family': 'var(--font-mono)',
                          }}
                        >
                          {p.prUrl}
                        </a>
                      )}
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>

        {/* Graceful degradation — server lane not deployed / 404 / SPA fallback */}
        <Show when={proposalsUnavailable()}>
          <div
            role="status"
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: '8px',
              'flex-wrap': 'wrap',
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg-faint)',
              'font-family': 'var(--font-mono)',
              'min-height': '32px',
            }}
          >
            <span>Proposals unavailable</span>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => void loadProposals()}
              disabled={proposalsLoading()}
              aria-busy={proposalsLoading() ? 'true' : 'false'}
              style={{
                padding: '4px 8px',
                'font-size': 'var(--fs-2xs)',
                'min-height': '28px',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
              }}
            >
              ↻ Retry
            </button>
          </div>
        </Show>
      </section>
    </>
  )
}
