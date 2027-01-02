import type { HealthSummary } from './types'

export function ActiveExperimentsCard(props: {
  canaryCount: () => number
  canaryRunning: () => number
  shadowCount: () => number
  summary: () => HealthSummary
}) {
  const { canaryCount, canaryRunning, shadowCount, summary } = props
  return (
    <>
      <section
        class="card"
        aria-labelledby="evolution-active-title"
        style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}
      >
        <div
          id="evolution-active-title"
          style={{
            'font-size': 'var(--fs-xs)',
            'font-weight': '700',
            'letter-spacing': '0.04em',
            'text-transform': 'uppercase',
            color: 'var(--fg-muted)',
          }}
        >
          Active Experiments
        </div>
        <div
          style={{
            'font-size': '32px',
            'font-weight': '800',
            'letter-spacing': '-0.03em',
            color: 'var(--fg)',
            'line-height': '1',
            'font-variant-numeric': 'tabular-nums',
          }}
        >
          {summary().activeExperiments}
        </div>
        <div
          style={{
            'font-size': 'var(--fs-xs)',
            color: 'var(--fg-subtle)',
            'line-height': '1.5',
            'font-variant-numeric': 'tabular-nums',
          }}
        >
          Shadow {shadowCount()} · Canary {canaryCount()}{' '}
          {canaryRunning() ? `(${canaryRunning()} running)` : ''} · Experiments isolated — no prod
          side-effects
        </div>
        <div class="meta-inline" style={{ 'margin-top': '2px' }}>
          <span>Shadow isolated</span>
          <span aria-hidden="true">·</span>
          <span>Canary 5% traffic gate</span>
        </div>
      </section>
    </>
  )
}
