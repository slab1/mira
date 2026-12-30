/**
 * AutopilotView — TUI modal port of web/src/components/AutopilotPanel.tsx + EngineHealthPanel.tsx
 *
 * Exposes scheduler controls (Run cycle / Pause / Resume) & cycle feed,
 * inline workspace allocation & L5 lease creation/renewal/revocation,
 * pending patch diff review / approve / deny / copy PR,
 * canary rollouts & automated rollback indicators,
 * and per-engine health diagnostics + remediation hints with live WebSocket refresh.
 */

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { createSocket, rpc, type EngineHealthReport } from '../rpc/client'
import {
  createAutopilotController,
  deriveCanaryGateState,
  formatAutopilotTime,
  formatCanaryAttribution,
  formatCanaryDelta,
  formatCycleDuration,
  formatLeaseCountdown,
} from '../stores/autopilot'
import { toast } from './Toast'

type AutopilotTab = 'overview' | 'patches' | 'canaries' | 'engines'

const TTL_OPTIONS = [
  { label: '1h', ms: 60 * 60 * 1000 },
  { label: '4h', ms: 4 * 60 * 60 * 1000 },
  { label: '12h', ms: 12 * 60 * 60 * 1000 },
  { label: '24h', ms: 24 * 60 * 60 * 1000 },
]

function canaryColor(tone: 'ok' | 'warn' | 'danger' | 'muted'): string {
  if (tone === 'ok') return '#6ee7b7'
  if (tone === 'warn') return '#fcd34d'
  if (tone === 'danger') return '#fca5a5'
  return '#9ca3af'
}

function engineColor(status: EngineHealthReport['status']): string {
  if (status === 'healthy') return '#6ee7b7'
  if (status === 'unhealthy') return '#fca5a5'
  return '#fcd34d'
}

