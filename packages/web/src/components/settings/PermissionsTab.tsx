import { For, Show } from 'solid-js'
import type { SettingsStore } from '../../stores/settings'
import type { PermissionsSettings } from './usePermissionsSettings'

export function PermissionsTab(props: {
  permissionsSettings: PermissionsSettings
  s: () => SettingsStore['state']
  store: SettingsStore
}) {
  const { s, store } = props
  const {
    permTool,
    permPattern,
    permAction,
    permTestTool,
    permTestArgs,
    permTestAgent,
    permTesting,
    permTestResult,
    setPermTool,
    setPermPattern,
    setPermAction,
    setPermTestTool,
    setPermTestArgs,
    setPermTestAgent,
    handleAddPermission,
    handleRemovePermission,
    handleTestPermission,
  } = props.permissionsSettings
  return (
    <>
      <div
        id="settings-panel-permissions"
        role="tabpanel"
        aria-labelledby="settings-tab-permissions"
      >
        <div class="settings-section-title">Permissions</div>
        <div class="settings-hint" style={{ 'margin-bottom': '12px' }}>
          7-layer config: explicit deny → allow → pattern → BashArity → default ask. Read from{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>GET /permission</code> (falls back to{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>config.permission</code>).
        </div>

        <Show
          when={s().permission !== null && Object.keys(s().permission ?? {}).length > 0}
          fallback={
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
              No permission rules found. Configure in{' '}
              <code style={{ 'font-family': 'var(--font-mono)' }}>mira.json → permission</code> —
              e.g.{' '}
              <code style={{ 'font-family': 'var(--font-mono)' }}>
                &#123;"bash":"allow","read":"allow"&#125;
              </code>
              .
            </div>
          }
        >
          <div class="settings-card" style={{ padding: '0', overflow: 'hidden' }}>
            <table class="perm-table">
              <thead>
                <tr>
                  <th>Tool / pattern</th>
                  <th>Policy</th>
                  <th style={{ width: '40px' }}></th>
                </tr>
              </thead>
              <tbody>
                <For
                  each={Object.entries(
                    (s().permission ?? {}) as Record<string, string | Record<string, string>>,
                  )}
                >
                  {([tool, rule]) => {
                    const isRecord = typeof rule === 'object' && rule !== null
                    return (
                      <>
                        <Show
                          when={!isRecord}
                          fallback={
                            <For each={Object.entries(rule as Record<string, string>)}>
                              {([pattern, action]) => (
                                <tr>
                                  <td>
                                    <span
                                      style={{
                                        'font-family': 'var(--font-mono)',
                                        'font-size': 'var(--fs-xs)',
                                        color: 'var(--fg)',
                                      }}
                                    >
                                      {tool}
                                    </span>
                                    <span
                                      style={{
                                        color: 'var(--fg-faint)',
                                        'margin-left': '6px',
                                      }}
                                    >
                                      {pattern}
                                    </span>
                                  </td>
                                  <td>
                                    <span
                                      class={`perm-badge ${action === 'allow' ? 'perm-allow' : action === 'deny' ? 'perm-deny' : 'perm-ask'}`}
                                    >
                                      {action}
                                    </span>
                                  </td>
                                  <td style={{ 'text-align': 'right' }}>
                                    <button
                                      type="button"
                                      class="btn btn-ghost"
                                      onClick={() => void handleRemovePermission(tool, pattern)}
                                      title={`Remove ${tool}:${pattern}`}
                                      style={{
                                        padding: '2px 6px',
                                        'font-size': 'var(--fs-2xs)',
                                        color: 'var(--danger)',
                                      }}
                                    >
                                      ✕
                                    </button>
                                  </td>
                                </tr>
                              )}
                            </For>
                          }
                        >
                          <tr>
                            <td
                              style={{
                                'font-family': 'var(--font-mono)',
                                'font-size': 'var(--fs-xs)',
                                color: 'var(--fg)',
                              }}
                            >
                              {tool}
                            </td>
                            <td>
                              <span
                                class={`perm-badge ${rule === 'allow' ? 'perm-allow' : rule === 'deny' ? 'perm-deny' : 'perm-ask'}`}
                              >
                                {String(rule)}
                              </span>
                            </td>
                            <td style={{ 'text-align': 'right' }}>
                              <button
                                type="button"
                                class="btn btn-ghost"
                                onClick={() => void handleRemovePermission(tool)}
                                title={`Remove ${tool}`}
                                style={{
                                  padding: '2px 6px',
                                  'font-size': 'var(--fs-2xs)',
                                  color: 'var(--danger)',
                                }}
                              >
                                ✕
                              </button>
                            </td>
                          </tr>
                        </Show>
                      </>
                    )
                  }}
                </For>
              </tbody>
            </table>
          </div>
        </Show>

        <form
          onSubmit={handleAddPermission}
          class="settings-card"
          style={{
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
            'margin-top': '12px',
            padding: '10px 12px',
          }}
        >
          <div
            style={{
              'font-size': 'var(--fs-sm)',
              'font-weight': '600',
              color: 'var(--fg)',
            }}
          >
            Add / update rule
          </div>
          <div
            style={{
              display: 'grid',
              'grid-template-columns': '1fr 1fr 110px auto',
              gap: '8px',
              'align-items': 'end',
            }}
          >
            <div class="settings-field">
              <label class="settings-label" for="perm-tool">
                Tool
              </label>
              <input
                id="perm-tool"
                class="input"
                value={permTool()}
                onInput={(e) => setPermTool(e.currentTarget.value)}
                placeholder="bash or read"
                spellcheck={false}
                autocomplete="off"
              />
            </div>
            <div class="settings-field">
              <label class="settings-label" for="perm-pattern">
                Pattern (optional)
              </label>
              <input
                id="perm-pattern"
                class="input"
                value={permPattern()}
                onInput={(e) => setPermPattern(e.currentTarget.value)}
                placeholder="rm -rf * or *.ts"
                spellcheck={false}
                autocomplete="off"
              />
            </div>
            <div class="settings-field">
              <label class="settings-label" for="perm-action">
                Action
              </label>
              <select
                id="perm-action"
                class="input"
                value={permAction()}
                onChange={(e) => setPermAction(e.currentTarget.value as 'allow' | 'deny' | 'ask')}
              >
                <option value="allow">allow</option>
                <option value="deny">deny</option>
                <option value="ask">ask</option>
              </select>
            </div>
            <button
              type="submit"
              class="btn btn-solid"
              disabled={!permTool().trim() || store.saving()}
              aria-busy={store.saving() ? 'true' : 'false'}
              style={{
                padding: '7px 12px',
                'font-size': 'var(--fs-sm)',
                height: '36px',
                'min-height': '36px',
              }}
            >
              {store.saving() ? 'Saving…' : 'Add'}
            </button>
          </div>
          <span class="settings-hint">
            Pattern empty = tool-wide rule. With pattern = tool:pattern → action (7-layer).
          </span>
        </form>

        <div
          class="settings-card"
          style={{
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
            'margin-top': '12px',
            padding: '10px 12px',
            background: 'var(--bg-app)',
            border: '1px dashed var(--border)',
          }}
        >
          <div
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              color: 'var(--fg-muted)',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
            }}
          >
            Dry-run permission.check — 5 layers
          </div>
          <div
            style={{
              display: 'grid',
              'grid-template-columns': '110px 1fr 110px auto',
              gap: '8px',
              'align-items': 'end',
            }}
          >
            <div class="settings-field">
              <label class="settings-label" for="perm-test-tool">
                Tool
              </label>
              <select
                id="perm-test-tool"
                class="input"
                value={permTestTool()}
                onChange={(e) => setPermTestTool(e.currentTarget.value)}
              >
                <option value="bash">bash</option>
                <option value="read">read</option>
                <option value="write">write</option>
                <option value="edit">edit</option>
                <option value="glob">glob</option>
                <option value="grep">grep</option>
                <option value="webfetch">webfetch</option>
                <option value="task">task</option>
              </select>
            </div>
            <div class="settings-field">
              <label class="settings-label" for="perm-test-args">
                Args (JSON)
              </label>
              <input
                id="perm-test-args"
                class="input"
                value={permTestArgs()}
                onInput={(e) => setPermTestArgs(e.currentTarget.value)}
                placeholder='{"command":"ls"} or {"path":"/tmp/x"}'
                spellcheck={false}
                autocomplete="off"
              />
            </div>
            <div class="settings-field">
              <label class="settings-label" for="perm-test-agent">
                Agent (lane)
              </label>
              <select
                id="perm-test-agent"
                class="input"
                value={permTestAgent()}
                onChange={(e) => setPermTestAgent(e.currentTarget.value)}
              >
                <option value="">(none)</option>
                <option value="researcher">researcher</option>
                <option value="coder">coder</option>
                <option value="explorer">explorer</option>
                <option value="reviewer">reviewer</option>
                <option value="general">general</option>
              </select>
            </div>
            <button
              type="button"
              class="btn btn-outline"
              disabled={permTesting()}
              aria-busy={permTesting() ? 'true' : 'false'}
              aria-label="Test permission dry-run"
              onClick={() => void handleTestPermission()}
              style={{
                padding: '7px 12px',
                'font-size': 'var(--fs-sm)',
                height: '36px',
                'min-height': '36px',
              }}
            >
              {permTesting() ? 'Testing…' : 'Test'}
            </button>
          </div>
          <Show when={permTestResult()}>
            <span
              style={{
                'font-size': 'var(--fs-xs)',
                color: permTestResult().startsWith('✓')
                  ? 'var(--ok)'
                  : permTestResult().startsWith('✗')
                    ? 'var(--danger)'
                    : 'var(--warn)',
                'font-family': 'var(--font-mono)',
                'word-break': 'break-word',
              }}
            >
              {permTestResult()}
            </span>
          </Show>
          <span class="settings-hint">
            Dry-run POST /permission/check — 5 layers + BashArity + lane contract (if agent set).
            Like Test in Providers/MCP.
          </span>
        </div>

        <div
          style={{
            'margin-top': '10px',
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            'line-height': '1.6',
          }}
        >
          Per-agent overrides live in{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>agents.*.permissions</code> (readonly
          / standard / elevated). MCP tools surface as{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>mcp__&lt;server&gt;__*</code>.
        </div>
      </div>
    </>
  )
}
