import { createSignal, onMount, Show, For } from 'solid-js'
import {
  api,
  req,
  type EngineHealthReport,
  type GatewayCapabilitiesResponse,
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

const SLOT_LABELS: Array<{ key: string; label: string }> = [
  { key: 'chat', label: 'Chat' },
  { key: 'reasoning', label: 'Reasoning' },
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

export default function SystemPage() {
  const [health, setHealth] = createSignal<HealthStatus | null>(null)
  const [config, setConfig] = createSignal<SystemConfig | null>(null)
  const [dashboard, setDashboard] = createSignal<DashboardData | null>(null)
  const [engines, setEngines] = createSignal<EngineEntry[]>([])
  const [engineHealth, setEngineHealth] = createSignal<Record<string, EngineHealthReport>>({})
  const [sandboxStatus, setSandboxStatus] = createSignal<SandboxStatusReport | null>(null)
  const [capabilities, setCapabilities] = createSignal<GatewayCapabilitiesResponse | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [state, setState] = createSignal<OperationalState>('loading')

  const loadSystem = async () => {
    setState('loading')
    setError(null)
    try {
      const [h, c, d, engRes, healthRes, sandboxRes, capRes] = await Promise.all([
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
                <For each={SLOT_LABELS}>
                  {(entry) => {
                    const info = () => cap().slots?.[entry.key]
                    return (
                      <Show when={info()}>
                        {(slot) => (
                          <StatusRow
                            label={entry.label}
                            value={`${slot().tier} · ${slot().model ?? 'unavailable'} (${formatCapabilityMode(slot().mode)})`}
                            ok={
                              !slot().available
                                ? false
                                : slot().isRuleBasedFallback
                                  ? undefined
                                  : true
                            }
                          />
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
