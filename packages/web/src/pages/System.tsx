import { createSignal, onCleanup, onMount, Show, For } from 'solid-js'
import {
  api,
  req,
  type CapabilitySlotKey,
  type CapabilitySlotPolicy,
  type EngineHealthReport,
  type GatewayCapabilitiesResponse,
  type ManagedRuntimeStatus,
  type OfflineCatalogModel,
  type OfflineCatalogResponse,
  type OfflineMicroBundle,
  type OfflineDownloadJob,
  type SandboxStatusReport,
} from '../api/client'
import { DataStateBadge, type OperationalState } from '../components/DataState'
import { AuditTrail } from '../components/AuditTrail'
import { Card, SectionHeader, StatusRow } from '../components/DesignSystem'
import { EngineHealthPanel } from '../components/EngineHealthPanel'

interface HealthStatus {
  status: string
  healthy: boolean
  ok?: boolean
  version?: string
  uptime?: number
  tools?: number
  mcp?: number
  providers?: number
  engines?: Record<string, { status: string; healthy: boolean }>
}

interface SystemConfig {
  model: string
  provider: string
  loop?: { maxSteps?: number; contextLimit?: number }
  guardrails?: { enforce?: boolean }
}

interface DashboardData {
  agents: { total: number; avgReliability: number }
  governance: { totalProposals: number }
  learning: { totalMemories: number }
  workspace: { openItems: number }
  repo: { nodes: number; edges: number }
  cost: { totalTokens: number; totalRuns: number }
}

interface EngineEntry {
  id: string
  version: string
  capabilities: string[]
}

interface EngineHealthMap {
  ok: boolean
  count: number
  health: Record<string, EngineHealthReport>
}

const SLOT_LABELS: Array<{ key: CapabilitySlotKey; label: string }> = [
  { key: 'chat', label: 'Chat' },
  { key: 'reasoning', label: 'Reasoning' },
  { key: 'vision', label: 'Vision' },
  { key: 'embed', label: 'Embedding' },
  { key: 'compact', label: 'Compaction' },
  { key: 'classify', label: 'Classification' },
  { key: 'extract', label: 'Extraction' },
]

