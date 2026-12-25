/**
 * TraceViewer — per-session trace drawer (GenAI telemetry, spans waterfall & deterministic replay)
 *
 * Shows: Mira Score hero, cost/tokens/latency grid, trace IDs, GenAI telemetry replay panel
 * (with model override cost delta projection), proportional OTel/tool span waterfall,
 * subagent DAG runs, and tool metrics table.
 */

import { createSignal, createEffect, createMemo, Show, For, onCleanup } from 'solid-js'
import {
  api,
  type GenAITraceSummary,
  type Job,
  type JsonValue,
  type TraceReplayReport,
} from '../api/client'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { toast } from './Toast'

type ScoreData = {
  sessionID: string
  score: number
  cost: number
  costUSD: number
  doomLoops: number
  toolErrors: number
  memoryHits: number
  traceId: string
  spanId: string
  requestId: string
  durationMs: number
  model: string
  toolCalls: number
  steps: number
  totalTokensIn: number
  totalTokensOut: number
  success: boolean
  toolMetrics?: Array<{
    tool: string
    durationMs: number
    isError: boolean
    errorKind?: string
    timestamp: number
  }>
}

type TraceData = {
  sessionID: string
  requestId: string
  traceId: string
  spanId: string
  durationMs: number
  model: string
  toolCalls: number
  toolErrors: number
  doomLoops: number
  spans: Array<{
    name: string
    traceId: string
    spanId: string
    startMs: number
    endMs?: number
    durationMs?: number
    status: string
    attributes: Record<string, JsonValue>
  }>
  toolMetrics: Array<{
    tool: string
    durationMs: number
    isError: boolean
    errorKind?: string
    timestamp: number
    sessionID: string
  }>
  metric: unknown
}

function scoreColor(score: number): string {
  if (score >= 80) return 'var(--ok)'
  if (score >= 60) return 'var(--warn)'
  return 'var(--danger)'
}

