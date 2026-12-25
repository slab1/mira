import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import {
  api,
  createSocket,
  type BusEvent,
  type EngineBenchmarkReport,
  type EngineCheckItem,
  type EngineHealthReport,
  type EngineInfo,
} from '../api/client'
import {
  engineAvailability,
  mergeSingleEngineReport,
  normalizeEngineHealthReports,
  summarizeEngineHealth,
} from './engineHealthHelpers'

function statusColor(status: string): string {
  if (status === 'healthy') return 'var(--ok)'
  if (status === 'unhealthy') return 'var(--danger)'
  return 'var(--warn)'
}

export function EngineHealthPanel(props: {
  engines?: EngineInfo[]
  healthMap?: Record<string, EngineHealthReport>
  compact?: boolean
  onRefresh?: () => void
}) {
  const [engines, setEngines] = createSignal<EngineInfo[]>(props.engines ?? [])
  const [healthMap, setHealthMap] = createSignal<Record<string, EngineHealthReport>>(
    props.healthMap ?? {},
  )
  const [loading, setLoading] = createSignal(!props.healthMap)
  const [error, setError] = createSignal<string | null>(null)
  const [expandedId, setExpandedId] = createSignal<string | null>(null)
  const [benchmarkingId, setBenchmarkingId] = createSignal<string | null>(null)
  const [rollingBackId, setRollingBackId] = createSignal<string | null>(null)
  const [benchmarks, setBenchmarks] = createSignal<Record<string, EngineBenchmarkReport>>({})

  createEffect(() => {
    if (props.engines) setEngines(props.engines)
  })
  createEffect(() => {
    if (props.healthMap) {
      setHealthMap(props.healthMap)
      setLoading(false)
    }
  })

  let inFlight = false

  const refresh = async (manual = false) => {
    if (inFlight) return
    inFlight = true
    setError(null)
    setLoading(true)
    try {
      const [engList, healthRes] = await Promise.all([
        api.listEngines().catch(() => [] as EngineInfo[]),
        api.getEnginesHealth(),
      ])
      if (engList.length > 0) setEngines(engList)
      if (healthRes?.health) setHealthMap(healthRes.health)
      if (manual) props.onRefresh?.()
    } catch (e) {
      const msg = (e as Error)?.message ?? 'Failed to fetch engine health'
      setError(
        /429|too many requests/i.test(msg) ? 'Rate limited — wait a moment and click Refresh' : msg,
      )
    } finally {
      inFlight = false
      setLoading(false)
    }
  }

  onMount(() => {
    if (!props.healthMap) {
      void refresh(false)
    } else if (!props.engines) {
      // Compact/embedded mode may supply health only; load engine metadata so
      // rollback availability is still known.
      void api
        .listEngines()
        .then((list) => {
          if (Array.isArray(list) && list.length > 0) setEngines(list)
        })
        .catch(() => {})
    }
    const sock = createSocket({
      event: (ev: BusEvent) => {
        if (ev.type === 'engine.health') {
          const payload = ev.payload as Record<string, unknown> | undefined
          // Ignore registry aggregate events: GET /engines/health publishes them,
          // so refetching on them creates an infinite request loop (429 storm).
          if (
            payload &&
            typeof payload.id === 'string' &&
            payload.id !== 'registry' &&
            typeof payload.status === 'string'
          ) {
            setHealthMap((cur) =>
              mergeSingleEngineReport(cur, payload as unknown as EngineHealthReport),
            )
          }
        } else if (ev.type === 'engine.upgrade' || ev.type === 'engine.rollback') {
          void refresh(true)
        } else if (ev.type === 'engine.benchmark') {
          const payload = ev.payload as unknown as EngineBenchmarkReport | undefined
          if (payload && typeof payload.id === 'string') {
            setBenchmarks((cur) => ({ ...cur, [payload.id]: payload }))
          }
        }
      },
    })
    sock.connect()
    onCleanup(() => {
      sock.disconnect()
    })
  })

  const normalized = createMemo(() => normalizeEngineHealthReports(healthMap(), engines()))
  const summary = createMemo(() => summarizeEngineHealth(normalized().reports))

  const runRollback = async (id: string) => {
    setRollingBackId(id)
    setError(null)
    try {
      await api.rollbackEngine(id)
      await refresh(true)
    } catch (e) {
      setError((e as Error)?.message ?? `Rollback failed for ${id}`)
    } finally {
      setRollingBackId(null)
    }
  }

  const runBenchmark = async (id: string) => {
    setBenchmarkingId(id)
    setError(null)
    try {
      const res = await api.benchmarkEngine(id)
      if (res?.benchmark) {
        setBenchmarks((cur) => ({ ...cur, [id]: res.benchmark }))
      }
      const single = await api.getEngineHealth(id).catch(() => null)
      if (single?.health) {
        setHealthMap((cur) => mergeSingleEngineReport(cur, single.health))
      }
    } catch (e) {
      setError((e as Error)?.message ?? `Benchmark failed for ${id}`)
    } finally {
      setBenchmarkingId(null)
    }
  }

  return (
    <section
      class="card"
      aria-labelledby="engine-health-panel-title"
      style={{
        padding: '16px',
        display: 'flex',
        'flex-direction': 'column',
        gap: '10px',
        border: '1px solid var(--border)',
      }}
    >
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '10px',
          'flex-wrap': 'wrap',
        }}
      >
        <div>
          <div
            id="engine-health-panel-title"
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              'text-transform': 'uppercase',
              'letter-spacing': '0.04em',
              color: 'var(--fg-muted)',
            }}
          >
            Modular Engine Diagnostics
          </div>
          <div
            class="meta-inline"
            style={{
              'margin-top': '2px',
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg-subtle)',
              'font-variant-numeric': 'tabular-nums',
            }}
          >
            <span>
              <strong style={{ color: 'var(--fg)' }}>{summary().healthy}</strong>/{summary().total}{' '}
              healthy
            </span>
            <Show when={summary().degraded > 0}>
              <span aria-hidden="true">·</span>
              <span style={{ color: 'var(--warn)', 'font-weight': '600' }}>
                {summary().degraded} degraded
              </span>
            </Show>
            <Show when={summary().unhealthy > 0}>
              <span aria-hidden="true">·</span>
              <span style={{ color: 'var(--danger)', 'font-weight': '600' }}>
                {summary().unhealthy} unhealthy
              </span>
            </Show>
            <Show when={summary().failingChecksCount > 0}>
              <span aria-hidden="true">·</span>
              <span style={{ color: 'var(--warn)' }}>
                {summary().failingChecksCount} failing check
                {summary().failingChecksCount === 1 ? '' : 's'}
              </span>
            </Show>
          </div>
          <Show when={normalized().registry}>
            {(reg) => (
              <div
                style={{
                  'margin-top': '3px',
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                Registry v{reg().version} ·{' '}
                <span style={{ color: statusColor(reg().status), 'font-weight': '700' }}>
                  {reg().status.toUpperCase()}
                </span>
                {reg().message ? ` · ${reg().message}` : ''}
              </div>
            )}
          </Show>
        </div>
        <button
          type="button"
          class="btn btn-ghost"
          disabled={loading()}
          onClick={() => void refresh(true)}
          style={{
            padding: '5px 10px',
            'font-size': 'var(--fs-xs)',
            border: '1px solid var(--border)',
            'border-radius': 'var(--r-sm)',
          }}
        >
          {loading() ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>

      <Show when={error()}>
        <div
          role="alert"
          style={{
            padding: '8px 10px',
            'border-radius': 'var(--r-sm)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger)',
            'font-size': 'var(--fs-xs)',
          }}
        >
          {error()}
        </div>
      </Show>

      <Show when={loading() && normalized().reports.length === 0}>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
          <div class="skeleton" style={{ height: '24px', width: '100%' }} />
          <div class="skeleton" style={{ height: '24px', width: '92%' }} />
        </div>
      </Show>

      <Show when={!loading() && normalized().reports.length === 0}>
        <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
          No engines reported yet.
        </div>
      </Show>

      <div style={{ display: 'flex', 'flex-direction': 'column' }}>
        <For each={normalized().reports}>
          {(rep) => {
            const isDegraded = () => rep.status !== 'healthy'
            const isExpanded = () =>
              expandedId() === rep.id || (expandedId() === null && isDegraded() && !props.compact)
            const failing = () => rep.failingChecks ?? []
            const checks = () => rep.checks ?? []
            const bench = () => benchmarks()[rep.id]
            const avail = () => engineAvailability(engines().find((e) => e.id === rep.id))
            const detailId = `engine-detail-${rep.id}`
            return (
              <div
                style={{
                  'border-bottom': '1px solid var(--border)',
                  padding: '8px 0',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '6px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: '10px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <button
                    type="button"
                    class="btn btn-ghost"
                    aria-expanded={isExpanded() ? 'true' : 'false'}
                    aria-controls={detailId}
                    onClick={() => setExpandedId((cur) => (cur === rep.id ? '' : rep.id))}
                    style={{
                      padding: '2px 4px',
                      'text-align': 'left',
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      background: 'transparent',
                      flex: '1',
                      'min-width': '180px',
                    }}
                  >
                    <span
                      style={{
                        'font-size': 'var(--fs-xs)',
                        color: 'var(--fg-faint)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      {isExpanded() ? '▾' : '▸'}
                    </span>
                    <span
                      style={{
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                        color: 'var(--fg)',
                      }}
                    >
                      {rep.id}
                    </span>
                    <span
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      v{rep.version}
                    </span>
                    <Show when={avail().priorVersion}>
                      <span
                        title="Previous verified version available for rollback"
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          color: 'var(--fg-subtle)',
                          'font-family': 'var(--font-mono)',
                        }}
                      >
                        ← v{avail().priorVersion}
                      </span>
                    </Show>
                    <Show when={rep.message}>
                      <span
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-subtle)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        · {rep.message}
                      </span>
                    </Show>
                  </button>

                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '10px',
                      'font-variant-numeric': 'tabular-nums',
                    }}
                  >
                    <span
                      style={{
                        'font-size': 'var(--fs-xs)',
                        'font-weight': '700',
                        'font-family': 'var(--font-mono)',
                        color: statusColor(rep.status),
                      }}
                    >
                      {rep.status.toUpperCase()}
                    </span>
                    <span
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      {rep.latencyMs}ms
                    </span>
                    <Show when={avail().canRollback}>
                      <button
                        type="button"
                        class="btn btn-outline"
                        disabled={rollingBackId() === rep.id || benchmarkingId() === rep.id}
                        onClick={() => void runRollback(rep.id)}
                        title={`Roll back ${rep.id} to v${avail().priorVersion ?? 'previous'}`}
                        style={{
                          padding: '3px 8px',
                          'font-size': 'var(--fs-2xs)',
                        }}
                      >
                        {rollingBackId() === rep.id ? 'Rolling back…' : 'Rollback'}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="btn btn-outline"
                      disabled={benchmarkingId() === rep.id || rollingBackId() === rep.id}
                      onClick={() => void runBenchmark(rep.id)}
                      style={{
                        padding: '3px 8px',
                        'font-size': 'var(--fs-2xs)',
                      }}
                    >
                      {benchmarkingId() === rep.id ? 'Benchmarking…' : 'Benchmark'}
                    </button>
                  </div>
                </div>

                <Show when={isExpanded()}>
                  <div
                    id={detailId}
                    style={{
                      'margin-left': '18px',
                      padding: '8px 10px',
                      background: 'var(--bg-app)',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-sm)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    <Show when={checks().length > 0}>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                        <For each={checks()}>
                          {(chk) => (
                            <div
                              style={{
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '2px',
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  'justify-content': 'space-between',
                                  gap: '8px',
                                }}
                              >
                                <span
                                  style={{
                                    'font-family': 'var(--font-mono)',
                                    color: chk.passed ? 'var(--ok)' : 'var(--danger)',
                                    'font-weight': '600',
                                  }}
                                >
                                  {chk.passed ? 'PASS' : 'FAIL'} · {chk.name}
                                </span>
                                <span style={{ color: 'var(--fg-subtle)' }}>{chk.detail}</span>
                              </div>
                              <Show when={!chk.passed && chk.remediation}>
                                <div
                                  style={{
                                    color: 'var(--warn)',
                                    'padding-left': '10px',
                                    'line-height': '1.4',
                                  }}
                                >
                                  Fix: {chk.remediation}
                                </div>
                              </Show>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>

                    <Show when={checks().length === 0 && failing().length > 0}>
                      <For each={failing()}>
                        {(fc) => (
                          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                            <div style={{ color: 'var(--danger)', 'font-weight': '600' }}>
                              {fc.name}: {fc.detail}
                            </div>
                            <div style={{ color: 'var(--warn)' }}>Fix: {fc.remediation}</div>
                          </div>
                        )}
                      </For>
                    </Show>

                    <Show
                      when={
                        checks().length === 0 &&
                        failing().length === 0 &&
                        (rep.remediation?.length ?? 0) > 0
                      }
                    >
                      <For each={rep.remediation ?? []}>
                        {(hint) => <div style={{ color: 'var(--warn)' }}>Fix: {hint}</div>}
                      </For>
                    </Show>

                    <Show when={bench()}>
                      {(b) => {
                        const benchPassed = () => {
                          const repB = b()
                          if (typeof repB.passed === 'boolean') return repB.passed
                          const details = repB.details as
                            { measured?: boolean; unavailable?: boolean } | undefined
                          if (details?.unavailable === true || details?.measured === false)
                            return false
                          return (repB.successRate ?? 0) >= 0.5
                        }
                        const benchDuration = () => b().durationMs ?? b().latencyMs
                        const benchScore = () =>
                          b().scorePct ??
                          (typeof b().successRate === 'number'
                            ? Math.round((b().successRate ?? 0) * 100)
                            : undefined)
                        const benchChecks = (): EngineCheckItem[] => {
                          if (Array.isArray(b().checks)) return b().checks!
                          const d = b().details as { checks?: unknown } | undefined
                          return Array.isArray(d?.checks) ? (d!.checks as EngineCheckItem[]) : []
                        }
                        return (
                          <div
                            style={{
                              'border-top': '1px solid var(--border)',
                              'padding-top': '6px',
                              display: 'flex',
                              'flex-direction': 'column',
                              gap: '4px',
                            }}
                          >
                            <div
                              style={{
                                'font-family': 'var(--font-mono)',
                                color: benchPassed() ? 'var(--ok)' : 'var(--danger)',
                                'font-variant-numeric': 'tabular-nums',
                              }}
                            >
                              Benchmark {benchPassed() ? 'PASSED' : 'FAILED'}
                              {benchScore() !== undefined ? ` · ${benchScore()}%` : ''}
                              {benchDuration() !== undefined ? ` · ${benchDuration()}ms` : ''}
                              {b().message ? ` · ${b().message}` : ''}
                            </div>
                            <Show when={benchChecks().length > 0}>
                              <div
                                style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}
                              >
                                <For each={benchChecks()}>
                                  {(chk) => (
                                    <div
                                      style={{
                                        display: 'flex',
                                        'justify-content': 'space-between',
                                        gap: '8px',
                                        'font-family': 'var(--font-mono)',
                                      }}
                                    >
                                      <span
                                        style={{
                                          color: chk.passed ? 'var(--ok)' : 'var(--danger)',
                                        }}
                                      >
                                        {chk.passed ? 'PASS' : 'FAIL'} · {chk.name}
                                      </span>
                                      <span style={{ color: 'var(--fg-subtle)' }}>
                                        {chk.detail}
                                      </span>
                                    </div>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </div>
                        )
                      }}
                    </Show>
                  </div>
                </Show>
              </div>
            )
          }}
        </For>
      </div>
    </section>
  )
}
