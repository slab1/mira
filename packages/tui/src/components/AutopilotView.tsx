/**
 * AutopilotView — TUI port of web/src/components/AutopilotPanel.tsx
 *
 * Shows scheduler status, next/last run, eval delta, pending patches with Approve/Deny,
 * and active L5 maintainer leases with Revoke.
 * Dark TUI styling (rgba, no CSS vars) to match TraceView/SettingsView.
 * Exposed via /autopilot command and Settings → Autopilot tab.
 */

import { createEffect, createSignal, onMount, Show, For } from 'solid-js'
import { rpc } from '../rpc/client'
import { createAutopilotController, formatAutopilotTime } from '../stores/autopilot'
import { toast } from './Toast'

export default function AutopilotView(props: { open: boolean; onClose: () => void }) {
  const ctrl = createAutopilotController()
  const {
    delta,
    patches,
    leases,
    assignedWorkspace,
    availableWorkspaces,
    assigningWorkspace,
    loading,
    error,
    approving,
    denying,
    revoking,
    load,
    approve,
    deny,
    revokeLease,
    assignWorkspace,
    statusLabel,
    isRunning,
    nextRun,
    lastRun,
  } = ctrl
  const [selectedWs, setSelectedWs] = createSignal('')

  onMount(() => {
    if (props.open) void load()
  })

  // reload when opened
  const isOpen = () => props.open
  let prevOpen = false
  const checkOpen = () => {
    const o = isOpen()
    if (o && !prevOpen) void load()
    prevOpen = o
  }
  createEffect(() => {
    void props.open
    checkOpen()
  })

  const fmt = formatAutopilotTime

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
            width: 'min(720px, 96vw)',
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
              padding: '14px 16px',
              'border-bottom': '1px solid rgba(255,255,255,0.08)',
              'flex-shrink': '0',
            }}
          >
            <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
              <span id="autopilot-title" style={{ 'font-weight': '700', 'font-size': '15px' }}>
                Autopilot
              </span>
              <span
                style={{
                  padding: '2px 8px',
                  'border-radius': '999px',
                  'font-size': '11px',
                  'font-weight': '600',
                  background: isRunning() ? 'rgba(52,211,153,0.15)' : 'rgba(255,255,255,0.06)',
                  border: isRunning()
                    ? '1px solid rgba(52,211,153,0.25)'
                    : '1px solid rgba(255,255,255,0.08)',
                  color: isRunning() ? '#6ee7b7' : '#9ca3af',
                }}
              >
                {statusLabel()}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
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

            <Show when={!loading() && !error()}>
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
                    <div
                      style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}
                    >
                      <span style={{ color: '#6b7280' }}>Next run</span>
                      <span
                        style={{
                          color: '#e5e7eb',
                          'font-family': 'ui-monospace, monospace',
                          'font-size': '11px',
                        }}
                      >
                        {fmt(nextRun())}
                      </span>
                    </div>
                    <div
                      style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}
                    >
                      <span style={{ color: '#6b7280' }}>Last run</span>
                      <span
                        style={{
                          color: '#e5e7eb',
                          'font-family': 'ui-monospace, monospace',
                          'font-size': '11px',
                        }}
                      >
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
                    fallback={
                      <div style={{ 'font-size': '12px', color: '#6b7280' }}>No eval data yet</div>
                    }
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
                      <div
                        style={{
                          'font-size': '11px',
                          color: '#6b7280',
                          'font-family': 'ui-monospace, monospace',
                        }}
                      >
                        Session {(delta()?.sessionID ?? '').slice(0, 8) || '—'}
                      </div>
                    </div>
                  </Show>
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
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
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
                    Assigned workspace
                  </div>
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
                        'font-size': '11px',
                        color: '#e5e7eb',
                        'font-family': 'ui-monospace, monospace',
                      }}
                    >
                      {ws().projectName || ws().projectId} · {ws().workspaceId} · {ws().branch} ·{' '}
                      {ws().autonomyLevel ?? 'L2'} ({ws().isolationMode})
                      {assignedWorkspace().baseBranch
                        ? ` · base:${assignedWorkspace().baseBranch}`
                        : ''}
                    </div>
                  )}
                </Show>
                <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                  <select
                    aria-label="Select workspace for Autopilot"
                    value={selectedWs() || assignedWorkspace().workspaceId || ''}
                    onChange={(e) => setSelectedWs(e.currentTarget.value)}
                    style={{
                      flex: '1',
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
                  <button
                    type="button"
                    disabled={
                      assigningWorkspace() ||
                      !(selectedWs() || assignedWorkspace().workspaceId)
                    }
                    onClick={() => {
                      const target = selectedWs() || assignedWorkspace().workspaceId || null
                      if (target) void assignWorkspace(target)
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
              </div>

              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
                  Pending self-improvement patches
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
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <For each={patches()}>
                    {(p) => (
                      <div
                        style={{
                          padding: '10px 12px',
                          'border-radius': '8px',
                          background: 'rgba(255,255,255,0.03)',
                          border: '1px solid rgba(255,255,255,0.08)',
                          display: 'flex',
                          gap: '10px',
                          'align-items': 'flex-start',
                          'justify-content': 'space-between',
                        }}
                      >
                        <div
                          style={{
                            flex: '1',
                            'min-width': '0',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '4px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              gap: '6px',
                              'flex-wrap': 'wrap',
                              'align-items': 'center',
                            }}
                          >
                            <span
                              style={{
                                display: 'inline-flex',
                                padding: '1px 6px',
                                'border-radius': '999px',
                                background: 'rgba(99,102,241,0.15)',
                                border: '1px solid rgba(99,102,241,0.25)',
                                color: '#a5b4fc',
                                'font-size': '10px',
                                'font-weight': '600',
                                'font-family': 'ui-monospace, monospace',
                              }}
                            >
                              {p.painPointId}
                            </span>
                            <Show when={p.targetFile}>
                              <span
                                style={{
                                  'font-size': '10px',
                                  color: '#93c5fd',
                                  'font-family': 'ui-monospace, monospace',
                                }}
                              >
                                {p.targetFile}
                              </span>
                            </Show>
                            <Show when={p.expectedHash}>
                              <span
                                style={{
                                  'font-size': '10px',
                                  color: '#9ca3af',
                                  'font-family': 'ui-monospace, monospace',
                                }}
                              >
                                hash:{p.expectedHash!.slice(0, 12)}
                              </span>
                            </Show>
                          </div>
                          <div
                            style={{
                              'font-size': '11px',
                              color: '#9ca3af',
                              'line-height': '1.4',
                              'word-break': 'break-word',
                            }}
                          >
                            {p.reason}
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
                              'max-height': '80px',
                              overflow: 'auto',
                            }}
                          >
                            {p.change.slice(0, 300)}
                          </pre>
                        </div>
                        <div style={{ display: 'flex', gap: '6px', 'flex-shrink': '0' }}>
                          <button
                            type="button"
                            disabled={approving() === p.id || denying() === p.id}
                            onClick={() => void approve(p)}
                            style={{
                              padding: '6px 12px',
                              'border-radius': '6px',
                              border: '1px solid rgba(99,102,241,0.5)',
                              background:
                                approving() === p.id
                                  ? 'rgba(255,255,255,0.06)'
                                  : 'rgba(99,102,241,0.85)',
                              color: approving() === p.id ? 'rgba(255,255,255,0.5)' : 'white',
                              cursor:
                                approving() === p.id || denying() === p.id
                                  ? 'not-allowed'
                                  : 'pointer',
                              'font-size': '11px',
                              'font-weight': '600',
                            }}
                          >
                            {approving() === p.id ? 'Approving…' : 'Approve'}
                          </button>
                          <button
                            type="button"
                            disabled={approving() === p.id || denying() === p.id}
                            onClick={() => void deny(p)}
                            style={{
                              padding: '6px 10px',
                              'border-radius': '6px',
                              border: '1px solid rgba(239,68,68,0.45)',
                              background:
                                denying() === p.id
                                  ? 'rgba(255,255,255,0.06)'
                                  : 'rgba(239,68,68,0.18)',
                              color: denying() === p.id ? 'rgba(255,255,255,0.5)' : '#fca5a5',
                              cursor:
                                approving() === p.id || denying() === p.id
                                  ? 'not-allowed'
                                  : 'pointer',
                              'font-size': '11px',
                              'font-weight': '600',
                            }}
                          >
                            {denying() === p.id ? 'Denying…' : 'Deny'}
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              let text = ''
                              try {
                                text = await rpc.exportProposalMarkdown(p.id)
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
                                  toast.success(`Copied proposal ${p.id} to clipboard`)
                                } else {
                                  toast.info(text.slice(0, 80))
                                }
                              } catch {
                                toast.info(text.slice(0, 80))
                              }
                            }}
                            style={{
                              padding: '6px 10px',
                              'border-radius': '6px',
                              border: '1px solid rgba(255,255,255,0.15)',
                              background: 'rgba(255,255,255,0.06)',
                              color: '#e5e7eb',
                              cursor: 'pointer',
                              'font-size': '11px',
                              'font-weight': '600',
                            }}
                          >
                            Copy PR
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </div>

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
                            actor:{lease.actorId} · expires:{fmt(lease.expiresAt)}
                          </span>
                        </div>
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
                    )}
                  </For>
                </div>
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
