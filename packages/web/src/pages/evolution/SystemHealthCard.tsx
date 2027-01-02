import { Show, For } from 'solid-js'
import { DataStateBadge } from '../../components/DataState'
import { Dot } from './Dot'
import type { EngineHealthReport } from '../../api/client'
import type { EngineHealth, HealthSummary } from './types'

const ENGINE_LABELS: Record<string, string> = {
  agent: 'Agent Engine',
  memory: 'Memory Engine',
  planning: 'Planning Engine',
  evaluation: 'Evaluation Engine',
  learning: 'Learning Engine',
}

export function SystemHealthCard(props: {
  engines: () => EngineHealth[]
  engineHealthMap: () => Record<string, EngineHealthReport> | undefined
  enginesLoading: () => boolean
  enginesSynthetic: () => boolean
  evolutionHealth: () => Record<string, unknown> | null
  summary: () => HealthSummary
}) {
  const { engines, engineHealthMap, enginesLoading, enginesSynthetic, evolutionHealth, summary } =
    props
  return (
    <>
      <section
        class="card"
        aria-labelledby="evolution-health-title"
        style={{ padding: '14px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '8px',
          }}
        >
          <div
            id="evolution-health-title"
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              'letter-spacing': '0.04em',
              'text-transform': 'uppercase',
              color: 'var(--fg-muted)',
            }}
          >
            System Health
          </div>
          <Show when={enginesSynthetic()}>
            <DataStateBadge state="demo" />
          </Show>
        </div>
        <Show when={enginesLoading()}>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <div class="skeleton" style={{ height: '14px', width: '80%' }} />
            <div class="skeleton" style={{ height: '14px', width: '70%' }} />
            <div class="skeleton" style={{ height: '14px', width: '60%' }} />
          </div>
        </Show>
        <Show when={!enginesLoading()}>
          <div
            style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}
            role="list"
            aria-label="Engine health"
          >
            <For each={engines()}>
              {(e) => (
                <div
                  role="listitem"
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '4px',
                    padding: '6px 8px',
                    'border-radius': 'var(--r-md)',
                    background: e.healthy ? 'var(--ok-soft)' : 'var(--bg-app)',
                    border: `1px solid ${e.healthy ? 'var(--ok-border)' : 'var(--border)'}`,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: '8px',
                    }}
                  >
                    <span
                      style={{
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                        color: 'var(--fg)',
                      }}
                    >
                      {ENGINE_LABELS[e.id] ?? e.id}
                    </span>
                    <span
                      style={{
                        display: 'inline-flex',
                        'align-items': 'center',
                        gap: '6px',
                        'font-size': 'var(--fs-xs)',
                        'font-weight': '600',
                        color: e.healthy ? 'var(--ok)' : 'var(--warn)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      <Dot healthy={e.healthy} /> {e.status}
                    </span>
                  </div>
                  <Show when={!e.healthy && (e.failingChecks?.length ?? 0) > 0}>
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--warn)',
                        'line-height': '1.4',
                      }}
                    >
                      {e.failingChecks![0].name}: {e.failingChecks![0].detail} — Fix:{' '}
                      {e.failingChecks![0].remediation}
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
        <div
          style={{
            'font-size': 'var(--fs-2xs)',
            color: 'var(--fg-faint)',
            'font-family': 'var(--font-mono)',
            'font-variant-numeric': 'tabular-nums',
          }}
        >
          {summary().enginesHealthy}/{summary().enginesTotal} core healthy
          <Show when={engineHealthMap()}>
            {(hm) => {
              const modEntries = () => Object.entries(hm()).filter(([k]) => k !== 'registry')
              const modOk = () => modEntries().filter(([, v]) => v?.status === 'healthy').length
              return (
                <>
                  {' '}
                  · {modOk()}/{modEntries().length} modular
                </>
              )
            }}
          </Show>{' '}
          ·{' '}
          <span style={{ color: 'var(--fg-subtle)' }}>
            {evolutionHealth()
              ? String((evolutionHealth() as { phase?: string }).phase ?? 'Phase 2 Safety')
              : 'nvidia primary'}
          </span>
        </div>
      </section>
    </>
  )
}
