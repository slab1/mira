import type { PatchProposal } from '../../api/client'

/** Modal that records the reason for rolling back a promoted proposal (written to the audit ledger). */
export function RollbackModal(props: {
  target: PatchProposal
  reason: string
  onReason: (reason: string) => void
  onClose: () => void
  onConfirm: (e: Event) => void | Promise<void>
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="rollback-modal-title"
      onClick={() => props.onClose()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') props.onClose()
      }}
      style={{
        position: 'fixed',
        inset: '0',
        background: 'rgba(7, 9, 14, 0.82)',
        'backdrop-filter': 'blur(4px)',
        display: 'grid',
        'place-items': 'center',
        padding: '16px',
        'z-index': 'var(--z-modal)',
      }}
    >
      <form
        onSubmit={(e) => void props.onConfirm(e)}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(440px, calc(100vw - 32px))',
          background: 'var(--bg-surface)',
          border: '1px solid var(--danger-border)',
          'border-radius': 'var(--r-lg)',
          padding: '20px',
          display: 'flex',
          'flex-direction': 'column',
          gap: '12px',
          'box-shadow': 'var(--shadow-pop)',
        }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
          }}
        >
          <div
            id="rollback-modal-title"
            style={{ 'font-size': 'var(--fs-md)', 'font-weight': '700', color: 'var(--fg)' }}
          >
            Rollback Proposal{' '}
            <span style={{ color: 'var(--accent)', 'font-family': 'var(--font-mono)' }}>
              {props.target.id}
            </span>
          </div>
          <button
            type="button"
            class="btn btn-ghost"
            aria-label="Close rollback dialog"
            onClick={() => props.onClose()}
            style={{ width: '32px', height: '32px', padding: '0' }}
          >
            ✕
          </button>
        </div>
        <div
          style={{
            'font-size': 'var(--fs-xs)',
            color: 'var(--fg-subtle)',
            'line-height': '1.5',
          }}
        >
          Provide a recorded reason for rolling back this promoted proposal. This is written to the
          evolution audit ledger.
        </div>
        <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
          {['Benchmark regression', 'Elevated error rate', 'Operator precaution'].map((preset) => (
            <button
              type="button"
              class="chip"
              onClick={() => props.onReason(preset)}
              style={{ 'font-size': 'var(--fs-2xs)' }}
            >
              {preset}
            </button>
          ))}
        </div>
        <input
          type="text"
          autofocus
          required
          value={props.reason}
          onInput={(e) => props.onReason(e.currentTarget.value)}
          placeholder="Reason for rollback…"
          aria-label="Rollback reason"
          class="input"
          style={{
            width: '100%',
            padding: '8px 10px',
            'border-radius': 'var(--r-md)',
            border: '1px solid var(--border-strong)',
            background: 'var(--bg-app)',
            color: 'var(--fg)',
            'font-size': 'var(--fs-sm)',
          }}
        />
        <div
          style={{
            display: 'flex',
            'justify-content': 'flex-end',
            gap: '8px',
            'margin-top': '4px',
          }}
        >
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => props.onClose()}
            style={{ padding: '7px 14px', 'font-size': 'var(--fs-xs)' }}
          >
            Cancel
          </button>
          <button
            type="submit"
            class="btn btn-danger-ghost"
            disabled={!props.reason.trim()}
            style={{ padding: '7px 14px', 'font-size': 'var(--fs-xs)', 'font-weight': '700' }}
          >
            Confirm Rollback
          </button>
        </div>
      </form>
    </div>
  )
}
