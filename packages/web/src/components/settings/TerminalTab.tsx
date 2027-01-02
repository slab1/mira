import type { SettingsStore } from '../../stores/settings'
import { Show } from 'solid-js'

export function TerminalTab(props: {
  store: SettingsStore
  termEnabled: () => boolean
  setTermEnabled: (v: boolean) => void
  termSandbox: () => boolean
  setTermSandbox: (v: boolean) => void
  termAllowed: () => string
  setTermAllowed: (v: string) => void
  termTimeout: () => string
  setTermTimeout: (v: string) => void
  termTesting: () => boolean
  termResult: () => string
  terminalSaving: () => boolean
  handleSaveTerminal: (e: Event) => unknown
  handleTestTerminal: () => unknown
}) {
  const {
    termEnabled,
    setTermEnabled,
    termSandbox,
    setTermSandbox,
    termAllowed,
    setTermAllowed,
    termTimeout,
    setTermTimeout,
    termTesting,
    termResult,
    terminalSaving,
    handleSaveTerminal,
    handleTestTerminal,
  } = props
  return (
    <>
      <div id="settings-panel-terminal" role="tabpanel" aria-labelledby="settings-tab-terminal">
        <div class="settings-section-title">Terminal — PTY</div>
        <div class="settings-hint" style={{ 'margin-bottom': '12px' }}>
          Interactive shell via{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>WS /terminal</code>. Toggle + sandbox
          allowlist apply live from mira.json;{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>MIRA_TERMINAL_ENABLED=0</code>{' '}
          hard-disables (env wins).
        </div>
        <form
          onSubmit={handleSaveTerminal}
          style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
        >
          <div
            class="settings-card"
            style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}
          >
            <label
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '8px',
                'font-size': 'var(--fs-sm)',
                color: 'var(--fg)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={termEnabled()}
                onChange={(e) => setTermEnabled(e.currentTarget.checked)}
                aria-label="Enable terminal"
              />
              Enabled
            </label>
            <label
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '8px',
                'font-size': 'var(--fs-sm)',
                color: 'var(--fg)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={termSandbox()}
                onChange={(e) => setTermSandbox(e.currentTarget.checked)}
                aria-label="Sandbox terminal"
              />
              Sandbox (allowlist)
            </label>
            <div class="settings-field">
              <label for="settings-term-allowed" class="settings-label">
                Allowed commands
              </label>
              <input
                id="settings-term-allowed"
                class="input"
                value={termAllowed()}
                onInput={(e) => setTermAllowed(e.currentTarget.value)}
                placeholder="bash, ls, cat, git, bun, node, tsc, echo, pwd"
                autocomplete="off"
                spellcheck={false}
              />
              <span class="settings-hint">
                Comma separated. When sandbox on, first token must be in this list.
              </span>
            </div>
            <div class="settings-field">
              <label for="settings-term-timeout" class="settings-label">
                Timeout ms
              </label>
              <input
                id="settings-term-timeout"
                class="input"
                type="number"
                min="1000"
                value={termTimeout()}
                onInput={(e) => setTermTimeout(e.currentTarget.value)}
                placeholder="30000"
                autocomplete="off"
              />
              <span class="settings-hint">Kill after this long.</span>
            </div>
            <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
              <button
                type="button"
                class="btn btn-outline"
                disabled={termTesting()}
                aria-busy={termTesting() ? 'true' : 'false'}
                aria-label="Test terminal connection"
                onClick={() => void handleTestTerminal()}
                style={{
                  padding: '6px 12px',
                  'font-size': 'var(--fs-sm)',
                  'min-height': '32px',
                }}
              >
                {termTesting() ? 'Testing…' : 'Test terminal'}
              </button>
              <Show when={termResult()}>
                <span
                  style={{
                    'font-size': 'var(--fs-xs)',
                    color: termResult().startsWith('✓') ? 'var(--ok)' : 'var(--danger)',
                  }}
                >
                  {termResult()}
                </span>
              </Show>
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', 'justify-content': 'flex-end' }}>
            <button
              type="submit"
              class="btn btn-solid"
              disabled={terminalSaving() || props.store.saving()}
              aria-busy={terminalSaving() || props.store.saving() ? 'true' : 'false'}
              style={{
                padding: '7px 14px',
                'font-size': 'var(--fs-sm)',
                'min-height': '32px',
                gap: '6px',
              }}
            >
              <Show when={terminalSaving() || props.store.saving()} fallback={null}>
                <span class="spinner" aria-hidden="true" />
              </Show>
              {terminalSaving() || props.store.saving() ? 'Saving…' : 'Save terminal'}
            </button>
          </div>
        </form>
      </div>
    </>
  )
}
