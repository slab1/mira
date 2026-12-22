/**
 * PlaybooksView — TUI operational playbooks and mission proof inspector.
 *
 * Provides governance for:
 * - Playbook registry (id, version, title, permissions cap, state)
 * - Revision approval center (approve / reject pending proposals)
 * - Mission proof bundles (preflight gates, attestation)
 */

import { createEffect, createSignal, For, onMount, Show } from 'solid-js'
import {
  rpc,
  type MissionProof,
  type MissionSummary,
  type PlaybookPendingApproval,
  type PlaybookSummary,
} from '../rpc/client'

type Tab = 'playbooks' | 'approvals' | 'missions'

export default function PlaybooksView(props: {
  open: boolean
  onClose: () => void
  sessionId?: string | null
}) {
  const [tab, setTab] = createSignal<Tab>('playbooks')
  const [playbooks, setPlaybooks] = createSignal<PlaybookSummary[]>([])
  const [approvals, setApprovals] = createSignal<PlaybookPendingApproval[]>([])
  const [missions, setMissions] = createSignal<MissionSummary[]>([])
  const [selectedMissionId, setSelectedMissionId] = createSignal<string>('')
  const [missionProof, setMissionProof] = createSignal<MissionProof | null>(null)
  const [loading, setLoading] = createSignal<boolean>(true)
  const [error, setError] = createSignal<string | null>(null)
  const [deciding, setDeciding] = createSignal<string | null>(null)

  const loadData = async () => {
    setLoading(true)
    setError(null)
    try {
      const [pbList, appList, missList] = await Promise.all([
        rpc.listPlaybooks().catch(() => [] as PlaybookSummary[]),
        rpc.listPendingPlaybookApprovals().catch(() => [] as PlaybookPendingApproval[]),
        rpc.listMissions().catch(() => [] as MissionSummary[]),
      ])
      setPlaybooks(pbList)
      setApprovals(appList)
      setMissions(missList)

      const targetSession = props.sessionId || missList[0]?.id || ''
      if (targetSession) {
        setSelectedMissionId(targetSession)
        const proof = await rpc.getMissionProof(targetSession).catch(() => null)
        setMissionProof(proof)
      }
    } catch (e) {
      setError((e as Error).message ?? 'Failed to load playbooks')
    } finally {
      setLoading(false)
    }
  }

  const loadProofForSession = async (sid: string) => {
    setSelectedMissionId(sid)
    try {
      const proof = await rpc.getMissionProof(sid).catch(() => null)
      setMissionProof(proof)
    } catch {
      setMissionProof(null)
    }
  }

  const handleDecision = async (
    item: PlaybookPendingApproval,
    action: 'approve' | 'reject',
  ) => {
    setDeciding(item.id)
    try {
      const rationale =
        action === 'approve' ? 'Approved by operator in TUI' : 'Rejected by operator in TUI'
      await rpc.decidePlaybookRevision(item.playbookId, item.version, action, rationale)
      setApprovals((prev) => prev.filter((a) => a.id !== item.id))
    } catch (e) {
      setError((e as Error).message ?? `Failed to ${action} revision`)
    } finally {
      setDeciding(null)
    }
  }

  onMount(() => {
    if (props.open) void loadData()
  })

  let prevOpen = false
  createEffect(() => {
    const o = props.open
    if (o && !prevOpen) void loadData()
    prevOpen = o
  })

  return (
    <Show when={props.open}>
      <div
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose()
        }}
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
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="playbooks-title"
          onClick={(e) => e.stopPropagation()}
          style={{
            width: 'min(760px, 96vw)',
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
              <span id="playbooks-title" style={{ 'font-weight': '700', 'font-size': '15px' }}>
                Governance & Playbooks
              </span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  onClick={() => setTab('playbooks')}
                  style={{
                    padding: '3px 8px',
                    'border-radius': '6px',
                    'font-size': '11px',
                    border:
                      tab() === 'playbooks'
                        ? '1px solid rgba(99,102,241,0.5)'
                        : '1px solid rgba(255,255,255,0.08)',
                    background:
                      tab() === 'playbooks'
                        ? 'rgba(99,102,241,0.2)'
                        : 'rgba(255,255,255,0.04)',
                    color: tab() === 'playbooks' ? '#a5b4fc' : '#9ca3af',
                    cursor: 'pointer',
                  }}
                >
                  Playbooks ({playbooks().length})
                </button>
                <button
                  type="button"
                  onClick={() => setTab('approvals')}
                  style={{
                    padding: '3px 8px',
                    'border-radius': '6px',
                    'font-size': '11px',
                    border:
                      tab() === 'approvals'
                        ? '1px solid rgba(99,102,241,0.5)'
                        : '1px solid rgba(255,255,255,0.08)',
                    background:
                      tab() === 'approvals'
                        ? 'rgba(99,102,241,0.2)'
                        : 'rgba(255,255,255,0.04)',
                    color: tab() === 'approvals' ? '#a5b4fc' : '#9ca3af',
                    cursor: 'pointer',
                  }}
                >
                  Approvals ({approvals().length})
                </button>
                <button
                  type="button"
                  onClick={() => setTab('missions')}
                  style={{
                    padding: '3px 8px',
                    'border-radius': '6px',
                    'font-size': '11px',
                    border:
                      tab() === 'missions'
                        ? '1px solid rgba(99,102,241,0.5)'
                        : '1px solid rgba(255,255,255,0.08)',
                    background:
                      tab() === 'missions'
                        ? 'rgba(99,102,241,0.2)'
                        : 'rgba(255,255,255,0.04)',
                    color: tab() === 'missions' ? '#a5b4fc' : '#9ca3af',
                    cursor: 'pointer',
                  }}
                >
                  Missions ({missions().length})
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
              <button
                type="button"
                onClick={() => void loadData()}
                disabled={loading()}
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
                aria-label="Close playbooks"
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
              gap: '10px',
            }}
          >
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

            {/* Tab: Playbooks */}
            <Show when={tab() === 'playbooks'}>
              <Show when={playbooks().length === 0}>
                <div
                  style={{
                    padding: '16px',
                    'border-radius': '8px',
                    border: '1px dashed rgba(255,255,255,0.12)',
                    color: '#6b7280',
                    'font-size': '12px',
                    'text-align': 'center',
                  }}
                >
                  No operational playbooks registered
                </div>
              </Show>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                <For each={playbooks()}>
                  {(pb) => (
                    <div
                      style={{
                        padding: '10px 12px',
                        'border-radius': '8px',
                        background: 'rgba(255,255,255,0.03)',
                        border: '1px solid rgba(255,255,255,0.08)',
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                      }}
                    >
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '3px' }}>
                        <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                          <span
                            style={{
                              color: '#a5b4fc',
                              'font-family': 'ui-monospace, monospace',
                              'font-weight': '700',
                              'font-size': '12px',
                            }}
                          >
                            {pb.id}
                          </span>
                          <span
                            style={{
                              padding: '1px 6px',
                              'border-radius': '999px',
                              background: 'rgba(255,255,255,0.06)',
                              'font-size': '10px',
                              color: '#9ca3af',
                            }}
                          >
                            v{pb.version}
                          </span>
                          <span
                            style={{
                              padding: '1px 6px',
                              'border-radius': '999px',
                              background:
                                pb.state === 'approved'
                                  ? 'rgba(52,211,153,0.15)'
                                  : 'rgba(255,255,255,0.06)',
                              color: pb.state === 'approved' ? '#6ee7b7' : '#9ca3af',
                              'font-size': '10px',
                            }}
                          >
                            {pb.state}
                          </span>
                        </div>
                        <div style={{ 'font-size': '12px', color: '#d1d5db' }}>{pb.title}</div>
                        <div style={{ 'font-size': '10px', color: '#6b7280' }}>
                          cap:{pb.permissionsCap} · category:{pb.category}
                        </div>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            {/* Tab: Approvals */}
            <Show when={tab() === 'approvals'}>
              <Show when={approvals().length === 0}>
                <div
                  style={{
                    padding: '16px',
                    'border-radius': '8px',
                    border: '1px dashed rgba(255,255,255,0.12)',
                    color: '#6b7280',
                    'font-size': '12px',
                    'text-align': 'center',
                  }}
                >
                  No pending playbook revisions awaiting decision
                </div>
              </Show>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                <For each={approvals()}>
                  {(item) => (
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
                      }}
                    >
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '3px' }}>
                        <span
                          style={{
                            color: '#e5e7eb',
                            'font-family': 'ui-monospace, monospace',
                            'font-weight': '600',
                            'font-size': '12px',
                          }}
                        >
                          {item.playbookId} v{item.version}
                        </span>
                        <span style={{ 'font-size': '11px', color: '#9ca3af' }}>
                          creator:{item.createdBy || 'unknown'} · state:{item.state}
                        </span>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          disabled={deciding() === item.id}
                          onClick={() => void handleDecision(item, 'approve')}
                          style={{
                            padding: '4px 10px',
                            'border-radius': '6px',
                            border: '1px solid rgba(52,211,153,0.4)',
                            background: 'rgba(52,211,153,0.18)',
                            color: '#6ee7b7',
                            cursor: deciding() === item.id ? 'not-allowed' : 'pointer',
                            'font-size': '11px',
                            'font-weight': '600',
                          }}
                        >
                          {deciding() === item.id ? '…' : 'Approve'}
                        </button>
                        <button
                          type="button"
                          disabled={deciding() === item.id}
                          onClick={() => void handleDecision(item, 'reject')}
                          style={{
                            padding: '4px 10px',
                            'border-radius': '6px',
                            border: '1px solid rgba(239,68,68,0.4)',
                            background: 'rgba(239,68,68,0.18)',
                            color: '#fca5a5',
                            cursor: deciding() === item.id ? 'not-allowed' : 'pointer',
                            'font-size': '11px',
                            'font-weight': '600',
                          }}
                        >
                          {deciding() === item.id ? '…' : 'Reject'}
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            {/* Tab: Missions */}
            <Show when={tab() === 'missions'}>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <For each={missions()}>
                    {(m) => (
                      <button
                        type="button"
                        onClick={() => void loadProofForSession(m.id)}
                        style={{
                          padding: '4px 8px',
                          'border-radius': '6px',
                          'font-size': '11px',
                          'font-family': 'ui-monospace, monospace',
                          border:
                            selectedMissionId() === m.id
                              ? '1px solid rgba(99,102,241,0.5)'
                              : '1px solid rgba(255,255,255,0.08)',
                          background:
                            selectedMissionId() === m.id
                              ? 'rgba(99,102,241,0.2)'
                              : 'rgba(255,255,255,0.03)',
                          color: selectedMissionId() === m.id ? '#a5b4fc' : '#9ca3af',
                          cursor: 'pointer',
                        }}
                      >
                        {m.id.slice(0, 8)} ({m.status || 'mission'})
                      </button>
                    )}
                  </For>
                </div>

                <div
                  style={{
                    padding: '12px',
                    'border-radius': '8px',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid rgba(255,255,255,0.08)',
                  }}
                >
                  <div
                    style={{
                      'font-size': '11px',
                      'font-weight': '700',
                      color: '#9ca3af',
                      'margin-bottom': '6px',
                    }}
                  >
                    Mission Proof & Preflight ({selectedMissionId() || 'None selected'})
                  </div>
                  <Show
                    when={
                      missionProof()?.proof ||
                      missionProof()?.proofBundle ||
                      missionProof()?.preflight
                    }
                    fallback={
                      <div style={{ color: '#6b7280', 'font-size': '11px' }}>
                        No proof bundle available for session {selectedMissionId() || '—'}
                      </div>
                    }
                  >
                    <pre
                      style={{
                        margin: '0',
                        padding: '8px',
                        'border-radius': '6px',
                        background: 'rgba(0,0,0,0.3)',
                        border: '1px solid rgba(255,255,255,0.06)',
                        'font-size': '11px',
                        'font-family': 'ui-monospace, monospace',
                        'white-space': 'pre-wrap',
                        color: '#d1d5db',
                        'max-height': '220px',
                        overflow: 'auto',
                      }}
                    >
                      {JSON.stringify(
                        {
                          proof: missionProof()?.proof ?? missionProof()?.proofBundle ?? null,
                          preflight: missionProof()?.preflight ?? null,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </Show>
                </div>
              </div>
            </Show>
          </div>

          {/* Footer */}
          <div
            style={{
              padding: '10px 16px',
              'border-top': '1px solid rgba(255,255,255,0.08)',
              display: 'flex',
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
