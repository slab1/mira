// @ts-nocheck
import { createSignal, onMount, Show, For } from 'solid-js'
import { api } from '../api/client'
import type {
  SchedulerStatus,
  EvalDelta,
  Patch,
  AutopilotWorkspaceState,
  AutopilotWorkspaceSummary,
} from '../api/client'
import { filterWritableAgentWorkspaces } from './autopilotHelpers'

export function AutopilotPanel() {
  const [status, setStatus] = createSignal<SchedulerStatus | null>(null)
  const [delta, setDelta] = createSignal<EvalDelta | null>(null)
  const [patches, setPatches] = createSignal<Patch[]>([])
  const [assignedWs, setAssignedWs] = createSignal<AutopilotWorkspaceState>({
    workspaceId: null,
    baseBranch: null,
    valid: true,
    workspace: null,
  })
  const [workspaces, setWorkspaces] = createSignal<AutopilotWorkspaceSummary[]>([])
  const [selectedWsId, setSelectedWsId] = createSignal('')
  const [baseBranch, setBaseBranch] = createSignal('')
  const [savingWs, setSavingWs] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [approving, setApproving] = createSignal<string | null>(null)

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const [s, d, p, aw, wlist] = await Promise.all([
        api.getLearningSchedulerStatus(),
        api.getLearningLastEvalDelta(),
        api.listPendingPatches(),
        api
          .getAutopilotWorkspace()
          .catch(() => ({ workspaceId: null, baseBranch: null, valid: true, workspace: null })),
        api.listAgentWorkspaces().catch(() => [] as AutopilotWorkspaceSummary[]),
      ])
      setStatus(s as SchedulerStatus)
      setDelta(d as EvalDelta)
      setPatches(p as Patch[])
      setAssignedWs(aw)
      setSelectedWsId(aw.workspaceId ?? '')
      setBaseBranch(aw.baseBranch ?? '')
      setWorkspaces(filterWritableAgentWorkspaces(wlist))
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load autopilot')
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    load()
  })

  const assignWorkspace = async (targetId: string | null) => {
    setSavingWs(true)
    setError(null)
    try {
      const next = await api.assignAutopilotWorkspace(
        targetId,
        targetId ? { baseBranch: baseBranch().trim() || null } : undefined,
      )
      setAssignedWs(next)
      setSelectedWsId(next.workspaceId ?? '')
      setBaseBranch(next.baseBranch ?? '')
    } catch (e: any) {
      setError(e?.message ?? 'Failed to update assigned workspace')
    } finally {
      setSavingWs(false)
    }
  }

  const approve = async (patch: Patch) => {
    setApproving(patch.id)
    setError(null)
    try {
      await api.approvePatch(patch.id, {
        expectedHash: patch.expectedHash,
        source: patch.source,
      })
      setPatches((ps) => ps.filter((p) => p.id !== patch.id))
    } catch (e: any) {
      setError(e?.message ?? 'Failed to approve patch')
    } finally {
      setApproving(null)
    }
  }

  const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—')

  return (
    <section class="card" aria-labelledby="autopilot-title">
      <header class="card-head">
        <h2 id="autopilot-title">Autopilot</h2>
        <span class={`pill ${status()?.status === 'running' ? 'pill-ok' : 'pill-muted'}`}>
          {status()?.status ?? 'idle'}
        </span>
      </header>

      <Show when={loading()}>
        <div class="skeleton" aria-live="polite">
          Loading autopilot…
        </div>
      </Show>

      <Show when={error()}>
        <div class="alert alert-danger" role="alert">
          {error()}
        </div>
      </Show>

      <Show when={!loading() && !error()}>
        <div class="grid-2">
          <div class="card">
            <h3>Schedule</h3>
            <dl>
              <div>
                <dt>Next run</dt>
                <dd>{fmt(status()?.nextRunAt)}</dd>
              </div>
              <div>
                <dt>Last run</dt>
                <dd>{fmt(status()?.lastRunAt)}</dd>
              </div>
            </dl>
          </div>
          <div class="card">
            <h3>Last eval delta</h3>
            <Show when={delta()}>
              <div>
                <div class="fs-lg">
                  {delta()!.delta >= 0 ? '+' : ''}
                  {delta()!.delta.toFixed(2)}
                </div>
                <div class="fg-muted">Session {delta()!.sessionID}</div>
              </div>
            </Show>
            <Show when={!delta()}>
              <div class="fg-muted">No eval data yet</div>
            </Show>
          </div>
        </div>

        <div class="section">
          <div class="card">
            <header class="card-head">
              <h3>Assigned workspace</h3>
              <Show when={assignedWs().workspaceId}>
                <span class={`pill ${assignedWs().valid ? 'pill-ok' : 'pill-muted'}`}>
                  {assignedWs().valid ? 'active' : 'unavailable'}
                </span>
              </Show>
            </header>
            <Show when={assignedWs().workspaceId && !assignedWs().valid}>
              <div class="alert alert-danger" role="alert">
                {`Assigned workspace ${assignedWs().workspaceId} unavailable: ${assignedWs().reason ?? 'invalid'}`}
              </div>
            </Show>
            <Show
              when={assignedWs().workspace}
              fallback={
                <p class="fg-muted">Default repository root (no isolated workspace assigned)</p>
              }
            >
              {(ws) => (
                <dl>
                  <div>
                    <dt>Workspace</dt>
                    <dd class="mono">
                      {ws().projectName || ws().projectId} · {ws().workspaceId}
                    </dd>
                  </div>
                  <div>
                    <dt>Policy</dt>
                    <dd class="mono">
                      {ws().branch} · {ws().autonomyLevel ?? 'L2'} ({ws().isolationMode})
                    </dd>
                  </div>
                  <Show when={assignedWs().baseBranch}>
                    <div>
                      <dt>PR base branch</dt>
                      <dd class="mono">{assignedWs().baseBranch}</dd>
                    </div>
                  </Show>
                </dl>
              )}
            </Show>
            <div class="row">
              <select
                aria-label="Select workspace for Autopilot"
                value={selectedWsId()}
                onChange={(e) => setSelectedWsId(e.currentTarget.value)}
              >
                <option value="">Choose writable workspace…</option>
                <For each={workspaces()}>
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
                placeholder="PR base branch (default main)"
                value={baseBranch()}
                onInput={(e) => setBaseBranch(e.currentTarget.value)}
              />
              <button
                class="btn btn-primary"
                disabled={savingWs() || !selectedWsId()}
                onClick={() => assignWorkspace(selectedWsId() || null)}
              >
                {savingWs() ? 'Saving…' : 'Assign'}
              </button>
              <Show when={assignedWs().workspaceId}>
                <button
                  class="btn"
                  disabled={savingWs()}
                  onClick={() => assignWorkspace(null)}
                >
                  Clear
                </button>
              </Show>
            </div>
          </div>
        </div>

        <div class="section">
          <h3>Pending self-improvement patches</h3>
          <Show when={patches().length === 0}>
            <div class="empty">No pending patches</div>
          </Show>
          <ul class="list" role="list">
            <For each={patches()}>
              {(p) => (
                <li class="card">
                  <div class="row">
                    <div>
                      <div class="chip">{p.painPointId}</div>
                      <p class="fg-muted">{p.reason}</p>
                      <pre class="mono">{p.change.slice(0, 300)}</pre>
                    </div>
                    <button
                      class="btn btn-primary"
                      aria-busy={approving() === p.id}
                      onClick={() => approve(p)}
                    >
                      {approving() === p.id ? 'Approving…' : 'Approve'}
                    </button>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </section>
  )
}
