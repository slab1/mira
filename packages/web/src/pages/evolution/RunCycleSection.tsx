import { Show } from 'solid-js'
import type { CycleResult } from './types'

export function RunCycleSection(props: {
  actionBusy: () => string | null
  cycleFailure: () => string
  setCycleFailure: (v: string) => void
  cycleTargetFile: () => string
  setCycleTargetFile: (v: string) => void
  cycleResult: () => CycleResult | null
  runCycle: () => unknown
}) {
  const {
    actionBusy,
    cycleFailure,
    setCycleFailure,
    cycleTargetFile,
    setCycleTargetFile,
    cycleResult,
    runCycle,
  } = props
  return (
    <>
      <section
        class="card"
        aria-labelledby="evolution-cycle-title"
        style={{ padding: '16px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
      >
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'baseline',
            gap: '8px',
            'flex-wrap': 'wrap',
          }}
        >
          <div
            id="evolution-cycle-title"
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
              color: 'var(--fg-muted)',
            }}
          >
            Run Evolution Cycle
          </div>
          <span
            style={{
              'font-size': 'var(--fs-2xs)',
              color: 'var(--fg-faint)',
              'font-family': 'var(--font-mono)',
            }}
          >
            Observe → Diagnose → Synthesize → Verify → Governance
          </span>
        </div>
        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' }}>
          <input
            type="text"
            aria-label="Failure or optimization goal"
            placeholder="Describe failure or improvement target..."
            value={cycleFailure()}
            onInput={(e) => setCycleFailure(e.currentTarget.value)}
            style={{
              flex: '2 1 240px',
              padding: '7px 10px',
              'font-size': 'var(--fs-xs)',
              background: 'var(--bg-app)',
              color: 'var(--fg)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              'min-height': '36px',
            }}
          />
          <input
            type="text"
            aria-label="Suspected file path (optional)"
            placeholder="Suspected file (optional, e.g. packages/server/src/...)"
            value={cycleTargetFile()}
            onInput={(e) => setCycleTargetFile(e.currentTarget.value)}
            style={{
              flex: '1 1 200px',
              padding: '7px 10px',
              'font-size': 'var(--fs-xs)',
              'font-family': 'var(--font-mono)',
              background: 'var(--bg-app)',
              color: 'var(--fg)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              'min-height': '36px',
            }}
          />
          <button
            type="button"
            class="btn btn-primary"
            onClick={() => void runCycle()}
            disabled={actionBusy() === 'cycle'}
            aria-busy={actionBusy() === 'cycle' ? 'true' : 'false'}
            style={{
              padding: '7px 14px',
              'font-size': 'var(--fs-xs)',
              'font-weight': '600',
              'min-height': '36px',
            }}
          >
            {actionBusy() === 'cycle' ? 'Running Cycle…' : 'Run Cycle'}
          </button>
        </div>
        <Show when={cycleResult()}>
          {(cr) => (
            <div
              role="status"
              style={{
                padding: '8px 10px',
                background: 'var(--bg-app)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                'font-size': 'var(--fs-xs)',
                'font-family': 'var(--font-mono)',
                color: 'var(--fg-muted)',
                display: 'flex',
                'flex-wrap': 'wrap',
                gap: '8px',
              }}
            >
              <strong style={{ color: 'var(--fg)' }}>{cr().cycleId}</strong>
              <span>state: {cr().state}</span>
              {cr().verdict ? <span>· verdict: {cr().verdict}</span> : null}
              {cr().synthesized ? <span>· synthesized</span> : null}
              {cr().governanceProposalId ? (
                <span>· proposal: {cr().governanceProposalId}</span>
              ) : null}
              {cr().shadowId ? <span>· shadow: {cr().shadowId}</span> : null}
              {cr().error ? <span style={{ color: 'var(--warn)' }}>· {cr().error}</span> : null}
            </div>
          )}
        </Show>
      </section>
    </>
  )
}
