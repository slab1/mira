import { createSignal, For, Show } from 'solid-js'
import { DataStateBadge } from '../../components/DataState'
import type { Candidate } from './candidate'
import type { LedgerEntry } from './types'

/** Improvement candidate hero card, its evidence/diff panes, and the recent-ledger list. */
export function ImprovementCandidateSection(props: {
  c: () => Candidate | null
  actionBusy: () => string | null
  ledger: () => LedgerEntry[]
  fetchAll: () => unknown
  runShadow: () => unknown
  approveCanary: () => unknown
  rollbackCandidate: () => unknown
  rejectCandidate: () => unknown
}) {
  const [evidenceOpen, setEvidenceOpen] = createSignal(false)
  const [diffOpen, setDiffOpen] = createSignal(false)
  const { c, actionBusy, ledger, fetchAll } = props
  const displayCandidate = c
  const { runShadow, approveCanary, rollbackCandidate, rejectCandidate } = props
  return (
    <>
      <Show
        when={c()}
        fallback={
          <section
            class="card"
            style={{
              padding: '24px',
              display: 'flex',
              'flex-direction': 'column',
              'align-items': 'center',
              gap: '12px',
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              'text-align': 'center',
            }}
          >
            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
              <DataStateBadge state="live" />
              <span
                style={{
                  'font-size': 'var(--fs-sm)',
                  'font-weight': '700',
                  color: 'var(--fg)',
                  'font-family': 'var(--font-mono)',
                  'letter-spacing': '0.04em',
                }}
              >
                NO ACTIVE EXPERIMENT UNDER EVALUATION
              </span>
            </div>
            <p
              style={{
                'font-size': 'var(--fs-xs)',
                color: 'var(--fg-subtle)',
                'max-width': '480px',
                margin: '0',
                'line-height': '1.6',
              }}
            >
              Mira's self-evolution engine requires empirical verification before mutating core
              capabilities. No proposals or shadow benchmarks are currently running. Run a shadow
              benchmark to evaluate candidate improvements.
            </p>
            <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '4px' }}>
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => void runShadow()}
                disabled={actionBusy() !== null}
                style={{ padding: '8px 16px', 'font-size': 'var(--fs-xs)' }}
              >
                {actionBusy() === 'shadow' ? 'Running Shadow...' : 'Run Planning Benchmark'}
              </button>
              <button
                type="button"
                class="btn btn-ghost"
                onClick={() => void fetchAll()}
                style={{ padding: '8px 14px', 'font-size': 'var(--fs-xs)' }}
              >
                Refresh Status
              </button>
            </div>
          </section>
        }
      >
        <section
          class="card"
          aria-labelledby="improvement-candidate-title"
          style={{
            padding: '16px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '12px',
            border: '1px solid var(--accent-border)',
            'box-shadow': '0 0 0 4px var(--accent-soft)',
          }}
        >
          <div
            style={{
              display: 'flex',
              'align-items': 'flex-start',
              'justify-content': 'space-between',
              gap: '12px',
              'flex-wrap': 'wrap',
            }}
          >
            <div>
              <div
                id="improvement-candidate-title"
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '800',
                  'letter-spacing': '0.06em',
                  'text-transform': 'uppercase',
                  color: 'var(--accent)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                IMPROVEMENT {c()!.id}
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-lg)',
                  'font-weight': '700',
                  'letter-spacing': '-0.02em',
                  color: 'var(--fg)',
                  'margin-top': '4px',
                }}
              >
                {c()!.title}
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'margin-top': '2px',
                  'font-family': 'var(--font-mono)',
                }}
              >
                Type: {c()!.type} · Evidence: {c()!.evidence} · Engine: {c()!.affectedEngine}
              </div>
            </div>
            <span
              style={{
                'font-family': 'var(--font-mono)',
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                color:
                  c()!.status.toLowerCase().includes('verif') ||
                  c()!.status.toLowerCase().includes('pass')
                    ? 'var(--ok)'
                    : c()!.status.toLowerCase().includes('pend')
                      ? 'var(--warn)'
                      : 'var(--fg-muted)',
                'white-space': 'nowrap',
              }}
              aria-label={`Status ${c()!.status}`}
            >
              {c()!.status}
            </span>
          </div>

          <div
            style={{
              display: 'grid',
              'grid-template-columns': 'repeat(auto-fit, minmax(160px, 1fr))',
              gap: '12px',
              padding: '10px 12px',
              background: 'var(--bg-app)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              'font-size': 'var(--fs-sm)',
            }}
          >
            <div>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-faint)',
                }}
              >
                Risk
              </div>
              <div
                style={{
                  'font-weight': '600',
                  color: c()!.risk === 'Medium' ? 'var(--warn)' : 'var(--fg)',
                  'margin-top': '2px',
                }}
              >
                {c()!.risk}
              </div>
            </div>
            <div>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-faint)',
                }}
              >
                Expected impact
              </div>
              <div
                style={{
                  'font-weight': '500',
                  color: 'var(--fg-muted)',
                  'margin-top': '2px',
                  'font-size': 'var(--fs-xs)',
                  'line-height': '1.5',
                }}
              >
                {c()!.expectedImpact}
              </div>
            </div>
            <div>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-faint)',
                }}
              >
                Benchmark
              </div>
              <div
                style={{
                  'font-weight': '700',
                  color: 'var(--ok)',
                  'font-family': 'var(--font-mono)',
                  'font-variant-numeric': 'tabular-nums',
                  'margin-top': '2px',
                }}
              >
                {c()!.benchmark}
              </div>
            </div>
            <div>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-faint)',
                }}
              >
                Regression / Security
              </div>
              <div
                class="meta-inline"
                style={{
                  'margin-top': '2px',
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '600',
                  color: 'var(--ok)',
                }}
              >
                <span>reg {c()!.regression}</span>
                <span aria-hidden="true" style={{ color: 'var(--fg-faint)' }}>
                  ·
                </span>
                <span>{c()!.security}</span>
              </div>
            </div>
          </div>

          {/* Actions per spec: View Evidence / View Diff / Run Shadow / Approve Canary / Reject */}
          <div
            role="group"
            aria-label="Improvement actions"
            style={{
              display: 'flex',
              gap: '8px',
              'flex-wrap': 'wrap',
              'align-items': 'center',
              'border-top': '1px solid var(--border)',
              'margin-top': '2px',
              'padding-top': '10px',
            }}
          >
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setEvidenceOpen(!evidenceOpen())}
              aria-expanded={evidenceOpen() ? 'true' : 'false'}
              aria-controls="evidence-panel"
              style={{
                padding: '7px 12px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                'min-height': '36px',
              }}
            >
              {evidenceOpen() ? 'Hide Evidence' : 'View Evidence'}
            </button>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setDiffOpen(!diffOpen())}
              aria-expanded={diffOpen() ? 'true' : 'false'}
              aria-controls="diff-panel"
              style={{
                padding: '7px 12px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                'min-height': '36px',
              }}
            >
              {diffOpen() ? 'Hide Diff' : 'View Diff'}
            </button>
            <button
              type="button"
              class="btn btn-outline"
              onClick={() => void runShadow()}
              disabled={actionBusy() === 'shadow'}
              aria-busy={actionBusy() === 'shadow' ? 'true' : 'false'}
              style={{ padding: '7px 12px', 'font-size': 'var(--fs-xs)', 'min-height': '36px' }}
              title="POST /shadow/start {candidateEngineId:'planning'} — isolated shadow DB, Bus isolated"
            >
              {actionBusy() === 'shadow' ? 'Starting…' : 'Run Shadow'}
            </button>
            <Show
              when={!c()!.settled}
              fallback={
                <Show when={c()!.status.toLowerCase().includes('promot')}>
                  <button
                    type="button"
                    class="btn btn-outline"
                    onClick={() => void rollbackCandidate()}
                    disabled={actionBusy() === 'rollback'}
                    aria-busy={actionBusy() === 'rollback' ? 'true' : 'false'}
                    style={{
                      padding: '7px 12px',
                      'font-size': 'var(--fs-xs)',
                      'min-height': '36px',
                    }}
                  >
                    {actionBusy() === 'rollback' ? 'Rolling back…' : 'Rollback'}
                  </button>
                </Show>
              }
            >
              <button
                type="button"
                class="btn btn-solid"
                onClick={() => void approveCanary()}
                disabled={actionBusy() === 'canary'}
                aria-busy={actionBusy() === 'canary' ? 'true' : 'false'}
                style={{
                  padding: '7px 14px',
                  'font-size': 'var(--fs-xs)',
                  'min-height': '36px',
                }}
                title="Approve candidate and start a 5% canary rollout"
              >
                {actionBusy() === 'canary' ? 'Starting…' : 'Start Canary (5%)'}
              </button>
              <button
                type="button"
                class="btn btn-danger-ghost"
                onClick={() => void rejectCandidate()}
                disabled={actionBusy() === 'reject'}
                aria-busy={actionBusy() === 'reject' ? 'true' : 'false'}
                style={{
                  padding: '7px 12px',
                  'font-size': 'var(--fs-xs)',
                  'min-height': '36px',
                  border: '1px solid var(--danger-border)',
                }}
              >
                {actionBusy() === 'reject' ? 'Rejecting…' : 'Reject'}
              </button>
            </Show>
            <span
              style={{
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
                'font-family': 'var(--font-mono)',
                'margin-left': '4px',
              }}
            >
              nvidia primary · colibri opportunistic · 5% canary
            </span>
          </div>

          <Show when={evidenceOpen()}>
            <div
              id="evidence-panel"
              role="region"
              aria-label="Evidence"
              style={{
                padding: '12px',
                background: 'var(--bg-app)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
              }}
            >
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-muted)',
                }}
              >
                Evidence Chain
              </div>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '700',
                      color: 'var(--fg-muted)',
                      'margin-bottom': '4px',
                    }}
                  >
                    Hypothesis
                  </div>
                  <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                    {displayCandidate()?.title ?? '—'}
                  </div>
                </div>
                <div>
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      'font-weight': '700',
                      color: 'var(--fg-muted)',
                      'margin-bottom': '4px',
                    }}
                  >
                    Evidence
                  </div>
                  <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                    {displayCandidate()?.evidence ?? 'No evidence recorded.'}
                  </div>
                  <div
                    style={{
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-faint)',
                      'margin-top': '4px',
                    }}
                  >
                    Sources: Repository evidence · Test failures · Technical documentation ·
                    Research papers · Benchmarks
                  </div>
                </div>
                {(() => {
                  const cand = displayCandidate()
                  if (!cand) return null
                  const statusLower = String(cand.status ?? '').toLowerCase()
                  const parsedReason = (() => {
                    try {
                      const obj = JSON.parse(String(cand.evidence ?? '')) as {
                        evaluation?: { decision?: string; reason?: string }
                      }
                      return typeof obj?.evaluation?.reason === 'string'
                        ? obj.evaluation.reason
                        : ''
                    } catch {
                      return ''
                    }
                  })()
                  const benchmarkText =
                    cand.benchmark && cand.benchmark !== '—'
                      ? cand.benchmark
                      : parsedReason.match(/success\s+[^\)]+/i)?.[0] || 'No benchmark recorded'
                  const experimentText = parsedReason
                    ? /no shadow/i.test(parsedReason)
                      ? 'No shadow run (direct canary promotion)'
                      : parsedReason.match(/shadow\s+[a-z]+/i)?.[0] ||
                        'Recorded via canary evaluation'
                    : 'No shadow run recorded'
                  const approvalText = statusLower.includes('promoted')
                    ? 'Approved / promoted'
                    : statusLower.includes('rollback') || statusLower.includes('rolledback')
                      ? 'Rolled back'
                      : statusLower.includes('pending')
                        ? 'Pending human approval'
                        : cand.status || 'Unknown'
                  const deploymentText = statusLower.includes('promoted')
                    ? 'Promoted to active traffic'
                    : statusLower.includes('rollback') || statusLower.includes('rolledback')
                      ? 'Rolled back — not deployed'
                      : statusLower.includes('canary')
                        ? 'In canary evaluation'
                        : 'Not deployed — awaiting canary'
                  const rollbackText =
                    statusLower.includes('rollback') || statusLower.includes('rolledback')
                      ? 'Already rolled back'
                      : 'Available — one-click rollback'
                  return (
                    <>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Benchmark
                        </div>
                        <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg)' }}>
                          {benchmarkText}
                        </div>
                      </div>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Security Review
                        </div>
                        <div
                          style={{
                            'font-size': 'var(--fs-sm)',
                            color: cand.security === 'Passed' ? 'var(--ok)' : 'var(--fg-subtle)',
                          }}
                        >
                          {cand.security || 'Not recorded'}
                        </div>
                      </div>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Experiment
                        </div>
                        <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg)' }}>
                          {experimentText}
                        </div>
                      </div>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Regression Checks
                        </div>
                        <div
                          style={{
                            'font-size': 'var(--fs-sm)',
                            color: cand.regression === 0 ? 'var(--ok)' : 'var(--warn)',
                          }}
                        >
                          {cand.regression} regression{cand.regression === 1 ? '' : 's'}
                        </div>
                      </div>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Approval
                        </div>
                        <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}>
                          {approvalText}
                        </div>
                      </div>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Deployment
                        </div>
                        <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}>
                          {deploymentText}
                        </div>
                      </div>
                      <div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'margin-bottom': '4px',
                          }}
                        >
                          Rollback
                        </div>
                        <div style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}>
                          {rollbackText}
                        </div>
                      </div>
                    </>
                  )
                })()}
              </div>
            </div>
          </Show>

          <Show when={diffOpen()}>
            <div
              id="diff-panel"
              role="region"
              aria-label="Diff"
              style={{
                padding: '12px',
                background: 'var(--bg-app)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-md)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
              }}
            >
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '700',
                  'letter-spacing': '0.04em',
                  'text-transform': 'uppercase',
                  color: 'var(--fg-muted)',
                }}
              >
                Virtual Diff
              </div>
              <pre
                style={{
                  margin: '0',
                  padding: '10px 12px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-sm)',
                  'font-family': 'var(--font-mono)',
                  'font-size': 'var(--fs-xs)',
                  'line-height': '1.6',
                  color: 'var(--fg-muted)',
                  overflow: 'auto',
                  'white-space': 'pre',
                }}
              >
                {c()?.diff || 'No unified diff attached to this candidate or proposal.'}
              </pre>
              <div
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'line-height': '1.5',
                }}
              >
                Snapshot before mutation — rewind via{' '}
                <code style={{ 'font-family': 'var(--font-mono)' }}>
                  POST /evolution/rollback/:id
                </code>{' '}
                or timeline.
              </div>
            </div>
          </Show>

          {/* Evolution History mini per spec §9 */}
          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: '6px',
              'padding-top': '8px',
              'border-top': '1px dashed var(--border)',
            }}
          >
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                'letter-spacing': '0.04em',
                'text-transform': 'uppercase',
                color: 'var(--fg-muted)',
              }}
            >
              Evolution History
            </div>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
                'font-size': 'var(--fs-xs)',
                'font-family': 'var(--font-mono)',
                color: 'var(--fg-subtle)',
              }}
            >
              <Show
                when={ledger().length > 0}
                fallback={
                  <div
                    style={{
                      padding: '10px 12px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-subtle)',
                      'text-align': 'center',
                      background: 'var(--bg-app)',
                      'border-radius': 'var(--r-sm)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    No evolution records in ledger yet.
                  </div>
                }
              >
                <For
                  each={ledger()
                    .slice(0, 4)
                    .map((e) => ({
                      label: `${e.id}  ${String((e as { title?: string }).title ?? e.id).slice(0, 32)}`,
                      verdict: String(e.verdict),
                    }))}
                >
                  {(row) => (
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        gap: '8px',
                        padding: '6px 8px',
                        'border-radius': 'var(--r-sm)',
                        background: 'var(--bg-app)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <span style={{ color: 'var(--fg)', 'font-weight': '600' }}>{row.label}</span>
                      <span
                        style={{
                          color: row.verdict.toLowerCase().includes('promot')
                            ? 'var(--ok)'
                            : row.verdict.toLowerCase().includes('rollback')
                              ? 'var(--danger)'
                              : row.verdict.toLowerCase().includes('reject')
                                ? 'var(--fg-faint)'
                                : 'var(--warn)',
                          'font-weight': '600',
                        }}
                      >
                        {row.verdict}
                      </span>
                    </div>
                  )}
                </For>
              </Show>
            </div>
            <div
              style={{
                'font-size': 'var(--fs-2xs)',
                color: 'var(--fg-faint)',
                'line-height': '1.5',
              }}
            >
              Failed improvements remain visible — failure memory is knowledge.
            </div>
          </div>
        </section>
      </Show>
    </>
  )
}
