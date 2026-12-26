import { createSignal, onMount, Show, For } from 'solid-js'
import { req } from '../api/client'
import { Card, SectionHeader } from '../components/DesignSystem'
import {
  KeyMetricsSection,
  DetailsSection,
  AlertSection,
  type KeyMetric,
  type AlertItem,
} from '../components/InfoHierarchy'
import { ScopeTransparency } from '../components/ScopeTransparency'
import { DataStateBadge, type OperationalState } from '../components/DataState'
import { Icon } from '../components/Icon'
import type { IconName } from '../components/iconNames'

type DashboardTab = 'overview' | 'initiatives' | 'agents' | 'capabilities' | 'memory'

const DASHBOARD_TABS: Array<{ id: DashboardTab; label: string; icon: IconName }> = [
  { id: 'overview', label: 'Overview', icon: 'dashboard' },
  { id: 'initiatives', label: 'Initiatives & Governance', icon: 'evolution' },
  { id: 'agents', label: 'Agents', icon: 'agents' },
  { id: 'capabilities', label: 'Capabilities', icon: 'system' },
  { id: 'memory', label: 'Memory', icon: 'intelligence' },
]

interface DashboardData {
  agents: {
    total: number
    avgReliability: number
    topPerformer: string | null
    stats: Array<{ agent: string; runs: number; reliabilityScore: number; successRate: number }>
  }
  governance: {
    totalProposals: number
    byState: Record<string, number>
    recentTransitions: Array<{ proposalId: string; from: string; to: string; at: number }>
  }
  learning: {
    totalMemories: number
    byProvenance: Record<string, number>
    qualityScores: Array<{ memoryId: string; qualityScore: number; recommendation: string }>
    retirementCandidates: number
  }
  workspace: { summary: Record<string, number>; openItems: number }
  repo: { nodes: number; edges: number; byKind: Record<string, number> }
  cost: { totalTokens: number; totalRuns: number; avgCostPerRun: number }
}

interface EngineItem {
  id: string
  version: string
  capabilities: string[]
}

interface EngineHealthMap {
  ok: boolean
  count: number
  health: Record<
    string,
    {
      id: string
      status: 'healthy' | 'degraded' | 'unhealthy'
      latencyMs: number
      message?: string
      capabilities: string[]
    }
  >
}

interface AgentTemplateItem {
  name: string
  description: string
  tools: string[]
  permissions: 'readonly' | 'standard' | 'elevated'
}

