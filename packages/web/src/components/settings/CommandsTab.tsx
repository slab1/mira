import { For, Show } from 'solid-js'
import type { SettingsStore } from '../../stores/settings'

export function CommandsTab(props: { s: () => SettingsStore['state'] }) {
  const { s } = props
  return (
    <>
      <div id="settings-panel-commands" role="tabpanel" aria-labelledby="settings-tab-commands">
        <div class="settings-section-title">Commands & Skills</div>
        <div class="settings-hint" style={{ 'margin-bottom': '12px' }}>
          Slash commands from{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>.mira/commands/*.md</code> via{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>GET /commands</code> + skills from{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>GET /skills</code>. Type{' '}
          <code style={{ 'font-family': 'var(--font-mono)' }}>/</code> in the composer or press{' '}
          <span class="kbd">Ctrl+P</span> to fuzzy-search.
        </div>

        <Show when={s().commands.length === 0 && s().skills.length === 0 && !s().loading}>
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
            No commands or skills found. Add markdown files to{' '}
            <code style={{ 'font-family': 'var(--font-mono)' }}>.mira/commands/</code> or{' '}
            <code style={{ 'font-family': 'var(--font-mono)' }}>packages/server/data/skills/</code>.
          </div>
        </Show>

        <Show when={s().commands.length > 0}>
          <div
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              color: 'var(--fg-muted)',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
              'margin-bottom': '8px',
            }}
          >
            Slash commands · {s().commands.length}
          </div>
          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: '6px',
              'margin-bottom': '16px',
            }}
          >
            <For each={s().commands}>
              {(c) => (
                <div
                  class="settings-card"
                  style={{
                    padding: '10px 12px',
                    display: 'flex',
                    'justify-content': 'space-between',
                    gap: '12px',
                    'align-items': 'center',
                  }}
                >
                  <div>
                    <div
                      style={{
                        'font-family': 'var(--font-mono)',
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                        color: 'var(--fg)',
                      }}
                    >
                      {c.name}
                    </div>
                    <div
                      style={{
                        'font-size': 'var(--fs-xs)',
                        color: 'var(--fg-subtle)',
                        'margin-top': '2px',
                      }}
                    >
                      {c.description || 'No description'}
                    </div>
                  </div>
                  <span class="pill" style={{ 'font-size': 'var(--fs-2xs)', 'flex-shrink': '0' }}>
                    {c.source}
                  </span>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show
          when={
            (s().skillsDiagnostics?.quarantined.length ?? 0) > 0 ||
            (s().skillsDiagnostics?.warnings.length ?? 0) > 0
          }
        >
          <div
            class="settings-card"
            style={{
              padding: '10px 12px',
              'margin-bottom': '12px',
              border: '1px solid var(--warn-border)',
              background: 'var(--warn-soft)',
            }}
          >
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '700',
                color: 'var(--warn)',
                'letter-spacing': '0.04em',
                'text-transform': 'uppercase',
                'margin-bottom': '6px',
              }}
            >
              Skill Diagnostics · {s().skillsDiagnostics?.quarantined.length ?? 0} quarantined ·{' '}
              {s().skillsDiagnostics?.warnings.length ?? 0} warnings
            </div>
            <Show when={(s().skillsDiagnostics?.quarantined.length ?? 0) > 0}>
              <div
                style={{
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '4px',
                  'margin-bottom': (s().skillsDiagnostics?.warnings.length ?? 0) > 0 ? '6px' : '0',
                }}
              >
                <For each={s().skillsDiagnostics?.quarantined ?? []}>
                  {(q) => (
                    <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--danger)' }}>
                      <code
                        style={{
                          'font-family': 'var(--font-mono)',
                          'font-weight': '600',
                        }}
                      >
                        {q.name}
                      </code>{' '}
                      quarantined: {q.reasons.join('; ')}
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <Show when={(s().skillsDiagnostics?.warnings.length ?? 0) > 0}>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                <For each={s().skillsDiagnostics?.warnings ?? []}>
                  {(w) => (
                    <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)' }}>
                      <span
                        class="pill pill-warn"
                        style={{ 'font-size': 'var(--fs-2xs)', 'margin-right': '6px' }}
                      >
                        {w.asi ? `${w.asi} · ${w.code}` : w.code}
                      </span>
                      <code style={{ 'font-family': 'var(--font-mono)' }}>{w.skillName}</code>:{' '}
                      {w.message}
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>

        <Show when={s().skills.length > 0}>
          <div
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              color: 'var(--fg-muted)',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
              'margin-bottom': '8px',
            }}
          >
            Skills · {s().skills.length}
          </div>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
            <For each={s().skills}>
              {(sk) => {
                const diag = () => s().skillsDiagnostics?.skills.find((d) => d.name === sk.name)
                const trustClass = () => {
                  const tier = diag()?.trustTier
                  if (tier === 'packaged-core' || tier === 'project-verified') return 'pill-ok'
                  if (tier === 'community-installed') return 'pill-warn'
                  return 'pill-danger'
                }
                return (
                  <div class="settings-card" style={{ padding: '10px 12px' }}>
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <div
                        style={{
                          'font-family': 'var(--font-mono)',
                          'font-size': 'var(--fs-sm)',
                          'font-weight': '600',
                          color: 'var(--fg)',
                        }}
                      >
                        {sk.name}
                      </div>
                      <Show when={diag()}>
                        {(d) => (
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              gap: '6px',
                              'flex-shrink': '0',
                            }}
                          >
                            <span
                              class={`pill ${trustClass()}`}
                              style={{ 'font-size': 'var(--fs-2xs)' }}
                            >
                              {d().trustTier}
                            </span>
                            <span
                              class="pill"
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                'font-family': 'var(--font-mono)',
                              }}
                            >
                              v{d().version}
                            </span>
                            <span
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                'font-family': 'var(--font-mono)',
                                color: 'var(--fg-faint)',
                              }}
                              title={`SHA-256: ${d().contentHash}`}
                            >
                              #{d().contentHash.slice(0, 8)}
                            </span>
                          </div>
                        )}
                      </Show>
                    </div>
                    <div
                      style={{
                        'font-size': 'var(--fs-xs)',
                        color: 'var(--fg-subtle)',
                        'margin-top': '2px',
                        'line-height': '1.45',
                      }}
                    >
                      {sk.description || 'No description'}
                    </div>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
      </div>
    </>
  )
}
