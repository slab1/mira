import type { HealthSummary } from './types'

export function RecentImprovementsCard(props: {
  ledgerCount: () => number
  memoryEvolutionCount: () => number
  summary: () => HealthSummary
}) {
  const { ledgerCount, memoryEvolutionCount, summary } = props
  return (
    <>
      <section
        class="card"
        aria-labelledby="evolution-recent-title"
        style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}
      >
        <div
          id="evolution-recent-title"
          style={{
            'font-size': 'var(--fs-xs)',
            'font-weight': '700',
            'letter-spacing': '0.04em',
            'text-transform': 'uppercase',
            color: 'var(--fg-muted)',
          }}
        >
          Recent Improvements
        </div>
        <div
          style={{
            'font-size': '32px',
            'font-weight': '800',
            'letter-spacing': '-0.03em',
            color: 'var(--accent)',
            'line-height': '1',
            'font-variant-numeric': 'tabular-nums',
          }}
        >
          {summary().recentImprovements}
        </div>
        <div
          style={{
            'font-size': 'var(--fs-xs)',
            color: 'var(--fg-subtle)',
            'line-height': '1.5',
          }}
        >
          Ledger entries · Verify → Shadow → Canary → Promote · Rollback visible
        </div>
        <div class="meta-inline" style={{ 'margin-top': '2px' }}>
          <span>
            Ledger <strong style={{ color: 'var(--fg)' }}>{ledgerCount()}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Memory <strong style={{ color: 'var(--fg)' }}>{memoryEvolutionCount()}</strong>
          </span>
        </div>
      </section>
    </>
  )
}