export default function DashboardPage() {
  const [data, setData] = createSignal<DashboardData | null>(null)
  const [engines, setEngines] = createSignal<EngineItem[]>([])
  const [engineHealth, setEngineHealth] = createSignal<
    Record<string, { id: string; status: string; latencyMs: number; message?: string }>
  >({})
  const [agentTemplates, setAgentTemplates] = createSignal<AgentTemplateItem[]>([])
  const [error, setError] = createSignal<string | null>(null)

  const [loading, setLoading] = createSignal(true)
  const [activeTab, setActiveTab] = createSignal<DashboardTab>('overview')
  const [lastUpdated, setLastUpdated] = createSignal<number | null>(null)

  const loadDashboard = async () => {
    setLoading(true)
    setError(null)
    try {
      const [dashRes, engRes, healthRes, agentsRes] = await Promise.all([
        req<DashboardData>('/dashboard').catch(() => null),
        req<{ ok: boolean; engines: EngineItem[] }>('/engines').catch(() => ({
          ok: false,
          engines: [],
        })),
        req<EngineHealthMap>('/engines/health').catch(() => ({ ok: false, count: 0, health: {} })),
        req<AgentTemplateItem[]>('/agents').catch(() => []),
      ])
      if (dashRes) setData(dashRes)
      if (engRes?.engines) setEngines(engRes.engines)
      if (healthRes?.health) {
        const hMap = { ...healthRes.health }
        if (!hMap['registry']) {
          const list = engRes?.engines || []
          const count = list.length || Object.keys(hMap).length
          if (count > 0) {
            const hasUnhealthy = Object.values(hMap).some((h) => h.status === 'unhealthy')
            hMap['registry'] = {
              id: 'registry',
              status: hasUnhealthy ? 'degraded' : 'healthy',
              latencyMs: 0,
              message: `${count} modular engines governed`,
              capabilities: [],
            }
          }
        }
        setEngineHealth(hMap)
      }
      if (Array.isArray(agentsRes)) setAgentTemplates(agentsRes)
    } catch (e) {
      setError(String(e))
    } finally {
      setLoading(false)
      setLastUpdated(Date.now())
    }
  }

  onMount(() => {
    void loadDashboard()
  })

  const d = () => data()

  const metrics = (): KeyMetric[] => {
    const list: KeyMetric[] = []
    const healthEntries = Object.values(engineHealth()).filter((h) => h.id !== 'registry')
    const engTotal = engines().length || healthEntries.length
    const healthyEngs = healthEntries.filter((h) => h.status === 'healthy').length
    list.push({
      label: 'Engines Active',
      value: engTotal > 0 ? `${healthyEngs}/${engTotal}` : 'Unknown',
      sub: 'modular engines in registry',
    })

    const specAgentsCount = agentTemplates().filter(
      (a) =>
        [
          'architect',
          'developer',
          'reviewer',
          'security',
          'qa',
          'devops',
          'researcher',
          'memory-manager',
        ].includes(a.name) || a.name.startsWith('mira-'),
    ).length
    list.push({
      label: 'Specialized Agents',
      value: specAgentsCount > 0 ? `${specAgentsCount}` : `${agentTemplates().length || '—'}`,
      sub: 'orchestrated lane personas',
    })

    const dash = d()
    if (dash) {
      list.push(
        {
          label: 'Total Agents',
          value: dash.agents?.total || agentTemplates().length || 0,
          sub: `avg reliability ${((dash.agents?.avgReliability ?? 0) * 100).toFixed(0)}%`,
        },
        { label: 'Top Performer', value: dash.agents?.topPerformer ?? '—' },
        {
          label: 'Proposals',
          value: dash.governance?.totalProposals ?? 0,
          sub: `${Object.keys(dash.governance?.byState ?? {}).length} states`,
        },
        {
          label: 'Memories',
          value: dash.learning?.totalMemories ?? 0,
          sub: `${dash.learning?.retirementCandidates ?? 0} to retire`,
        },
        {
          label: 'Total Cost',
          value: `${((dash.cost?.totalTokens ?? 0) / 1000000).toFixed(1)}M`,
          sub: `tokens across ${dash.cost?.totalRuns ?? 0} runs`,
        },
      )
    }
    return list
  }

  const alerts = (): AlertItem[] => {
    const dash = d()
    if (!dash) return []
    const items: AlertItem[] = []
    if (dash.learning.retirementCandidates > 0) {
      items.push({
        message: `${dash.learning.retirementCandidates} memories flagged for retirement`,
        tone: 'warning',
      })
    }
    if (dash.workspace.openItems > 10) {
      items.push({
        message: `${dash.workspace.openItems} open workspace items require attention`,
        tone: 'info',
      })
    }
    return items
  }

  // 7 Flagship Engineering Initiatives
  const flagshipInitiatives = [
    {
      id: 'evolution',
      name: 'Evolution Engine',
      desc: 'Closed-loop self-improvement, autonomous proposal lifecycle & canary verification gates',
      capabilities: ['lifecycle', 'canary-gate', 'governance', 'self-improvement'],
    },
    {
      id: 'shadow',
      name: 'Shadow Mira',
      desc: 'Isolated shadow execution & candidate vs production benchmarking before live traffic',
      capabilities: ['isolated-benchmark', 'candidate-eval', 'traffic-replay', 'shadow-runs'],
    },
    {
      id: 'registry',
      name: 'Engine Registry',
      desc: 'Central registry governing 15 modular engines with health, benchmarks, upgrade, and rollback',
      capabilities: ['registry-core', 'modular-discovery', 'versioning', 'rollback-control'],
    },
    {
      id: 'ledger',
      name: 'Improvement Ledger',
      desc: 'Tamper-evident append-only ledger tracking all mutations, verifications, and rollbacks',
      capabilities: ['audit-trail', 'append-only', 'hash-chaining', 'merkle-verification'],
    },
    {
      id: 'research',
      name: 'Research Lab',
      desc: 'Strict trust boundary sanitizing external literature, hypothesis formulation & corroboration',
      capabilities: [
        'literature-survey',
        'hypothesis-testing',
        'variant-exploration',
        'trust-boundary',
      ],
    },
    {
      id: 'patch',
      name: 'Autonomous Patch Engine',
      desc: 'Hash-anchored AST patcher with 9-layer fallback, automatic file snapshots & zero regression',
      capabilities: ['autonomous-patching', 'ast-diff', 'verification-gates', 'rollback-safety'],
    },
    {
      id: 'self-healing',
      name: 'Self-Healing Engine',
      desc: 'Automated failure diagnosis, anomaly detection, root cause classification & self-recovery',
      capabilities: [
        'anomaly-detection',
        'autonomous-debugging',
        'self-recovery',
        'diagnosis-taxonomy',
      ],
    },
  ]

  // 8 Specialized Mira Agents
  const specializedAgents = [
    {
      id: 'mira-architect',
      name: 'Mira Architect',
      title: 'Systems & Architecture',
      posture: 'readonly',
      desc: 'Evaluates designs, trade-offs, schemas, modular boundaries, and migration strategies.',
    },
    {
      id: 'mira-developer',
      name: 'Mira Developer',
      title: 'Autonomous Implementation',
      posture: 'standard',
      desc: 'Writes clean typed code, implements features, minimal diffs, and verifies before done.',
    },
    {
      id: 'mira-reviewer',
      name: 'Mira Reviewer',
      title: 'Code Analysis & Quality',
      posture: 'standard',
      desc: 'Critiques code for correctness, performance, and style with file:line severity ratings.',
    },
    {
      id: 'mira-security',
      name: 'Mira Security',
      title: 'Vulnerability & Hardening',
      posture: 'readonly',
      desc: 'Maps attack surface, inspects authz/authn, validates secret isolation and injection risks.',
    },
    {
      id: 'mira-qa',
      name: 'Mira QA',
      title: 'Testing & Verification',
      posture: 'standard',
      desc: 'Designs comprehensive test plans, edge cases, regression suites, and acceptance gates.',
    },
    {
      id: 'mira-devops',
      name: 'Mira DevOps',
      title: 'Infrastructure & Operations',
      posture: 'standard',
      desc: 'Manages CI/CD pipelines, containerization, deployments, and runtime diagnostics.',
    },
    {
      id: 'mira-researcher',
      name: 'Mira Researcher',
      title: 'Evidence & Fact Finding',
      posture: 'readonly',
      desc: 'Gathers primary sources, compares libraries, summarizes papers, and validates evidence.',
    },
    {
      id: 'mira-memory-manager',
      name: 'Mira Memory Manager',
      title: 'Knowledge & Long-term Memory',
      posture: 'standard',
      desc: 'Curates the Memory Bank, reconciles project conventions, and prunes stale recollections.',
    },
  ]

  const coreCapabilities = [
    'Autonomous software engineering',
    'Multi-agent orchestration',
    'Long-term memory (Memory Bank + SQLite)',
    'Reasoning and planning',
    'Tool execution & sandboxed shell',
    'Code analysis and review',
    'Autonomous debugging & fault isolation',
    'Security analysis & AST vulnerability auditing',
    'Self-healing mechanisms',
    'Controlled self-improvement',
    'Model and engine switching',
    'Local-first & cloud inference',
  ]

  const dataState = (): OperationalState =>
    loading() ? 'loading' : error() ? 'error' : data() ? 'live' : 'unavailable'

  const updatedLabel = () => {
    const ts = lastUpdated()
    if (ts === null) return 'not loaded'
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }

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
        {/* Flagship Header Banner */}
        <Card
          padding="16px 20px"
          style={{ display: 'flex', 'align-items': 'center', gap: '14px', 'flex-wrap': 'wrap' }}
        >
          <div
            style={{
              width: '36px',
              height: '36px',
              'border-radius': '10px',
              background: 'var(--grad-brand)',
              display: 'grid',
              'place-items': 'center',
              color: 'var(--on-accent)',
              'font-weight': '800',
              'font-size': '16px',
              'flex-shrink': 0,
            }}
            aria-hidden="true"
          >
            M
          </div>
          <div style={{ flex: '1', 'min-width': '200px' }}>
            <div
              style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}
            >
              <div style={{ 'font-size': 'var(--fs-lg)', 'font-weight': '700' }}>
                Operations Cockpit
              </div>
              <DataStateBadge state={dataState()} />
              <span
                class="tabular-nums"
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                }}
                title="Last refresh time"
              >
                as of {updatedLabel()}
              </span>
            </div>
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                color: 'var(--fg-subtle)',
                'margin-top': '2px',
              }}
            >
              What needs attention now: reliability, engine readiness, governance state, memory
              quality, and token spend.
            </div>
          </div>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => void loadDashboard()}
            disabled={loading()}
            aria-busy={loading() ? 'true' : 'false'}
            style={{
              padding: '6px 12px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-md)',
              'min-height': '32px',
            }}
          >
            {loading() ? 'Refreshing…' : '↻ Refresh'}
          </button>
        </Card>

        <Show when={error()}>
          <div class="card" style={{ padding: '12px 16px', color: 'var(--danger)' }}>
            Error: {error()}
          </div>
        </Show>

        {/* Cockpit views - only the active operational surface renders */}
        <div
          role="tablist"
          aria-label="Operations cockpit views"
          class="seg"
          onKeyDown={(e) => {
            const ids = DASHBOARD_TABS.map((t) => t.id)
            const idx = ids.indexOf(activeTab())
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault()
              const nextId =
                ids[(idx + (e.key === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length]!
              setActiveTab(nextId)
              document.getElementById(`dash-tab-${nextId}`)?.focus()
            }
          }}
          style={{ 'align-self': 'flex-start', 'flex-wrap': 'wrap' }}
        >
          <For each={DASHBOARD_TABS}>
            {(t) => {
              const selected = () => activeTab() === t.id
              return (
                <button
                  type="button"
                  role="tab"
                  id={`dash-tab-${t.id}`}
                  aria-selected={selected() ? 'true' : 'false'}
                  aria-controls={`dash-panel-${t.id}`}
                  tabindex={selected() ? 0 : -1}
                  class="seg-tab"
                  onClick={() => setActiveTab(t.id)}
                  style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}
                >
                  <Icon name={t.icon} size={13} />
                  {t.label}
                </button>
              )
            }}
          </For>
        </div>

        <Show when={activeTab() === 'overview'}>
          <div
            id="dash-panel-overview"
            role="tabpanel"
            aria-labelledby="dash-tab-overview"
            style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
          >
            <AlertSection alerts={alerts()} />
            <ScopeTransparency workspace="dashboard" />

            {/* Top Key Metrics */}
            <KeyMetricsSection metrics={metrics()} maxVisible={7} />
          </div>
        </Show>

        <Show when={activeTab() === 'initiatives'}>
          <div
            id="dash-panel-initiatives"
            role="tabpanel"
            aria-labelledby="dash-tab-initiatives"
            style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
          >
            {/* Important Engineering Initiatives */}
            <Card padding="16px">
              <SectionHeader
                title="Flagship Engineering Initiatives"
                sub="7 core engineering pillars powering autonomous self-improvement and resilience"
              />
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(auto-fit, minmax(320px, 1fr))',
                  gap: '10px',
                  'margin-top': '10px',
                }}
              >
                <For each={flagshipInitiatives}>
                  {(init) => {
                    const health = () => {
                      const direct = engineHealth()[init.id]
                      if (direct) return direct
                      if (init.id === 'registry') {
                        const list = engines()
                        const healthMap = engineHealth()
                        const total =
                          list.length ||
                          Object.keys(healthMap).filter((k) => k !== 'registry').length
                        if (total > 0) {
                          const healthVals = Object.values(healthMap).filter(
                            (h) => h.id !== 'registry',
                          )
                          const hasUnhealthy = healthVals.some((h) => h.status === 'unhealthy')
                          return {
                            id: 'registry',
                            status: hasUnhealthy ? 'degraded' : 'healthy',
                            latencyMs: 0,
                            message: `${total} engines governed`,
                          }
                        }
                      }
                      return undefined
                    }
                    const status = () => health()?.status ?? 'unknown'
                    const isHealthy = () => status() === 'healthy'
                    const isDegraded = () => status() === 'degraded'
                    const isUnknown = () => status() === 'unknown'
                    return (
                      <div
                        style={{
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border)',
                          'border-radius': '6px',
                          padding: '12px 14px',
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
                            gap: '8px',
                          }}
                        >
                          <span style={{ 'font-weight': '700', 'font-size': 'var(--fs-sm)' }}>
                            {init.name}
                          </span>
                          <span
                            class="tabular-nums"
                            style={{
                              'font-size': '11px',
                              'font-weight': '600',
                              padding: '2px 6px',
                              'border-radius': '4px',
                              background: isHealthy()
                                ? 'var(--ok-soft)'
                                : isDegraded()
                                  ? 'var(--warn-soft)'
                                  : isUnknown()
                                    ? 'var(--bg-canvas)'
                                    : 'var(--danger-soft)',
                              color: isHealthy()
                                ? 'var(--ok)'
                                : isDegraded()
                                  ? 'var(--warn)'
                                  : isUnknown()
                                    ? 'var(--fg-subtle)'
                                    : 'var(--danger)',
                              border: isUnknown()
                                ? '1px solid var(--border)'
                                : isDegraded()
                                  ? '1px solid var(--warn-border)'
                                  : 'none',
                            }}
                          >
                            {status().toUpperCase()}
                          </span>
                        </div>
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                            'line-height': '1.4',
                          }}
                        >
                          {init.desc}
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            'flex-wrap': 'wrap',
                            gap: '4px',
                            'margin-top': '4px',
                          }}
                        >
                          <For each={init.capabilities}>
                            {(cap) => (
                              <span
                                style={{
                                  'font-family': 'var(--font-mono)',
                                  'font-size': '10px',
                                  padding: '1px 5px',
                                  background: 'var(--bg-canvas)',
                                  border: '1px solid var(--border)',
                                  'border-radius': '3px',
                                  color: 'var(--fg-muted)',
                                }}
                              >
                                {cap}
                              </span>
                            )}
                          </For>
                        </div>
                      </div>
                    )
                  }}
                </For>
              </div>
            </Card>
            <Show when={d()}>
              {(dash) => (
                <>
                  {/* Governance Proposals by State */}
                  <DetailsSection
                    title="Governance Proposals by State"
                    sub="Current proposal distribution"
                  >
                    <Show
                      when={Object.keys(dash().governance?.byState ?? {}).length > 0}
                      fallback={
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                            padding: '6px 0',
                          }}
                        >
                          No governance proposals recorded yet.
                        </div>
                      }
                    >
                      <For each={Object.entries(dash().governance?.byState ?? {})}>
                        {([state, count]) => (
                          <div
                            style={{
                              display: 'flex',
                              'justify-content': 'space-between',
                              padding: '4px 0',
                            }}
                          >
                            <span
                              style={{
                                'font-family': 'var(--font-mono)',
                                'font-size': 'var(--fs-sm)',
                              }}
                            >
                              {state}
                            </span>
                            <span
                              class="tabular-nums"
                              style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}
                            >
                              {count}
                            </span>
                          </div>
                        )}
                      </For>
                    </Show>
                  </DetailsSection>
                </>
              )}
            </Show>
          </div>
        </Show>

        <Show when={activeTab() === 'agents'}>
          <div
            id="dash-panel-agents"
            role="tabpanel"
            aria-labelledby="dash-tab-agents"
            style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
          >
            {/* Specialized Agents Showcase */}
            <Card padding="16px">
              <SectionHeader
                title="Specialized Mira Agents"
                sub="8 purpose-built personas for multi-agent orchestration and precision task delegation"
              />
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(auto-fit, minmax(240px, 1fr))',
                  gap: '10px',
                  'margin-top': '10px',
                }}
              >
                <For each={specializedAgents}>
                  {(agent) => (
                    <div
                      style={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        'border-radius': '6px',
                        padding: '12px 14px',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '4px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                        }}
                      >
                        <span style={{ 'font-weight': '700', 'font-size': 'var(--fs-sm)' }}>
                          {agent.name}
                        </span>
                        <span
                          style={{
                            'font-family': 'var(--font-mono)',
                            'font-size': '10px',
                            padding: '1px 5px',
                            'border-radius': '3px',
                            background:
                              agent.posture === 'readonly'
                                ? 'rgba(59, 130, 246, 0.12)'
                                : 'rgba(168, 85, 247, 0.12)',
                            color:
                              agent.posture === 'readonly'
                                ? 'var(--accent)'
                                : 'var(--purple, #a855f7)',
                          }}
                        >
                          {agent.posture}
                        </span>
                      </div>
                      <div
                        style={{
                          'font-size': '11px',
                          color: 'var(--accent)',
                          'font-weight': '600',
                        }}
                      >
                        {agent.title}
                      </div>
                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg-subtle)',
                          'line-height': '1.35',
                        }}
                      >
                        {agent.desc}
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Card>
            <Show when={d()}>
              {(dash) => (
                <>
                  {/* Agent Reliability Stats */}
                  <DetailsSection
                    title="Agent Reliability & Execution Runs"
                    sub="Per-agent run counts and reliability scores from telemetry"
                  >
                    <Show
                      when={(dash().agents?.stats ?? []).length > 0}
                      fallback={
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                            padding: '6px 0',
                          }}
                        >
                          No agent execution runs recorded yet.
                        </div>
                      }
                    >
                      <For each={dash().agents?.stats ?? []}>
                        {(a) => (
                          <div
                            style={{
                              display: 'flex',
                              'justify-content': 'space-between',
                              gap: '8px',
                              'flex-wrap': 'wrap',
                              padding: '6px 0',
                              'border-bottom': '1px solid var(--border)',
                            }}
                          >
                            <span
                              style={{
                                'font-family': 'var(--font-mono)',
                                'font-size': 'var(--fs-sm)',
                              }}
                            >
                              {a.agent}
                            </span>
                            <span
                              class="tabular-nums"
                              style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}
                            >
                              {a.runs} runs · {(a.reliabilityScore * 100).toFixed(0)}% reliable ·{' '}
                              {(a.successRate * 100).toFixed(0)}% success
                            </span>
                          </div>
                        )}
                      </For>
                    </Show>
                  </DetailsSection>
                </>
              )}
            </Show>
          </div>
        </Show>

        <Show when={activeTab() === 'capabilities'}>
          <div
            id="dash-panel-capabilities"
            role="tabpanel"
            aria-labelledby="dash-tab-capabilities"
            style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
          >
            {/* Core Capabilities Matrix */}
            <Card padding="16px">
              <SectionHeader
                title="Core Platform Capabilities"
                sub="Autonomous reasoning, tool execution, long-term memory, and self-healing"
              />
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: '8px',
                  'margin-top': '10px',
                }}
              >
                <For each={coreCapabilities}>
                  {(cap) => (
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        padding: '8px 10px',
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        'border-radius': '5px',
                        'font-size': 'var(--fs-xs)',
                      }}
                    >
                      <span style={{ color: 'var(--ok)', 'font-weight': '700' }}>✓</span>
                      <span>{cap}</span>
                    </div>
                  )}
                </For>
              </div>
            </Card>
          </div>
        </Show>

        <Show when={activeTab() === 'memory'}>
          <div
            id="dash-panel-memory"
            role="tabpanel"
            aria-labelledby="dash-tab-memory"
            style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
          >
            <Show when={d()}>
              {(dash) => (
                <>
                  {/* Knowledge Provenance */}
                  <DetailsSection
                    title="Knowledge Provenance"
                    sub="Trust tier distribution across the knowledge base"
                  >
                    <Show
                      when={Object.keys(dash().learning?.byProvenance ?? {}).length > 0}
                      fallback={
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                            padding: '6px 0',
                          }}
                        >
                          No knowledge entries indexed yet.
                        </div>
                      }
                    >
                      <For
                        each={Object.entries(dash().learning?.byProvenance ?? {}).sort(
                          (a, b) => b[1] - a[1],
                        )}
                      >
                        {([tier, count]) => (
                          <div
                            style={{
                              display: 'flex',
                              'justify-content': 'space-between',
                              padding: '4px 0',
                            }}
                          >
                            <span
                              style={{
                                'font-family': 'var(--font-mono)',
                                'font-size': 'var(--fs-sm)',
                              }}
                            >
                              {tier}
                            </span>
                            <span
                              class="tabular-nums"
                              style={{ 'font-size': 'var(--fs-sm)', color: 'var(--fg-subtle)' }}
                            >
                              {count}
                            </span>
                          </div>
                        )}
                      </For>
                    </Show>
                  </DetailsSection>

                  {/* Memory Quality */}
                  <DetailsSection title="Memory Quality" sub="Quality scores and recommendations">
                    <Show
                      when={(dash().learning?.qualityScores ?? []).length > 0}
                      fallback={
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            color: 'var(--fg-subtle)',
                            padding: '6px 0',
                          }}
                        >
                          No memory quality scores evaluated yet.
                        </div>
                      }
                    >
                      <For each={(dash().learning?.qualityScores ?? []).slice(0, 10)}>
                        {(m) => (
                          <div
                            style={{
                              display: 'flex',
                              'justify-content': 'space-between',
                              padding: '4px 0',
                            }}
                          >
                            <span
                              style={{
                                'font-family': 'var(--font-mono)',
                                'font-size': 'var(--fs-sm)',
                              }}
                            >
                              {m.memoryId}
                            </span>
                            <span
                              class="tabular-nums"
                              style={{
                                'font-size': 'var(--fs-sm)',
                                color:
                                  m.recommendation === 'retire'
                                    ? 'var(--danger)'
                                    : m.recommendation === 'keep'
                                      ? 'var(--ok)'
                                      : 'var(--fg-subtle)',
                              }}
                            >
                              {m.qualityScore.toFixed(2)} · {m.recommendation}
                            </span>
                          </div>
                        )}
                      </For>
                    </Show>
                  </DetailsSection>
                </>
              )}
            </Show>
          </div>
        </Show>
      </div>
    </div>
  )
}