export default function AutopilotView(props: { open: boolean; onClose: () => void }) {
  const ctrl = createAutopilotController()
  const {
    delta,
    cycles,
    patches,
    leases,
    canaries,
    engines,
    engineReports,
    engineBenchmarks,
    assignedWorkspace,
    availableWorkspaces,
    repoPaths,
    assigningWorkspace,
    creatingWorkspace,
    renewingId,
    loading,
    error,
    notice,
    approving,
    denying,
    revoking,
    triggering,
    togglingPause,
    canaryBusyId,
    startingCanary,
    benchmarkingId,
    evolutionRoi,
    pruningCount,
    driftStatus,
    replayingDrift,
    exportingDpo,
    load,
    triggerCycle,
    togglePause,
    approve,
    deny,
    renewLease,
    revokeLease,
    assignWorkspace,
    createWorkspace,
    createMiraDevWorkspace,
    renewWorkspace,
    startCanary,
    promoteCanary,
    rollbackCanary,
    benchmarkEngine,
    replayDrift,
    exportDpo,
    handleBusEvent,
    statusLabel,
    isPaused,
    isRunning,
    nextRun,
    lastRun,
  } = ctrl

  const [tab, setTab] = createSignal<AutopilotTab>('overview')
  const [selectedWs, setSelectedWs] = createSignal('')
  const [baseBranch, setBaseBranch] = createSignal('')

  // Inline create workspace form
  const [createOpen, setCreateOpen] = createSignal(false)
  const [createMode, setCreateMode] = createSignal<'worktree' | 'l5'>('worktree')
  const [repoPathInput, setRepoPathInput] = createSignal('')
  const [l5BranchInput, setL5BranchInput] = createSignal('autopilot/self-improve')
  const [l5OptIn, setL5OptIn] = createSignal(false)
  const [ttlMs, setTtlMs] = createSignal(4 * 60 * 60 * 1000)

  // Patches diff & deny state
  const [expandedDiffId, setExpandedDiffId] = createSignal<string | null>(null)
  const [denyTargetId, setDenyTargetId] = createSignal<string | null>(null)
  const [denyReason, setDenyReason] = createSignal('')

  // Canary start state
  const [canaryCandidateId, setCanaryCandidateId] = createSignal('planning')
  const [canaryTraffic, setCanaryTraffic] = createSignal('5')

  // Engine expansion state
  const [expandedEngineId, setExpandedEngineId] = createSignal<string | null>(null)

  onMount(() => {
    if (props.open) void load()
    const sock = createSocket({
      event: (ev) => {
        if (props.open) handleBusEvent(ev)
      },
    })
    sock.connect()
    onCleanup(() => sock.disconnect())
  })

  let prevOpen = false
  createEffect(() => {
    const o = props.open
    if (o && !prevOpen) void load()
    prevOpen = o
  })

  createEffect(() => {
    const aw = assignedWorkspace()
    if (aw.baseBranch !== undefined && baseBranch() === '') {
      setBaseBranch(aw.baseBranch ?? '')
    }
    const paths = repoPaths()
    if (!repoPathInput() && paths.length > 0) {
      setRepoPathInput(paths[0])
    }
  })

  const fmt = formatAutopilotTime
  const degradedEnginesCount = createMemo(
    () => engineReports().filter((r) => r.status !== 'healthy').length,
  )

  return (
    <Show when={props.open}>
      <div
        style={{
          position: 'fixed',
          inset: '0',
          background: 'rgba(0,0,0,0.7)',
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'center',
          'z-index': '1000',
          padding: '16px',
        }}
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose()
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="autopilot-title"
          onClick={(e) => e.stopPropagation()}
          style={{
            width: 'min(820px, 96vw)',
            'max-height': '90vh',
            display: 'flex',
            'flex-direction': 'column',
            'border-radius': '12px',
            background: '#0f1117',
            border: '1px solid rgba(255,255,255,0.12)',
            'box-shadow': '0 16px 48px rgba(0,0,0,0.55)',
            overflow: 'hidden',
            color: '#e5e7eb',
          }}
        >
          {/* Header */}
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              padding: '12px 16px',
              'border-bottom': '1px solid rgba(255,255,255,0.08)',
              'flex-shrink': '0',
              gap: '8px',
              'flex-wrap': 'wrap',
            }}
          >
            <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
              <span id="autopilot-title" style={{ 'font-weight': '700', 'font-size': '15px' }}>
                Autopilot
              </span>
              <span
                style={{
                  'font-family': 'ui-monospace, monospace',
                  'font-size': '11px',
                  'font-weight': '700',
                  color: isPaused()
                    ? '#fcd34d'
                    : isRunning()
                      ? '#6ee7b7'
                      : '#9ca3af',
                }}
              >
                {statusLabel().toUpperCase()}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
              <button
                type="button"
                disabled={triggering() || togglingPause()}
                onClick={() => void triggerCycle('patching')}
                style={{
                  padding: '5px 10px',
                  'border-radius': '6px',
                  border: '1px solid rgba(229,184,66,0.45)',
                  background: 'rgba(229,184,66,0.2)',
                  color: '#f5d061',
                  cursor: triggering() ? 'not-allowed' : 'pointer',
                  'font-size': '11px',
                  'font-weight': '600',
                }}
              >
                {triggering() ? 'Running…' : 'Run cycle'}
              </button>
              <button
                type="button"
                disabled={togglingPause() || triggering()}
                onClick={() => void togglePause()}
                style={{
                  padding: '5px 10px',
                  'border-radius': '6px',
                  border: '1px solid rgba(255,255,255,0.14)',
                  background: 'rgba(255,255,255,0.06)',
                  color: isPaused() ? '#fcd34d' : '#e5e7eb',
                  cursor: togglingPause() ? 'not-allowed' : 'pointer',
                  'font-size': '11px',
                }}
              >
                {togglingPause() ? '…' : isPaused() ? 'Resume' : 'Pause'}
              </button>
              <button
                type="button"
                onClick={() => void load()}
                disabled={loading()}
                title="Refresh autopilot"
                style={{
                  padding: '5px 10px',
                  'border-radius': '6px',
                  border: '1px solid rgba(255,255,255,0.12)',
                  background: 'rgba(255,255,255,0.06)',
                  color: '#9ca3af',
                  cursor: loading() ? 'not-allowed' : 'pointer',
                  'font-size': '11px',
                }}
              >
                {loading() ? '…' : '↻ Refresh'}
              </button>
              <button
                type="button"
                onClick={props.onClose}
                aria-label="Close autopilot"
                style={{
                  padding: '5px 10px',
                  'border-radius': '6px',
                  border: '1px solid rgba(255,255,255,0.10)',
                  background: 'transparent',
                  color: '#9ca3af',
                  cursor: 'pointer',
                  'font-size': '14px',
                }}
              >
                ×
              </button>
            </div>
          </div>

          {/* Navigation tabs */}
          <div
            role="tablist"
            style={{
              display: 'flex',
              gap: '4px',
              padding: '8px 16px',
              'border-bottom': '1px solid rgba(255,255,255,0.08)',
              background: 'rgba(255,255,255,0.02)',
              'flex-shrink': '0',
              'flex-wrap': 'wrap',
            }}
          >
            {(
              [
                { id: 'overview', label: `Overview & Leases (${leases().length})` },
                { id: 'patches', label: `Patches & Diffs (${patches().length})` },
                { id: 'canaries', label: `Canaries (${canaries().length})` },
                {
                  id: 'engines',
                  label:
                    degradedEnginesCount() > 0
                      ? `Engines (${degradedEnginesCount()} degraded)`
                      : `Engines (${engineReports().length})`,
                },
              ] as const
            ).map((t) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab() === t.id}
                onClick={() => setTab(t.id)}
                style={{
                  padding: '5px 10px',
                  'border-radius': '6px',
                  border:
                    tab() === t.id
                      ? '1px solid rgba(229,184,66,0.5)'
                      : '1px solid transparent',
                  background: tab() === t.id ? 'rgba(229,184,66,0.16)' : 'transparent',
                  color: tab() === t.id ? '#e0e7ff' : '#9ca3af',
                  cursor: 'pointer',
                  'font-size': '11px',
                  'font-weight': '600',
                }}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Body */}
          <div
            style={{
              flex: '1',
              overflow: 'auto',
              padding: '14px 16px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '12px',
            }}
          >
            <Show when={loading()}>
              <div
                style={{
                  padding: '12px',
                  'border-radius': '8px',
                  background: 'rgba(255,255,255,0.04)',
                  border: '1px solid rgba(255,255,255,0.06)',
                  color: '#9ca3af',
                  'font-size': '12px',
                }}
                aria-live="polite"
              >
                Loading autopilot…
              </div>
            </Show>

            <Show when={notice()}>
              <div
                role="status"
                style={{
                  padding: '8px 10px',
                  'border-radius': '8px',
                  background: 'rgba(16,185,129,0.10)',
                  border: '1px solid rgba(16,185,129,0.25)',
                  color: '#6ee7b7',
                  'font-size': '12px',
                }}
              >
                {notice()}
              </div>
            </Show>

            <Show when={error()}>
              <div
                role="alert"
                style={{
                  padding: '8px 10px',
                  'border-radius': '8px',
                  background: 'rgba(239,68,68,0.10)',
                  border: '1px solid rgba(239,68,68,0.22)',
                  color: '#fecaca',
                  'font-size': '12px',
                }}
              >
                ⚠ {error()}
              </div>
            </Show>

            <Show when={!loading()}>
              {/* TAB 1: OVERVIEW & LEASES */}
              <Show when={tab() === 'overview'}>
                <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}>
                  <div
                    style={{
                      padding: '12px',
                      'border-radius': '8px',
                      background: 'rgba(255,255,255,0.03)',
                      border: '1px solid rgba(255,255,255,0.08)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '11px',
                        'font-weight': '700',
                        color: '#9ca3af',
                        'letter-spacing': '0.04em',
                        'text-transform': 'uppercase',
                      }}
                    >
                      Schedule
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                        'font-size': '12px',
                      }}
                    >
                      <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}>
                        <span style={{ color: '#6b7280' }}>Next run</span>
                        <span style={{ color: '#e5e7eb', 'font-family': 'ui-monospace, monospace', 'font-size': '11px' }}>
                          {fmt(nextRun())}
                        </span>
                      </div>
                      <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}>
                        <span style={{ color: '#6b7280' }}>Last run</span>
                        <span style={{ color: '#e5e7eb', 'font-family': 'ui-monospace, monospace', 'font-size': '11px' }}>
                          {fmt(lastRun())}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div
                    style={{
                      padding: '12px',
                      'border-radius': '8px',
                      background: 'rgba(255,255,255,0.03)',
                      border: '1px solid rgba(255,255,255,0.08)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '11px',
                        'font-weight': '700',
                        color: '#9ca3af',
                        'letter-spacing': '0.04em',
                        'text-transform': 'uppercase',
                      }}
                    >
                      Last eval delta
                    </div>
                    <Show
                      when={delta()}
                      fallback={<div style={{ 'font-size': '12px', color: '#6b7280' }}>No eval data yet</div>}
                    >
                      <div>
                        <div
                          style={{
                            'font-size': '18px',
                            'font-weight': '700',
                            color: (delta()?.delta ?? 0) >= 0 ? '#6ee7b7' : '#fca5a5',
                            'font-family': 'ui-monospace, monospace',
                          }}
                        >
                          {(delta()?.delta ?? 0) >= 0 ? '+' : ''}
                          {(delta()?.delta ?? 0).toFixed(2)}
                        </div>
                        <div style={{ 'font-size': '11px', color: '#6b7280', 'font-family': 'ui-monospace, monospace' }}>
                          Session {(delta()?.sessionID ?? '').slice(0, 8) || '—'}
                        </div>
                      </div>
                    </Show>
                  </div>
                </div>

                {/* Assigned workspace + inline creator */}
                <div
                  style={{
                    padding: '12px',
                    'border-radius': '8px',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' }}>
                    <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                      <span
                        style={{
                          'font-size': '11px',
                          'font-weight': '700',
                          color: '#9ca3af',
                          'letter-spacing': '0.04em',
                          'text-transform': 'uppercase',
                        }}
                      >
                        Assigned workspace
                      </span>
                      <Show when={assignedWorkspace().workspaceId}>
                        <span
                          style={{
                            'font-size': '10px',
                            'font-family': 'ui-monospace, monospace',
                            color: assignedWorkspace().valid ? '#6ee7b7' : '#fca5a5',
                          }}
                        >
                          {assignedWorkspace().valid ? 'active' : 'unavailable'}
                        </span>
                      </Show>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCreateOpen((v) => !v)}
                      style={{
                        padding: '4px 8px',
                        'border-radius': '6px',
                        border: '1px solid rgba(255,255,255,0.14)',
                        background: 'rgba(255,255,255,0.06)',
                        color: '#e5e7eb',
                        cursor: 'pointer',
                        'font-size': '11px',
                      }}
                    >
                      {createOpen() ? 'Close create' : '+ New workspace'}
                    </button>
                  </div>

                  <Show
                    when={assignedWorkspace().workspace}
                    fallback={
                      <div style={{ 'font-size': '11px', color: '#9ca3af' }}>
                        <Show
                          when={assignedWorkspace().workspaceId && !assignedWorkspace().valid}
                          fallback={'Default repository root (no isolated workspace assigned)'}
                        >
                          {`Assigned ${assignedWorkspace().workspaceId} unavailable: ${assignedWorkspace().reason ?? 'invalid'}`}
                        </Show>
                      </div>
                    }
                  >
                    {(ws) => (
                      <div
                        style={{
                          display: 'flex',
                          'justify-content': 'space-between',
                          'align-items': 'center',
                          gap: '8px',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <div style={{ 'font-size': '11px', color: '#e5e7eb', 'font-family': 'ui-monospace, monospace' }}>
                          {ws().projectName || ws().projectId} · {ws().workspaceId} · {ws().branch} ·{' '}
                          {ws().autonomyLevel ?? 'L2'} ({ws().isolationMode})
                          {assignedWorkspace().baseBranch ? ` · base:${assignedWorkspace().baseBranch}` : ''}
                          {ws().expiresAt ? ` · ${formatLeaseCountdown(ws().expiresAt)}` : ''}
                        </div>
                        <Show when={ws().expiresAt && !ws().isMiraCoreDev}>
                          <button
                            type="button"
                            disabled={renewingId() === ws().workspaceId}
                            onClick={() => void renewWorkspace(ws().workspaceId, ttlMs())}
                            style={{
                              padding: '4px 8px',
                              'border-radius': '6px',
                              border: '1px solid rgba(229,184,66,0.45)',
                              background: 'rgba(229,184,66,0.16)',
                              color: '#f5d061',
                              cursor: 'pointer',
                              'font-size': '10px',
                            }}
                          >
                            {renewingId() === ws().workspaceId ? 'Renewing…' : 'Renew lease'}
                          </button>
                        </Show>
                      </div>
                    )}
                  </Show>

                  <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                    <select
                      aria-label="Select workspace for Autopilot"
                      value={selectedWs() || assignedWorkspace().workspaceId || ''}
                      onChange={(e) => setSelectedWs(e.currentTarget.value)}
                      style={{
                        flex: '1',
                        'min-width': '160px',
                        padding: '5px 8px',
                        'border-radius': '6px',
                        border: '1px solid rgba(255,255,255,0.12)',
                        background: '#161922',
                        color: '#e5e7eb',
                        'font-size': '11px',
                      }}
                    >
                      <option value="">Choose writable workspace…</option>
                      <For each={availableWorkspaces()}>
                        {(ws) => (
                          <option value={ws.workspaceId}>
                            {ws.projectName || ws.projectId} · {ws.branch} ({ws.autonomyLevel ?? 'L2'})
                          </option>
                        )}
                      </For>
                    </select>
                    <input
                      type="text"
                      aria-label="PR base branch"
                      placeholder="PR base branch (main)"
                      value={baseBranch()}
                      onInput={(e) => setBaseBranch(e.currentTarget.value)}
                      style={{
                        width: '150px',
                        padding: '5px 8px',
                        'border-radius': '6px',
                        border: '1px solid rgba(255,255,255,0.12)',
                        background: '#161922',
                        color: '#e5e7eb',
                        'font-size': '11px',
                      }}
                    />
                    <button
                      type="button"
                      disabled={
                        assigningWorkspace() || !(selectedWs() || assignedWorkspace().workspaceId)
                      }
                      onClick={() => {
                        const target = selectedWs() || assignedWorkspace().workspaceId || null
                        if (target) {
                          void assignWorkspace(target, { baseBranch: baseBranch().trim() || null })
                        }
                      }}
                      style={{
                        padding: '5px 10px',
                        'border-radius': '6px',
                        border: '1px solid rgba(229,184,66,0.5)',
                        background: 'rgba(229,184,66,0.22)',
                        color: '#f5d061',
                        cursor: assigningWorkspace() ? 'not-allowed' : 'pointer',
                        'font-size': '11px',
                        'font-weight': '600',
                      }}
                    >
                      {assigningWorkspace() ? 'Saving…' : 'Assign'}
                    </button>
                    <Show when={assignedWorkspace().workspaceId}>
                      <button
                        type="button"
                        disabled={assigningWorkspace()}
                        onClick={() => {
                          setSelectedWs('')
                          setBaseBranch('')
                          void assignWorkspace(null)
                        }}
                        style={{
                          padding: '5px 10px',
                          'border-radius': '6px',
                          border: '1px solid rgba(255,255,255,0.14)',
                          background: 'rgba(255,255,255,0.06)',
                          color: '#9ca3af',
                          cursor: assigningWorkspace() ? 'not-allowed' : 'pointer',
                          'font-size': '11px',
                        }}
                      >
                        Clear
                      </button>
                    </Show>
                  </div>

                  {/* Inline workspace / L5 creator */}
                  <Show when={createOpen()}>
                    <div
                      style={{
                        padding: '10px',
                        'border-radius': '6px',
                        background: 'rgba(0,0,0,0.25)',
                        border: '1px solid rgba(255,255,255,0.08)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '8px',
                      }}
                    >
                      <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => setCreateMode('worktree')}
                          style={{
                            padding: '4px 8px',
                            'border-radius': '6px',
                            border:
                              createMode() === 'worktree'
                                ? '1px solid rgba(229,184,66,0.5)'
                                : '1px solid rgba(255,255,255,0.12)',
                            background:
                              createMode() === 'worktree'
                                ? 'rgba(229,184,66,0.22)'
                                : 'transparent',
                            color: '#e5e7eb',
                            'font-size': '11px',
                            cursor: 'pointer',
                          }}
                        >
                          Worktree (L2)
                        </button>
                        <button
                          type="button"
                          onClick={() => setCreateMode('l5')}
                          style={{
                            padding: '4px 8px',
                            'border-radius': '6px',
                            border:
                              createMode() === 'l5'
                                ? '1px solid rgba(245,158,11,0.5)'
                                : '1px solid rgba(255,255,255,0.12)',
                            background:
                              createMode() === 'l5'
                                ? 'rgba(245,158,11,0.18)'
                                : 'transparent',
                            color: '#fcd34d',
                            'font-size': '11px',
                            cursor: 'pointer',
                          }}
                        >
                          Opt-in L5 mira-dev
                        </button>
                        <select
                          aria-label="Lease TTL"
                          value={String(ttlMs())}
                          onChange={(e) => setTtlMs(Number(e.currentTarget.value))}
                          style={{
                            'margin-left': 'auto',
                            padding: '4px 6px',
                            'border-radius': '6px',
                            border: '1px solid rgba(255,255,255,0.12)',
                            background: '#161922',
                            color: '#e5e7eb',
                            'font-size': '11px',
                          }}
                        >
                          <For each={TTL_OPTIONS}>
                            {(opt) => <option value={String(opt.ms)}>{opt.label}</option>}
                          </For>
                        </select>
                      </div>

                      <Show
                        when={createMode() === 'l5'}
                        fallback={
                          <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                            <input
                              type="text"
                              aria-label="Repository path"
                              placeholder="/path/to/git/repo"
                              value={repoPathInput()}
                              onInput={(e) => setRepoPathInput(e.currentTarget.value)}
                              style={{
                                flex: '1',
                                padding: '5px 8px',
                                'border-radius': '6px',
                                border: '1px solid rgba(255,255,255,0.12)',
                                background: '#161922',
                                color: '#e5e7eb',
                                'font-size': '11px',
                              }}
                            />
                            <button
                              type="button"
                              disabled={creatingWorkspace() || !repoPathInput().trim()}
                              onClick={async () => {
                                const ws = await createWorkspace({
                                  repositoryPath: repoPathInput().trim(),
                                  ttlMs: ttlMs(),
                                  baseBranch: baseBranch().trim() || null,
                                })
                                if (ws) setCreateOpen(false)
                              }}
                              style={{
                                padding: '5px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(229,184,66,0.5)',
                                background: 'rgba(229,184,66,0.22)',
                                color: '#f5d061',
                                cursor: 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              {creatingWorkspace() ? 'Creating…' : 'Create & Assign'}
                            </button>
                          </div>
                        }
                      >
                        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                          <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                            <input
                              type="text"
                              aria-label="L5 mira-dev branch"
                              placeholder="autopilot/self-improve"
                              value={l5BranchInput()}
                              onInput={(e) => setL5BranchInput(e.currentTarget.value)}
                              style={{
                                flex: '1',
                                padding: '5px 8px',
                                'border-radius': '6px',
                                border: '1px solid rgba(255,255,255,0.12)',
                                background: '#161922',
                                color: '#e5e7eb',
                                'font-size': '11px',
                              }}
                            />
                            <button
                              type="button"
                              disabled={
                                creatingWorkspace() || !l5OptIn() || !l5BranchInput().trim()
                              }
                              onClick={async () => {
                                const res = await createMiraDevWorkspace({
                                  branch: l5BranchInput().trim(),
                                  optIn: l5OptIn(),
                                  ttlMs: ttlMs(),
                                  baseBranch: baseBranch().trim() || null,
                                })
                                if (res) {
                                  setCreateOpen(false)
                                  setL5OptIn(false)
                                }
                              }}
                              style={{
                                padding: '5px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(245,158,11,0.5)',
                                background: 'rgba(245,158,11,0.22)',
                                color: '#fcd34d',
                                cursor: 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              {creatingWorkspace() ? 'Issuing…' : 'Issue L5 & Assign'}
                            </button>
                          </div>
                          <label
                            style={{
                              display: 'flex',
                              gap: '6px',
                              'align-items': 'center',
                              'font-size': '11px',
                              color: '#fcd34d',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={l5OptIn()}
                              onChange={(e) => setL5OptIn(e.currentTarget.checked)}
                            />
                            <span>Explicit opt-in: grant timed L5 mira-dev self-modification lease</span>
                          </label>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </div>

                {/* Active L5 Leases */}
                <Show when={leases().length > 0}>
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
                      Active L5 Maintainer Leases
                    </div>
                    <For each={leases()}>
                      {(lease) => (
                        <div
                          style={{
                            padding: '8px 10px',
                            'border-radius': '8px',
                            background: 'rgba(255,255,255,0.03)',
                            border: '1px solid rgba(255,255,255,0.08)',
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'center',
                            gap: '8px',
                            'font-size': '11px',
                          }}
                        >
                          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                            <span style={{ color: '#e5e7eb', 'font-family': 'ui-monospace, monospace' }}>
                              {lease.branch} · {lease.workspaceId ?? lease.leaseId}
                            </span>
                            <span style={{ color: '#9ca3af' }}>
                              actor:{lease.actorId} · {formatLeaseCountdown(lease.expiresAt)} · expires:
                              {fmt(lease.expiresAt)}
                            </span>
                          </div>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button
                              type="button"
                              disabled={renewingId() === lease.leaseId}
                              onClick={() => void renewLease(lease, ttlMs())}
                              style={{
                                padding: '4px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(229,184,66,0.45)',
                                background: 'rgba(229,184,66,0.16)',
                                color: '#f5d061',
                                cursor: 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              {renewingId() === lease.leaseId ? 'Renewing…' : 'Renew'}
                            </button>
                            <button
                              type="button"
                              disabled={revoking() === lease.leaseId}
                              onClick={() => void revokeLease(lease)}
                              style={{
                                padding: '4px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(239,68,68,0.45)',
                                background: 'rgba(239,68,68,0.18)',
                                color: '#fca5a5',
                                cursor: revoking() === lease.leaseId ? 'not-allowed' : 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              {revoking() === lease.leaseId ? 'Revoking…' : 'Revoke'}
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <div
                  style={{
                    padding: '10px 12px',
                    'border-radius': '8px',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
                    gap: '10px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '11px' }}>
                    <span style={{ 'font-weight': '700', color: '#e5e7eb' }}>
                      Evolution ROI &amp; Drift Replay
                    </span>
                    <span style={{ color: '#9ca3af', 'font-family': 'ui-monospace, monospace' }}>
                      cycles:{evolutionRoi()?.totalCycles ?? 0} · promoted:{evolutionRoi()?.promoted ?? 0} · rollback:{evolutionRoi()?.rolledBack ?? 0} · success:{evolutionRoi()?.successRate != null ? `${Math.round(evolutionRoi()!.successRate! * 100)}%` : '—'} · drift:{driftStatus()?.total ?? 0} ({driftStatus()?.regressed ?? 0} regressed) · pruning:{pruningCount()}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                    <button
                      type="button"
                      disabled={exportingDpo()}
                      onClick={() => void exportDpo(500)}
                      style={{
                        padding: '4px 10px',
                        'border-radius': '6px',
                        border: '1px solid rgba(148,163,184,0.35)',
                        background: 'rgba(148,163,184,0.12)',
                        color: '#cbd5e1',
                        cursor: exportingDpo() ? 'not-allowed' : 'pointer',
                        'font-size': '11px',
                        'font-weight': '600',
                      }}
                    >
                      {exportingDpo() ? 'Exporting…' : 'Export DPO'}
                    </button>
                    <button
                      type="button"
                      disabled={replayingDrift()}
                      onClick={() => void replayDrift(false)}
                      style={{
                        padding: '4px 10px',
                        'border-radius': '6px',
                        border: '1px solid rgba(229,184,66,0.45)',
                        background: 'rgba(229,184,66,0.16)',
                        color: '#f5d061',
                        cursor: replayingDrift() ? 'not-allowed' : 'pointer',
                        'font-size': '11px',
                        'font-weight': '600',
                      }}
                    >
                      {replayingDrift() ? 'Replaying…' : 'Replay Drift'}
                    </button>
                  </div>
                </div>

                {/* Recent Cycle History */}
                <Show when={cycles().length > 0}>
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
                      Recent Cycle History
                    </div>
                    <For each={cycles()}>
                      {(cyc) => (
                        <div
                          style={{
                            padding: '6px 10px',
                            'border-radius': '6px',
                            background: 'rgba(255,255,255,0.02)',
                            border: '1px solid rgba(255,255,255,0.06)',
                            display: 'flex',
                            'justify-content': 'space-between',
                            gap: '8px',
                            'font-size': '11px',
                            'font-family': 'ui-monospace, monospace',
                          }}
                        >
                          <span>
                            <strong
                              style={{
                                color:
                                  cyc.status === 'completed'
                                    ? '#6ee7b7'
                                    : cyc.status === 'failed'
                                      ? '#fca5a5'
                                      : '#fcd34d',
                              }}
                            >
                              {cyc.status.toUpperCase()}
                            </strong>{' '}
                            · {cyc.kind} · {cyc.error ? cyc.error : cyc.summary}
                          </span>
                          <span style={{ color: '#9ca3af', 'white-space': 'nowrap' }}>
                            {formatCycleDuration(cyc.durationMs)}
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>

              {/* TAB 2: PATCHES & DIFFS */}
              <Show when={tab() === 'patches'}>
                <Show when={patches().length === 0}>
                  <div
                    style={{
                      padding: '16px',
                      border: '1px dashed rgba(255,255,255,0.12)',
                      'border-radius': '8px',
                      color: '#6b7280',
                      'font-size': '11px',
                      'text-align': 'center',
                    }}
                  >
                    No pending patches
                  </div>
                </Show>
                <For each={patches()}>
                  {(p) => {
                    const isExpanded = () => expandedDiffId() === p.id
                    const isDenyingThis = () => denyTargetId() === p.id
                    return (
                      <div
                        style={{
                          padding: '10px 12px',
                          'border-radius': '8px',
                          background: 'rgba(255,255,255,0.03)',
                          border: '1px solid rgba(255,255,255,0.08)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '8px',
                        }}
                      >
                        <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' }}>
                          <div style={{ flex: '1', 'min-width': '220px', display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                            <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center', 'font-family': 'ui-monospace, monospace', 'font-size': '10px' }}>
                              <span style={{ color: '#e5b842', 'font-weight': '700' }}>
                                {p.painPointId}
                              </span>
                              <Show when={p.targetFile}>
                                <span style={{ color: '#93c5fd' }}>· {p.targetFile}</span>
                              </Show>
                              <Show when={p.expectedHash}>
                                <span style={{ color: '#9ca3af' }}>
                                  · hash:{p.expectedHash!.slice(0, 12)}
                                </span>
                              </Show>
                            </div>
                            <div style={{ 'font-size': '11px', color: '#d1d5db' }}>{p.reason}</div>
                          </div>
                          <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => setExpandedDiffId((c) => (c === p.id ? null : p.id))}
                              style={{
                                padding: '5px 8px',
                                'border-radius': '6px',
                                border: '1px solid rgba(255,255,255,0.14)',
                                background: 'rgba(255,255,255,0.06)',
                                color: '#e5e7eb',
                                cursor: 'pointer',
                                'font-size': '11px',
                              }}
                            >
                              {isExpanded() ? 'Hide diff' : 'Full diff'}
                            </button>
                            <button
                              type="button"
                              disabled={approving() === p.id || denying() === p.id}
                              onClick={() => void approve(p)}
                              style={{
                                padding: '5px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(229,184,66,0.5)',
                                background: '#e5b842',
                                color: 'white',
                                cursor: 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              {approving() === p.id ? 'Approving…' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              disabled={approving() === p.id || denying() === p.id}
                              onClick={() => {
                                setDenyTargetId((c) => (c === p.id ? null : p.id))
                                setDenyReason('')
                              }}
                              style={{
                                padding: '5px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(239,68,68,0.45)',
                                background: 'rgba(239,68,68,0.18)',
                                color: '#fca5a5',
                                cursor: 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              Deny
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                let text = ''
                                try {
                                  if (p.source !== 'generation') {
                                    text = await rpc.exportProposalMarkdown(p.id)
                                  }
                                } catch {}
                                if (!text) {
                                  const changeText = p.change ?? ''
                                  const runs = changeText.match(/`+/g) ?? []
                                  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)))
                                  text = `# Proposal: ${p.painPointId}\nTarget: ${p.targetFile ?? 'none'}\nHash: ${p.expectedHash ?? 'n/a'}\n\n${p.reason}\n\n${fence}diff\n${changeText}\n${fence}`
                                }
                                try {
                                  if (typeof navigator !== 'undefined' && navigator.clipboard) {
                                    await navigator.clipboard.writeText(text)
                                    toast.success(`Copied proposal ${p.id}`)
                                  }
                                } catch {
                                  toast.info(text.slice(0, 80))
                                }
                              }}
                              style={{
                                padding: '5px 8px',
                                'border-radius': '6px',
                                border: '1px solid rgba(255,255,255,0.14)',
                                background: 'rgba(255,255,255,0.06)',
                                color: '#e5e7eb',
                                cursor: 'pointer',
                                'font-size': '11px',
                              }}
                            >
                              Copy PR
                            </button>
                          </div>
                        </div>

                        <pre
                          style={{
                            margin: '0',
                            padding: '8px',
                            'border-radius': '6px',
                            background: 'rgba(0,0,0,0.32)',
                            border: '1px solid rgba(255,255,255,0.06)',
                            'font-size': '10px',
                            'font-family': 'ui-monospace, monospace',
                            'white-space': 'pre-wrap',
                            'word-break': 'break-word',
                            color: '#d1d5db',
                            'max-height': isExpanded() ? '300px' : '85px',
                            overflow: 'auto',
                          }}
                        >
                          {isExpanded() ? p.change : p.change.slice(0, 300)}
                        </pre>

                        <Show when={isDenyingThis()}>
                          <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                            <input
                              type="text"
                              placeholder="Reason for rejecting patch…"
                              value={denyReason()}
                              onInput={(e) => setDenyReason(e.currentTarget.value)}
                              style={{
                                flex: '1',
                                padding: '5px 8px',
                                'border-radius': '6px',
                                border: '1px solid rgba(255,255,255,0.12)',
                                background: '#161922',
                                color: '#e5e7eb',
                                'font-size': '11px',
                              }}
                            />
                            <button
                              type="button"
                              disabled={denying() === p.id}
                              onClick={async () => {
                                await deny(p, denyReason().trim() || undefined)
                                setDenyTargetId(null)
                                setDenyReason('')
                              }}
                              style={{
                                padding: '5px 10px',
                                'border-radius': '6px',
                                border: '1px solid rgba(239,68,68,0.45)',
                                background: 'rgba(239,68,68,0.22)',
                                color: '#fca5a5',
                                cursor: 'pointer',
                                'font-size': '11px',
                                'font-weight': '600',
                              }}
                            >
                              {denying() === p.id ? 'Denying…' : 'Confirm Deny'}
                            </button>
                          </div>
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </Show>

              {/* TAB 3: CANARIES */}
              <Show when={tab() === 'canaries'}>
                <div
                  style={{
                    padding: '10px 12px',
                    'border-radius': '8px',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    display: 'flex',
                    gap: '8px',
                    'align-items': 'center',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span style={{ 'font-size': '11px', 'font-weight': '700', color: '#9ca3af' }}>
                    START CANARY
                  </span>
                  <select
                    aria-label="Canary candidate engine"
                    value={canaryCandidateId()}
                    onChange={(e) => setCanaryCandidateId(e.currentTarget.value)}
                    style={{
                      padding: '5px 8px',
                      'border-radius': '6px',
                      border: '1px solid rgba(255,255,255,0.12)',
                      background: '#161922',
                      color: '#e5e7eb',
                      'font-size': '11px',
                    }}
                  >
                    <For
                      each={
                        engines().length > 0
                          ? engines().map((e) => e.id)
                          : ['planning', 'agent', 'memory', 'evaluation', 'learning']
                      }
                    >
                      {(id) => <option value={id}>{id}</option>}
                    </For>
                  </select>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    aria-label="Canary traffic percent"
                    value={canaryTraffic()}
                    onInput={(e) => setCanaryTraffic(e.currentTarget.value)}
                    style={{
                      width: '64px',
                      padding: '5px 8px',
                      'border-radius': '6px',
                      border: '1px solid rgba(255,255,255,0.12)',
                      background: '#161922',
                      color: '#e5e7eb',
                      'font-size': '11px',
                    }}
                  />
                  <button
                    type="button"
                    disabled={startingCanary()}
                    onClick={() => {
                      const traffic = Number(canaryTraffic())
                      void startCanary({
                        candidateId: canaryCandidateId(),
                        traffic: Number.isFinite(traffic) ? traffic : 5,
                      })
                    }}
                    style={{
                      padding: '5px 10px',
                      'border-radius': '6px',
                      border: '1px solid rgba(229,184,66,0.5)',
                      background: 'rgba(229,184,66,0.22)',
                      color: '#f5d061',
                      cursor: 'pointer',
                      'font-size': '11px',
                      'font-weight': '600',
                    }}
                  >
                    {startingCanary() ? 'Starting…' : 'Start canary'}
                  </button>
                </div>

                <Show when={canaries().length === 0}>
                  <div style={{ 'font-size': '11px', color: '#9ca3af' }}>
                    No active or recent canaries recorded.
                  </div>
                </Show>

                <For each={canaries()}>
                  {(c) => {
                    const gate = () => deriveCanaryGateState(c)
                    const d = () => formatCanaryDelta(c.baseline, c.metrics)
                    return (
                      <div
                        style={{
                          padding: '10px 12px',
                          'border-radius': '8px',
                          background: 'rgba(255,255,255,0.03)',
                          border: '1px solid rgba(255,255,255,0.08)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '6px',
                          'font-size': '11px',
                          'font-family': 'ui-monospace, monospace',
                        }}
                      >
                        <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' }}>
                          <div>
                            <strong>{c.canaryId}</strong> · {c.candidateId} ({c.parentVersion} →{' '}
                            {c.candidateVersion}) · {c.traffic}% ·{' '}
                            <span style={{ color: canaryColor(gate().tone), 'font-weight': '700' }}>
                              {gate().label}
                            </span>
                          </div>
                          <Show when={c.status === 'running'}>
                            <div style={{ display: 'flex', gap: '6px' }}>
                              <button
                                type="button"
                                disabled={canaryBusyId() === c.canaryId}
                                onClick={() => void promoteCanary(c.canaryId)}
                                style={{
                                  padding: '4px 9px',
                                  'border-radius': '6px',
                                  border: '1px solid rgba(16,185,129,0.5)',
                                  background: 'rgba(16,185,129,0.18)',
                                  color: '#6ee7b7',
                                  cursor: 'pointer',
                                  'font-size': '11px',
                                }}
                              >
                                Promote
                              </button>
                              <button
                                type="button"
                                disabled={canaryBusyId() === c.canaryId}
                                onClick={() => void rollbackCanary(c.canaryId)}
                                style={{
                                  padding: '4px 9px',
                                  'border-radius': '6px',
                                  border: '1px solid rgba(239,68,68,0.45)',
                                  background: 'rgba(239,68,68,0.18)',
                                  color: '#fca5a5',
                                  cursor: 'pointer',
                                  'font-size': '11px',
                                }}
                              >
                                Rollback
                              </button>
                            </div>
                          </Show>
                        </div>
                        <div style={{ color: '#9ca3af', 'font-size': '10px' }}>
                          success {d().successPp} · p95 latency {d().latencyPct} · regression{' '}
                          {d().regressionPp}
                          {formatCanaryAttribution(c.attribution)
                            ? ` · ${formatCanaryAttribution(c.attribution)}`
                            : ''}
                        </div>
                        <Show when={c.evaluation}>
                          {(ev) => (
                            <div style={{ color: '#d1d5db', 'font-size': '10px' }}>
                              Gate: {ev().decision ?? ev().recommendation ?? 'hold'} — {ev().reason}
                            </div>
                          )}
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </Show>

              {/* TAB 4: ENGINES & DIAGNOSTICS */}
              <Show when={tab() === 'engines'}>
                <For each={engineReports()}>
                  {(rep) => {
                    const isDegraded = () => rep.status !== 'healthy'
                    const isExpanded = () =>
                      expandedEngineId() === rep.id ||
                      (expandedEngineId() === null && isDegraded())
                    const bench = () => engineBenchmarks()[rep.id]
                    return (
                      <div
                        style={{
                          padding: '8px 10px',
                          'border-radius': '8px',
                          background: 'rgba(255,255,255,0.03)',
                          border: '1px solid rgba(255,255,255,0.08)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '6px',
                          'font-size': '11px',
                        }}
                      >
                        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' }}>
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedEngineId((c) => (c === rep.id ? '' : rep.id))
                            }
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#e5e7eb',
                              cursor: 'pointer',
                              padding: '0',
                              'text-align': 'left',
                              'font-family': 'ui-monospace, monospace',
                              'font-size': '11px',
                            }}
                          >
                            {isExpanded() ? '▾' : '▸'} <strong>{rep.id}</strong> v{rep.version}{' '}
                            {rep.message ? `· ${rep.message}` : ''}
                          </button>
                          <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'font-family': 'ui-monospace, monospace' }}>
                            <span style={{ color: engineColor(rep.status), 'font-weight': '700' }}>
                              {rep.status.toUpperCase()}
                            </span>
                            <span style={{ color: '#9ca3af', 'font-size': '10px' }}>
                              {rep.latencyMs}ms
                            </span>
                            <button
                              type="button"
                              disabled={benchmarkingId() === rep.id}
                              onClick={() => void benchmarkEngine(rep.id)}
                              style={{
                                padding: '3px 8px',
                                'border-radius': '6px',
                                border: '1px solid rgba(255,255,255,0.14)',
                                background: 'rgba(255,255,255,0.06)',
                                color: '#e5e7eb',
                                cursor: 'pointer',
                                'font-size': '10px',
                              }}
                            >
                              {benchmarkingId() === rep.id ? 'Running…' : 'Benchmark'}
                            </button>
                          </div>
                        </div>
                        <Show when={isExpanded()}>
                          <div
                            style={{
                              padding: '6px 8px',
                              'border-radius': '6px',
                              background: 'rgba(0,0,0,0.28)',
                              display: 'flex',
                              'flex-direction': 'column',
                              gap: '4px',
                              'font-size': '10px',
                            }}
                          >
                            <For each={rep.checks ?? []}>
                              {(chk) => (
                                <div>
                                  <span style={{ color: chk.passed ? '#6ee7b7' : '#fca5a5', 'font-family': 'ui-monospace, monospace' }}>
                                    {chk.passed ? 'PASS' : 'FAIL'} · {chk.name}
                                  </span>{' '}
                                  — {chk.detail}
                                  <Show when={!chk.passed && chk.remediation}>
                                    <div style={{ color: '#fcd34d', 'padding-left': '10px' }}>
                                      Fix: {chk.remediation}
                                    </div>
                                  </Show>
                                </div>
                              )}
                            </For>
                            <Show when={(rep.checks ?? []).length === 0 && (rep.failingChecks ?? []).length > 0}>
                              <For each={rep.failingChecks ?? []}>
                                {(fc) => (
                                  <div>
                                    <span style={{ color: '#fca5a5' }}>{fc.name}: {fc.detail}</span>
                                    <div style={{ color: '#fcd34d' }}>Fix: {fc.remediation}</div>
                                  </div>
                                )}
                              </For>
                            </Show>
                            <Show when={bench()}>
                              {(b) => (
                                <div style={{ color: b().passed ? '#6ee7b7' : '#fca5a5', 'font-family': 'ui-monospace, monospace' }}>
                                  Benchmark {b().passed ? 'PASSED' : 'FAILED'}
                                  {b().durationMs !== undefined ? ` · ${b().durationMs}ms` : ''}
                                </div>
                              )}
                            </Show>
                          </div>
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </Show>
            </Show>
          </div>

          {/* Footer */}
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
                'border-radius': '6px',
                background: 'rgba(255,255,255,0.06)',
                color: '#e5e7eb',
                cursor: 'pointer',
                'font-size': '12px',
              }}
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </Show>
  )
}
