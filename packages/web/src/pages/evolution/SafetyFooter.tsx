export function SafetyFooter() {
  return (
    <div
      class="card"
      style={{
        padding: '10px 12px',
        display: 'flex',
        'align-items': 'center',
        gap: '8px',
        'flex-wrap': 'wrap',
        background: 'var(--bg-app)',
        border: '1px dashed var(--border-strong)',
        'font-size': 'var(--fs-xs)',
        color: 'var(--fg-subtle)',
        'line-height': '1.5',
      }}
    >
      <span style={{ 'font-weight': '700', color: 'var(--fg-muted)' }}>Safety:</span> Proposals:
      Risk → Benchmark → Security → Canary → PR · Engine Canaries: Shadow (verdict better required)
      → Canary (5%) → Promote. Rollback always available.
      <span
        style={{
          'margin-left': 'auto',
          'font-family': 'var(--font-mono)',
          'font-size': 'var(--fs-2xs)',
          color: 'var(--fg-faint)',
        }}
      >
        autonomy L0–L5 by risk (low ≤ L5 · med ≤ L3 · high ≤ L1)
      </span>
    </div>
  )
}
