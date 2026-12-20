import { For, Show } from 'solid-js'
import type { SettingsStore } from '../stores/settings'

export function HelpOverlay(props: {
  open: boolean
  onClose: () => void
  settings: SettingsStore
  onSelectCommand?: (name: string) => void
}) {
  return (
    <Show when={props.open}>
      <div class="modal-backdrop" onClick={props.onClose} role="button" tabIndex={0} style={{ 'z-index': 1000 }}>
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="help-overlay-title"
          onClick={(e) => e.stopPropagation()}
          style={{
            'max-width': '520px',
            width: '90vw',
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-strong)',
            'border-radius': 'var(--r-xl)',
            padding: '24px',
            'box-shadow': '0 16px 40px rgba(0,0,0,0.25)',
          }}
        >
          <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', 'margin-bottom': '16px' }}>
            <h2 id="help-overlay-title" style={{ 'font-size': '18px', 'font-weight': '700', color: 'var(--fg)', margin: 0 }}>
              Help & Keyboard Shortcuts
            </h2>
            <button
              type="button"
              class="modal-close"
              onClick={props.onClose}
              aria-label="Close help"
              style={{ background: 'transparent', border: 'none', cursor: 'pointer', 'font-size': '18px', color: 'var(--fg-muted)' }}
            >
              ✕
            </button>
          </div>

          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '20px', 'max-height': '65vh', overflow: 'auto' }}>
            {/* Keyboard Shortcuts Section */}
            <div>
              <h3 style={{ 'font-size': '13px', 'font-weight': '600', color: 'var(--accent)', 'text-transform': 'uppercase', 'letter-spacing': '0.05em', 'margin-bottom': '8px' }}>
                Keybindings
              </h3>
              <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '8px', 'font-size': 'var(--fs-xs)' }}>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>Global Search</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>/</kbd>
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>Command Palette</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>⌘K / :</kbd>
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>New Session</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>⌥N / ⌘⇧N</kbd>
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>Settings</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>⌘,</kbd>
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>Help / Shortcuts</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>?</kbd>
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>Attach File in Chat</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>@</kbd>
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', padding: '6px 10px', background: 'var(--bg-surface)', 'border-radius': 'var(--r-md)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-muted)' }}>Coding Workbench</span>
                  <kbd style={{ background: 'var(--bg-app)', border: '1px solid var(--border)', padding: '1px 6px', 'border-radius': '4px', 'font-family': 'var(--font-mono)' }}>⌘J</kbd>
                </div>
              </div>
            </div>

            {/* Quick Actions Section */}
            <div>
              <h3 style={{ 'font-size': '13px', 'font-weight': '600', color: 'var(--accent)', 'text-transform': 'uppercase', 'letter-spacing': '0.05em', 'margin-bottom': '8px' }}>
                Quick Actions (Commands)
              </h3>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                <For each={props.settings.allCommands()} fallback={<div style={{ color: 'var(--fg-faint)', 'font-size': 'var(--fs-xs)' }}>No quick actions available.</div>}>
                  {(cmd) => (
                    <button
                      type="button"
                      onClick={() => {
                        props.onSelectCommand?.(cmd.name)
                        props.onClose()
                      }}
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        padding: '8px 12px',
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        'border-radius': 'var(--r-md)',
                        cursor: 'pointer',
                        'text-align': 'left',
                        color: 'var(--fg)',
                      }}
                    >
                      <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                        <span style={{ 'font-family': 'var(--font-mono)', 'font-weight': '600', color: 'var(--accent)', 'font-size': 'var(--fs-xs)' }}>
                          {cmd.name}
                        </span>
                        <Show when={cmd.description}>
                          <span style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)' }}>
                            {cmd.description}
                          </span>
                        </Show>
                      </div>
                      <span style={{ 'font-size': '11px', color: 'var(--fg-faint)' }}>Run →</span>
                    </button>
                  )}
                </For>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Show>
  )
}
