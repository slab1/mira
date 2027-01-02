import type { HealthSummary } from './types'

export function PendingApprovalCard(props: { summary: () => HealthSummary }) {
  const { summary } = props
  return (
    <>
      <section
        class="card"
        aria-labelledby="evolution-pending-title"
        style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}
      >
        <div
          id="evolution-pending-title"
          style={{
            'font-size': 'var(--fs-xs)',
            'font-weight': '700',
            'letter-spacing': '0.04em',
            'text-transform': 'uppercase',
            color: 'var(--fg-muted)',
          }}
        >
          Pending Approval
        </div>
        <div
          style={{
            'font-size': '32px',
            'font-weight': '800',
            'letter-spacing': '-0.03em',
            color: 'var(--warn)',
            'line-height': '1',
            'font-variant-numeric': 'tabular-nums',
          }}
        >
          {summary().pendingApproval}
        </div>
        <div
          style={{
            'font-size': 'var(--fs-xs)',
            color: 'var(--fg-subtle)',
            'line-height': '1.5',
          }}
        >
          High-risk changes require human approval — autonomy L0–5, fail-closed guardrails
        </div>
        <div
          style={{
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            'font-family': 'var(--font-mono)',
          }}
        >
          MIRA_STRICT_AUTH gate for promote/canary · ledger verdicts pending_approval
        </div>
      </section>
    </>
  )
}
