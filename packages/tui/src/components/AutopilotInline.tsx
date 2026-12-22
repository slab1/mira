import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { createSocket } from '../rpc/client'
import {
  createAutopilotController,
  deriveCanaryGateState,
  formatAutopilotTime,
  formatCanaryDelta,
  formatCycleDuration,
  formatLeaseCountdown,
} from '../stores/autopilot'

const TTL_OPTIONS = [
  { label: '1h', ms: 60 * 60 * 1000 },
  { label: '4h', ms: 4 * 60 * 60 * 1000 },
  { label: '12h', ms: 12 * 60 * 60 * 1000 },
  { label: '24h', ms: 24 * 60 * 60 * 1000 },
]

export default function AutopilotInline() {
  const {
    status,
    delta,
    cycles,
    patches,
    leases,
    canaries,
    engineReports,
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
    benchmarkingId,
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
    promoteCanary,
    rollbackCanary,
    benchmarkEngine,
    handleBusEvent,
    statusLabel,
    isPaused,
    isRunning,
  } = createAutopilotController()

  const [selectedWs, setSelectedWs] = createSignal('')
  const [baseBranch, setBaseBranch] = createSignal('')
  const [createOpen, setCreateOpen] = createSignal(false)
  const [createMode, setCreateMode] = createSignal<'worktree' | 'l5'>('worktree')
  const [repoPathInput, setRepoPathInput] = createSignal('')
  const [l5BranchInput, setL5BranchInput] = createSignal('autopilot/self-improve')
  const [l5OptIn, setL5OptIn] = createSignal(false)
  const [ttlMs, setTtlMs] = createSignal(4 * 60 * 60 * 1000)
  const [expandedDiffId, setExpandedDiffId] = createSignal<string | null>(null)
  const [denyTargetId, setDenyTargetId] = createSignal<string | null>(null)
  const [denyReason, setDenyReason] = createSignal('')

  onMount(() => {
    void load()
    const sock = createSocket({ event: (ev) => handleBusEvent(ev) })
    sock.connect()
    onCleanup(() => sock.disconnect())
  })

  createEffect(() => {
    const paths = repoPaths()
    if (!repoPathInput() && paths.length > 0) setRepoPathInput(paths[0])
    const aw = assignedWorkspace()
    if (aw.baseBranch && !baseBranch()) setBaseBranch(aw.baseBranch)
  })

  const fmt = formatAutopilotTime
  const degradedEngines = createMemo(() =>
    engineReports().filter((r) => r.status !== 'healthy'),
  )

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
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
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '6px' }}>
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
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  disabled={triggering()}
                  onClick={() => void triggerCycle('patching')}
                  style={{
                    padding: '3px 7px',
                    'border-radius': '5px',
                    border: '1px solid rgba(99,102,241,0.45)',
                    background: 'rgba(99,102,241,0.2)',
                    color: '#c7d2fe',
                    'font-size': '10px',
                    cursor: 'pointer',
                  }}
                >
                  {triggering() ? '…' : 'Run'}
                </button>
                <button
                  type="button"
                  disabled={togglingPause()}
                  onClick={() => void togglePause()}
                  style={{
                    padding: '3px 7px',
                    'border-radius': '5px',
                    border: '1px solid rgba(255,255,255,0.14)',
                    background: 'rgba(255,255,255,0.06)',
                    color: isPaused() ? '#fcd34d' : '#e5e7eb',
                    'font-size': '10px',
                    cursor: 'pointer',
                  }}
                >
                  {isPaused() ? 'Resume' : 'Pause'}
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'font-size': '12px' }}>
              <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}>
                <span style={{ color: '#6b7280' }}>Status</span>
                <span
                  style={{
                    'font-family': 'ui-monospace, monospace',
                    'font-size': '11px',
                    'font-weight': '700',
                    color: isPaused() ? '#fcd34d' : isRunning() ? '#6ee7b7' : '#9ca3af',
                  }}
                >
                  {statusLabel().toUpperCase()}
                </span>
              </div>
              <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}>
                <span style={{ color: '#6b7280' }}>Next run</span>
                <span style={{ color: '#e5e7eb', 'font-family': 'ui-monospace, monospace', 'font-size': '11px' }}>
                  {fmt(status()?.nextRunAt ?? null)}
                </span>
              </div>
              <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}>
                <span style={{ color: '#6b7280' }}>Last run</span>
                <span style={{ color: '#e5e7eb', 'font-family': 'ui-monospace, monospace', 'font-size': '11px' }}>
                  {fmt(status()?.lastRunAt ?? null)}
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
                padding: '3px 8px',
                'border-radius': '6px',
                border: '1px solid rgba(255,255,255,0.14)',
                background: 'rgba(255,255,255,0.06)',
                color: '#e5e7eb',
                cursor: 'pointer',
                'font-size': '11px',
              }}
            >
              {createOpen() ? 'Close' : '+ New'}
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
              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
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
                      padding: '3px 8px',
                      'border-radius': '6px',
                      border: '1px solid rgba(99,102,241,0.45)',
                      background: 'rgba(99,102,241,0.18)',
                      color: '#c7d2fe',
                      'font-size': '10px',
                      cursor: 'pointer',
                    }}
                  >
                    Renew
                  </button>
                </Show>
              </div>
            )}
          </Show>
          <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
            <select
              aria-label="Select workspace for Autopilot"
              value={selectedWs() || assignedWorkspace().workspaceId || ''}
              onChange={(e) => setSelectedWs(e.currentTarget.value)}
              style={{
                flex: '1',
                'min-width': '140px',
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
              placeholder="Base branch"
              value={baseBranch()}
              onInput={(e) => setBaseBranch(e.currentTarget.value)}
              style={{
                width: '120px',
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
              disabled={assigningWorkspace() || !(selectedWs() || assignedWorkspace().workspaceId)}
              onClick={() => {
                const target = selectedWs() || assignedWorkspace().workspaceId || null
                if (target) void assignWorkspace(target, { baseBranch: baseBranch().trim() || null })
              }}
              style={{
                padding: '5px 10px',
                'border-radius': '6px',
                border: '1px solid rgba(99,102,241,0.5)',
                background: 'rgba(99,102,241,0.22)',
                color: '#c7d2fe',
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

          <Show when={createOpen()}>
            <div style={{ padding: '8px', background: 'rgba(0,0,0,0.25)', 'border-radius': '6px', display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
              <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                <button
                  type="button"
                  onClick={() => setCreateMode('worktree')}
                  style={{
                    padding: '3px 8px',
                    'border-radius': '6px',
                    border: createMode() === 'worktree' ? '1px solid rgba(99,102,241,0.5)' : '1px solid rgba(255,255,255,0.12)',
                    background: createMode() === 'worktree' ? 'rgba(99,102,241,0.22)' : 'transparent',
                    color: '#e5e7eb',
                    'font-size': '11px',
                  }}
                >
                  Worktree (L2)
                </button>
                <button
                  type="button"
                  onClick={() => setCreateMode('l5')}
                  style={{
                    padding: '3px 8px',
                    'border-radius': '6px',
                    border: createMode() === 'l5' ? '1px solid rgba(245,158,11,0.5)' : '1px solid rgba(255,255,255,0.12)',
                    background: createMode() === 'l5' ? 'rgba(245,158,11,0.18)' : 'transparent',
                    color: '#fcd34d',
                    'font-size': '11px',
                  }}
                >
                  L5 mira-dev
                </button>
                <select
                  value={String(ttlMs())}
                  onChange={(e) => setTtlMs(Number(e.currentTarget.value))}
                  style={{ 'margin-left': 'auto', padding: '3px 6px', 'border-radius': '6px', background: '#161922', color: '#e5e7eb', 'font-size': '11px' }}
                >
                  <For each={TTL_OPTIONS}>
                    {(opt) => <option value={String(opt.ms)}>{opt.label}</option>}
                  </For>
                </select>
              </div>
              <Show
                when={createMode() === 'l5'}
                fallback={
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      type="text"
                      placeholder="/path/to/git/repo"
                      value={repoPathInput()}
                      onInput={(e) => setRepoPathInput(e.currentTarget.value)}
                      style={{ flex: '1', padding: '4px 8px', 'border-radius': '6px', background: '#161922', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.12)', 'font-size': '11px' }}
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
                      style={{ padding: '4px 10px', 'border-radius': '6px', background: 'rgba(99,102,241,0.25)', color: '#c7d2fe', border: '1px solid rgba(99,102,241,0.5)', 'font-size': '11px' }}
                    >
                      Create
                    </button>
                  </div>
                }
              >
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      type="text"
                      value={l5BranchInput()}
                      onInput={(e) => setL5BranchInput(e.currentTarget.value)}
                      style={{ flex: '1', padding: '4px 8px', 'border-radius': '6px', background: '#161922', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.12)', 'font-size': '11px' }}
                    />
                    <button
                      type="button"
                      disabled={creatingWorkspace() || !l5OptIn()}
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
                      style={{ padding: '4px 10px', 'border-radius': '6px', background: 'rgba(245,158,11,0.2)', color: '#fcd34d', border: '1px solid rgba(245,158,11,0.45)', 'font-size': '11px' }}
                    >
                      Issue L5
                    </button>
                  </div>
                  <label style={{ display: 'flex', gap: '6px', 'font-size': '10px', color: '#fcd34d' }}>
                    <input
                      type="checkbox"
                      checked={l5OptIn()}
                      onChange={(e) => setL5OptIn(e.currentTarget.checked)}
                    />
                    <span>Opt-in L5 mira-dev lease</span>
                  </label>
                </div>
              </Show>
            </div>
          </Show>
        </div>

        {/* Degraded engines summary */}
        <Show when={degradedEngines().length > 0}>
          <div
            style={{
              padding: '10px 12px',
              'border-radius': '8px',
              background: 'rgba(245,158,11,0.08)',
              border: '1px solid rgba(245,158,11,0.28)',
              display: 'flex',
              'flex-direction': 'column',
              gap: '6px',
              'font-size': '11px',
            }}
          >
            <div style={{ 'font-weight': '700', color: '#fcd34d' }}>
              Degraded Engines ({degradedEngines().length})
            </div>
            <For each={degradedEngines()}>
              {(rep) => (
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                  <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
                    <span style={{ 'font-family': 'ui-monospace, monospace' }}>
                      {rep.id}: {rep.status.toUpperCase()} {rep.message ? `· ${rep.message}` : ''}
                    </span>
                    <button
                      type="button"
                      disabled={benchmarkingId() === rep.id}
                      onClick={() => void benchmarkEngine(rep.id)}
                      style={{ padding: '2px 7px', 'border-radius': '5px', background: 'rgba(255,255,255,0.08)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.14)', 'font-size': '10px', cursor: 'pointer' }}
                    >
                      Benchmark
                    </button>
                  </div>
                  <Show when={(rep.failingChecks ?? []).length > 0}>
                    <div style={{ color: '#fde68a', 'font-size': '10px' }}>
                      Fix: {rep.failingChecks![0].remediation}
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>

        {/* Canaries summary */}
        <Show when={canaries().length > 0}>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
            <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
              Canary Rollouts
            </div>
            <For each={canaries()}>
              {(c) => {
                const gate = () => deriveCanaryGateState(c)
                const d = () => formatCanaryDelta(c.baseline, c.metrics)
                return (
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
                      'font-family': 'ui-monospace, monospace',
                    }}
                  >
                    <div>
                      <div>
                        {c.candidateId} ({c.traffic}%) · {gate().label}
                      </div>
                      <div style={{ 'font-size': '10px', color: '#9ca3af' }}>
                        success {d().successPp} · latency {d().latencyPct}
                      </div>
                    </div>
                    <Show when={c.status === 'running'}>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          type="button"
                          disabled={canaryBusyId() === c.canaryId}
                          onClick={() => void promoteCanary(c.canaryId)}
                          style={{ padding: '3px 8px', 'border-radius': '5px', background: 'rgba(16,185,129,0.2)', color: '#6ee7b7', border: '1px solid rgba(16,185,129,0.4)', 'font-size': '10px', cursor: 'pointer' }}
                        >
                          Promote
                        </button>
                        <button
                          type="button"
                          disabled={canaryBusyId() === c.canaryId}
                          onClick={() => void rollbackCanary(c.canaryId)}
                          style={{ padding: '3px 8px', 'border-radius': '5px', background: 'rgba(239,68,68,0.18)', color: '#fca5a5', border: '1px solid rgba(239,68,68,0.45)', 'font-size': '10px', cursor: 'pointer' }}
                        >
                          Rollback
                        </button>
                      </div>
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>

        {/* Pending patches */}
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
            <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
              Pending patches ({patches().length})
            </div>
            <button
              type="button"
              onClick={() => void load()}
              style={{
                padding: '4px 8px',
                'border-radius': '6px',
                border: '1px solid rgba(255,255,255,0.12)',
                background: 'rgba(255,255,255,0.06)',
                color: '#9ca3af',
                cursor: 'pointer',
                'font-size': '11px',
              }}
            >
              ↻ Refresh
            </button>
          </div>
          <Show when={patches().length === 0}>
            <div
              style={{
                padding: '14px',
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
                    <div style={{ flex: '1', 'min-width': '200px' }}>
                      <div style={{ 'font-family': 'ui-monospace, monospace', 'font-size': '10px', color: '#9ca3af' }}>
                        <strong style={{ color: '#a5b4fc' }}>{p.painPointId}</strong>
                        {p.targetFile ? ` · ${p.targetFile}` : ''}
                        {p.expectedHash ? ` · hash:${p.expectedHash.slice(0, 12)}` : ''}
                      </div>
                      <div style={{ 'font-size': '11px', color: '#d1d5db', 'margin-top': '3px' }}>
                        {p.reason}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        onClick={() => setExpandedDiffId((c) => (c === p.id ? null : p.id))}
                        style={{ padding: '4px 8px', 'border-radius': '6px', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.14)', color: '#e5e7eb', 'font-size': '11px', cursor: 'pointer' }}
                      >
                        {isExpanded() ? 'Hide' : 'Diff'}
                      </button>
                      <button
                        type="button"
                        disabled={approving() === p.id || denying() === p.id}
                        onClick={() => void approve(p)}
                        style={{ padding: '4px 10px', 'border-radius': '6px', background: 'rgba(99,102,241,0.85)', border: '1px solid rgba(99,102,241,0.5)', color: 'white', 'font-size': '11px', 'font-weight': '600', cursor: 'pointer' }}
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
                        style={{ padding: '4px 10px', 'border-radius': '6px', background: 'rgba(239,68,68,0.18)', border: '1px solid rgba(239,68,68,0.45)', color: '#fca5a5', 'font-size': '11px', 'font-weight': '600', cursor: 'pointer' }}
                      >
                        Deny
                      </button>
                    </div>
                  </div>
                  <pre
                    style={{
                      margin: '0',
                      padding: '6px 8px',
                      'border-radius': '6px',
                      background: 'rgba(0,0,0,0.28)',
                      border: '1px solid rgba(255,255,255,0.06)',
                      'font-size': '10px',
                      'font-family': 'ui-monospace, monospace',
                      'white-space': 'pre-wrap',
                      'word-break': 'break-word',
                      color: '#d1d5db',
                      'max-height': isExpanded() ? '260px' : '75px',
                      overflow: 'auto',
                    }}
                  >
                    {isExpanded() ? p.change : p.change.slice(0, 300)}
                  </pre>
                  <Show when={isDenyingThis()}>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <input
                        type="text"
                        placeholder="Rejection reason…"
                        value={denyReason()}
                        onInput={(e) => setDenyReason(e.currentTarget.value)}
                        style={{ flex: '1', padding: '4px 8px', 'border-radius': '6px', background: '#161922', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.12)', 'font-size': '11px' }}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          await deny(p, denyReason().trim() || undefined)
                          setDenyTargetId(null)
                          setDenyReason('')
                        }}
                        style={{ padding: '4px 10px', 'border-radius': '6px', background: 'rgba(239,68,68,0.25)', color: '#fca5a5', border: '1px solid rgba(239,68,68,0.45)', 'font-size': '11px' }}
                      >
                        Confirm
                      </button>
                    </div>
                  </Show>
                </div>
              )
            }}
          </For>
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
                        padding: '4px 9px',
                        'border-radius': '6px',
                        border: '1px solid rgba(99,102,241,0.45)',
                        background: 'rgba(99,102,241,0.18)',
                        color: '#c7d2fe',
                        cursor: 'pointer',
                        'font-size': '11px',
                      }}
                    >
                      Renew
                    </button>
                    <button
                      type="button"
                      disabled={revoking() === lease.leaseId}
                      onClick={() => void revokeLease(lease)}
                      style={{
                        padding: '4px 9px',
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

        {/* Compact Cycle History */}
        <Show when={cycles().length > 0}>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
            <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
              Recent Cycles
            </div>
            <For each={cycles().slice(0, 5)}>
              {(cyc) => (
                <div
                  style={{
                    display: 'flex',
                    'justify-content': 'space-between',
                    'font-size': '10px',
                    'font-family': 'ui-monospace, monospace',
                    color: '#9ca3af',
                  }}
                >
                  <span>
                    {cyc.status.toUpperCase()} · {cyc.kind} · {cyc.summary}
                  </span>
                  <span>{formatCycleDuration(cyc.durationMs)}</span>
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  )
}