export function TraceViewer(props: {
  sessionID: string | null
  open: boolean
  onClose: () => void
}) {
  const [score, setScore] = createSignal<ScoreData | null>(null)
  const [trace, setTrace] = createSignal<TraceData | null>(null)
  const [genAiTraces, setGenAiTraces] = createSignal<GenAITraceSummary[]>([])
  const [selectedGenAiId, setSelectedGenAiId] = createSignal<string>('')
  const [overrideModel, setOverrideModel] = createSignal<string>('')
  const [replaying, setReplaying] = createSignal(false)
  const [replayReport, setReplayReport] = createSignal<TraceReplayReport | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [copied, setCopied] = createSignal<string | null>(null)

  let drawerRef: HTMLDivElement | undefined
  useFocusTrap(
    () => props.open,
    () => drawerRef,
    props.onClose,
  )

  const [jobs, setJobs] = createSignal<Job[] | null>(null)
  const [jobsLoaded, setJobsLoaded] = createSignal(false)
  const [cancelling, setCancelling] = createSignal<string | null>(null)

  createEffect(() => {
    const id = props.sessionID
    if (!props.open || !id) {
      setJobs(null)
      setJobsLoaded(false)
      return
    }
    let stopped = false
    let timer: number | undefined
    const fetchJobs = async () => {
      try {
        const list: Job[] = await api.listJobs(id)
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
    timer = window.setInterval(fetchJobs, 3000)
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
    if (status === 'running') return 'var(--warn)'
    if (status === 'completed') return 'var(--ok)'
    if (status === 'failed') return 'var(--danger)'
    return 'var(--fg-faint)'
  }

  function dagTagClass(status: Job['status']): string {
    if (status === 'running') return 'mira-trace-status-tag mira-trace-status-tag-warn'
    if (status === 'completed') return 'mira-trace-status-tag mira-trace-status-tag-ok'
    if (status === 'failed') return 'mira-trace-status-tag mira-trace-status-tag-err'
    return 'mira-trace-status-tag'
  }

  async function cancelOne(jobID: string) {
    setCancelling(jobID)
    try {
      const updated = await api.cancelJob(jobID)
      setJobs((js) => (js ?? []).map((j) => (j.id === jobID ? updated : j)))
      toast.success('Job cancelled')
    } catch (e) {
      toast.error(`Cancel failed: ${(e as Error).message}`)
    } finally {
      setCancelling(null)
    }
  }

  async function cancelAll() {
    const running = runningJobs()
    if (running.length === 0) return
    setCancelling('all')
    try {
      await Promise.all(running.map((j) => api.cancelJob(j.id).catch(() => null)))
      const id = props.sessionID
      if (id) {
        const list = await api.listJobs(id).catch(() => null)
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
      api.getScore(id).catch((e) => {
        throw new Error(`score: ${String((e as Error).message)}`)
      }),
      api.getTrace(id).catch(() => null),
      api.listTelemetryTraces(id, 10).catch(() => ({ traces: [], count: 0 })),
    ])
      .then(([s, t, tel]) => {
        setScore(s as ScoreData)
        if (t) setTrace(t as TraceData)
        const list = tel?.traces ?? []
        setGenAiTraces(list)
        if (list.length > 0) {
          setSelectedGenAiId(list[0]!.traceId)
        }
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
      const end = Math.max(...gt.spans.map((sp) => sp.endMs ?? sp.startMs + (sp.durationMs ?? 1)))
      return {
        start,
        totalMs: Math.max(1, end - start),
        spans: gt.spans.map((sp) => ({
          name: sp.name,
          status: sp.status,
          startMs: sp.startMs,
          durationMs: sp.durationMs ?? Math.max(0, (sp.endMs ?? sp.startMs) - sp.startMs),
          model:
            typeof sp.attributes?.['gen_ai.request.model'] === 'string'
              ? String(sp.attributes['gen_ai.request.model'])
              : undefined,
        })),
      }
    }
    const lt = trace()
    if (!lt || lt.spans.length === 0) return { start: 0, totalMs: 1, spans: [] }
    const start = Math.min(...lt.spans.map((sp) => sp.startMs))
    const end = Math.max(...lt.spans.map((sp) => sp.endMs ?? sp.startMs + (sp.durationMs ?? 1)))
    return {
      start,
      totalMs: Math.max(1, end - start),
      spans: lt.spans.map((sp) => ({
        name: sp.name,
        status: sp.status,
        startMs: sp.startMs,
        durationMs: sp.durationMs ?? Math.max(0, (sp.endMs ?? sp.startMs) - sp.startMs),
        model: undefined,
      })),
    }
  })

  async function runReplay() {
    const gt = selectedGenAiTrace()
    if (!gt) return
    setReplaying(true)
    try {
      const modelArg = overrideModel().trim() || undefined
      const report = await api.replayTrace(gt.traceId, modelArg)
      setReplayReport(report)
      toast.success(
        report.deterministicMatch
          ? `Replay verified (${report.totalSteps} steps)`
          : 'Replay completed with divergence',
      )
    } catch (e) {
      toast.error(`Replay failed: ${(e as Error).message}`)
    } finally {
      setReplaying(false)
    }
  }

  function copy(text: string, label: string) {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(label)
        setTimeout(() => setCopied(null), 1500)
      })
      .catch(() => {})
  }

  return (
    <Show when={props.open}>
      <div
        onClick={props.onClose}
        style={{
          position: 'fixed',
          inset: '0',
          background: 'rgba(0,0,0,0.45)',
          'z-index': 'var(--z-scrim)',
        }}
        aria-hidden="true"
      />
      <div
        ref={drawerRef}
        role="dialog"
        aria-label="Trace viewer"
        aria-modal="true"
        style={{
          position: 'fixed',
          top: '0',
          right: '0',
          bottom: '0',
          width: 'min(580px, 92vw)',
          background: 'var(--bg-surface)',
          'border-left': '1px solid var(--border)',
          'box-shadow': 'var(--shadow-pop)',
          'z-index': 'var(--z-drawer)',
          display: 'flex',
          'flex-direction': 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            padding: '12px 16px',
            'border-bottom': '1px solid var(--border)',
            'flex-shrink': '0',
          }}
        >
          <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
            <span style={{ 'font-weight': '700', 'font-size': 'var(--fs-md)' }}>
              Trace & Replay
            </span>
            <Show when={props.sessionID}>
              <span
                class="mira-meta-inline"
                style={{
                  'max-width': '16ch',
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
                class="mira-trace-status-tag mira-trace-status-tag-ok"
                title="PII & credentials redacted before persistence"
              >
                PII scrubbed
              </span>
            </Show>
          </div>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={props.onClose}
            aria-label="Close trace viewer"
            style={{
              padding: '4px 8px',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-sm)',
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
            <div style={{ color: 'var(--fg-muted)', 'font-size': 'var(--fs-sm)' }}>
              Loading trace…
            </div>
          </Show>
          <Show when={error()}>
            <div
              role="alert"
              style={{
                color: 'var(--danger)',
                'font-size': 'var(--fs-sm)',
                padding: '8px',
                border: '1px solid var(--danger)',
                'border-radius': 'var(--r-md)',
                background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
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
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-lg)',
                    background: 'var(--bg-app)',
                  }}
                >
                  <div
                    class="tabular-nums"
                    style={{
                      width: '52px',
                      height: '52px',
                      'border-radius': 'var(--r-md)',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'center',
                      'font-weight': '800',
                      'font-size': '18px',
                      'font-family': 'var(--font-mono)',
                      color: 'var(--on-accent)',
                      background: scoreColor(s().score),
                      'flex-shrink': '0',
                    }}
                  >
                    {s().score}
                  </div>
                  <div style={{ flex: '1', 'min-width': '0' }}>
                    <div style={{ 'font-weight': '700', 'font-size': 'var(--fs-sm)' }}>
                      Mira Score — {s().score}/100
                    </div>
                    <div
                      class="tabular-nums"
                      style={{
                        'font-size': 'var(--fs-xs)',
                        color: 'var(--fg-muted)',
                        'line-height': '1.5',
                      }}
                    >
                      {s().success ? '✓ success' : '✗ failed'} · {s().toolCalls} tool calls ·{' '}
                      {s().toolErrors} errors · {s().doomLoops} doom loops · {s().memoryHits} memory
                      hits
                    </div>
                    <div class="mira-meta-inline">
                      ${Number(s().costUSD ?? s().cost ?? 0).toFixed(4)} · {s().model} ·{' '}
                      {s().durationMs}ms · {s().steps} steps
                    </div>
                  </div>
                </div>

                <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '8px' }}>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-md)',
                      background: 'var(--bg-app)',
                    }}
                  >
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Cost
                    </div>
                    <div
                      class="tabular-nums"
                      style={{
                        'font-family': 'var(--font-mono)',
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                      }}
                    >
                      ${Number(s().costUSD ?? s().cost ?? 0).toFixed(4)}
                    </div>
                    <div class="mira-meta-inline">
                      {s().totalTokensIn} in / {s().totalTokensOut} out
                    </div>
                  </div>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-md)',
                      background: 'var(--bg-app)',
                    }}
                  >
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Latency
                    </div>
                    <div
                      class="tabular-nums"
                      style={{
                        'font-family': 'var(--font-mono)',
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                      }}
                    >
                      {s().durationMs}ms
                    </div>
                    <div class="mira-meta-inline">{s().model}</div>
                  </div>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-md)',
                      background: 'var(--bg-app)',
                    }}
                  >
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Tool calls
                    </div>
                    <div
                      class="tabular-nums"
                      style={{
                        'font-family': 'var(--font-mono)',
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                      }}
                    >
                      {s().toolCalls}{' '}
                      <span
                        style={{
                          color: s().toolErrors ? 'var(--danger)' : 'var(--fg-muted)',
                          'font-weight': '400',
                        }}
                      >
                        ({s().toolErrors} errors)
                      </span>
                    </div>
                    <div class="mira-meta-inline">{s().doomLoops} doom loops</div>
                  </div>
                  <div
                    style={{
                      padding: '8px 10px',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-md)',
                      background: 'var(--bg-app)',
                    }}
                  >
                    <div
                      style={{
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-faint)',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Memory
                    </div>
                    <div
                      class="tabular-nums"
                      style={{
                        'font-family': 'var(--font-mono)',
                        'font-size': 'var(--fs-sm)',
                        'font-weight': '600',
                      }}
                    >
                      {s().memoryHits} hits
                    </div>
                    <div class="mira-meta-inline">knowledge graph</div>
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                    padding: '10px',
                    border: '1px solid var(--border)',
                    'border-radius': 'var(--r-md)',
                    background: 'var(--bg-app)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    <span style={{ color: 'var(--fg-faint)', 'min-width': '72px' }}>Trace ID</span>
                    <code
                      style={{
                        flex: '1',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                        'font-size': 'var(--fs-2xs)',
                        background: 'var(--bg-surface)',
                        padding: '2px 6px',
                        'border-radius': '4px',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {selectedGenAiTrace()?.traceId ?? s().traceId}
                    </code>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => copy(selectedGenAiTrace()?.traceId ?? s().traceId, 'traceId')}
                      style={{
                        padding: '2px 6px',
                        'font-size': 'var(--fs-2xs)',
                        border: '1px solid var(--border)',
                        'border-radius': '4px',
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
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    <span style={{ color: 'var(--fg-faint)', 'min-width': '72px' }}>Span ID</span>
                    <code
                      style={{
                        flex: '1',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                        'font-size': 'var(--fs-2xs)',
                        background: 'var(--bg-surface)',
                        padding: '2px 6px',
                        'border-radius': '4px',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {s().spanId}
                    </code>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => copy(s().spanId, 'spanId')}
                      style={{
                        padding: '2px 6px',
                        'font-size': 'var(--fs-2xs)',
                        border: '1px solid var(--border)',
                        'border-radius': '4px',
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
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    <span style={{ color: 'var(--fg-faint)', 'min-width': '72px' }}>
                      Request ID
                    </span>
                    <code
                      style={{
                        flex: '1',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                        'font-size': 'var(--fs-2xs)',
                        background: 'var(--bg-surface)',
                        padding: '2px 6px',
                        'border-radius': '4px',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {s().requestId || '—'}
                    </code>
                    <Show when={s().requestId}>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={() => copy(s().requestId, 'requestId')}
                        style={{
                          padding: '2px 6px',
                          'font-size': 'var(--fs-2xs)',
                          border: '1px solid var(--border)',
                          'border-radius': '4px',
                        }}
                      >
                        {copied() === 'requestId' ? '✓' : 'copy'}
                      </button>
                    </Show>
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    gap: '8px',
                    'align-items': 'center',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)' }}>
                    PR badge:
                  </span>
                  <img
                    src={api.getScoreBadgeUrl(s().sessionID)}
                    alt={`Mira Score ${s().score}/100`}
                    style={{ height: '20px', 'border-radius': '3px' }}
                  />
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() =>
                      copy(`![Mira Score](${api.getScoreBadgeUrl(s().sessionID)})`, 'badge')
                    }
                    style={{
                      padding: '2px 6px',
                      'font-size': 'var(--fs-2xs)',
                      border: '1px solid var(--border)',
                      'border-radius': '4px',
                    }}
                  >
                    {copied() === 'badge' ? '✓ copied' : 'copy markdown'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => {
                      const md = `![Mira Score](https://img.shields.io/badge/Mira%20Score-${s().score}%2F100-${s().score >= 80 ? 'brightgreen' : s().score >= 60 ? 'yellow' : 'red'})`
                      copy(md, 'badge2')
                    }}
                    style={{
                      padding: '2px 6px',
                      'font-size': 'var(--fs-2xs)',
                      border: '1px solid var(--border)',
                      'border-radius': '4px',
                    }}
                  >
                    {copied() === 'badge2' ? '✓' : 'copy shields.io'}
                  </button>
                </div>
              </>
            )}
          </Show>

          {/* Deterministic Trace Replay & Cost Projection */}
          <Show when={selectedGenAiTrace()}>
            {(gt) => (
              <div class="mira-replay-panel">
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: '8px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span style={{ 'font-weight': '700', color: 'var(--fg)' }}>
                    GenAI Trace Replay
                  </span>
                  <Show when={genAiTraces().length > 1}>
                    <select
                      value={gt().traceId}
                      onChange={(e) => {
                        setSelectedGenAiId(e.currentTarget.value)
                        setReplayReport(null)
                      }}
                      aria-label="Select recorded GenAI trace"
                      style={{
                        padding: '3px 7px',
                        'border-radius': 'var(--r-sm)',
                        border: '1px solid var(--border)',
                        background: 'var(--bg-surface)',
                        color: 'var(--fg)',
                        'font-size': 'var(--fs-2xs)',
                        'font-family': 'var(--font-mono)',
                      }}
                    >
                      <For each={genAiTraces()}>
                        {(tr) => (
                          <option value={tr.traceId}>
                            {tr.traceId.slice(0, 12)} · {tr.model} · ${tr.costUSD.toFixed(4)}
                          </option>
                        )}
                      </For>
                    </select>
                  </Show>
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: '8px',
                    'align-items': 'center',
                    'flex-wrap': 'wrap',
                  }}
                >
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
                      'border-radius': 'var(--r-sm)',
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      color: 'var(--fg)',
                      'font-size': 'var(--fs-xs)',
                      'font-family': 'var(--font-mono)',
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn-solid"
                    disabled={replaying() || !gt().hasReplaySnapshot}
                    onClick={() => void runReplay()}
                    style={{ padding: '5px 12px', 'font-size': 'var(--fs-xs)' }}
                  >
                    {replaying() ? 'Replaying…' : 'Replay Trace'}
                  </button>
                </div>
                <Show when={!gt().hasReplaySnapshot}>
                  <div class="mira-meta-inline">
                    Snapshot not captured for this trace — send a turn to capture a deterministic
                    replay bundle.
                  </div>
                </Show>
                <Show when={replayReport()}>
                  {(rep) => (
                    <div
                      class="tabular-nums"
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                        'padding-top': '6px',
                        'border-top': '1px solid var(--border)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          gap: '8px',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <span
                          class={
                            rep().deterministicMatch
                              ? 'mira-trace-status-tag mira-trace-status-tag-ok'
                              : 'mira-trace-status-tag mira-trace-status-tag-warn'
                          }
                        >
                          {rep().deterministicMatch ? 'deterministic match' : 'diverged'}
                        </span>
                        <span class="mira-meta-inline">
                          {rep().originalModel} → {rep().replayModel}
                        </span>
                        <span class="mira-meta-inline">
                          ${rep().originalCostUSD.toFixed(4)} → ${rep().projectedCostUSD.toFixed(4)}{' '}
                          ({rep().costDeltaUSD >= 0 ? '+' : ''}${rep().costDeltaUSD.toFixed(4)})
                        </span>
                      </div>
                      <For each={rep().steps.slice(0, 8)}>
                        {(st) => (
                          <div
                            class={
                              st.isError
                                ? 'mira-row-hairline mira-row-hairline-error'
                                : 'mira-row-hairline'
                            }
                          >
                            <span class="mira-meta-inline">#{st.step}</span>
                            <span
                              style={{
                                'font-family': 'var(--font-mono)',
                                'font-weight': '600',
                                flex: '1',
                              }}
                            >
                              {st.tool}
                            </span>
                            <span class="mira-meta-inline">{st.durationMs}ms</span>
                            <span
                              class={
                                st.isError
                                  ? 'mira-trace-status-tag mira-trace-status-tag-err'
                                  : 'mira-trace-status-tag mira-trace-status-tag-ok'
                              }
                            >
                              {st.isError ? 'error' : 'matched'}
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

          {/* Proportional OTel + GenAI span waterfall */}
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <div style={{ 'font-weight': '600', 'font-size': 'var(--fs-sm)' }}>
              Spans · {waterfallBounds().spans.length}{' '}
              <span class="mira-meta-inline">(GenAI & tool waterfall)</span>
            </div>
            <Show when={waterfallBounds().spans.length === 0}>
              <div
                style={{
                  color: 'var(--fg-muted)',
                  'font-size': 'var(--fs-xs)',
                  padding: '8px',
                  border: '1px dashed var(--border)',
                  'border-radius': 'var(--r-md)',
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
                'max-height': '240px',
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
                      class={
                        sp.status === 'error'
                          ? 'mira-row-hairline mira-row-hairline-error'
                          : 'mira-row-hairline'
                      }
                      style={{ 'flex-direction': 'column', 'align-items': 'stretch', gap: '2px' }}
                    >
                      <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                        <span
                          style={{
                            width: '7px',
                            height: '7px',
                            'border-radius': '2px',
                            background: sp.status === 'error' ? 'var(--danger)' : 'var(--ok)',
                            'flex-shrink': '0',
                          }}
                        />
                        <span
                          style={{
                            'font-family': 'var(--font-mono)',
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
                        <Show when={sp.model}>
                          <span class="mira-meta-inline">{sp.model}</span>
                        </Show>
                        <span class="mira-meta-inline">{sp.durationMs}ms</span>
                        <span
                          class={
                            sp.status === 'error'
                              ? 'mira-trace-status-tag mira-trace-status-tag-err'
                              : 'mira-trace-status-tag'
                          }
                        >
                          {sp.status}
                        </span>
                      </div>
                      <div class="mira-trace-waterfall-track" aria-hidden="true">
                        <div
                          class={
                            sp.status === 'error'
                              ? 'mira-trace-waterfall-fill mira-trace-waterfall-fill-error'
                              : 'mira-trace-waterfall-fill'
                          }
                          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                        />
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </div>

          {/* DAG / wave timeline */}
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                gap: '8px',
              }}
            >
              <div style={{ 'font-weight': '600', 'font-size': 'var(--fs-sm)' }}>
                DAG runs · {(jobs() ?? []).length}{' '}
                <span class="mira-meta-inline">(waves + nodes)</span>
              </div>
              <Show when={runningJobs().length > 0}>
                <button
                  type="button"
                  class="btn btn-danger-ghost"
                  onClick={() => void cancelAll()}
                  disabled={cancelling() === 'all'}
                  aria-label={`Cancel all running DAG nodes (${runningJobs().length} running)`}
                  style={{
                    padding: '4px 10px',
                    'font-size': 'var(--fs-xs)',
                    border: '1px solid var(--danger-border)',
                    'border-radius': 'var(--r-sm)',
                  }}
                >
                  {cancelling() === 'all' ? 'Cancelling…' : `Cancel all (${runningJobs().length})`}
                </button>
              </Show>
            </div>
            <Show when={jobsLoaded() && (jobs() ?? []).length === 0}>
              <div
                style={{
                  color: 'var(--fg-muted)',
                  'font-size': 'var(--fs-xs)',
                  padding: '8px',
                  border: '1px dashed var(--border)',
                  'border-radius': 'var(--r-md)',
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
                    class={
                      job.status === 'failed'
                        ? 'mira-row-hairline mira-row-hairline-error'
                        : 'mira-row-hairline'
                    }
                  >
                    <span
                      class={job.status === 'running' ? 'dot dot-pulse' : 'dot'}
                      style={{
                        width: '8px',
                        height: '8px',
                        'border-radius': '50%',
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
                            'font-family': 'var(--font-mono)',
                            'font-weight': '600',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {taskIDOf(job)}
                        </span>
                        <span class="mira-meta-inline" style={{ 'flex-shrink': '0' }}>
                          {job.agent ?? 'general'}
                        </span>
                        <span class={dagTagClass(job.status)} style={{ 'flex-shrink': '0' }}>
                          {job.status}
                        </span>
                      </span>
                      <span
                        style={{
                          display: 'block',
                          color: 'var(--fg-muted)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                          'font-size': 'var(--fs-2xs)',
                          'margin-top': '2px',
                        }}
                      >
                        {previewOf(job)}
                      </span>
                    </span>
                    <Show when={job.status === 'running'}>
                      <button
                        type="button"
                        class="btn btn-danger-ghost"
                        onClick={() => void cancelOne(job.id)}
                        disabled={cancelling() === job.id}
                        aria-label={`Cancel DAG node ${taskIDOf(job)}`}
                        style={{
                          padding: '4px 8px',
                          'font-size': 'var(--fs-xs)',
                          border: '1px solid var(--danger-border)',
                          'border-radius': 'var(--r-sm)',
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

          {/* tool metrics table */}
          <Show
            when={
              (score()?.toolMetrics?.length ?? 0) > 0 || (trace()?.toolMetrics?.length ?? 0) > 0
            }
          >
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
              <div style={{ 'font-weight': '600', 'font-size': 'var(--fs-sm)' }}>Tool calls</div>
              <div
                style={{
                  overflow: 'auto',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                }}
              >
                <table
                  class="tabular-nums"
                  style={{
                    width: '100%',
                    'border-collapse': 'collapse',
                    'font-size': 'var(--fs-xs)',
                  }}
                >
                  <thead>
                    <tr style={{ background: 'var(--bg-app)', 'text-align': 'left' }}>
                      <th
                        style={{
                          padding: '6px 8px',
                          'border-bottom': '1px solid var(--border)',
                          color: 'var(--fg-faint)',
                          'font-weight': '600',
                        }}
                      >
                        Tool
                      </th>
                      <th
                        style={{
                          padding: '6px 8px',
                          'border-bottom': '1px solid var(--border)',
                          color: 'var(--fg-faint)',
                          'font-weight': '600',
                        }}
                      >
                        Latency
                      </th>
                      <th
                        style={{
                          padding: '6px 8px',
                          'border-bottom': '1px solid var(--border)',
                          color: 'var(--fg-faint)',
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
                        <tr style={{ 'border-bottom': '1px solid var(--border)' }}>
                          <td style={{ padding: '6px 8px', 'font-family': 'var(--font-mono)' }}>
                            {m.tool}
                          </td>
                          <td style={{ padding: '6px 8px', 'font-family': 'var(--font-mono)' }}>
                            {m.durationMs}ms
                          </td>
                          <td style={{ padding: '6px 8px' }}>
                            <span
                              class={
                                m.isError
                                  ? 'mira-trace-status-tag mira-trace-status-tag-err'
                                  : 'mira-trace-status-tag mira-trace-status-tag-ok'
                              }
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
                color: 'var(--fg-muted)',
                'font-size': 'var(--fs-sm)',
                padding: '12px',
                border: '1px dashed var(--border)',
                'border-radius': 'var(--r-md)',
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
            'border-top': '1px solid var(--border)',
            display: 'flex',
            gap: '8px',
            'justify-content': 'flex-end',
            'flex-shrink': '0',
          }}
        >
          <button
            type="button"
            class="btn btn-ghost"
            onClick={props.onClose}
            style={{
              padding: '6px 12px',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
            }}
          >
            Close
          </button>
        </div>
      </div>
    </Show>
  )
}
