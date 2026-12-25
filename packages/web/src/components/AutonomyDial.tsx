/**
 * AutonomyDial — variable autonomy control (Watch / Assist / Autonomous).
 *
 * When `value` is provided (inside Activity & Governance with an active session),
 * it acts as a controlled input backed by the server's persisted session autonomy policy.
 * When uncontrolled, it falls back to localStorage.
 *
 * Keyboard: Arrow keys to move between modes, Enter/Space to select.
 */

import { createSignal, onMount } from 'solid-js'

export type AutonomyMode = 'watch' | 'assist' | 'autonomous'

interface ModeDef {
  id: AutonomyMode
  label: string
  icon: string
  desc: string
}

const MODES: ModeDef[] = [
  { id: 'watch', label: 'Watch', icon: '👁', desc: 'Observe only — blocks mutating tools' },
  { id: 'assist', label: 'Assist', icon: '✋', desc: 'Requires approval before mutating tools' },
  {
    id: 'autonomous',
    label: 'Autonomous',
    icon: '⚡',
    desc: 'Executes within guardrails & role limits',
  },
]

const STORAGE_KEY = 'mira.autonomyMode'

export function AutonomyDial(props: {
  value?: AutonomyMode
  disabled?: boolean
  saving?: boolean
  onChange?: (mode: AutonomyMode) => void
}) {
  const [localMode, setLocalMode] = createSignal<AutonomyMode>('assist')
  const mode = (): AutonomyMode => props.value ?? localMode()

  onMount(() => {
    if (props.value !== undefined) return
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      if (stored === 'watch' || stored === 'assist' || stored === 'autonomous') {
        setLocalMode(stored)
      }
    } catch {}
  })

  function select(next: AutonomyMode): void {
    if (props.disabled || props.saving) return
    if (props.value === undefined) {
      setLocalMode(next)
      try {
        localStorage.setItem(STORAGE_KEY, next)
      } catch {}
    }
    props.onChange?.(next)
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (props.disabled || props.saving) return
    const idx = MODES.findIndex((m) => m.id === mode())
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault()
      select(MODES[(idx + 1) % MODES.length].id)
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault()
      select(MODES[(idx - 1 + MODES.length) % MODES.length].id)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      select(mode())
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label="Autonomy level"
      aria-busy={props.saving ? 'true' : 'false'}
      onKeyDown={onKeyDown}
      style={{
        display: 'inline-flex',
        gap: '2px',
        padding: '3px',
        background: 'var(--bg-surface)',
        border: '1px solid var(--border)',
        'border-radius': 'var(--r-md)',
        opacity: props.disabled ? '0.6' : '1',
      }}
    >
      {MODES.map((m) => {
        const active = mode() === m.id
        return (
          <button
            type="button"
            role="radio"
            aria-checked={active}
            disabled={props.disabled || props.saving}
            title={`${m.label}: ${m.desc}`}
            onClick={() => select(m.id)}
            style={{
              display: 'inline-flex',
              'align-items': 'center',
              gap: '5px',
              padding: '4px 8px',
              border: 'none',
              'border-radius': '7px',
              background: active ? 'var(--accent-soft)' : 'transparent',
              color: active ? 'var(--accent)' : 'var(--fg-muted)',
              'font-size': 'var(--fs-xs)',
              'font-weight': active ? '600' : '500',
              cursor: props.disabled || props.saving ? 'not-allowed' : 'pointer',
              transition:
                'background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease)',
            }}
          >
            <span aria-hidden="true">{m.icon}</span>
            {m.label}
          </button>
        )
      })}
    </div>
  )
}
