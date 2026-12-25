/**
 * TraceView — TUI Trace & GenAI Replay drawer
 *
 * Modal drawer showing: Mira Score hero, cost/latency/tool metrics, GenAI trace replay
 * with model cost delta projection, proportional span waterfall, DAG runs, and tool calls.
 * Styled in Obsidian & Metallic Gold with hairline borders and tabular numerals.
 */

import { createSignal, createEffect, createMemo, Show, For, onCleanup } from 'solid-js'
import {
  rpc,
  type GenAITraceSummary,
  type Job,
  type ScoreData,
  type TraceData,
  type TraceReplayReport,
} from '../rpc/client'

function scoreColor(score: number): string {
  if (score >= 80) return '#34d399'
  if (score >= 60) return '#e5b842'
  return '#f87171'
}

function scoreBg(score: number): string {
  if (score >= 80) return 'rgba(52,211,153,0.12)'
  if (score >= 60) return 'rgba(229,184,66,0.14)'
  return 'rgba(248,113,113,0.12)'
}

export default function TraceView(props: {
  sessionID: string | null
  open: boolean
  onClose: () => void
}) {
  const [score, setScore] = createSignal<ScoreData | null>(null)
  const [trace, setTrace] = createSignal<TraceData | null>(null)
  const [genAiTraces, setGenAiTraces] = createSignal<GenAITraceSummary[]>([])
  const [selectedGenAiId, setSelectedGenAiId] = createSignal('')
  const [overrideModel, setOverrideModel] = createSignal('')
  const [replaying, setReplaying] = createSignal(false)
  const [replayReport, setReplayReport] = createSignal<TraceReplayReport | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [copied, setCopied] = createSignal<string | null>(null)

  const [jobs, setJobs] = createSignal<Job[] | null>(null)
  const [jobsLoaded, setJobsLoaded] = createSignal(false)
  const [cancelling, setCancelling] = createSignal<string | null>(null)

  let drawerRef: HTMLDivElement | undefined

  createEffect(() => {
    if (!props.open) return
    queueMicrotask(() => drawerRef?.focus())
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        props.onClose()
      }
      if (e.key === 'Tab' && drawerRef) {
        const focusable = drawerRef.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        )
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last?.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first?.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    onCleanup(() => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
    })
  })

  createEffect(() => {
    const id = props.sessionID
    if (!props.open || !id) {
      setJobs(null)
      setJobsLoaded(false)
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setInterval> | undefined
    const fetchJobs = async () => {
      try {
        const list = await rpc.listJobs(id)
        if (stopped) return
        setJobs(list)
        setJobsLoaded(true)
        if (!list.some((j) => j.status === 'running') && timer !== undefined) {
          clearInterval(timer)
          timer = undefined
        }
      } catch {
        if (!stopped) setJobsLoaded(true)
      }
    }
    void fetchJobs()
    timer = setInterval(() => {
      void fetchJobs()
    }, 3000)
    onCleanup(() => {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
    })
  })

  const runningJobs = () => (jobs() ?? []).filter((j) => j.status === 'running')

  function taskIDOf(job: Job): string {
    const m = /\[.*::\s*([^\]]+)\]/.exec(job.prompt ?? '')
    return m?.[1]?.trim() || job.id.slice(0, 8)
  }

  function previewOf(job: Job): string {
    const text =
      job.status === 'completed'
        ? (job.result ?? '')
        : job.status === 'failed'
          ? (job.error ?? '')
          : job.prompt
    return (text ?? '').slice(0, 120)
  }

  function dagDot(status: Job['status']): string {
    if (status === 'running') return '#e5b842'
    if (status === 'completed') return '#34d399'
    if (status === 'failed') return '#f87171'
    return '#6b7280'
  }

  async function cancelOne(jobID: string) {
    setCancelling(jobID)
    try {
      const updated = await rpc.cancelJob(jobID)
      setJobs((js) => (js ?? []).map((j) => (j.id === jobID ? updated : j)))
    } catch {
      // ignore
    } finally {
      setCancelling(null)
    }
  }

  async function cancelAll() {
    const running = runningJobs()
    if (running.length === 0) return
    setCancelling('all')
    try {
      await Promise.all(running.map((j) => rpc.cancelJob(j.id).catch(() => null)))
      const id = props.sessionID
      if (id) {
        const list = await rpc.listJobs(id).catch(() => null)
        if (list) setJobs(list)
      }
    } finally {
      setCancelling(null)
    }
  }

  createEffect(() => {
    const id = props.sessionID
    const isOpen = props.open
    if (!isOpen || !id) {
      setScore(null)
      setTrace(null)
      setGenAiTraces([])
      setSelectedGenAiId('')
      setReplayReport(null)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    setReplayReport(null)
    Promise.all([
      rpc.getScore(id).catch((e) => {
        throw new Error(`score: ${String((e as Error).message)}`)
      }),
      rpc.getTrace(id).catch(() => null),
      rpc.listTelemetryTraces(id, 10).catch(() => ({ traces: [], count: 0 })),
    ])
      .then(([s, t, tel]) => {
        setScore(s)
        if (t) setTrace(t)
        const list = tel?.traces ?? []
        setGenAiTraces(list)
        if (list.length > 0) setSelectedGenAiId(list[0]!.traceId)
      })
      .catch((e) => setError(String((e as Error).message)))
      .finally(() => setLoading(false))
  })

  const selectedGenAiTrace = createMemo(() => {
    const list = genAiTraces()
    const id = selectedGenAiId()
    return list.find((tr) => tr.traceId === id) ?? list[0] ?? null
  })

  const waterfallBounds = createMemo(() => {
    const gt = selectedGenAiTrace()
    if (gt && gt.spans.length > 0) {
      const start = Math.min(...gt.spans.map((sp) => sp.startMs))
      const end = Math.max(
        ...gt.spans.map((sp) => sp.endMs ?? sp.startMs + (sp.durationMs ?? 1)),
      )
      return {
        start,
        totalMs: Math.max(1, end - start),
        spans: gt.spans.map((sp) => ({
          name: sp.name,
          status: sp.status,
          startMs: sp.startMs,
          durationMs: sp.durationMs ?? Math.max(0, (sp.endMs ?? sp.startMs) - sp.startMs),
        })),
      }
    }
    const lt = trace()
    if (!lt || lt.spans.length === 0) return { start: 0, totalMs: 1, spans: [] }
    const start = Math.min(...lt.spans.map((sp) => sp.startMs))
    const end = Math.max(
      ...lt.spans.map((sp) => sp.endMs ?? sp.startMs + (sp.durationMs ?? 1)),
    )
    return {
      start,
      totalMs: Math.max(1, end - start),
      spans: lt.spans.map((sp) => ({
        name: sp.name,
        status: sp.status,
        startMs: sp.startMs,
        durationMs: sp.durationMs ?? Math.max(0, (sp.endMs ?? sp.startMs) - sp.startMs),
      })),
    }
  })

  async function runReplay() {
    const gt = selectedGenAiTrace()
    if (!gt) return
    setReplaying(true)
    try {
      const report = await rpc.replayTrace(gt.traceId, overrideModel().trim() || undefined)
      setReplayReport(report)
    } catch (e) {
      setError(`Replay failed: ${(e as Error).message}`)
    } finally {
      setReplaying(false)
    }
  }

  function copy(text: string, label: string) {
    try {
      navigator.clipboard
        .writeText(text)
        .then(() => {
          setCopied(label)
          setTimeout(() => setCopied(null), 1500)
        })
        .catch(() => {})
    } catch {}
  }

  return (
    <Show when={props.open}>
      <div
        onClick={props.onClose}
        style={{
          position: 'fixed',
          inset: '0',
          background: 'rgba(0,0,0,0.65)',
          'z-index': '50',
        }}
        aria-hidden="true"
      />
      <div
        ref={drawerRef}
        role="dialog"
        aria-label="Trace viewer"
        aria-modal="true"
        tabindex="-1"
        style={{
          position: 'fixed',
          top: '0',
          right: '0',
          bottom: '0',
          width: 'min(580px, 92vw)',
          background: '#07090e',
          'border-left': '1px solid rgba(255,255,255,0.12)',
          'box-shadow': '-8px 0 32px rgba(0,0,0,0.55)',
          'z-index': '51',
          display: 'flex',
          'flex-direction': 'column',
          overflow: 'hidden',
          color: '#e5e7eb',
          outline: 'none',
        }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            padding: '12px 16px',
            'border-bottom': '1px solid rgba(255,255,255,0.08)',
            'flex-shrink': '0',
          }}
        >
          <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
            <span style={{ 'font-weight': '700', 'font-size': '14px' }}>Trace & Replay</span>
            <Show when={props.sessionID}>
              <span
                style={{
                  'font-family': 'ui-monospace, monospace',
                  'font-size': '10px',
                  color: '#6b7280',
                  'max-width': '14ch',
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  'white-space': 'nowrap',
                }}
              >
                {props.sessionID}
              </span>
            </Show>
            <Show when={selectedGenAiTrace()?.scrubbed}>
              <span
                style={{
                  padding: '2px 6px',
                  'border-radius': '4px',
                  'font-size': '10px',
                  'font-family': 'ui-monospace, monospace',
                  border: '1px solid rgba(52,211,153,0.35)',
                  color: '#6ee7b7',
                  background: 'rgba(52,211,153,0.10)',
                }}
              >
                PII scrubbed
              </span>
            </Show>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close trace viewer"
            style={{
              padding: '4px 8px',
              border: '1px solid rgba(255,255,255,0.12)',
              'border-radius': '4px',
              background: 'rgba(255,255,255,0.05)',
              color: '#9ca3af',
              cursor: 'pointer',
            }}
          >
            ✕
          </button>
        </div>

        <div
          style={{
            flex: '1',
            overflow: 'auto',
            padding: '16px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '16px',
          }}
        >
          <Show when={loading()}>
            <div style={{ color: '#9ca3af', 'font-size': '12px' }}>Loading trace…</div>
          </Show>
          <Show when={error()}>
            <div
              role="alert"
              style={{
                color: '#fecaca',
                'font-size': '12px',
                padding: '8px',
                border: '1px solid rgba(248,113,113,0.35)',
                'border-radius': '6px',
                background: 'rgba(248,113,113,0.10)',
              }}
            >
              {error()}
            </div>
          </Show>

          <Show when={score()}>
            {(s) => (
              <>
                <div
                  style={{
                    display: 'flex',
                    gap: '12px',
                    'align-items': 'center',
                    padding: '12px',
                    border: '1px solid rgba(255,255,255,0.08)',
                    'border-radius': '8px',
                    background: scoreBg(s().score),
                  }}
                >
                  <div
                    style={{
                      width: '52px',
                      height: '52px',
                      'border-radius': '6px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'center',
                      'font-weight': '800',
                      'font-size': '18px',
                      'font-family': 'ui-monospace, monospace',
                      color: '#07090e',
                      background: scoreColor(s().score),
                      'flex-shrink': '0',
                    }}
                  >
                    {s().score}
                  </div>
                  <div style={{ flex: '1', 'min-width': '0' }}>
                    <div style={{ 'font-weight': '700', 'font-size': '12px' }}>
                      Mira Score — {s().score}/100
                    </div>
                    <div
                      style={{
                        'font-size': '11px',
                        color: '#9ca3af',
                        'line-height': '1.5',
                      }}
                    >
                      {s().success ? '✓ success' : '✗ failed'} · {s().toolCalls} tool calls ·{' '}
                      {s().toolErrors} errors · {s().doomLoops} doom loops · {s().memoryHits} memory
                      hits
                    </div>
                    <div style={{ 'font-size': '11px', color: '#6b7280', 'font-family': 'ui-monospace, monospace' }}>
                      ${Number(s().costUSD ?? s().cost ?? 0).toFixed(4)} · {s().model} ·{' '}
                      {s().durationMs}ms · {s().steps} steps
                    </div>
                  </div>
                </div>

                <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '8px' }}>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid rgba(255,255,255,0.08)',
                      'border-radius': '6px',
                      background: '#0d1118',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '10px',
                        color: '#6b7280',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Cost
                    </div>
                    <div
                      style={{
                        'font-family': 'ui-monospace, monospace',
                        'font-size': '12px',
                        'font-weight': '600',
                      }}
                    >
                      ${Number(s().costUSD ?? s().cost ?? 0).toFixed(4)}
                    </div>
                    <div style={{ 'font-size': '10px', color: '#9ca3af', 'font-family': 'ui-monospace, monospace' }}>
                      {s().totalTokensIn} in / {s().totalTokensOut} out
                    </div>
                  </div>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid rgba(255,255,255,0.08)',
                      'border-radius': '6px',
                      background: '#0d1118',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '10px',
                        color: '#6b7280',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Latency
                    </div>
                    <div
                      style={{
                        'font-family': 'ui-monospace, monospace',
                        'font-size': '12px',
                        'font-weight': '600',
                      }}
                    >
                      {s().durationMs}ms
                    </div>
                    <div style={{ 'font-size': '10px', color: '#9ca3af' }}>{s().model}</div>
                  </div>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid rgba(255,255,255,0.08)',
                      'border-radius': '6px',
                      background: '#0d1118',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '10px',
                        color: '#6b7280',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Tool calls
                    </div>
                    <div
                      style={{
                        'font-family': 'ui-monospace, monospace',
                        'font-size': '12px',
                        'font-weight': '600',
                      }}
                    >
                      {s().toolCalls}{' '}
                      <span
                        style={{
                          color: s().toolErrors ? '#fca5a5' : '#9ca3af',
                          'font-weight': '400',
                        }}
                      >
                        ({s().toolErrors} errors)
                      </span>
                    </div>
                    <div style={{ 'font-size': '10px', color: '#9ca3af' }}>
                      {s().doomLoops} doom loops
                    </div>
                  </div>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid rgba(255,255,255,0.08)',
                      'border-radius': '6px',
                      background: '#0d1118',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '10px',
                        color: '#6b7280',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Memory
                    </div>
                    <div
                      style={{
                        'font-family': 'ui-monospace, monospace',
                        'font-size': '12px',
                        'font-weight': '600',
                      }}
                    >
                      {s().memoryHits} hits
                    </div>
                    <div style={{ 'font-size': '10px', color: '#9ca3af' }}>knowledge graph</div>
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                    padding: '10px',
                    border: '1px solid rgba(255,255,255,0.08)',
                    'border-radius': '6px',
                    background: '#0d1118',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': '11px',
                    }}
                  >
                    <span style={{ color: '#6b7280', 'min-width': '72px' }}>Trace ID</span>
                    <code
                      style={{
                        flex: '1',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                        'font-size': '10px',
                        background: 'rgba(0,0,0,0.35)',
                        padding: '2px 6px',
                        'border-radius': '4px',
                        border: '1px solid rgba(255,255,255,0.08)',
                      }}
                    >
                      {selectedGenAiTrace()?.traceId ?? s().traceId}
                    </code>
                    <button
                      type="button"
                      onClick={() => copy(selectedGenAiTrace()?.traceId ?? s().traceId, 'traceId')}
                      style={{
                        padding: '2px 6px',
                        'font-size': '10px',
                        border: '1px solid rgba(255,255,255,0.12)',
                        'border-radius': '4px',
                        background: 'rgba(255,255,255,0.06)',
                        color: '#9ca3af',
                        cursor: 'pointer',
                      }}
                    >
                      {copied() === 'traceId' ? '✓' : 'copy'}
                    </button>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': '11px',
                    }}
                  >
                    <span style={{ color: '#6b7280', 'min-width': '72px' }}>Span ID</span>
                    <code
                      style={{
                        flex: '1',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                        'font-size': '10px',
                        background: 'rgba(0,0,0,0.35)',
                        padding: '2px 6px',
                        'border-radius': '4px',
                        border: '1px solid rgba(255,255,255,0.08)',
                      }}
                    >
                      {s().spanId}
                    </code>
                    <button
                      type="button"
                      onClick={() => copy(s().spanId, 'spanId')}
                      style={{
                        padding: '2px 6px',
                        'font-size': '10px',
                        border: '1px solid rgba(255,255,255,0.12)',
                        'border-radius': '4px',
                        background: 'rgba(255,255,255,0.06)',
                        color: '#9ca3af',
                        cursor: 'pointer',
                      }}
                    >
                      {copied() === 'spanId' ? '✓' : 'copy'}
                    </button>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': '11px',
                    }}
                  >
                    <span style={{ color: '#6b7280', 'min-width': '72px' }}>Request ID</span>
                    <code
                      style={{
                        flex: '1',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                        'font-size': '10px',
                        background: 'rgba(0,0,0,0.35)',
                        padding: '2px 6px',
                        'border-radius': '4px',
                        border: '1px solid rgba(255,255,255,0.08)',
                      }}
                    >
                      {s().requestId || '—'}
                    </code>
                    <Show when={s().requestId}>
                      <button
                        type="button"
                        onClick={() => copy(s().requestId, 'requestId')}
                        style={{
                          padding: '2px 6px',
                          'font-size': '10px',
                          border: '1px solid rgba(255,255,255,0.12)',
                          'border-radius': '4px',
                          background: 'rgba(255,255,255,0.06)',
                          color: '#9ca3af',
                          cursor: 'pointer',
                        }}
                      >
                        {copied() === 'requestId' ? '✓' : 'copy'}
                      </button>
                    </Show>
                  </div>
                </div>
              </>
            )}
          </Show>

          <Show when={selectedGenAiTrace()}>
            {(gt) => (
              <div
                style={{
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '8px',
                  padding: '10px 12px',
                  border: '1px solid rgba(229,184,66,0.35)',
                  'border-radius': '6px',
                  background: '#0d1118',
                  'font-size': '11px',
                }}
              >
                <div style={{ 'font-weight': '700', color: '#f5d77f' }}>
                  GenAI Deterministic Replay
                </div>
                <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                  <input
                    type="text"
                    value={overrideModel()}
                    onInput={(e) => setOverrideModel(e.currentTarget.value)}
                    placeholder={`Override model (default: ${gt().model})`}
                    aria-label="Replay model override"
                    style={{
                      flex: '1',
                      'min-width': '180px',
                      padding: '5px 8px',
                      'border-radius': '4px',
                      border: '1px solid rgba(255,255,255,0.12)',
                      background: '#07090e',
                      color: '#e5e7eb',
                      'font-size': '11px',
                      'font-family': 'ui-monospace, monospace',
                    }}
                  />
                  <button
                    type="button"
                    disabled={replaying() || !gt().hasReplaySnapshot}
                    onClick={() => void runReplay()}
                    style={{
                      padding: '5px 12px',
                      'border-radius': '4px',
                      border: '1px solid rgba(229,184,66,0.5)',
                      background: 'rgba(229,184,66,0.16)',
                      color: '#f5d77f',
                      'font-weight': '600',
                      cursor: replaying() ? 'wait' : 'pointer',
                    }}
                  >
                    {replaying() ? 'Replaying…' : 'Replay Trace'}
                  </button>
                </div>
                <Show when={replayReport()}>
                  {(rep) => (
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '4px',
                        'padding-top': '6px',
                        'border-top': '1px solid rgba(255,255,255,0.08)',
                        'font-family': 'ui-monospace, monospace',
                      }}
                    >
                      <div style={{ color: rep().deterministicMatch ? '#6ee7b7' : '#fbbf24' }}>
                        {rep().deterministicMatch ? '✓ deterministic match' : '⚠ diverged'} ·{' '}
                        {rep().originalModel} → {rep().replayModel} · $
                        {rep().originalCostUSD.toFixed(4)} → ${rep().projectedCostUSD.toFixed(4)}
                      </div>
                      <For each={rep().steps.slice(0, 6)}>
                        {(st) => (
                          <div style={{ display: 'flex', 'justify-content': 'space-between', color: '#9ca3af' }}>
                            <span>
                              #{st.step} {st.tool}
                            </span>
                            <span>
                              {st.durationMs}ms · {st.isError ? 'err' : 'ok'}
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>

          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <div style={{ 'font-weight': '600', 'font-size': '12px' }}>
              Spans · {waterfallBounds().spans.length}{' '}
              <span style={{ color: '#6b7280', 'font-weight': '400', 'font-size': '11px' }}>
                (GenAI & tool waterfall)
              </span>
            </div>
            <Show when={waterfallBounds().spans.length === 0}>
              <div
                style={{
                  color: '#9ca3af',
                  'font-size': '11px',
                  padding: '8px',
                  border: '1px dashed rgba(255,255,255,0.12)',
                  'border-radius': '6px',
                }}
              >
                No spans yet — run a prompt to generate a trace.
              </div>
            </Show>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '6px',
                'max-height': '220px',
                overflow: 'auto',
                padding: '2px',
              }}
            >
              <For each={waterfallBounds().spans.slice(0, 50)}>
                {(sp) => {
                  const bounds = waterfallBounds()
                  const leftPct = Math.max(
                    0,
                    Math.min(96, ((sp.startMs - bounds.start) / bounds.totalMs) * 100),
                  )
                  const widthPct = Math.max(
                    3,
                    Math.min(100 - leftPct, (sp.durationMs / bounds.totalMs) * 100),
                  )
                  return (
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '4px',
                        padding: '6px 8px',
                        border: '1px solid rgba(255,255,255,0.08)',
                        'border-radius': '6px',
                        background:
                          sp.status === 'error'
                            ? 'rgba(248,113,113,0.08)'
                            : '#0d1118',
                        'font-size': '11px',
                      }}
                    >
                      <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                        <span
                          style={{
                            width: '7px',
                            height: '7px',
                            'border-radius': '2px',
                            background: sp.status === 'error' ? '#f87171' : '#34d399',
                            'flex-shrink': '0',
                          }}
                        />
                        <span
                          style={{
                            'font-family': 'ui-monospace, monospace',
                            'font-weight': '600',
                            'min-width': '0',
                            flex: '1',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {sp.name}
                        </span>
                        <span
                          style={{
                            color: '#9ca3af',
                            'font-family': 'ui-monospace, monospace',
                            'font-size': '10px',
                          }}
                        >
                          {sp.durationMs}ms
                        </span>
                        <span
                          style={{
                            color: sp.status === 'error' ? '#fca5a5' : '#6b7280',
                            'font-size': '10px',
                          }}
                        >
                          {sp.status}
                        </span>
                      </div>
                      <div
                        style={{
                          position: 'relative',
                          height: '4px',
                          background: 'rgba(255,255,255,0.06)',
                          'border-radius': '2px',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            position: 'absolute',
                            top: '0',
                            bottom: '0',
                            left: `${leftPct}%`,
                            width: `${widthPct}%`,
                            background: sp.status === 'error' ? '#f87171' : '#e5b842',
                            'border-radius': '2px',
                          }}
                        />
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </div>

          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                gap: '8px',
              }}
            >
              <div style={{ 'font-weight': '600', 'font-size': '12px' }}>
                DAG runs · {(jobs() ?? []).length}{' '}
                <span style={{ color: '#6b7280', 'font-weight': '400', 'font-size': '11px' }}>
                  (waves + nodes)
                </span>
              </div>
              <Show when={runningJobs().length > 0}>
                <button
                  type="button"
                  onClick={() => void cancelAll()}
                  disabled={cancelling() === 'all'}
                  aria-label={`Cancel all running DAG nodes (${runningJobs().length} running)`}
                  style={{
                    padding: '4px 10px',
                    'font-size': '11px',
                    border: '1px solid rgba(248,113,113,0.35)',
                    'border-radius': '4px',
                    background: 'rgba(248,113,113,0.10)',
                    color: '#fca5a5',
                    cursor: cancelling() === 'all' ? 'not-allowed' : 'pointer',
                  }}
                >
                  {cancelling() === 'all' ? 'Cancelling…' : `Cancel all (${runningJobs().length})`}
                </button>
              </Show>
            </div>
            <Show when={jobsLoaded() && (jobs() ?? []).length === 0}>
              <div
                style={{
                  color: '#9ca3af',
                  'font-size': '11px',
                  padding: '8px',
                  border: '1px dashed rgba(255,255,255,0.12)',
                  'border-radius': '6px',
                }}
              >
                No DAG runs yet.
              </div>
            </Show>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '6px',
                'max-height': '220px',
                overflow: 'auto',
                padding: '2px',
              }}
              role="list"
              aria-label="DAG nodes"
            >
              <For each={jobs() ?? []}>
                {(job) => (
                  <div
                    role="listitem"
                    style={{
                      display: 'flex',
                      gap: '8px',
                      'align-items': 'center',
                      padding: '6px 8px',
                      border: '1px solid rgba(255,255,255,0.08)',
                      'border-radius': '6px',
                      background:
                        job.status === 'failed'
                          ? 'rgba(248,113,113,0.08)'
                          : '#0d1118',
                      'font-size': '11px',
                    }}
                  >
                    <span
                      style={{
                        width: '7px',
                        height: '7px',
                        'border-radius': '2px',
                        background: dagDot(job.status),
                        'flex-shrink': '0',
                      }}
                      aria-hidden="true"
                    />
                    <span style={{ 'min-width': '0', flex: '1', overflow: 'hidden' }}>
                      <span
                        style={{
                          display: 'flex',
                          gap: '6px',
                          'align-items': 'center',
                          'min-width': '0',
                        }}
                      >
                        <span
                          style={{
                            'font-family': 'ui-monospace, monospace',
                            'font-weight': '600',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {taskIDOf(job)}
                        </span>
                        <span
                          style={{
                            color: '#6b7280',
                            'font-size': '10px',
                            'flex-shrink': '0',
                          }}
                        >
                          {job.agent ?? 'general'}
                        </span>
                        <span
                          style={{
                            padding: '1px 6px',
                            'border-radius': '4px',
                            'font-size': '10px',
                            'font-weight': '600',
                            background:
                              job.status === 'running'
                                ? 'rgba(229,184,66,0.15)'
                                : job.status === 'completed'
                                  ? 'rgba(52,211,153,0.15)'
                                  : job.status === 'failed'
                                    ? 'rgba(248,113,113,0.15)'
                                    : 'rgba(255,255,255,0.06)',
                            color:
                              job.status === 'running'
                                ? '#f5d77f'
                                : job.status === 'completed'
                                  ? '#6ee7b7'
                                  : job.status === 'failed'
                                    ? '#fca5a5'
                                    : '#9ca3af',
                            border: `1px solid ${job.status === 'running' ? 'rgba(229,184,66,0.35)' : job.status === 'completed' ? 'rgba(52,211,153,0.25)' : 'rgba(255,255,255,0.08)'}`,
                            'flex-shrink': '0',
                          }}
                        >
                          {job.status}
                        </span>
                      </span>
                      <span
                        style={{
                          display: 'block',
                          color: '#9ca3af',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                          'font-size': '10px',
                          'margin-top': '2px',
                        }}
                      >
                        {previewOf(job)}
                      </span>
                    </span>
                    <Show when={job.status === 'running'}>
                      <button
                        type="button"
                        onClick={() => void cancelOne(job.id)}
                        disabled={cancelling() === job.id}
                        aria-label={`Cancel DAG node ${taskIDOf(job)}`}
                        style={{
                          padding: '4px 8px',
                          'font-size': '11px',
                          border: '1px solid rgba(248,113,113,0.35)',
                          'border-radius': '4px',
                          background: 'rgba(248,113,113,0.10)',
                          color: '#fca5a5',
                          cursor: cancelling() === job.id ? 'not-allowed' : 'pointer',
                          'flex-shrink': '0',
                        }}
                      >
                        {cancelling() === job.id ? '…' : '✕ cancel'}
                      </button>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </div>

          <Show
            when={
              (score()?.toolMetrics?.length ?? 0) > 0 || (trace()?.toolMetrics?.length ?? 0) > 0
            }
          >
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
              <div style={{ 'font-weight': '600', 'font-size': '12px' }}>Tool calls</div>
              <div
                style={{
                  overflow: 'auto',
                  border: '1px solid rgba(255,255,255,0.08)',
                  'border-radius': '6px',
                }}
              >
                <table
                  style={{
                    width: '100%',
                    'border-collapse': 'collapse',
                    'font-size': '11px',
                  }}
                >
                  <thead>
                    <tr style={{ background: '#0d1118', 'text-align': 'left' }}>
                      <th
                        style={{
                          padding: '6px 8px',
                          'border-bottom': '1px solid rgba(255,255,255,0.08)',
                          color: '#6b7280',
                          'font-weight': '600',
                        }}
                      >
                        Tool
                      </th>
                      <th
                        style={{
                          padding: '6px 8px',
                          'border-bottom': '1px solid rgba(255,255,255,0.08)',
                          color: '#6b7280',
                          'font-weight': '600',
                        }}
                      >
                        Latency
                      </th>
                      <th
                        style={{
                          padding: '6px 8px',
                          'border-bottom': '1px solid rgba(255,255,255,0.08)',
                          color: '#6b7280',
                          'font-weight': '600',
                        }}
                      >
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={(score()?.toolMetrics ?? trace()?.toolMetrics ?? []).slice(0, 20)}>
                      {(m) => (
                        <tr style={{ 'border-bottom': '1px solid rgba(255,255,255,0.06)' }}>
                          <td style={{ padding: '6px 8px', 'font-family': 'ui-monospace, monospace' }}>
                            {m.tool}
                          </td>
                          <td style={{ padding: '6px 8px', 'font-family': 'ui-monospace, monospace' }}>
                            {m.durationMs}ms
                          </td>
                          <td style={{ padding: '6px 8px' }}>
                            <span
                              style={{
                                padding: '1px 6px',
                                'border-radius': '4px',
                                'font-size': '10px',
                                'font-weight': '600',
                                'font-family': 'ui-monospace, monospace',
                                background: m.isError
                                  ? 'rgba(248,113,113,0.15)'
                                  : 'rgba(52,211,153,0.15)',
                                color: m.isError ? '#fca5a5' : '#6ee7b7',
                                border: `1px solid ${m.isError ? 'rgba(248,113,113,0.35)' : 'rgba(52,211,153,0.35)'}`,
                              }}
                            >
                              {m.isError ? `error${m.errorKind ? `: ${m.errorKind}` : ''}` : 'ok'}
                            </span>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>
          </Show>

          <Show when={!loading() && !score() && !error()}>
            <div
              style={{
                color: '#9ca3af',
                'font-size': '12px',
                padding: '12px',
                border: '1px dashed rgba(255,255,255,0.12)',
                'border-radius': '6px',
                'text-align': 'center',
              }}
            >
              No trace for this session yet. Send a prompt to generate a score.
            </div>
          </Show>
        </div>

        <div
          style={{
            padding: '10px 16px',
            'border-top': '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            gap: '8px',
            'justify-content': 'flex-end',
            'flex-shrink': '0',
          }}
        >
          <button
            type="button"
            onClick={props.onClose}
            style={{
              padding: '6px 12px',
              border: '1px solid rgba(255,255,255,0.12)',
              'border-radius': '4px',
              background: 'rgba(255,255,255,0.06)',
              color: '#e5e7eb',
              cursor: 'pointer',
            }}
          >
            Close
          </button>
        </div>
      </div>
    </Show>
  )
}
