import { For, Show } from 'solid-js'
import { McpMarketplace } from '../McpMarketplace'
import type { SettingsStore } from '../../stores/settings'
import type { McpSettings } from './useMcpSettings'

export function ConnectorsTab(props: {
  mcpSettings: McpSettings
  s: () => SettingsStore['state']
  store: SettingsStore
}) {
  const { s, store } = props
  const {
    mcpName,
    mcpType,
    mcpCommand,
    mcpUrl,
    mcpEnv,
    mcpHeaders,
    mcpTesting,
    mcpResult,
    setMcpName,
    setMcpType,
    setMcpCommand,
    setMcpUrl,
    setMcpEnv,
    setMcpHeaders,
    setConfirmRemoveMcp,
    handleAddMcp,
    handleToggleMcp,
    handleTestMcp,
  } = props.mcpSettings
  return (
    <>
      <div id="settings-panel-connectors" role="tabpanel" aria-labelledby="settings-tab-connectors">
        <div class="settings-section-title">Connectors — MCP</div>
        <div class="settings-hint" style={{ 'margin-bottom': '12px' }}>
          Model Context Protocol servers. Toggle, test, or add via{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>PATCH /config</code> /{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>POST /mcp</code>.
        </div>

        <Show when={s().mcp.length === 0 && !s().loading}>
          <div
            style={{
              padding: '14px',
              border: '1px dashed var(--border-strong)',
              'border-radius': 'var(--r-md)',
              'text-align': 'center',
              color: 'var(--fg-faint)',
              'font-size': 'var(--fs-sm)',
              'margin-bottom': '12px',
            }}
          >
            No MCP servers connected. Add one below — local (stdio) or remote (StreamableHTTP/SSE).
          </div>
        </Show>

        <div
          style={{
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
            'margin-bottom': '16px',
          }}
        >
          <For each={s().mcp}>
            {(srv) => (
              <div class="mcp-row">
                <div
                  style={{
                    display: 'flex',
                    gap: '10px',
                    'align-items': 'center',
                    'min-width': '0',
                    flex: '1',
                  }}
                >
                  <span
                    class="dot"
                    style={{
                      width: '8px',
                      height: '8px',
                      background:
                        srv.status === 'connected'
                          ? 'var(--ok)'
                          : srv.status === 'disabled'
                            ? 'var(--fg-faint)'
                            : 'var(--danger)',
                      'box-shadow': srv.status === 'connected' ? '0 0 8px var(--ok-soft)' : 'none',
                    }}
                  />
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '2px',
                      'min-width': '0',
                    }}
                  >
                    <span
                      style={{
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                        color: 'var(--fg)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      {srv.name}
                    </span>
                    <span style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                      {srv.type} · {srv.toolCount} tools · {srv.status}
                      {srv.error ? ` · ${srv.error}` : ''}
                    </span>
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: '6px',
                    'align-items': 'center',
                    'flex-shrink': '0',
                    'flex-wrap': 'wrap',
                    'justify-content': 'flex-end',
                  }}
                >
                  <label
                    style={{
                      display: 'inline-flex',
                      'align-items': 'center',
                      gap: '6px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-muted)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={srv.status !== 'disabled'}
                      onChange={(e) => void handleToggleMcp(srv.name, e.currentTarget.checked)}
                      aria-label={`Enable ${srv.name}`}
                    />
                    enabled
                  </label>
                  <button
                    type="button"
                    class="btn btn-outline"
                    disabled={mcpTesting() === srv.name}
                    aria-busy={mcpTesting() === srv.name ? 'true' : 'false'}
                    aria-label={`Test MCP server ${srv.name}`}
                    onClick={() => void handleTestMcp(srv.name)}
                    style={{
                      padding: '5px 10px',
                      'font-size': 'var(--fs-xs)',
                      'min-height': '28px',
                    }}
                  >
                    {mcpTesting() === srv.name ? 'Testing…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => setConfirmRemoveMcp(srv.name)}
                    title={`Remove ${srv.name}`}
                    aria-label={`Remove MCP server ${srv.name}`}
                    style={{
                      padding: '5px 8px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--danger)',
                      'min-height': '28px',
                    }}
                  >
                    Remove
                  </button>
                  <Show when={mcpResult()[srv.name]}>
                    <span
                      style={{
                        'font-size': 'var(--fs-xs)',
                        color: mcpResult()[srv.name].startsWith('✓')
                          ? 'var(--ok)'
                          : 'var(--danger)',
                      }}
                    >
                      {mcpResult()[srv.name]}
                    </span>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </div>

        <form
          onSubmit={handleAddMcp}
          class="settings-card"
          style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}
        >
          <div
            style={{
              'font-size': 'var(--fs-sm)',
              'font-weight': '600',
              color: 'var(--fg)',
            }}
          >
            Add MCP server
          </div>
          <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}>
            <div class="settings-field">
              <label for="mcp-name" class="settings-label">
                Name
              </label>
              <input
                id="mcp-name"
                class="input"
                value={mcpName()}
                onInput={(e) => setMcpName(e.currentTarget.value)}
                placeholder="my-tools"
                autocomplete="off"
                spellcheck={false}
              />
            </div>
            <div class="settings-field">
              <label for="mcp-type" class="settings-label">
                Type
              </label>
              <select
                id="mcp-type"
                class="input"
                value={mcpType()}
                onChange={(e) => setMcpType(e.currentTarget.value as 'local' | 'remote')}
              >
                <option value="local">local (stdio)</option>
                <option value="remote">remote (http/sse)</option>
              </select>
            </div>
          </div>
          <Show
            when={mcpType() === 'local'}
            fallback={
              <div class="settings-field">
                <label for="mcp-url" class="settings-label">
                  URL
                </label>
                <input
                  id="mcp-url"
                  class="input"
                  value={mcpUrl()}
                  onInput={(e) => setMcpUrl(e.currentTarget.value)}
                  placeholder="https://mcp.example.com/mcp"
                  autocomplete="off"
                  spellcheck={false}
                />
              </div>
            }
          >
            <div class="settings-field">
              <label for="mcp-command" class="settings-label">
                Command
              </label>
              <input
                id="mcp-command"
                class="input"
                value={mcpCommand()}
                onInput={(e) => setMcpCommand(e.currentTarget.value)}
                placeholder="npx -y my-mcp-server"
                autocomplete="off"
                spellcheck={false}
              />
              <span class="settings-hint">
                Spawned via stdio. Env vars with {'{env:VAR}'} are expanded server-side.
              </span>
            </div>
          </Show>
          <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}>
            <div class="settings-field">
              <label for="mcp-env" class="settings-label">
                Env (mira parity)
              </label>
              <input
                id="mcp-env"
                class="input"
                value={mcpEnv()}
                onInput={(e) => setMcpEnv(e.currentTarget.value)}
                placeholder='{"FOO":"bar"} or FOO=bar,BAZ=qux'
                autocomplete="off"
                spellcheck={false}
              />
              <span class="settings-hint">JSON or KEY=val, comma separated.</span>
            </div>
            <div class="settings-field">
              <label for="mcp-headers" class="settings-label">
                Headers (remote)
              </label>
              <input
                id="mcp-headers"
                class="input"
                value={mcpHeaders()}
                onInput={(e) => setMcpHeaders(e.currentTarget.value)}
                placeholder='{"Authorization":"Bearer ..."}'
                autocomplete="off"
                spellcheck={false}
              />
              <span class="settings-hint">For remote StreamableHTTP/SSE.</span>
            </div>
          </div>
          <div style={{ display: 'flex', 'justify-content': 'flex-end' }}>
            <button
              type="submit"
              class="btn btn-solid"
              disabled={!mcpName().trim() || store.saving()}
              aria-busy={store.saving() ? 'true' : 'false'}
              style={{
                padding: '6px 12px',
                'font-size': 'var(--fs-sm)',
                'min-height': '32px',
              }}
            >
              {store.saving() ? 'Saving…' : 'Add server'}
            </button>
          </div>
        </form>

        <McpMarketplace onAdded={() => void store.loadMcp()} />
      </div>
    </>
  )
}