function formatCapabilityMode(mode: string): string {
  switch (mode) {
    case 'llm':
      return 'LLM'
    case 'rule-based':
      return 'Rule-based fallback'
    case 'extractive':
      return 'Extractive fallback'
    case 'keyword-fallback':
      return 'Keyword fallback'
    default:
      return mode
  }
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 MB'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

function formatCapabilityNote(note: string | undefined): string | null {
  if (!note) return null
  return note
    .replaceAll('saved-model-blocked-by-local-only', 'saved model blocked by local-only policy')
    .replaceAll('saved-config-missing-key', 'saved model missing API key')
    .replaceAll('saved-config-circuit-open', 'saved provider circuit open')
    .replaceAll('local-runtime-unreachable', 'local runtime not running')
    .replaceAll('saved-model-not-installed', 'saved model not installed')
    .replaceAll('explicit-override-missing-key', 'env override missing API key')
}

export default function SystemPage() {
  const [health, setHealth] = createSignal<HealthStatus | null>(null)
  const [config, setConfig] = createSignal<SystemConfig | null>(null)
  const [dashboard, setDashboard] = createSignal<DashboardData | null>(null)
  const [engines, setEngines] = createSignal<EngineEntry[]>([])
  const [engineHealth, setEngineHealth] = createSignal<Record<string, EngineHealthReport>>({})
  const [sandboxStatus, setSandboxStatus] = createSignal<SandboxStatusReport | null>(null)
  const [capabilities, setCapabilities] = createSignal<GatewayCapabilitiesResponse | null>(null)
  const [offlineCatalog, setOfflineCatalog] = createSignal<OfflineCatalogResponse | null>(null)
  const [purposeFilter, setPurposeFilter] = createSignal<'all' | CapabilitySlotKey>('all')
  const [selectedPurposeByModel, setSelectedPurposeByModel] = createSignal<Record<string, CapabilitySlotKey>>({})
  const [busySlot, setBusySlot] = createSignal<string | null>(null)
  const [busyCatalogId, setBusyCatalogId] = createSignal<string | null>(null)
  const [busyRuntimeInstall, setBusyRuntimeInstall] = createSignal(false)
  const [busyRunner, setBusyRunner] = createSignal<string | null>(null)
  const [modelDirs, setModelDirs] = createSignal<string[]>([])
  const [newModelPath, setNewModelPath] = createSignal('')
  const [busyPaths, setBusyPaths] = createSignal(false)
  const [actionMessage, setActionMessage] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [state, setState] = createSignal<OperationalState>('loading')

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let runtimePollTimer: ReturnType<typeof setInterval> | null = null

  const stopRuntimePolling = () => {
    if (runtimePollTimer !== null) {
      clearInterval(runtimePollTimer)
      runtimePollTimer = null
    }
  }

  const stopDownloadPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  const refreshDownloadsAndCatalog = async () => {
    try {
      const current = offlineCatalog()
      const prevActiveIds = new Set(
        (current?.downloads ?? [])
          .filter((d) => d.status === 'queued' || d.status === 'downloading' || d.status === 'verifying')
          .map((d) => d.id),
      )
      const dlRes = await api.getOfflineDownloads()
      if (current && Array.isArray(dlRes.downloads)) {
        setOfflineCatalog({ ...current, downloads: dlRes.downloads })
      }
      const newlyFailed = dlRes.downloads.find(
        (d) => prevActiveIds.has(d.id) && d.status === 'failed',
      )
      if (newlyFailed) {
        setError(`${newlyFailed.modelName}: ${newlyFailed.error || newlyFailed.detail || 'Download failed'}`)
      }
      const hasActive = dlRes.downloads.some(
        (d) => d.status === 'queued' || d.status === 'downloading' || d.status === 'verifying',
      )
      if (!hasActive) {
        stopDownloadPolling()
        const [catRes, capRes] = await Promise.all([
          api.getOfflineCatalog().catch(() => null),
          api.getGatewayCapabilities().catch(() => null),
        ])
        if (catRes?.ok) setOfflineCatalog(catRes)
        if (capRes?.slots) setCapabilities(capRes)
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mira:providers-refresh'))
        }
      }
    } catch {
      // Ignore transient poll errors
    }
  }

  const ensureDownloadPolling = (downloads: OfflineDownloadJob[]) => {
    const hasActive = downloads.some(
      (d) => d.status === 'queued' || d.status === 'downloading' || d.status === 'verifying',
    )
    if (hasActive && pollTimer === null) {
      pollTimer = setInterval(() => {
        void refreshDownloadsAndCatalog()
      }, 1000)
    } else if (!hasActive) {
      stopDownloadPolling()
    }
  }

  const isRuntimeJobActive = (rt: ManagedRuntimeStatus | undefined | null) =>
    rt?.job?.status === 'downloading' ||
    rt?.job?.status === 'verifying' ||
    rt?.job?.status === 'extracting'

  const refreshRuntimeStatus = async () => {
    try {
      const res = await api.getOfflineRuntime()
      const current = offlineCatalog()
      if (current && res?.runtime) {
        setOfflineCatalog({ ...current, managedRuntime: res.runtime })
      }
      if (!isRuntimeJobActive(res?.runtime)) {
        stopRuntimePolling()
        if (res?.runtime?.job?.status === 'failed') {
          setError(res.runtime.job.error || res.runtime.job.detail || 'Runtime installation failed')
        } else if (res?.runtime?.job?.status === 'ready') {
          setActionMessage(`Installed llama-server (${res.runtime.releaseTag}) and ready for local GGUF models.`)
        }
        const [catRes, capRes] = await Promise.all([
          api.getOfflineCatalog(true).catch(() => null),
          api.getGatewayCapabilities().catch(() => null),
        ])
        if (catRes?.ok) setOfflineCatalog(catRes)
        if (capRes?.slots) setCapabilities(capRes)
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mira:providers-refresh'))
        }
      }
    } catch {
      // Ignore transient poll errors
    }
  }

  const ensureRuntimePolling = (rt: ManagedRuntimeStatus | undefined | null) => {
    if (isRuntimeJobActive(rt) && runtimePollTimer === null) {
      runtimePollTimer = setInterval(() => {
        void refreshRuntimeStatus()
      }, 1000)
    } else if (!isRuntimeJobActive(rt)) {
      stopRuntimePolling()
    }
  }

  const handleInstallRuntime = async () => {
    setBusyRuntimeInstall(true)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.installOfflineRuntime()
      const current = offlineCatalog()
      if (current && res?.runtime) {
        setOfflineCatalog({ ...current, managedRuntime: res.runtime })
      }
      ensureRuntimePolling(res?.runtime)
      setActionMessage(`Installing verified llama-server (${res.runtime.releaseTag})…`)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusyRuntimeInstall(false)
    }
  }

  const handleStartRunner = async (modelFilename: string, slot: 'slm' | 'embed' = 'slm') => {
    setBusyRunner(`start:${modelFilename}`)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.startOfflineRunner({
        runtime: 'llama-server',
        model: modelFilename,
        slot,
      })
      const current = offlineCatalog()
      if (current && res?.runnerSlots) {
        setOfflineCatalog({ ...current, runnerSlots: res.runnerSlots })
      }
      const cap = await api.getGatewayCapabilities().catch(() => null)
      if (cap) setCapabilities(cap)
      setActionMessage(`Started llama-server for ${modelFilename} on ${res.runner.baseURL}.`)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusyRunner(null)
    }
  }

  const handleStopRunner = async (slot?: 'slm' | 'embed') => {
    setBusyRunner(`stop:${slot ?? 'all'}`)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.stopOfflineRunner(slot)
      const current = offlineCatalog()
      if (current && res?.runnerSlots) {
        setOfflineCatalog({ ...current, runnerSlots: res.runnerSlots })
      }
      const cap = await api.getGatewayCapabilities().catch(() => null)
      if (cap) setCapabilities(cap)
      setActionMessage(`Stopped ${slot ? `${slot} ` : ''}local runner.`)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusyRunner(null)
    }
  }

  onCleanup(() => {
    stopDownloadPolling()
    stopRuntimePolling()
  })

  const loadSystem = async () => {
    setState('loading')
    setError(null)
    try {
      const [h, c, d, engRes, healthRes, sandboxRes, capRes, catRes] = await Promise.all([
        req<HealthStatus>('/health').catch(() => null),
        req<SystemConfig>('/config').catch(() => null),
        req<DashboardData>('/dashboard').catch(() => null),
        req<{ ok: boolean; engines: EngineEntry[] }>('/engines').catch(() => ({
          ok: false,
          engines: [],
        })),
        req<EngineHealthMap>('/engines/health').catch((): EngineHealthMap => ({
          ok: false,
          count: 0,
          health: {},
        })),
        req<SandboxStatusReport>('/sandbox/status').catch(() => null),
        api.getGatewayCapabilities().catch(() => null),
        api.getOfflineCatalog().catch(() => null),
      ])
      setHealth(
        h && typeof h === 'object' && ('status' in h || 'ok' in h || 'healthy' in h) ? h : null,
      )
      setConfig(c && typeof c === 'object' && ('model' in c || 'provider' in c) ? c : null)
      setDashboard(
        d &&
          typeof d === 'object' &&
          d.agents &&
          d.governance &&
          d.learning &&
          d.workspace &&
          d.repo &&
          d.cost
          ? d
          : null,
      )
      setSandboxStatus(
        sandboxRes &&
          typeof sandboxRes === 'object' &&
          typeof sandboxRes.preferredProvider === 'string'
          ? {
              ...sandboxRes,
              activeSessions: Array.isArray(sandboxRes.activeSessions)
                ? sandboxRes.activeSessions
                : [],
              diagnostics: Array.isArray(sandboxRes.diagnostics) ? sandboxRes.diagnostics : [],
              remediation: Array.isArray(sandboxRes.remediation) ? sandboxRes.remediation : [],
              egressProxies: Array.isArray(sandboxRes.egressProxies)
                ? sandboxRes.egressProxies
                : [],
              presets: Array.isArray(sandboxRes.presets) ? sandboxRes.presets : [],
            }
          : null,
      )
      setCapabilities(capRes && typeof capRes === 'object' && capRes.slots ? capRes : null)
      if (catRes && typeof catRes === 'object' && Array.isArray(catRes.catalog)) {
        setOfflineCatalog(catRes)
        ensureDownloadPolling(catRes.downloads ?? [])
        ensureRuntimePolling(catRes.managedRuntime)
      }
      api
        .getOfflineModelPaths(false)
        .then((res) => {
          if (res?.ok && Array.isArray(res.modelDirs)) setModelDirs(res.modelDirs)
        })
        .catch(() => {})
      if (Array.isArray(engRes?.engines)) setEngines(engRes.engines)
      const healthMap = healthRes?.health
      if (healthMap && typeof healthMap === 'object' && !Array.isArray(healthMap)) {
        setEngineHealth(healthMap)
      }
      setState(
        (h && ('status' in h || 'ok' in h || 'healthy' in h)) ||
          (c && ('model' in c || 'provider' in c)) ||
          engRes?.ok ||
          (sandboxRes && typeof sandboxRes.preferredProvider === 'string') ||
          Boolean(capRes?.slots)
          ? 'live'
          : 'empty',
      )
    } catch (e) {
      setError(String(e))
      setState('error')
    }
  }

  const handleRescanOfflineModels = async () => {
    setBusyPaths(true)
    setActionMessage(null)
    setError(null)
    try {
      const [catRes, capRes, pathsRes] = await Promise.all([
        api.getOfflineCatalog(true),
        api.getGatewayCapabilities().catch(() => null),
        api.getOfflineModelPaths(true).catch(() => null),
      ])
      if (catRes?.ok) setOfflineCatalog(catRes)
      if (capRes?.slots) setCapabilities(capRes)
      if (pathsRes?.ok && Array.isArray(pathsRes.modelDirs)) setModelDirs(pathsRes.modelDirs)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mira:providers-refresh'))
      }
      setActionMessage(`Rescanned host: ${catRes.onDiskModels?.length ?? 0} on-disk model(s) detected.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyPaths(false)
    }
  }

  const handleAddModelPath = async () => {
    const p = newModelPath().trim()
    if (!p) return
    setBusyPaths(true)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.addOfflineModelPath(p)
      setModelDirs(res.modelDirs)
      setNewModelPath('')
      await handleRescanOfflineModels()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusyPaths(false)
    }
  }

  const handleRemoveModelPath = async (p: string) => {
    setBusyPaths(true)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.removeOfflineModelPath(p)
      setModelDirs(res.modelDirs)
      await handleRescanOfflineModels()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusyPaths(false)
    }
  }

  const handleAssignSlot = async (
    slot: CapabilitySlotKey,
    patch: { model?: string | null; policy?: CapabilitySlotPolicy },
  ) => {
    setBusySlot(slot)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.assignCapabilitySlot({ slot, ...patch })
      if (res.capabilities?.slots) {
        setCapabilities(res.capabilities)
      }
      const catRes = await api.getOfflineCatalog().catch(() => null)
      if (catRes?.ok) setOfflineCatalog(catRes)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mira:providers-refresh'))
      }
      setActionMessage(
        patch.model === null
          ? `Cleared saved model for ${slot}; using automatic fallback.`
          : patch.model
            ? `Saved ${patch.model} for ${slot}.`
            : `Updated ${slot} routing policy to ${patch.policy}.`,
      )
    } catch (e) {
      setError(String(e))
    } finally {
      setBusySlot(null)
    }
  }

  const handleDownloadModel = async (
    entry: OfflineCatalogModel,
    assignSlots?: CapabilitySlotKey[],
  ) => {
    setBusyCatalogId(entry.id)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.startOfflineDownload({
        catalogId: entry.id,
        method: 'auto',
        ...(assignSlots && assignSlots.length > 0 ? { assignSlots } : {}),
      })
      const current = offlineCatalog()
      const nextDownloads = [
        res.job,
        ...(current?.downloads ?? []).filter((d) => d.id !== res.job.id),
      ]
      if (current) {
        setOfflineCatalog({ ...current, downloads: nextDownloads })
      }
      ensureDownloadPolling(nextDownloads)
      setActionMessage(
        assignSlots && assignSlots.length > 0
          ? `Started downloading ${entry.name} for ${assignSlots.join(', ')}.`
          : `Started downloading ${entry.name}.`,
      )
    } catch (e) {
      setError(String(e))
    } finally {
      setBusyCatalogId(null)
    }
  }

  const handleInstallBundle = async (bundle: OfflineMicroBundle) => {
    setBusyCatalogId(`bundle:${bundle.id}`)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.installOfflineBundle({ bundleId: bundle.id, method: 'auto' })
      const current = offlineCatalog()
      const jobIds = new Set(res.jobs.map((j) => j.id))
      const nextDownloads = [
        ...res.jobs,
        ...(current?.downloads ?? []).filter((d) => !jobIds.has(d.id)),
      ]
      if (current) {
        setOfflineCatalog({ ...current, downloads: nextDownloads })
      }
      ensureDownloadPolling(nextDownloads)
      setActionMessage(`Started installing bundle "${bundle.name}" (${res.jobs.length} model(s)).`)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusyCatalogId(null)
    }
  }

  const handleCancelDownload = async (jobId: string) => {
    setError(null)
    try {
      await api.cancelOfflineDownload(jobId)
      await refreshDownloadsAndCatalog()
    } catch (e) {
      setError(String(e))
    }
  }

  const handleDeleteOfflineModel = async (entry: OfflineCatalogModel) => {
    setBusyCatalogId(entry.id)
    setActionMessage(null)
    setError(null)
    try {
      const res = await api.deleteOfflineModel(
        entry.id,
        entry.installedInOllama && !entry.installedOnDisk ? 'ollama' : undefined,
      )
      const [catRes, capRes] = await Promise.all([
        api.getOfflineCatalog().catch(() => null),
        api.getGatewayCapabilities().catch(() => null),
      ])
      if (catRes?.ok) setOfflineCatalog(catRes)
      if (capRes?.slots) setCapabilities(capRes)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mira:providers-refresh'))
      }
      setActionMessage(
        res.clearedSlots.length > 0
          ? `Removed ${entry.name} and cleared ${res.clearedSlots.join(', ')}.`
          : `Removed ${entry.name}.`,
      )
    } catch (e) {
      setError(String(e))
    } finally {
      setBusyCatalogId(null)
    }
  }

  const selectableModels = () => {
    const seen = new Set<string>()
    const items: Array<{ id: string; label: string }> = []
    const push = (id: string, label: string) => {
      if (!id || seen.has(id)) return
      seen.add(id)
      items.push({ id, label })
    }
    const cat = offlineCatalog()
    for (const rt of cat?.localRuntimes ?? []) {
      for (const m of rt.models ?? []) {
        push(m.id, `${m.id} (${rt.name})`)
      }
    }
    for (const item of cat?.catalog ?? []) {
      if (item.installed) {
        push(item.recommendedModelId, `${item.recommendedModelId} (${item.name})`)
      }
    }
    for (const disk of cat?.onDiskModels ?? []) {
      const modelFile =
        disk.format === 'gguf' && !disk.name.toLowerCase().endsWith('.gguf')
          ? `${disk.name}.gguf`
          : disk.name
      const id = `${disk.suggestedRuntime}/${modelFile}`
      push(id, `${id} (on disk · ${disk.format})`)
    }
    for (const slot of Object.values(capabilities()?.slots ?? {})) {
      if (slot.savedModel) push(slot.savedModel, `${slot.savedModel} (saved)`)
      if (slot.model && slot.model !== 'offline/mira-local') push(slot.model, slot.model)
    }
    push('offline/mira-local', 'offline/mira-local (Built-in offline fallback)')
    return items
  }

  onMount(() => {
    void loadSystem()
  })

  return (
    <div
      style={{
        flex: '1',
        display: 'flex',
        'flex-direction': 'column',
        overflow: 'auto',
        background: 'var(--bg-canvas)',
        padding: '18px 14px 28px',
      }}
    >
      <div
        style={{
          'max-width': '1100px',
          margin: '0 auto',
          width: '100%',
          display: 'flex',
          'flex-direction': 'column',
          gap: '14px',
        }}
      >
        <Card
          padding="14px 16px"
          style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'flex-wrap': 'wrap' }}
        >
          <div
            style={{
              width: '28px',
              height: '28px',
              'border-radius': '8px',
              background: 'var(--grad-brand)',
              display: 'grid',
              'place-items': 'center',
              color: 'var(--on-accent)',
              'font-weight': '800',
              'font-size': '14px',
            }}
            aria-hidden="true"
          >
            S
          </div>
          <div style={{ flex: '1', 'min-width': '160px' }}>
            <div style={{ 'font-size': 'var(--fs-lg)', 'font-weight': '700' }}>
              System Control Center
            </div>
            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
              Operational governance, modular engines, runtime health, and security audit trail
            </div>
          </div>
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => void loadSystem()}
              disabled={state() === 'loading'}
              style={{
                padding: '5px 10px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                'min-height': '32px',
              }}
            >
              ↻ Refresh
            </button>
            <DataStateBadge state={state()} />
          </div>
        </Card>

        <Show when={error()}>
          <div class="card" style={{ padding: '12px 16px', color: 'var(--danger)' }}>
            Error: {error()}
          </div>
        </Show>

        {/* Server & Runtime Health */}
        <Show when={health()}>
          {(h) => (
            <Card padding="16px">
              <SectionHeader
                title="Server Health & Runtime"
                sub="Core server daemon status and resource allocation"
              />
              <StatusRow
                label="Status"
                value={h().status || (h().ok ? 'healthy' : 'degraded')}
                ok={h().healthy ?? h().ok}
              />
              <Show when={h().version}>
                <StatusRow label="Version" value={h().version!} />
              </Show>
              <Show when={h().uptime}>
                <StatusRow label="Uptime" value={`${Math.floor(h().uptime! / 60)} min`} />
              </Show>
              <Show when={h().tools !== undefined}>
                <StatusRow label="Registered Tools" value={String(h().tools)} />
              </Show>
            </Card>
          )}
        </Show>

        {/* Modular Engines Health & Diagnostics */}
        <EngineHealthPanel
          engines={engines()}
          healthMap={engineHealth()}
          onRefresh={() => void loadSystem()}
        />

        {/* Config Category */}
        <Show when={config()}>
          {(c) => (
            <Card padding="16px">
              <SectionHeader title="Configuration" sub="Model, provider, and loop settings" />
              <StatusRow label="Model" value={c().model} />
              <StatusRow label="Provider" value={c().provider} />
              <Show when={c().loop?.maxSteps}>
                <StatusRow label="Max Steps" value={String(c().loop!.maxSteps)} />
              </Show>
              <Show when={c().loop?.contextLimit}>
                <StatusRow label="Context Limit" value={String(c().loop!.contextLimit)} />
              </Show>
              <Show when={c().guardrails?.enforce !== undefined}>
                <StatusRow
                  label="Guardrails"
                  value={c().guardrails!.enforce ? 'Enforced' : 'Disabled'}
                  ok={c().guardrails!.enforce}
                />
              </Show>
            </Card>
          )}
        </Show>

        {/* Model Capabilities & Fallback Routing */}
        <Show when={capabilities()}>
          {(cap) => {
            const installedBins = () =>
              (cap().offlineModels?.installedRuntimes ?? [])
                .filter((r) => r.installed)
                .map((r) => r.id)
            const reachableRuntimes = () =>
              (cap().localRuntimes ?? []).filter((r) => r.reachable)
            const hasRuleBased = () =>
              Object.values(cap().slots ?? {}).some((slot) => slot.isRuleBasedFallback)
            return (
              <Card padding="16px">
                <SectionHeader
                  title="Model Capabilities & Routing"
                  sub={`Priority: ${(cap().fallbackOrder ?? ['cloud', 'local', 'offline']).join(' → ')}`}
                />
                <Show when={hasRuleBased()}>
                  <div
                    style={{
                      'margin-bottom': '8px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-subtle)',
                    }}
                  >
                    Offline slots use built-in rule-based or extractive heuristics rather than a live language model.
                  </div>
                </Show>
                <Show when={actionMessage()}>
                  {(msg) => (
                    <div
                      style={{
                        'margin-bottom': '8px',
                        'font-size': 'var(--fs-xs)',
                        color: 'var(--ok)',
                      }}
                    >
                      {msg()}
                    </div>
                  )}
                </Show>
                <For each={SLOT_LABELS}>
                  {(entry) => {
                    const info = () => cap().slots?.[entry.key]
                    return (
                      <Show when={info()}>
                        {(slot) => (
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
                              <div style={{ 'min-width': '160px' }}>
                                <div style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '600' }}>
                                  {entry.label}
                                </div>
                                <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                                  {slot().tier} · {slot().model ?? 'unavailable'} ({formatCapabilityMode(slot().mode)})
                                  <Show when={slot().savedModel}>
                                    {' '}· Saved: {slot().savedModel}
                                  </Show>
                                  <Show when={slot().savedModel && slot().note}>
                                    {' '}· {formatCapabilityNote(slot().note)}
                                  </Show>
                                </div>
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
                                  aria-label={`${entry.label} model`}
                                  value={slot().savedModel ?? ''}
                                  disabled={busySlot() === entry.key}
                                  onChange={(e) => {
                                    const val = e.currentTarget.value
                                    void handleAssignSlot(entry.key, {
                                      model: val === '' ? null : val,
                                    })
                                  }}
                                  style={{
                                    'min-height': '32px',
                                    padding: '4px 8px',
                                    'font-size': 'var(--fs-xs)',
                                    background: 'var(--bg-surface)',
                                    color: 'var(--fg)',
                                    border: '1px solid var(--border)',
                                    'border-radius': 'var(--r-sm)',
                                  }}
                                >
                                  <option value="">Auto ({slot().policy ?? 'auto'})</option>
                                  <For each={selectableModels()}>
                                    {(m) => <option value={m.id}>{m.label}</option>}
                                  </For>
                                </select>
                                <select
                                  aria-label={`${entry.label} policy`}
                                  value={slot().policy ?? 'auto'}
                                  disabled={busySlot() === entry.key}
                                  onChange={(e) => {
                                    void handleAssignSlot(entry.key, {
                                      policy: e.currentTarget.value as CapabilitySlotPolicy,
                                    })
                                  }}
                                  style={{
                                    'min-height': '32px',
                                    padding: '4px 8px',
                                    'font-size': 'var(--fs-xs)',
                                    background: 'var(--bg-surface)',
                                    color: 'var(--fg)',
                                    border: '1px solid var(--border)',
                                    'border-radius': 'var(--r-sm)',
                                  }}
                                >
                                  <option value="auto">Auto fallback</option>
                                  <option value="local-only">Local only</option>
                                  <option value="cloud-first">Cloud first</option>
                                </select>
                                <Show when={slot().savedModel}>
                                  <button
                                    type="button"
                                    class="btn btn-ghost"
                                    disabled={busySlot() === entry.key}
                                    onClick={() => void handleAssignSlot(entry.key, { model: null })}
                                    style={{
                                      'min-height': '32px',
                                      padding: '4px 8px',
                                      'font-size': 'var(--fs-xs)',
                                      border: '1px solid var(--border)',
                                      'border-radius': 'var(--r-sm)',
                                    }}
                                  >
                                    Reset
                                  </button>
                                </Show>
                              </div>
                            </div>
                          </div>
                        )}
                      </Show>
                    )
                  }}
                </For>
                <StatusRow
                  label="Local Runtimes"
                  value={
                    reachableRuntimes().length > 0
                      ? reachableRuntimes()
                          .map((r) => `${r.name} (${r.modelCount})`)
                          .join(', ')
                      : 'None active on loopback'
                  }
                  ok={reachableRuntimes().length > 0 ? true : undefined}
                />
                <StatusRow
                  label="Offline Runtimes & Models"
                  value={`${installedBins().length > 0 ? installedBins().join(', ') : 'No local CLI binaries'} · ${(cap().offlineModels?.onDiskModels ?? []).length} on-disk model(s)`}
                />
              </Card>
            )
          }}
        </Show>

        {/* Offline Model Library */}
        <Show when={offlineCatalog()}>
          {(cat) => {
            const activeJobFor = (catalogId: string) =>
              (cat().downloads ?? []).find(
                (d) =>
                  d.catalogId === catalogId &&
                  (d.status === 'queued' || d.status === 'downloading' || d.status === 'verifying'),
              )
            const latestJobFor = (catalogId: string) =>
              (cat().downloads ?? []).find((d) => d.catalogId === catalogId)
            const filteredCatalog = () => {
              const f = purposeFilter()
              if (f === 'all') return cat().catalog
              return cat().catalog.filter((m) => m.purposes.includes(f))
            }
            return (
              <Card padding="16px">
                <SectionHeader
                  title="Offline Model Library"
                  sub={`${cat().hardware.totalRamGb} GB RAM · ${cat().hardware.freeDiskGb !== null ? `${cat().hardware.freeDiskGb} GB free disk` : 'Disk unknown'} · Store: ${cat().hardware.modelsDirLabel}`}
                />
                <Show when={cat().runnerSlots}>
                  {(slots) => {
                    const rt = () => cat().managedRuntime
                    const rtActive = () => isRuntimeJobActive(rt())
                    const slmIdleMin = () =>
                      slots().slm.idleTimeoutMs && slots().slm.idleTimeoutMs! > 0
                        ? `${Math.round(slots().slm.idleTimeoutMs! / 60_000)}m idle unload`
                        : null
                    return (
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-muted)',
                          'margin-bottom': '10px',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '6px',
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
                          <span>
                            Dual-slot runner: SLM :{slots().slm.port}{' '}
                            ({slots().slm.running ? slots().slm.model || 'running' : 'stopped'}) · Embed :
                            {slots().embed.port}{' '}
                            ({slots().embed.running ? slots().embed.model || 'running' : 'stopped'})
                            {slmIdleMin() ? ` · ${slmIdleMin()}` : ''}
                          </span>
                          <Show when={slots().slm.running}>
                            <button
                              type="button"
                              class="btn btn-ghost"
                              disabled={busyRunner() !== null}
                              onClick={() => void handleStopRunner('slm')}
                              style={{
                                padding: '2px 8px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--border)',
                                'border-radius': 'var(--r-sm)',
                              }}
                            >
                              Stop SLM
                            </button>
                          </Show>
                          <Show when={slots().embed.running}>
                            <button
                              type="button"
                              class="btn btn-ghost"
                              disabled={busyRunner() !== null}
                              onClick={() => void handleStopRunner('embed')}
                              style={{
                                padding: '2px 8px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--border)',
                                'border-radius': 'var(--r-sm)',
                              }}
                            >
                              Stop Embed
                            </button>
                          </Show>
                        </div>
                        <Show when={rt()}>
                          {(info) => (
                            <div
                              style={{
                                display: 'flex',
                                'align-items': 'center',
                                gap: '10px',
                                'flex-wrap': 'wrap',
                              }}
                            >
                              <span>
                                llama-server runtime:{' '}
                                {info().installed
                                  ? `ready (${info().source === 'managed' ? 'managed by Mira' : 'system PATH'})`
                                  : 'not installed'}
                              </span>
                              <Show when={rtActive() && info().job}>
                                {(job) => (
                                  <span style={{ color: 'var(--fg)' }}>
                                    {job().detail}
                                    {job().progressPct !== null ? ` (${job().progressPct}%)` : ''}
                                  </span>
                                )}
                              </Show>
                              <Show when={!info().installed && info().supported && !rtActive()}>
                                <button
                                  type="button"
                                  class="btn btn-solid"
                                  disabled={busyRuntimeInstall()}
                                  onClick={() => void handleInstallRuntime()}
                                  style={{ padding: '4px 10px', 'font-size': 'var(--fs-xs)' }}
                                >
                                  {busyRuntimeInstall()
                                    ? 'Starting…'
                                    : `Install Runtime${info().asset ? ` (${formatBytes(info().asset!.sizeBytes)})` : ''}`}
                                </button>
                              </Show>
                              <Show when={!info().installed && !info().supported}>
                                <span style={{ color: 'var(--warn)' }}>
                                  No prebuilt binary for {info().platform}/{info().arch} — install llama-server on PATH or select offline/mira-local.
                                </span>
                              </Show>
                            </div>
                          )}
                        </Show>
                        <Show
                          when={
                            !slots().slm.healthy &&
                            !slots().slm.availableRuntimes?.['llama-server'] &&
                            !rt()
                          }
                        >
                          <div style={{ color: 'var(--warn)' }}>
                            llama-server is not installed on this host — install llama.cpp (llama-server) on PATH to chat with downloaded .gguf models, or select offline/mira-local.
                          </div>
                        </Show>
                      </div>
                    )
                  }}
                </Show>
                <Show when={(cat().bundles ?? []).length > 0}>
                  <div
                    style={{
                      display: 'grid',
                      'grid-template-columns': 'repeat(auto-fit, minmax(240px, 1fr))',
                      gap: '8px',
                      'margin-bottom': '14px',
                    }}
                  >
                    <For each={cat().bundles ?? []}>
                      {(bundle) => (
                        <div
                          style={{
                            border: '1px solid var(--border)',
                            'border-radius': 'var(--r-sm)',
                            padding: '10px 12px',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '6px',
                          }}
                        >
                          <div style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '600' }}>
                            {bundle.name}
                          </div>
                          <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)' }}>
                            {bundle.description}
                          </div>
                          <div
                            style={{
                              'font-size': 'var(--fs-xs)',
                              color: 'var(--fg-muted)',
                            }}
                          >
                            {(bundle.totalSizeBytes / (1024 * 1024)).toFixed(0)} MiB ·{' '}
                            {bundle.models.map((m) => m.role).join(' + ')}
                          </div>
                          <div>
                            <button
                              type="button"
                              class="btn btn-ghost"
                              disabled={busyCatalogId() === `bundle:${bundle.id}`}
                              onClick={() => handleInstallBundle(bundle)}
                              style={{
                                'min-height': '28px',
                                padding: '4px 10px',
                                'font-size': 'var(--fs-xs)',
                                border: '1px solid var(--accent)',
                                'border-radius': 'var(--r-sm)',
                                color: 'var(--accent)',
                              }}
                            >
                              {busyCatalogId() === `bundle:${bundle.id}`
                                ? 'Starting...'
                                : 'Install Bundle'}
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
                <div
                  style={{
                    display: 'flex',
                    gap: '6px',
                    'flex-wrap': 'wrap',
                    'margin-bottom': '12px',
                  }}
                >
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => setPurposeFilter('all')}
                    style={{
                      'min-height': '30px',
                      padding: '4px 10px',
                      'font-size': 'var(--fs-xs)',
                      border: `1px solid ${purposeFilter() === 'all' ? 'var(--accent)' : 'var(--border)'}`,
                      'border-radius': 'var(--r-sm)',
                      color: purposeFilter() === 'all' ? 'var(--accent)' : 'var(--fg-muted)',
                    }}
                  >
                    All Purposes
                  </button>
                  <For each={SLOT_LABELS}>
                    {(s) => (
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={() => setPurposeFilter(s.key)}
                        style={{
                          'min-height': '30px',
                          padding: '4px 10px',
                          'font-size': 'var(--fs-xs)',
                          border: `1px solid ${purposeFilter() === s.key ? 'var(--accent)' : 'var(--border)'}`,
                          'border-radius': 'var(--r-sm)',
                          color: purposeFilter() === s.key ? 'var(--accent)' : 'var(--fg-muted)',
                        }}
                      >
                        {s.label}
                      </button>
                    )}
                  </For>
                </div>

                <For each={filteredCatalog()}>
                  {(model) => {
                    const activeJob = () => activeJobFor(model.id)
                    const latestJob = () => latestJobFor(model.id)
                    const chosenPurpose = () =>
                      selectedPurposeByModel()[model.id] ?? model.primaryPurpose
                    return (
                      <div
                        style={{
                          'border-top': '1px solid var(--border)',
                          padding: '10px 0',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '6px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'flex-start',
                            gap: '12px',
                            'flex-wrap': 'wrap',
                          }}
                        >
                          <div style={{ flex: '1', 'min-width': '240px' }}>
                            <div style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '600' }}>
                              {model.name}
                            </div>
                            <div
                              style={{
                                'font-size': 'var(--fs-xs)',
                                color: 'var(--fg-subtle)',
                                'font-variant-numeric': 'tabular-nums',
                              }}
                            >
                              {formatBytes(model.sizeBytes)} · Min {model.minRamGb} GB RAM ·{' '}
                              {model.fit === 'recommended'
                                ? 'Recommended'
                                : model.fit === 'fits'
                                  ? 'Fits RAM'
                                  : model.fitReason}{' '}
                              · Purposes: {model.purposes.join(', ')}
                            </div>
                            <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-muted)', 'margin-top': '2px' }}>
                              {model.description}
                              <Show when={model.installed}>
                                {' '}·{' '}
                                <span style={{ color: 'var(--ok)', 'font-weight': '600' }}>
                                  {model.installedInOllama ? 'Ready in Ollama' : 'Downloaded on disk'}
                                </span>
                              </Show>
                              <Show when={model.assignedSlots.length > 0}>
                                {' '}· Assigned: {model.assignedSlots.join(', ')}
                              </Show>
                            </div>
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
                              aria-label={`Purpose for ${model.name}`}
                              value={chosenPurpose()}
                              onChange={(e) => {
                                const val = e.currentTarget.value as CapabilitySlotKey
                                setSelectedPurposeByModel((prev) => ({ ...prev, [model.id]: val }))
                              }}
                              style={{
                                'min-height': '32px',
                                padding: '4px 8px',
                                'font-size': 'var(--fs-xs)',
                                background: 'var(--bg-surface)',
                                color: 'var(--fg)',
                                border: '1px solid var(--border)',
                                'border-radius': 'var(--r-sm)',
                              }}
                            >
                              <For each={model.purposes}>
                                {(p) => <option value={p}>For {p}</option>}
                              </For>
                            </select>

                            <Show
                              when={!activeJob()}
                              fallback={
                                <button
                                  type="button"
                                  class="btn btn-ghost"
                                  onClick={() => void handleCancelDownload(activeJob()!.id)}
                                  style={{
                                    'min-height': '32px',
                                    padding: '4px 10px',
                                    'font-size': 'var(--fs-xs)',
                                    border: '1px solid var(--danger)',
                                    color: 'var(--danger)',
                                    'border-radius': 'var(--r-sm)',
                                  }}
                                >
                                  Cancel ({activeJob()!.progressPct ?? 0}%)
                                </button>
                              }
                            >
                              <Show
                                when={model.installed}
                                fallback={
                                  <>
                                    <button
                                      type="button"
                                      class="btn btn-ghost"
                                      disabled={busyCatalogId() === model.id}
                                      onClick={() => void handleDownloadModel(model)}
                                      style={{
                                        'min-height': '32px',
                                        padding: '4px 10px',
                                        'font-size': 'var(--fs-xs)',
                                        border: '1px solid var(--border)',
                                        'border-radius': 'var(--r-sm)',
                                      }}
                                    >
                                      Download
                                    </button>
                                    <button
                                      type="button"
                                      class="btn btn-primary"
                                      disabled={busyCatalogId() === model.id}
                                      onClick={() => void handleDownloadModel(model, [chosenPurpose()])}
                                      style={{
                                        'min-height': '32px',
                                        padding: '4px 10px',
                                        'font-size': 'var(--fs-xs)',
                                        'border-radius': 'var(--r-sm)',
                                      }}
                                    >
                                      Download & Use for {chosenPurpose()}
                                    </button>
                                  </>
                                }
                              >
                                <button
                                  type="button"
                                  class="btn btn-primary"
                                  disabled={busySlot() === chosenPurpose()}
                                  onClick={() =>
                                    void handleAssignSlot(chosenPurpose(), {
                                      model: model.recommendedModelId,
                                    })
                                  }
                                  style={{
                                    'min-height': '32px',
                                    padding: '4px 10px',
                                    'font-size': 'var(--fs-xs)',
                                    'border-radius': 'var(--r-sm)',
                                  }}
                                >
                                  Use for {chosenPurpose()}
                                </button>
                                <Show when={model.installedOnDisk}>
                                  <button
                                    type="button"
                                    class="btn btn-ghost"
                                    disabled={busyRunner() !== null}
                                    onClick={() => {
                                      const slot = model.family === 'embed' ? 'embed' : 'slm'
                                      const currentSlot = cat().runnerSlots?.[slot]
                                      if (currentSlot?.running && currentSlot.model === model.ggufFilename) {
                                        void handleStopRunner(slot)
                                      } else {
                                        void handleStartRunner(model.ggufFilename, slot)
                                      }
                                    }}
                                    style={{
                                      'min-height': '32px',
                                      padding: '4px 10px',
                                      'font-size': 'var(--fs-xs)',
                                      border: '1px solid var(--border)',
                                      'border-radius': 'var(--r-sm)',
                                    }}
                                  >
                                    {(() => {
                                      const slot = model.family === 'embed' ? 'embed' : 'slm'
                                      const currentSlot = cat().runnerSlots?.[slot]
                                      return currentSlot?.running && currentSlot.model === model.ggufFilename
                                        ? 'Stop GGUF'
                                        : 'Serve GGUF'
                                    })()}
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="btn btn-ghost"
                                  disabled={busyCatalogId() === model.id}
                                  onClick={() => void handleDeleteOfflineModel(model)}
                                  style={{
                                    'min-height': '32px',
                                    padding: '4px 10px',
                                    'font-size': 'var(--fs-xs)',
                                    border: '1px solid var(--border)',
                                    'border-radius': 'var(--r-sm)',
                                  }}
                                >
                                  Remove
                                </button>
                              </Show>
                            </Show>
                          </div>
                        </div>

                        <Show when={activeJob()}>
                          {(job) => (
                            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                              <div
                                style={{
                                  display: 'flex',
                                  'justify-content': 'space-between',
                                  'font-size': 'var(--fs-xs)',
                                  color: 'var(--fg-subtle)',
                                  'font-variant-numeric': 'tabular-nums',
                                }}
                              >
                                <span>{job().detail}</span>
                                <span>
                                  {formatBytes(job().bytesDownloaded)}
                                  <Show when={job().totalBytes}>
                                    {' '} / {formatBytes(job().totalBytes)}
                                  </Show>
                                  {job().progressPct !== null ? ` (${job().progressPct}%)` : ''}
                                </span>
                              </div>
                              <div
                                role="progressbar"
                                aria-valuenow={job().progressPct ?? 0}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                style={{
                                  height: '4px',
                                  background: 'var(--bg-surface)',
                                  'border-radius': '2px',
                                  overflow: 'hidden',
                                }}
                              >
                                <div
                                  style={{
                                    height: '100%',
                                    width: `${job().progressPct ?? 0}%`,
                                    background: 'var(--accent)',
                                  }}
                                />
                              </div>
                            </div>
                          )}
                        </Show>
                        <Show when={!model.installed && !activeJob() && latestJob()?.status === 'failed'}>
                          <div
                            style={{
                              'font-size': 'var(--fs-xs)',
                              color: 'var(--danger)',
                            }}
                          >
                            {latestJob()!.detail || latestJob()!.error || 'Download failed'}
                          </div>
                        </Show>
                      </div>
                    )
                  }}
                </For>
                <Show when={(cat().onDiskModels ?? []).length > 0}>
                  <div
                    style={{
                      'border-top': '1px solid var(--border)',
                      'margin-top': '10px',
                      'padding-top': '10px',
                    }}
                  >
                    <div
                      style={{
                        'font-size': 'var(--fs-xs)',
                        'font-weight': '600',
                        color: 'var(--fg-muted)',
                        'margin-bottom': '6px',
                      }}
                    >
                      Detected On-Disk Models ({(cat().onDiskModels ?? []).length})
                    </div>
                    <For each={cat().onDiskModels ?? []}>
                      {(disk) => (
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'center',
                            gap: '8px',
                            'flex-wrap': 'wrap',
                            padding: '4px 0',
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                          }}
                        >
                          <span style={{ color: 'var(--fg)' }}>{disk.name}</span>
                          <span style={{ 'font-variant-numeric': 'tabular-nums' }}>
                            {disk.format} · {disk.source} · {disk.family}
                            {disk.quant ? ` · ${disk.quant}` : ''}
                            {disk.sizeBytes !== null ? ` · ${formatBytes(disk.sizeBytes)}` : ''}
                            {' '}· runtime: {disk.suggestedRuntime}
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
                <div
                  style={{
                    'border-top': '1px solid var(--border)',
                    'margin-top': '10px',
                    'padding-top': '10px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'justify-content': 'space-between',
                      'align-items': 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <div
                      style={{
                        'font-size': 'var(--fs-xs)',
                        'font-weight': '600',
                        color: 'var(--fg-muted)',
                      }}
                    >
                      Host Model Scan Paths ({modelDirs().length} custom)
                    </div>
                    <button
                      type="button"
                      disabled={busyPaths()}
                      onClick={() => void handleRescanOfflineModels()}
                      style={{
                        'font-size': 'var(--fs-xs)',
                        padding: '3px 8px',
                        'border-radius': '6px',
                        border: '1px solid var(--border)',
                        background: 'var(--bg-elevated)',
                        color: 'var(--fg)',
                        cursor: busyPaths() ? 'wait' : 'pointer',
                      }}
                    >
                      {busyPaths() ? 'Scanning…' : 'Rescan Host'}
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <input
                      type="text"
                      value={newModelPath()}
                      onInput={(e) => setNewModelPath(e.currentTarget.value)}
                      placeholder="Add directory (e.g. ~/ai/models or /mnt/models)"
                      style={{
                        flex: '1',
                        'min-width': '220px',
                        'font-size': 'var(--fs-xs)',
                        padding: '4px 8px',
                        'border-radius': '6px',
                        border: '1px solid var(--border)',
                        background: 'var(--bg-canvas)',
                        color: 'var(--fg)',
                      }}
                    />
                    <button
                      type="button"
                      disabled={busyPaths() || !newModelPath().trim()}
                      onClick={() => void handleAddModelPath()}
                      style={{
                        'font-size': 'var(--fs-xs)',
                        padding: '4px 10px',
                        'border-radius': '6px',
                        border: '1px solid var(--border)',
                        background: 'var(--bg-elevated)',
                        color: 'var(--fg)',
                        cursor: busyPaths() || !newModelPath().trim() ? 'not-allowed' : 'pointer',
                      }}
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
                          gap: '8px',
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-subtle)',
                        }}
                      >
                        <code style={{ color: 'var(--fg)' }}>{dir}</code>
                        <button
                          type="button"
                          disabled={busyPaths()}
                          onClick={() => void handleRemoveModelPath(dir)}
                          style={{
                            'font-size': 'var(--fs-xs)',
                            padding: '2px 7px',
                            'border-radius': '5px',
                            border: '1px solid var(--border)',
                            background: 'transparent',
                            color: 'var(--fg-muted)',
                            cursor: busyPaths() ? 'wait' : 'pointer',
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    )}
                  </For>
                  <Show
                    when={(cat().scanSources ?? []).some((s) => s.exists || s.origin !== 'default')}
                  >
                    <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                      Scanned:{' '}
                      {(cat().scanSources ?? [])
                        .filter((s) => s.exists || s.origin !== 'default')
                        .map((s) => `${s.label} (${s.exists ? `${s.modelCount}` : 'missing'})`)
                        .join(' · ')}
                    </div>
                  </Show>
                </div>
              </Card>
            )
          }}
        </Show>

        {/* Operations Category */}
        <Show when={dashboard()}>
          {(d) => (
            <Card padding="16px">
              <SectionHeader
                title="Operations Summary"
                sub="Operational metrics aggregated across all agents and sessions"
              />
              <StatusRow label="Agents" value={String(d().agents.total)} />
              <StatusRow label="Proposals" value={String(d().governance.totalProposals)} />
              <StatusRow label="Memories" value={String(d().learning.totalMemories)} />
              <StatusRow label="Open Items" value={String(d().workspace.openItems)} />
              <StatusRow label="Repo Nodes" value={String(d().repo.nodes)} />
              <StatusRow
                label="Total Cost"
                value={`${(d().cost.totalTokens / 1000000).toFixed(1)}M tokens`}
              />
            </Card>
          )}
        </Show>

        {/* Container & Sandbox Isolation */}
        <Show when={sandboxStatus()}>
          {(sb) => (
            <Card padding="16px">
              <SectionHeader
                title="Container & Sandbox Isolation"
                sub="MICE runtime availability, warm container sessions, embedded rootfs, and sidecar status"
              />
              <StatusRow
                label="Preferred Provider"
                value={sb().preferredProvider}
                ok={sb().compliantForUntrusted}
              />
              <StatusRow
                label="Untrusted Workloads"
                value={
                  sb().compliantForUntrusted
                    ? 'Compliant (OS/Container boundary ready)'
                    : 'Degraded (no OS boundary — fails closed)'
                }
                ok={sb().compliantForUntrusted}
              />
              <StatusRow
                label="Container Runtime"
                value={
                  sb().containerRuntime
                    ? `${sb().containerRuntime} (${sb().containerHealthy ? 'healthy' : (sb().containerDetail ?? 'unhealthy')})`
                    : 'Not installed'
                }
                ok={sb().containerHealthy}
              />
              <StatusRow
                label="Sidecar Runner"
                value={sb().sidecarAvailable ? 'Connected' : 'Not configured'}
                ok={sb().sidecarAvailable}
              />
              <StatusRow
                label="Embedded OCI Rootfs / Bubblewrap"
                value={
                  sb().embeddedRootfsAvailable
                    ? `Ready (${sb().embeddedRootfs?.preset ?? 'rootfs'})`
                    : sb().bwrapAvailable
                      ? 'Host bwrap available'
                      : 'Unavailable'
                }
                ok={sb().embeddedRootfsAvailable || sb().bwrapAvailable}
              />
              <StatusRow
                label="Warm Sessions"
                value={`${(sb().activeSessions ?? []).length} active (${sb().warmSessionsEnabled ? 'enabled' : 'ephemeral mode'})`}
              />
              <StatusRow
                label="Egress Proxies"
                value={`${(sb().egressProxies ?? []).length} active`}
              />
              <Show when={(sb().diagnostics ?? []).length > 0}>
                <div
                  style={{
                    'margin-top': '10px',
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg-subtle)',
                  }}
                >
                  <div style={{ 'font-weight': '600', 'margin-bottom': '4px' }}>
                    Diagnostics & Remediation
                  </div>
                  <For each={sb().diagnostics ?? []}>
                    {(diag, idx) => (
                      <div style={{ padding: '2px 0' }}>
                        • {diag}
                        <Show when={sb().remediation?.[idx()]}> — {sb().remediation?.[idx()]}</Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </Card>
          )}
        </Show>

        {/* Audit Trail Category (P3.2) — admin-gated server-side */}
        <AuditTrail />
      </div>
    </div>
  )
}
