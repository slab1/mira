/**
 * ModeOnboarding — first-run "choose your cockpit" dialog.
 *
 * Presents the three progressive-disclosure modes (Standard / Pro / Expert)
 * as a single-card decision so new users discover what the ladder unlocks
 * instead of landing in Standard and never finding Missions or Evolution.
 * Existing users with a stored mode never see it.
 */

import { For, Show, createSignal } from 'solid-js'
import { UX_MODES, setUxMode, uxMode, visibleWorkspaces, type UXMode } from '../stores/uxMode'
import { WORKSPACE_ITEMS } from './workspaceHelpers'
import { Icon } from './Icon'
import { useFocusTrap } from '../hooks/useFocusTrap'

export function ModeOnboarding(props: { open: boolean; onClose: () => void }) {
  const [selected, setSelected] = createSignal<UXMode>(uxMode())
  let dialogRef: HTMLDivElement | undefined

  const finish = () => {
    setUxMode(selected())
    props.onClose()
  }

  useFocusTrap(
    () => props.open,
    () => dialogRef,
    () => finish(),
  )

  return (
    <Show when={props.open}>
      <div
        class="modal-backdrop"
        role="presentation"
        onClick={finish}
        style={{ 'z-index': 'var(--z-palette)' }}
      >
        <div
          ref={dialogRef}
          class="modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mode-onboarding-title"
          aria-describedby="mode-onboarding-desc"
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          style={{
            width: 'min(780px, calc(100vw - 24px))',
            'max-height': '90dvh',
            'overflow-y': 'auto',
            padding: '22px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '16px',
            outline: 'none',
          }}
        >
          <div style={{ display: 'flex', 'align-items': 'flex-start', gap: '12px' }}>
            <div
              class="logo-tile"
              aria-hidden="true"
              style={{ width: '38px', height: '38px', 'font-size': '16px', flex: 'none' }}
            >
              M
            </div>
            <div style={{ flex: '1', 'min-width': '0' }}>
              <div
                id="mode-onboarding-title"
                style={{
                  'font-size': 'var(--fs-xl)',
                  'font-weight': '800',
                  'line-height': 'var(--lh-tight)',
                }}
              >
                Choose your cockpit
              </div>
              <div
                id="mode-onboarding-desc"
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'margin-top': '4px',
                  'line-height': 'var(--lh-normal)',
                }}
              >
                Mira hides advanced controls until you need them. Pick a starting level — you can
                switch anytime from your account menu or the command palette.
              </div>
            </div>
            <button
              type="button"
              class="modal-close"
              aria-label="Close mode chooser and keep current mode"
              onClick={finish}
            >
              ×
            </button>
          </div>

          <div
            role="radiogroup"
            aria-label="Interface mode"
            style={{
              display: 'grid',
              'grid-template-columns': 'repeat(auto-fit, minmax(210px, 1fr))',
              gap: '10px',
            }}
          >
            <For each={UX_MODES}>
              {(m) => {
                const active = () => selected() === m.id
                const workspaces = () =>
                  WORKSPACE_ITEMS.filter((w) => visibleWorkspaces(m.id).includes(w.id))
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active() ? 'true' : 'false'}
                    onClick={() => setSelected(m.id)}
                    data-mode={m.id}
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                      padding: '14px',
                      'text-align': 'left',
                      cursor: 'pointer',
                      'border-radius': 'var(--r-lg)',
                      border: active()
                        ? '1px solid var(--accent-border)'
                        : '1px solid var(--border)',
                      background: active() ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      color: 'var(--fg)',
                      transition:
                        'border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease)',
                    }}
                  >
                    <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
                      <span
                        style={{
                          width: '32px',
                          height: '32px',
                          display: 'grid',
                          'place-items': 'center',
                          'border-radius': 'var(--r-md)',
                          background: active() ? 'var(--accent)' : 'var(--bg-hover)',
                          color: active() ? 'var(--on-accent)' : 'var(--fg-muted)',
                          flex: 'none',
                        }}
                      >
                        <Icon name={m.icon} size={17} />
                      </span>
                      <div style={{ flex: '1', 'min-width': '0' }}>
                        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px' }}>
                          <span style={{ 'font-size': 'var(--fs-md)', 'font-weight': '700' }}>
                            {m.label}
                          </span>
                          <Show when={m.id === 'beginner'}>
                            <span
                              class="mira-tag"
                              style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-muted)' }}
                            >
                              Default
                            </span>
                          </Show>
                        </div>
                        <div
                          style={{
                            'font-size': 'var(--fs-2xs)',
                            color: 'var(--fg-faint)',
                            'line-height': 'var(--lh-normal)',
                            'margin-top': '2px',
                          }}
                        >
                          {m.hint}
                        </div>
                      </div>
                    </div>
                    <div
                      style={{
                        'border-top': '1px solid var(--border)',
                        'padding-top': '8px',
                        display: 'flex',
                        'flex-wrap': 'wrap',
                        gap: '5px',
                      }}
                    >
                      <For each={workspaces()}>
                        {(w) => (
                          <span
                            class="mira-tag"
                            style={{
                              display: 'inline-flex',
                              'align-items': 'center',
                              gap: '4px',
                              'font-size': 'var(--fs-2xs)',
                              color: active() ? 'var(--fg)' : 'var(--fg-subtle)',
                              background: 'var(--bg-app)',
                            }}
                          >
                            <Icon name={w.icon} size={11} />
                            {w.label}
                          </span>
                        )}
                      </For>
                    </div>
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        display: 'flex',
                        'align-items': 'center',
                        gap: '6px',
                      }}
                    >
                      <span
                        style={{
                          width: '8px',
                          height: '8px',
                          'border-radius': '50%',
                          border: active()
                            ? '2px solid var(--accent)'
                            : '1px solid var(--border-strong)',
                          background: active() ? 'var(--accent)' : 'transparent',
                          display: 'inline-block',
                        }}
                        aria-hidden="true"
                      />
                      {workspaces().length} workspaces unlocked
                    </div>
                  </button>
                )
              }}
            </For>
          </div>

          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '10px',
              'flex-wrap': 'wrap',
            }}
          >
            <span style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
              Change later: Account menu → Interface mode, or run “Interface mode: Pro” in the
              command palette.
            </span>
            <button type="button" class="btn btn-solid" onClick={finish}>
              Continue in {UX_MODES.find((m) => m.id === selected())?.label ?? 'Standard'}
            </button>
          </div>
        </div>
      </div>
    </Show>
  )
}
