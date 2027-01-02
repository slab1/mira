import { For, Show } from 'solid-js'
import type { SettingsTabId } from '../SettingsPanel'
import type { SettingsStore } from '../../stores/settings'
import type { ProvidersSettings } from './useProvidersSettings'

export function ProvidersTab(props: {
  providersSettings: ProvidersSettings
  s: () => SettingsStore['state']
  store: SettingsStore
  setTab: (tab: SettingsTabId) => void
}) {
  const { s, store, setTab } = props
  const {
    provName,
    provKey,
    provUrl,
    provTesting,
    provResult,
    provRefreshing,
    setProvName,
    setProvKey,
    setProvUrl,
    handleAddProvider,
    handleTestProvider,
    handleRefreshModels,
    handleRemoveProvider,
  } = props.providersSettings
  return (
    <>
      <div id="settings-panel-providers" role="tabpanel" aria-labelledby="settings-tab-providers">
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '10px',
            'margin-bottom': '12px',
          }}
        >
          <div>
            <div class="settings-section-title" style={{ 'margin-bottom': '4px' }}>
              Providers
            </div>
            <div class="settings-hint">
              API keys are masked. Add a provider to PATCH /config — keys never leave your server.
            </div>
          </div>
          <button
            type="button"
            class="btn btn-outline"
            onClick={() => setTab('benchmark')}
            style={{
              padding: '5px 10px',
              'font-size': 'var(--fs-xs)',
              'min-height': '30px',
              'flex-shrink': '0',
            }}
          >
            Compare Speed &amp; Cost →
          </button>
        </div>

        <Show when={s().providers.length === 0 && !s().loading}>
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
            No providers configured. Add one below or set keys in{' '}
            <code style={{ 'font-family': 'var(--font-mono)' }}>mira.json</code>.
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
          <For each={s().providers}>
            {(p) => (
              <div class="provider-row">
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
                    }}
                  >
                    {p.name || p.id}
                  </span>
                  <span
                    style={{
                      'font-size': 'var(--fs-2xs)',
                      color: 'var(--fg-faint)',
                      'font-family': 'var(--font-mono)',
                    }}
                  >
                    {p.baseURL || '—'}
                  </span>
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: '8px',
                    'align-items': 'center',
                    'flex-shrink': '0',
                  }}
                >
                  <span class="masked-key" title={p.maskedKey}>
                    {p.maskedKey ?? '—'}
                  </span>
                  <button
                    type="button"
                    class="btn btn-outline"
                    disabled={provTesting() === p.id}
                    aria-busy={provTesting() === p.id ? 'true' : 'false'}
                    aria-label={`Test provider ${p.id}`}
                    onClick={() => void handleTestProvider(p.id)}
                    style={{
                      padding: '5px 10px',
                      'font-size': 'var(--fs-xs)',
                      'min-height': '28px',
                    }}
                  >
                    {provTesting() === p.id ? 'Testing…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-outline"
                    disabled={provRefreshing() === p.id}
                    aria-busy={provRefreshing() === p.id ? 'true' : 'false'}
                    aria-label={`Refresh models for provider ${p.id}`}
                    title={`Fetch live model list for ${p.id}`}
                    onClick={() => void handleRefreshModels(p.id)}
                    style={{
                      padding: '5px 10px',
                      'font-size': 'var(--fs-xs)',
                      'min-height': '28px',
                    }}
                  >
                    {provRefreshing() === p.id ? 'Refreshing…' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => void handleRemoveProvider(p.id)}
                    title={`Remove ${p.id}`}
                    aria-label={`Remove provider ${p.id}`}
                    style={{
                      padding: '5px 8px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--danger)',
                      'min-height': '28px',
                    }}
                  >
                    Remove
                  </button>
                  <Show when={provResult()[p.id]}>
                    <span
                      style={{
                        'font-size': 'var(--fs-xs)',
                        color: provResult()[p.id].startsWith('✓') ? 'var(--ok)' : 'var(--danger)',
                      }}
                    >
                      {provResult()[p.id]}
                    </span>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </div>

        <form
          onSubmit={handleAddProvider}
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
            Add provider
          </div>
          <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}>
            <div class="settings-field">
              <label for="prov-name" class="settings-label">
                Provider id
              </label>
              <input
                id="prov-name"
                class="input"
                value={provName()}
                onInput={(e) => setProvName(e.currentTarget.value)}
                placeholder="openrouter"
                autocomplete="off"
                spellcheck={false}
              />
            </div>
            <div class="settings-field">
              <label for="prov-url" class="settings-label">
                Base URL (optional)
              </label>
              <input
                id="prov-url"
                class="input"
                value={provUrl()}
                onInput={(e) => setProvUrl(e.currentTarget.value)}
                placeholder="https://openrouter.ai/api/v1"
                autocomplete="off"
                spellcheck={false}
              />
            </div>
          </div>
          <div class="settings-field">
            <label for="prov-key" class="settings-label">
              API key
            </label>
            <input
              id="prov-key"
              class="input"
              type="password"
              value={provKey()}
              onInput={(e) => setProvKey(e.currentTarget.value)}
              placeholder="sk-…"
              autocomplete="off"
              spellcheck={false}
            />
          </div>
          <div style={{ display: 'flex', 'justify-content': 'flex-end' }}>
            <button
              type="submit"
              class="btn btn-solid"
              disabled={!provName().trim() || !provKey().trim() || store.saving()}
              aria-busy={store.saving() ? 'true' : 'false'}
              style={{
                padding: '6px 12px',
                'font-size': 'var(--fs-sm)',
                'min-height': '32px',
              }}
            >
              {store.saving() ? 'Saving…' : 'Add provider'}
            </button>
          </div>
        </form>
      </div>
    </>
  )
}
