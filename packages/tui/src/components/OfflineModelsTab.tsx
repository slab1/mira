/**
 * OfflineModelsTab — TUI Offline Model Library & Managed Local Runner panel.
 *
 * Uses existing `rpc.getOfflineCatalog`, `startOfflineDownload`,
 * `cancelOfflineDownload`, `assignCapabilitySlot`, `deleteOfflineModel`, and
 * loopback runner controls (`startOfflineRunner`, `stopOfflineRunner`).
 */

import { createSignal, createEffect, For, Show, onCleanup } from 'solid-js'
import { rpc } from '../rpc/client'

type CatalogData = Awaited<ReturnType<typeof rpc.getOfflineCatalog>>

const FIT_BADGE: Record<string, { label: string; color: string; bg: string }> = {
  recommended: { label: 'Recommended', color: '#6ee7b7', bg: 'rgba(16,185,129,0.14)' },
  fits: { label: 'Fits', color: '#93c5fd', bg: 'rgba(59,130,246,0.14)' },
  'too-large': { label: 'Too Large', color: '#fca5a5', bg: 'rgba(239,68,68,0.14)' },
}

const SLOTS = ['chat', 'reasoning', 'embed', 'compact', 'classify', 'extract']

export default function OfflineModelsTab() {
  const [data, setData] = createSignal<CatalogData | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [busyId, setBusyId] = createSignal<string | null>(null)
  const [selectedSlot, setSelectedSlot] = createSignal<Record<string, string>>({})
  const [modelDirs, setModelDirs] = createSignal<string[]>([])
  const [newPath, setNewPath] = createSignal('')

  const load = async (quiet = false, refresh = false) => {
    if (!quiet) setLoading(true)
    setError('')
    try {
      const [res, pathsRes] = await Promise.all([
        rpc.getOfflineCatalog(refresh),
        rpc.getOfflineModelPaths(refresh).catch(() => null),
      ])
      setData(res)
      if (pathsRes?.ok && Array.isArray(pathsRes.modelDirs)) {
        setModelDirs(pathsRes.modelDirs)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!quiet) setLoading(false)
    }
  }

  const handleAddPath = async () => {
    const p = newPath().trim()
    if (!p) return
    setBusyId('path:add')
    setNotice('')
    setError('')
    try {
      const res = await rpc.addOfflineModelPath(p)
      setModelDirs(res.modelDirs)
      setNewPath('')
      setNotice(`Added model scan path (${res.onDiskModels.length} model(s) detected).`)
      await load(true, true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleRemovePath = async (p: string) => {
    setBusyId(`path:rm:${p}`)
    setNotice('')
    setError('')
    try {
      const res = await rpc.removeOfflineModelPath(p)
      setModelDirs(res.modelDirs)
      setNotice(`Removed scan path (${res.onDiskModels.length} model(s) detected).`)
      await load(true, true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  createEffect(() => {
    void load(false)
    const timer = setInterval(() => {
      const d = data()
      const hasActive = d?.downloads?.some(
        (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'verifying',
      )
      if (hasActive) void load(true)
    }, 2500)
    onCleanup(() => clearInterval(timer))
  })

  const slotFor = (id: string, fallback: string) => selectedSlot()[id] || fallback || 'chat'

  const handleDownload = async (catalogId: string, purposes: string[]) => {
    setBusyId(`dl:${catalogId}`)
    setNotice('')
    setError('')
    try {
      const slot = slotFor(catalogId, purposes[0] ?? 'chat')
      const res = await rpc.startOfflineDownload({
        catalogId,
        method: 'auto',
        assignSlots: SLOTS.includes(slot) ? [slot] : undefined,
      })
      setNotice(`Started download (${res.job.status}) for ${catalogId}.`)
      await load(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleCancel = async (jobId: string) => {
    setBusyId(`cancel:${jobId}`)
    try {
      await rpc.cancelOfflineDownload(jobId)
      setNotice('Cancelled download.')
      await load(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleAssign = async (catalogId: string, modelId: string, purposes: string[]) => {
    const slot = slotFor(catalogId, purposes[0] ?? 'chat')
    setBusyId(`assign:${catalogId}`)
    setNotice('')
    setError('')
    try {
      await rpc.assignCapabilitySlot({ slot, model: modelId })
      setNotice(`Assigned ${modelId} to ${slot}.`)
      await load(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (catalogId: string) => {
    setBusyId(`del:${catalogId}`)
    setNotice('')
    setError('')
    try {
      await rpc.deleteOfflineModel(catalogId)
      setNotice(`Deleted ${catalogId}.`)
      await load(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleStartRunner = async (model: string) => {
    setBusyId(`run:${model}`)
    setNotice('')
    setError('')
    try {
      const res = await rpc.startOfflineRunner({ runtime: 'llama-server', model })
      setNotice(`Local runner started at ${res.runner.baseURL}.`)
      await load(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleStopRunner = async () => {
    setBusyId('stop-runner')
    setNotice('')
    setError('')
    try {
      await rpc.stopOfflineRunner()
      setNotice('Local runner stopped.')
      await load(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const cardStyle = {
    padding: '10px 12px',
    'border-radius': '8px',
    background: 'rgba(255,255,255,0.03)',
    border: '1px solid rgba(255,255,255,0.08)',
    display: 'flex',
    'flex-direction': 'column',
    gap: '8px',
  } as Record<string, string>

  const btnStyle = {
    padding: '4px 9px',
    'border-radius': '6px',
    border: '1px solid rgba(255,255,255,0.14)',
    background: 'rgba(255,255,255,0.06)',
    color: '#e5e7eb',
    'font-size': '11px',
    cursor: 'pointer',
  } as Record<string, string>

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
      <div
        style={{
          display: 'flex',
          'justify-content': 'space-between',
          'align-items': 'center',
          gap: '8px',
        }}
      >
        <div>
          <div style={{ 'font-size': '13px', 'font-weight': '700', color: '#e5e7eb' }}>
            Offline Models & Local Runner
          </div>
          <div style={{ 'font-size': '11px', color: '#6b7280' }}>
            Hardware-sized GGUF/Ollama downloads, on-disk detection, and capability slot routing.
          </div>
        </div>
        <button
          type="button"
          style={btnStyle}
          onClick={() => void load(false)}
          disabled={loading()}
        >
          {loading() ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <Show when={error()}>
        <div
          role="alert"
          style={{
            padding: '8px 10px',
            'border-radius': '6px',
            background: 'rgba(239,68,68,0.10)',
            border: '1px solid rgba(239,68,68,0.22)',
            color: '#fecaca',
            'font-size': '11px',
          }}
        >
          ⚠ {error()}
        </div>
      </Show>

      <Show when={notice()}>
        <div
          style={{
            padding: '8px 10px',
            'border-radius': '6px',
            background: 'rgba(16,185,129,0.10)',
            border: '1px solid rgba(16,185,129,0.22)',
            color: '#a7f3d0',
            'font-size': '11px',
          }}
        >
          ✓ {notice()}
        </div>
      </Show>

      <Show when={data()?.hardware}>
        {(hw) => (
          <div
            style={{
              ...cardStyle,
              'flex-direction': 'row',
              'justify-content': 'space-between',
              'font-size': '11px',
              color: '#9ca3af',
            }}
          >
            <span>
              RAM:{' '}
              <strong style={{ color: '#e5e7eb' }}>
                {hw().freeRamGb} / {hw().totalRamGb} GB
              </strong>
            </span>
            <span>
              Free disk:{' '}
              <strong style={{ color: '#e5e7eb' }}>
                {hw().freeDiskGb != null ? `${hw().freeDiskGb} GB` : 'unknown'}
              </strong>
            </span>
            <span>
              Dir: <code style={{ color: '#e5e7eb' }}>{hw().modelsDirLabel}</code>
            </span>
          </div>
        )}
      </Show>

      <Show when={data()?.runner}>
        {(runner) => (
          <div style={cardStyle}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
              }}
            >
              <div style={{ 'font-size': '12px', color: '#e5e7eb' }}>
                <strong>Loopback Runner:</strong>{' '}
                {runner().running
                  ? `${runner().runtime} (${runner().model}) on ${runner().baseURL}`
                  : 'Stopped'}
              </div>
              <Show when={runner().running}>
                <button
                  type="button"
                  style={btnStyle}
                  disabled={busyId() === 'stop-runner'}
                  onClick={() => void handleStopRunner()}
                >
                  Stop Runner
                </button>
              </Show>
            </div>
            <Show when={runner().lastError}>
              <div style={{ 'font-size': '11px', color: '#fca5a5' }}>{runner().lastError}</div>
            </Show>
          </div>
        )}
      </Show>

      <Show when={(data()?.downloads?.length ?? 0) > 0}>
        <div style={cardStyle}>
          <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#9ca3af' }}>
            ACTIVE & RECENT DOWNLOADS
          </div>
          <For each={data()!.downloads.slice(0, 5)}>
            {(job) => (
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  gap: '8px',
                  'font-size': '11px',
                }}
              >
                <span style={{ color: '#e5e7eb' }}>
                  {job.catalogId} — {job.status}
                  {job.progressPct != null ? ` (${job.progressPct}%)` : ''} · {job.detail}
                </span>
                <Show
                  when={
                    job.status === 'queued' ||
                    job.status === 'downloading' ||
                    job.status === 'verifying'
                  }
                >
                  <button
                    type="button"
                    style={btnStyle}
                    disabled={busyId() === `cancel:${job.id}`}
                    onClick={() => void handleCancel(job.id)}
                  >
                    Cancel
                  </button>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>

      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
        <For each={data()?.catalog ?? []}>
          {(item) => {
            const badge = FIT_BADGE[item.fit] ?? FIT_BADGE.fits
            const ggufFile = item.recommendedModelId.startsWith('llama-server/')
              ? item.recommendedModelId.slice('llama-server/'.length)
              : null
            return (
              <div style={cardStyle}>
                <div
                  style={{
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
                    gap: '8px',
                  }}
                >
                  <div>
                    <div style={{ 'font-size': '12px', 'font-weight': '700', color: '#e5e7eb' }}>
                      {item.name}
                    </div>
                    <div style={{ 'font-size': '11px', color: '#9ca3af' }}>
                      {item.fitReason}
                      <Show when={item.contextWindow}>
                        {' '}
                        · Context:{' '}
                        {item.contextWindow! >= 1024
                          ? `${Math.round(item.contextWindow! / 1024)}k`
                          : item.contextWindow}
                      </Show>
                      {' '}· Purposes: {item.purposes.join(', ')}
                      <Show when={item.assignedSlots.length > 0}>
                        {' '}
                        · Assigned:{' '}
                        <strong style={{ color: '#e5b842' }}>
                          {item.assignedSlots.join(', ')}
                        </strong>
                      </Show>
                    </div>
                  </div>
                  <span
                    style={{
                      padding: '2px 7px',
                      'border-radius': '6px',
                      'font-size': '10px',
                      color: badge.color,
                      background: badge.bg,
                      'white-space': 'nowrap',
                    }}
                  >
                    {badge.label}
                  </span>
                </div>
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    gap: '6px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <select
                    value={slotFor(item.id, item.purposes[0] ?? 'chat')}
                    onChange={(e) =>
                      setSelectedSlot((prev) => ({ ...prev, [item.id]: e.currentTarget.value }))
                    }
                    style={{
                      padding: '4px 6px',
                      'border-radius': '6px',
                      border: '1px solid rgba(255,255,255,0.12)',
                      background: 'rgba(0,0,0,0.35)',
                      color: '#e5e7eb',
                      'font-size': '11px',
                    }}
                  >
                    <For each={SLOTS}>{(slot) => <option value={slot}>{slot}</option>}</For>
                  </select>
                  <Show
                    when={!item.installed}
                    fallback={
                      <>
                        <button
                          type="button"
                          style={btnStyle}
                          disabled={busyId() === `assign:${item.id}`}
                          onClick={() =>
                            void handleAssign(item.id, item.recommendedModelId, item.purposes)
                          }
                        >
                          Assign Slot
                        </button>
                        <Show
                          when={ggufFile && data()?.runner?.availableRuntimes?.['llama-server']}
                        >
                          <button
                            type="button"
                            style={btnStyle}
                            disabled={busyId() === `run:${ggufFile}`}
                            onClick={() => void handleStartRunner(ggufFile!)}
                          >
                            Start Runner
                          </button>
                        </Show>
                        <button
                          type="button"
                          style={{ ...btnStyle, color: '#fca5a5' }}
                          disabled={busyId() === `del:${item.id}`}
                          onClick={() => void handleDelete(item.id)}
                        >
                          Delete
                        </button>
                      </>
                    }
                  >
                    <button
                      type="button"
                      style={{
                        ...btnStyle,
                        border: '1px solid rgba(229,184,66,0.45)',
                        background: 'rgba(229,184,66,0.18)',
                        color: '#e5b842',
                      }}
                      disabled={busyId() === `dl:${item.id}`}
                      onClick={() => void handleDownload(item.id, item.purposes)}
                    >
                      Download & Assign
                    </button>
                  </Show>
                </div>
              </div>
            )
          }}
        </For>
      </div>

      <Show when={(data()?.onDiskModels?.length ?? 0) > 0}>
        <div style={cardStyle}>
          <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#9ca3af' }}>
            DETECTED ON DISK ({data()!.onDiskModels!.length})
          </div>
          <For each={data()!.onDiskModels!.slice(0, 12)}>
            {(m) => (
              <div style={{ 'font-size': '11px', color: '#d1d5db' }}>
                <code>{m.name}</code> · {m.format} · {m.source} · {m.family} · runtime:{' '}
                {m.suggestedRuntime}
              </div>
            )}
          </For>
        </div>
      </Show>

      <div style={cardStyle}>
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            gap: '8px',
          }}
        >
          <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#9ca3af' }}>
            HOST MODEL SCAN PATHS ({modelDirs().length} custom)
          </div>
          <button
            type="button"
            disabled={busyId() === 'rescan'}
            onClick={() => void load(false, true)}
          >
            Rescan Host
          </button>
        </div>
        <div style={{ display: 'flex', gap: '6px' }}>
          <input
            type="text"
            value={newPath()}
            placeholder="~/ai/models or /mnt/models"
            onInput={(e) => setNewPath(e.currentTarget.value)}
            style={{ flex: 1, 'font-size': '11px' }}
          />
          <button
            type="button"
            disabled={busyId() === 'path:add' || !newPath().trim()}
            onClick={() => void handleAddPath()}
          >
            Add Path
          </button>
        </div>
        <For each={modelDirs()}>
          {(dir) => (
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '6px',
                'font-size': '11px',
                color: '#d1d5db',
              }}
            >
              <code>{dir}</code>
              <button
                type="button"
                disabled={busyId() === `path:rm:${dir}`}
                onClick={() => void handleRemovePath(dir)}
              >
                Remove
              </button>
            </div>
          )}
        </For>
        <Show when={(data()?.scanSources ?? []).some((s) => s.exists || s.origin !== 'default')}>
          <div style={{ 'font-size': '10px', color: '#9ca3af' }}>
            Active locations:{' '}
            {(data()?.scanSources ?? [])
              .filter((s) => s.exists || s.origin !== 'default')
              .map((s) => `${s.label} (${s.exists ? s.modelCount : 'missing'})`)
              .join(' · ')}
          </div>
        </Show>
      </div>
    </div>
  )
}
