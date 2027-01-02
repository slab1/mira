import { For, Show } from 'solid-js'
import type { SettingsStore } from '../../stores/settings'

export function AgentsTab(props: {
  s: () => SettingsStore['state']
  agentPreview: () => string | null
  agentPreviewResult: () => Record<string, string>
  handlePreviewAgent: (name: string) => unknown
}) {
  const { s, agentPreview, agentPreviewResult, handlePreviewAgent } = props
  return (
    <>
      <div id="settings-panel-agents" role="tabpanel" aria-labelledby="settings-tab-agents">
        <div class="settings-section-title">Agents</div>
        <div class="settings-hint" style={{ 'margin-bottom': '12px' }}>
          Lane personas from <code style={{ 'font-family': 'var(--font-mono)' }}>GET /agents</code>{' '}
          — built-in + custom{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>mira.json → agents</code>.
        </div>

        <Show when={s().agents.length === 0 && !s().loading}>
          <div
            style={{
              padding: '14px',
              border: '1px dashed var(--border-strong)',
              'border-radius': 'var(--r-md)',
              'text-align': 'center',
              color: 'var(--fg-faint)',
              'font-size': 'var(--fs-sm)',
            }}
          >
            No agents reported. Is the server running?
          </div>
        </Show>

        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <For each={s().agents}>
            {(a) => (
              <div class="settings-card" style={{ padding: '12px 14px' }}>
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    gap: '8px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span
                    style={{
                      'font-size': 'var(--fs-sm)',
                      'font-weight': '700',
                      color: 'var(--fg)',
                      'font-family': 'var(--font-mono)',
                    }}
                  >
                    {a.name}
                  </span>
                  <span
                    class={`pill ${a.custom ? 'pill-accent' : ''}`}
                    style={{ 'font-size': 'var(--fs-2xs)' }}
                  >
                    {a.custom ? 'custom' : 'built-in'}
                  </span>
                  <span
                    class={`pill ${a.permissions === 'readonly' ? 'pill-ok' : a.permissions === 'elevated' ? 'pill-danger' : 'pill-warn'}`}
                    style={{ 'font-size': 'var(--fs-2xs)' }}
                  >
                    {a.permissions}
                  </span>
                  <button
                    type="button"
                    class="btn btn-outline"
                    disabled={agentPreview() === a.name}
                    aria-busy={agentPreview() === a.name ? 'true' : 'false'}
                    aria-label={`Test agent ${a.name}`}
                    onClick={() => void handlePreviewAgent(a.name)}
                    style={{
                      padding: '3px 8px',
                      'font-size': 'var(--fs-2xs)',
                      'margin-left': 'auto',
                      'min-height': '28px',
                    }}
                  >
                    {agentPreview() === a.name ? 'Testing…' : 'Test'}
                  </button>
                </div>
                <div
                  style={{
                    'font-size': 'var(--fs-sm)',
                    color: 'var(--fg-subtle)',
                    'margin-top': '6px',
                    'line-height': '1.5',
                  }}
                >
                  {a.description || 'No description'}
                </div>
                <div
                  style={{
                    display: 'flex',
                    'flex-wrap': 'wrap',
                    gap: '4px',
                    'margin-top': '8px',
                  }}
                >
                  <For each={a.tools}>
                    {(tool) => (
                      <span
                        style={{
                          'font-family': 'var(--font-mono)',
                          'font-size': 'var(--fs-2xs)',
                          padding: '2px 7px',
                          'border-radius': 'var(--r-full)',
                          border: '1px solid var(--border)',
                          background: 'var(--bg-app)',
                          color: 'var(--fg-muted)',
                        }}
                      >
                        {tool}
                      </span>
                    )}
                  </For>
                </div>
                <Show when={agentPreviewResult()[a.name]}>
                  <div
                    style={{
                      'margin-top': '8px',
                      padding: '6px 8px',
                      'border-radius': 'var(--r-md)',
                      background: 'var(--bg-app)',
                      border: '1px solid var(--border)',
                      'font-size': 'var(--fs-xs)',
                      'font-family': 'var(--font-mono)',
                      color: agentPreviewResult()[a.name].startsWith('✓')
                        ? 'var(--ok)'
                        : 'var(--danger)',
                      'word-break': 'break-word',
                    }}
                  >
                    {agentPreviewResult()[a.name]}
                  </div>
                </Show>
                <div
                  style={{
                    'margin-top': '6px',
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                  }}
                >
                  Lane contract: filterToolsForAgent("{a.name}") — Test shows allowed/blocked via
                  GET /agents/{a.name}/preview (like Test in Providers/MCP).
                </div>
              </div>
            )}
          </For>
        </div>
      </div>
    </>
  )
}
