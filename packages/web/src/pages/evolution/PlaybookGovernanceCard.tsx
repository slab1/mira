export function PlaybookGovernanceCard(props: {
  navigateToPlaybooks: (tab: 'approvals' | 'proposals') => void
  playbookPendingCount: () => number
  playbookProposalCount: () => number
}) {
  const { navigateToPlaybooks, playbookPendingCount, playbookProposalCount } = props
  return (
    <>
      <section
        class="card"
        aria-labelledby="evolution-playbook-governance-title"
        style={{
          padding: '16px',
          display: 'flex',
          'flex-direction': 'column',
          gap: '12px',
          background: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '10px',
            'flex-wrap': 'wrap',
          }}
        >
          <div>
            <div
              id="evolution-playbook-governance-title"
              style={{
                'font-size': 'var(--fs-sm)',
                'font-weight': '700',
                'letter-spacing': '-0.01em',
                color: 'var(--fg)',
              }}
            >
              Playbook Governance & Evolution
            </div>
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                color: 'var(--fg-subtle)',
                'margin-top': '2px',
              }}
            >
              Version-controlled YAML procedures, 2-person approval gates, and HMAC-SHA256 audit
              receipts.
            </div>
          </div>
          <div
            style={{
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg-muted)',
              'font-family': 'var(--font-mono)',
              'font-variant-numeric': 'tabular-nums',
            }}
          >
            <span>{playbookPendingCount()} pending review</span>
            <span style={{ margin: '0 6px', color: 'var(--fg-faint)' }}>·</span>
            <span>{playbookProposalCount()} proposals</span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
          <button
            type="button"
            class="btn btn-primary"
            onClick={() => navigateToPlaybooks('approvals')}
            style={{
              padding: '8px 14px',
              'font-size': 'var(--fs-xs)',
              'font-weight': '600',
            }}
          >
            Review Playbook Revisions →
          </button>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => navigateToPlaybooks('proposals')}
            style={{
              padding: '8px 14px',
              'font-size': 'var(--fs-xs)',
              'font-weight': '600',
              border: '1px solid var(--border)',
            }}
          >
            Evolution Proposals →
          </button>
        </div>
      </section>
    </>
  )
}
