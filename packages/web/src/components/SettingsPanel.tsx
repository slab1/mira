import { createSignal, createEffect, For, Show, onCleanup } from 'solid-js'
import type { SettingsStore } from '../stores/settings'
import { api } from '../api/client'
import type { MiraConfig, ThemeChoice } from '../api/client'
import { getToken, ensureToken, getTerminalWsUrl } from '../api/client'
import { ConfirmDialog } from './ConfirmDialog'
import { CommunityPanel } from './CommunityPanel'
import { ModelBenchmarkView } from './ModelBenchmarkView'
import { AutopilotPanel } from './AutopilotPanel'
import { toast } from './Toast'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { Icon } from './Icon'
import type { IconName } from './iconNames'
import { sendKeyMode, setSendKeyMode, type SendKeyMode } from '../stores/chatPrefs'
import { ModelSelector } from './settings/ModelSelector'
import { CommandsTab } from './settings/CommandsTab'
import { AgentsTab } from './settings/AgentsTab'
import { TerminalTab } from './settings/TerminalTab'
import { useProvidersSettings } from './settings/useProvidersSettings'
import { ProvidersTab } from './settings/ProvidersTab'
import { useMcpSettings } from './settings/useMcpSettings'
import { ConnectorsTab } from './settings/ConnectorsTab'
import { usePermissionsSettings } from './settings/usePermissionsSettings'
import { PermissionsTab } from './settings/PermissionsTab'

export type SettingsTabId =
  | 'general'
  | 'providers'
  | 'benchmark'
  | 'autopilot'
  | 'permissions'
  | 'connectors'
  | 'agents'
  | 'commands'
  | 'community'
  | 'terminal'

type TabId = SettingsTabId

const TABS: Array<{ id: TabId; label: string; icon: IconName; desc: string }> = [
  { id: 'general', label: 'General', icon: 'settings', desc: 'Model & appearance' },
  { id: 'providers', label: 'Providers', icon: 'key', desc: 'API keys' },
  { id: 'benchmark', label: 'Benchmarks', icon: 'benchmark', desc: 'Speed & cost' },
  { id: 'autopilot', label: 'Autopilot', icon: 'autopilot', desc: 'Scheduler, leases & canary' },
  { id: 'permissions', label: 'Permissions', icon: 'permissions', desc: 'Tool access' },
  { id: 'connectors', label: 'Connectors', icon: 'connectors', desc: 'MCP servers' },
  { id: 'agents', label: 'Agents', icon: 'agents', desc: 'Lane personas' },
  { id: 'commands', label: 'Commands', icon: 'commands', desc: 'Slash & skills' },
  { id: 'community', label: 'Community', icon: 'community', desc: 'Shareable packs' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal', desc: 'PTY & sandbox' },
]

export function SettingsPanel(props: {
  store: SettingsStore
  open: boolean
  onClose: () => void
  initialTab?: TabId
}) {
  const [tab, setTab] = createSignal<TabId>(props.initialTab ?? 'general')
  const s = () => props.store.state
  const providersSettings = useProvidersSettings(props.store)
  const { confirmRemoveProvider, setConfirmRemoveProvider } = providersSettings
  const mcpSettings = useMcpSettings(props.store)
  const { confirmRemoveMcp, setConfirmRemoveMcp } = mcpSettings
  const permissionsSettings = usePermissionsSettings(props.store)
  const { confirmRemovePermission, setConfirmRemovePermission, performRemovePermission } =
    permissionsSettings

  // Form state for General
  const [model, setModel] = createSignal('')
  const [smallModel, setSmallModel] = createSignal('')
  const [loopMaxSteps, setLoopMaxSteps] = createSignal('')
  const [loopContextLimit, setLoopContextLimit] = createSignal('')
  const [loopThreshold, setLoopThreshold] = createSignal('')
  const [loopSmallModel, setLoopSmallModel] = createSignal('')
  const [loopPermTimeout, setLoopPermTimeout] = createSignal('')
  const [theme, setThemeLocal] = createSignal<ThemeChoice>('system')

  // Guardrails (advanced)
  const [guardEnforce, setGuardEnforce] = createSignal(false)
  const [guardAllowedRoots, setGuardAllowedRoots] = createSignal('')
  const [guardBlockedPaths, setGuardBlockedPaths] = createSignal('')
  const [guardMaxBytes, setGuardMaxBytes] = createSignal('')
  const [guardTestTool, setGuardTestTool] = createSignal('read')
  const [guardTestPath, setGuardTestPath] = createSignal('')
  const [guardTesting, setGuardTesting] = createSignal(false)
  const [guardResult, setGuardResult] = createSignal('')

  // Lane contract preview (per-agent)
  const [agentPreview, setAgentPreview] = createSignal<string | null>(null)
  const [agentPreviewResult, setAgentPreviewResult] = createSignal<Record<string, string>>({})

  // Terminal
  const [termEnabled, setTermEnabled] = createSignal(true)
  const [termSandbox, setTermSandbox] = createSignal(true)
  const [termAllowed, setTermAllowed] = createSignal('')
  const [termTimeout, setTermTimeout] = createSignal('')
  const [termTesting, setTermTesting] = createSignal(false)
  const [termResult, setTermResult] = createSignal('')

  // Features
  const [featInject, setFeatInject] = createSignal(true)
  const [featLane, setFeatLane] = createSignal(true)
  const [featPerAgent, setFeatPerAgent] = createSignal(true)
  const [budgetCapEnabled, setBudgetCapEnabled] = createSignal(false)
  const [budgetCapAmount, setBudgetCapAmount] = createSignal(100)

  let dialogRef!: HTMLDivElement
  let titleRef!: HTMLDivElement
  let previouslyFocused: HTMLElement | null = null

  // Sync form from loaded config — only on modal OPEN transition, not on every config update
  // (the server re-renders config after save and would wipe user edits).
  let wasOpen = false
  createEffect(() => {
    const open = props.open
    if (open && !wasOpen && s().config) {
      try {
        const enabled = localStorage.getItem('mira.budgetCap.enabled')
        const amount = localStorage.getItem('mira.budgetCap.amount')
        if (enabled != null) setBudgetCapEnabled(enabled === 'true')
        if (amount != null) setBudgetCapAmount(Number(amount) || 100)
      } catch {}
      setModel(s().config?.model ?? '')
      setSmallModel(s().config?.smallModel ?? '')
      const loop = s().config?.loop ?? {}
      setLoopMaxSteps(loop.maxSteps != null ? String(loop.maxSteps) : '')
      setLoopContextLimit(loop.contextLimit != null ? String(loop.contextLimit) : '')
      setLoopThreshold(loop.compactionThreshold != null ? String(loop.compactionThreshold) : '')
      setLoopSmallModel(loop.smallModel ?? '')
      setLoopPermTimeout(
        (loop as { permissionTimeoutMs?: number }).permissionTimeoutMs != null
          ? String((loop as { permissionTimeoutMs?: number }).permissionTimeoutMs)
          : '',
      )
      const guard = s().config?.guardrails ?? {}
      setGuardEnforce(!!guard.enforce)
      setGuardAllowedRoots((guard.allowedRoots ?? []).join(', '))
      setGuardBlockedPaths((guard.blockedPaths ?? []).join(', '))
      setGuardMaxBytes(guard.maxOutputBytes != null ? String(guard.maxOutputBytes) : '')
      const tools = (
        s().config as {
          tools?: {
            terminal?: {
              enabled?: boolean
              sandbox?: boolean
              allowedCommands?: string[]
              timeoutMs?: number
            }
          }
        }
      )?.tools
      const term = tools?.terminal
      if (term) {
        setTermEnabled(term.enabled ?? true)
        setTermSandbox(term.sandbox ?? true)
        setTermAllowed((term.allowedCommands ?? []).join(', '))
        setTermTimeout(term.timeoutMs != null ? String(term.timeoutMs) : '')
      }
      const feats = s().config?.features ?? {}
      setFeatInject(feats.injectTodosIntoLoadContext ?? true)
      setFeatLane(feats.enforceLaneContracts ?? true)
      setFeatPerAgent(feats.perAgentPermissionProfiles ?? true)
    }
    if (open && !wasOpen) {
      setThemeLocal(s().theme)
      if (props.initialTab) setTab(props.initialTab)
    }
    wasOpen = open
  })

  // Focus trap & Escape — uses shared hook + restores focus on close
  useFocusTrap(
    () => props.open,
    () => dialogRef,
    () => props.onClose(),
  )
  createEffect(() => {
    if (props.open) {
      previouslyFocused = document.activeElement as HTMLElement | null
      queueMicrotask(() => titleRef?.focus())
      const prevOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      onCleanup(() => {
        document.body.style.overflow = prevOverflow
        // restore focus to trigger
        queueMicrotask(() => previouslyFocused?.focus())
      })
    }
  })

  // Load on open
  createEffect(() => {
    if (props.open) void props.store.loadAll()
  })

  const [saveError, setSaveError] = createSignal<string | null>(null)
  const [generalSaving, setGeneralSaving] = createSignal(false)

  const handleSaveGeneral = async (e: Event) => {
    e.preventDefault()
    setSaveError(null)
    // Validation
    const errors: string[] = []
    if (loopMaxSteps().trim()) {
      const v = parseInt(loopMaxSteps().trim(), 10)
      if (!Number.isFinite(v) || v <= 0 || v > 200) errors.push('Max steps must be 1–200')
    }
    if (loopContextLimit().trim()) {
      const v = parseInt(loopContextLimit().trim(), 10)
      if (!Number.isFinite(v) || v < 1000 || v > 1_000_000)
        errors.push('Context limit must be 1000–1000000')
    }
    if (loopThreshold().trim()) {
      const v = parseFloat(loopThreshold().trim())
      if (!Number.isFinite(v) || v <= 0 || v > 1) errors.push('Compaction threshold must be 0–1')
    }
    if (loopPermTimeout().trim()) {
      const v = parseInt(loopPermTimeout().trim(), 10)
      if (!Number.isFinite(v) || v < 10_000 || v > 3_600_000)
        errors.push('Permission timeout must be 10000–3600000 ms')
    }
    if (guardMaxBytes().trim()) {
      const v = parseInt(guardMaxBytes().trim(), 10)
      if (!Number.isFinite(v) || v < 1024) errors.push('Max output bytes must be ≥1024')
    }
    if (budgetCapAmount() < 0) errors.push('Budget cap must be ≥0')
    if (errors.length) {
      setSaveError(errors.join(' · '))
      toast.error(errors[0])
      return
    }
    setGeneralSaving(true)
    const patch: Partial<MiraConfig> = {}
    if (model().trim()) patch.model = model().trim()
    if (smallModel().trim()) patch.smallModel = smallModel().trim()
    // Loop limits — only include fields the user touched (empty = leave as-is)
    const loopPatch: Record<string, string | number> = {}
    const maxSteps = parseInt(loopMaxSteps().trim(), 10)
    if (loopMaxSteps().trim() && Number.isFinite(maxSteps) && maxSteps > 0)
      loopPatch.maxSteps = maxSteps
    const ctxLimit = parseInt(loopContextLimit().trim(), 10)
    if (loopContextLimit().trim() && Number.isFinite(ctxLimit) && ctxLimit > 0)
      loopPatch.contextLimit = ctxLimit
    const thresh = parseFloat(loopThreshold().trim())
    if (loopThreshold().trim() && Number.isFinite(thresh) && thresh > 0 && thresh <= 1)
      loopPatch.compactionThreshold = thresh
    const permTimeout = parseInt(loopPermTimeout().trim(), 10)
    if (loopPermTimeout().trim() && Number.isFinite(permTimeout) && permTimeout >= 10_000)
      loopPatch.permissionTimeoutMs = permTimeout
    if (loopSmallModel().trim()) loopPatch.smallModel = loopSmallModel().trim()
    if (Object.keys(loopPatch).length > 0) patch.loop = loopPatch as MiraConfig['loop']
    // Guardrails — include when user touched fields (mira parity)
    const guardPatch: Record<string, string | number | boolean | string[]> = {}
    const guardOrig = s().config?.guardrails ?? {}
    if (guardEnforce() !== !!guardOrig.enforce) guardPatch.enforce = guardEnforce()
    const roots = guardAllowedRoots()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const rootsOrig = (guardOrig.allowedRoots ?? []).join(', ')
    if (guardAllowedRoots().trim() !== rootsOrig) guardPatch.allowedRoots = roots
    const blocked = guardBlockedPaths()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const blockedOrig = (guardOrig.blockedPaths ?? []).join(', ')
    if (guardBlockedPaths().trim() !== blockedOrig) guardPatch.blockedPaths = blocked
    const maxBytes = parseInt(guardMaxBytes().trim(), 10)
    const maxOrig = guardOrig.maxOutputBytes != null ? String(guardOrig.maxOutputBytes) : ''
    if (guardMaxBytes().trim() !== maxOrig) {
      if (guardMaxBytes().trim() === '')
        guardPatch.maxOutputBytes = 0 // 0 = clear (server treats 0 as no limit)
      else if (Number.isFinite(maxBytes) && maxBytes > 0) guardPatch.maxOutputBytes = maxBytes
    }
    if (Object.keys(guardPatch).length > 0)
      patch.guardrails = guardPatch as MiraConfig['guardrails']
    // Features — lane contracts
    const feats = s().config?.features ?? {}
    const featPatch: Record<string, boolean> = {}
    if (featInject() !== (feats.injectTodosIntoLoadContext ?? true))
      featPatch.injectTodosIntoLoadContext = featInject()
    if (featLane() !== (feats.enforceLaneContracts ?? true))
      featPatch.enforceLaneContracts = featLane()
    if (featPerAgent() !== (feats.perAgentPermissionProfiles ?? true))
      featPatch.perAgentPermissionProfiles = featPerAgent()
    if (Object.keys(featPatch).length > 0) patch.features = { ...feats, ...featPatch }
    // Allow clearing loop fields when user empties them — send explicit null via delete? keep as-is for now
    try {
      if (Object.keys(patch).length > 0) {
        const res = await props.store.saveConfig(patch)
        if (res) toast.success('Settings saved')
        else {
          setSaveError(props.store.state.error ?? 'Save failed')
          toast.error(props.store.state.error ?? 'Save failed')
        }
      } else {
        toast.info('No changes to save')
      }
    } finally {
      setGeneralSaving(false)
    }
    // Persist spend cockpit locally
    try {
      localStorage.setItem('mira.budgetCap.enabled', String(budgetCapEnabled()))
      localStorage.setItem('mira.budgetCap.amount', String(budgetCapAmount()))
    } catch {}
    // Theme is local-only (persisted via store, not server) — apply instantly
    props.store.setTheme(theme())
  }

  const [terminalSaving, setTerminalSaving] = createSignal(false)
  const handleSaveTerminal = async (e: Event) => {
    e.preventDefault()
    if (termTimeout().trim()) {
      const v = parseInt(termTimeout().trim(), 10)
      if (!Number.isFinite(v) || v < 1000 || v > 300_000) {
        toast.error('Timeout must be 1000–300000 ms')
        return
      }
    }
    setTerminalSaving(true)
    try {
      const allowed = termAllowed()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const timeout = parseInt(termTimeout().trim(), 10)
      const patch = {
        tools: {
          ...(s().config as { tools?: Record<string, unknown> })?.tools,
          terminal: {
            enabled: termEnabled(),
            sandbox: termSandbox(),
            allowedCommands: allowed.length ? allowed : undefined,
            timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
          },
        },
      }
      const res = await props.store.saveConfig(patch as Partial<MiraConfig>)
      if (res) toast.success('Terminal settings saved')
      else toast.error(props.store.state.error ?? 'Save failed')
    } finally {
      setTerminalSaving(false)
    }
  }

  const handleTestTerminal = async () => {
    setTermTesting(true)
    setTermResult('')
    try {
      // Use the client's terminal WS URL builder so API base subpaths,
      // explicit origins, and scheme selection stay consistent everywhere.
      const wsUrl = getTerminalWsUrl()
      const ws = new WebSocket(wsUrl)
      let done = false
      const t = setTimeout(() => {
        if (!done) {
          try {
            ws.close()
          } catch {}
          setTermResult('✗ timeout (no terminal.connected)')
          setTermTesting(false)
        }
      }, 6000)
      ws.onopen = async () => {
        let t = getToken()
        if (!t) {
          const fetched = await ensureToken().catch(() => '')
          if (fetched) t = fetched
        }
        if (t && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'auth', token: t }))
          } catch {}
        }
      }
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(String(ev.data))
          if (m.type === 'terminal.connected') {
            ws.send(JSON.stringify({ type: 'terminal.input', data: 'echo mira-terminal-ok\n' }))
          } else if (
            m.type === 'terminal.output' &&
            String(m.payload?.data).includes('mira-terminal-ok')
          ) {
            done = true
            clearTimeout(t)
            setTermResult('✓ terminal ok — echo returned')
            try {
              ws.close()
            } catch {}
            setTermTesting(false)
          } else if (m.type === 'terminal.output' && String(m.payload?.data).includes('sandbox:')) {
            done = true
            clearTimeout(t)
            setTermResult(`✗ sandbox blocked: ${String(m.payload.data).slice(0, 120)}`)
            try {
              ws.close()
            } catch {}
            setTermTesting(false)
          }
        } catch {}
      }
      ws.onerror = () => {
        clearTimeout(t)
        setTermResult('✗ WS error')
        setTermTesting(false)
      }
      ws.onclose = () => {
        clearTimeout(t)
        if (!done && !termResult()) {
          setTermResult('✗ closed without output')
          setTermTesting(false)
        }
      }
    } catch (err) {
      setTermResult(`✗ ${(err as Error).message}`)
      setTermTesting(false)
    }
  }

  const handleTestGuardrails = async () => {
    setGuardTesting(true)
    setGuardResult('')
    try {
      const tool = guardTestTool().trim() || 'read'
      const path = guardTestPath().trim()
      let args: Record<string, unknown> = {}
      if (tool === 'bash') args = { command: path }
      else if (['read', 'write', 'edit', 'glob', 'grep', 'patch'].includes(tool)) args = { path }
      else if (tool === 'webfetch') args = { url: path }
      else args = { path }
      const res = await api.checkGuardrails({
        tool,
        args: args as Record<string, import('../api/client').JsonValue>,
        sessionID: 'preview',
      })
      const icon = res.decision === 'allow' ? '✓' : res.decision === 'deny' ? '✗' : '⚠'
      setGuardResult(`${icon} ${res.decision}${res.reason ? ` — ${res.reason}` : ''}`)
    } catch (err) {
      setGuardResult(`✗ ${(err as Error).message}`)
    } finally {
      setGuardTesting(false)
    }
  }

  const handlePreviewAgent = async (name: string) => {
    setAgentPreview(name)
    try {
      const res = await api.previewAgent(name)
      setAgentPreviewResult((prev) => ({
        ...prev,
        [name]: `✓ ${res.permissions} · ${res.allowed.length} allowed / ${res.blocked.length} blocked — allowed: ${res.allowed.slice(0, 8).join(', ')}${res.allowed.length > 8 ? '…' : ''}`,
      }))
    } catch (err) {
      setAgentPreviewResult((prev) => ({ ...prev, [name]: `✗ ${(err as Error).message}` }))
    } finally {
      setAgentPreview(null)
    }
  }

  return (
    <Show when={props.open}>
      <div
        class="modal-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose()
        }}
      >
        <div
          ref={(el) => (dialogRef = el)}
          class={tab() === 'benchmark' ? 'modal modal-wide' : 'modal'}
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-title"
          onClick={(e) => e.stopPropagation()}
        >
          <div class="modal-header">
            <div>
              <div
                ref={(el) => (titleRef = el)}
                id="settings-title"
                class="modal-title"
                tabindex="-1"
              >
                Settings
              </div>
              <div
                style={{
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg-subtle)',
                  'margin-top': '2px',
                }}
              >
                Configure Mira — models, providers, permissions, and connectors.
              </div>
            </div>
            <button
              type="button"
              class="modal-close"
              onClick={props.onClose}
              aria-label="Close settings"
            >
              ×
            </button>
          </div>

          <div class="settings-layout">
            <nav
              class="settings-nav"
              role="tablist"
              aria-orientation="vertical"
              aria-label="Settings sections"
              onKeyDown={(e) => {
                const idx = TABS.findIndex((t) => t.id === tab())
                if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
                  e.preventDefault()
                  const next = TABS[(idx + 1) % TABS.length]!
                  setTab(next.id)
                  document.getElementById(`settings-tab-${next.id}`)?.focus()
                } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
                  e.preventDefault()
                  const prev = TABS[(idx - 1 + TABS.length) % TABS.length]!
                  setTab(prev.id)
                  document.getElementById(`settings-tab-${prev.id}`)?.focus()
                } else if (e.key === 'Home') {
                  e.preventDefault()
                  setTab(TABS[0]!.id)
                  document.getElementById(`settings-tab-${TABS[0]!.id}`)?.focus()
                } else if (e.key === 'End') {
                  e.preventDefault()
                  setTab(TABS[TABS.length - 1]!.id)
                  document.getElementById(`settings-tab-${TABS[TABS.length - 1]!.id}`)?.focus()
                }
              }}
            >
              <For each={TABS}>
                {(t) => (
                  <button
                    type="button"
                    role="tab"
                    id={`settings-tab-${t.id}`}
                    aria-selected={tab() === t.id ? 'true' : 'false'}
                    aria-controls={`settings-panel-${t.id}`}
                    tabindex={tab() === t.id ? 0 : -1}
                    class="settings-tab"
                    onClick={() => setTab(t.id)}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: '16px',
                        'text-align': 'center',
                        display: 'inline-flex',
                        'align-items': 'center',
                        'justify-content': 'center',
                        color: tab() === t.id ? 'var(--accent)' : 'var(--fg-muted)',
                      }}
                    >
                      <Icon name={t.icon} size={15} />
                    </span>
                    <span
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        'align-items': 'flex-start',
                        gap: '1px',
                      }}
                    >
                      <span>{t.label}</span>
                      <span
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          color: 'var(--fg-faint)',
                          'font-weight': '400',
                        }}
                      >
                        {t.desc}
                      </span>
                    </span>
                  </button>
                )}
              </For>
              <div
                style={{
                  'margin-top': '12px',
                  padding: '8px 0 2px',
                  'border-top': '1px solid var(--border)',
                }}
              >
                <div
                  style={{
                    'font-size': 'var(--fs-2xs)',
                    color: 'var(--fg-faint)',
                    'line-height': '1.5',
                  }}
                >
                  Changes save to{' '}
                  <code
                    style={{
                      'font-family': 'var(--font-mono)',
                      background: 'var(--bg-surface)',
                      padding: '1px 4px',
                      'border-radius': '4px',
                    }}
                  >
                    mira.json
                  </code>{' '}
                  via PATCH /config.
                </div>
              </div>
            </nav>

            <div class="settings-content scroll">
              {/* ── General ─────────────────────────────────────────── */}
              <Show when={tab() === 'general'}>
                <div
                  id="settings-panel-general"
                  role="tabpanel"
                  aria-labelledby="settings-tab-general"
                >
                  <div class="settings-section-title">General</div>

                  <Show when={s().loading}>
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                      <div class="skeleton" style={{ height: '64px' }} />
                      <div class="skeleton" style={{ height: '64px' }} />
                    </div>
                  </Show>

                  <Show when={s().error}>
                    <div class="alert" role="alert" style={{ 'margin-bottom': '12px' }}>
                      ⚠ {s().error}
                    </div>
                  </Show>

                  <form
                    onSubmit={handleSaveGeneral}
                    style={{ display: 'flex', 'flex-direction': 'column', gap: '16px' }}
                  >
                    <div
                      class="settings-card"
                      style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}
                    >
                      <ModelSelector
                        value={model()}
                        onChange={setModel}
                        placeholder="openrouter/anthropic/claude-sonnet-4"
                        label="Model"
                        id="settings-model"
                        providers={s().providers}
                      />

                      <ModelSelector
                        value={smallModel()}
                        onChange={setSmallModel}
                        placeholder="openrouter/deepseek/deepseek-v3.2-exp"
                        label="Small model (compaction)"
                        id="settings-small-model"
                        providers={s().providers}
                      />

                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '700',
                          color: 'var(--fg-muted)',
                          'letter-spacing': '0.04em',
                          'text-transform': 'uppercase',
                          'margin-top': '4px',
                        }}
                      >
                        Loop limits
                      </div>
                      <div
                        style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}
                      >
                        <div class="settings-field">
                          <label for="settings-loop-maxsteps" class="settings-label">
                            Max steps
                          </label>
                          <input
                            id="settings-loop-maxsteps"
                            class="input"
                            type="number"
                            min="1"
                            value={loopMaxSteps()}
                            onInput={(e) => setLoopMaxSteps(e.currentTarget.value)}
                            placeholder="32"
                            autocomplete="off"
                          />
                          <span class="settings-hint">LLM turns per prompt.</span>
                        </div>
                        <div class="settings-field">
                          <label for="settings-loop-ctx" class="settings-label">
                            Context limit
                          </label>
                          <input
                            id="settings-loop-ctx"
                            class="input"
                            type="number"
                            min="1000"
                            value={loopContextLimit()}
                            onInput={(e) => setLoopContextLimit(e.currentTarget.value)}
                            placeholder="128000"
                            autocomplete="off"
                          />
                          <span class="settings-hint">Tokens before compaction.</span>
                        </div>
                      </div>
                      <div
                        style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}
                      >
                        <div class="settings-field">
                          <label for="settings-loop-thresh" class="settings-label">
                            Compaction threshold
                          </label>
                          <input
                            id="settings-loop-thresh"
                            class="input"
                            type="number"
                            min="0.1"
                            max="1"
                            step="0.05"
                            value={loopThreshold()}
                            onInput={(e) => setLoopThreshold(e.currentTarget.value)}
                            placeholder="0.8"
                            autocomplete="off"
                          />
                          <span class="settings-hint">0–1 fraction of limit.</span>
                        </div>
                        <div class="settings-field">
                          <label for="settings-loop-small" class="settings-label">
                            Loop small model
                          </label>
                          <input
                            id="settings-loop-small"
                            class="input"
                            value={loopSmallModel()}
                            onInput={(e) => setLoopSmallModel(e.currentTarget.value)}
                            placeholder="openrouter/deepseek/..."
                            autocomplete="off"
                            spellcheck={false}
                          />
                          <span class="settings-hint">Overrides smallModel for loops.</span>
                        </div>
                      </div>
                      <div class="settings-field">
                        <label for="settings-loop-perm-timeout" class="settings-label">
                          Permission timeout (ms)
                        </label>
                        <input
                          id="settings-loop-perm-timeout"
                          class="input"
                          type="number"
                          min="10000"
                          max="3600000"
                          step="10000"
                          value={loopPermTimeout()}
                          onInput={(e) => setLoopPermTimeout(e.currentTarget.value)}
                          placeholder="300000"
                          autocomplete="off"
                        />
                        <span class="settings-hint">
                          Wait window for ask-mode tool approvals (default 300000ms = 5 min).
                        </span>
                      </div>

                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '700',
                          color: 'var(--fg-muted)',
                          'letter-spacing': '0.04em',
                          'text-transform': 'uppercase',
                          'margin-top': '4px',
                        }}
                      >
                        Spend cockpit
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          gap: '8px',
                          'margin-bottom': '12px',
                        }}
                      >
                        <label
                          style={{
                            display: 'inline-flex',
                            'align-items': 'center',
                            gap: '6px',
                            'font-size': 'var(--fs-sm)',
                            color: 'var(--fg)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={budgetCapEnabled()}
                            onChange={(e) => setBudgetCapEnabled(e.currentTarget.checked)}
                            aria-label="Enable budget cap"
                          />
                          Enable budget cap
                        </label>
                        <span class="settings-hint" style={{ margin: '0' }}>
                          Warn when monthly spend exceeds
                        </span>
                        <label for="settings-budget-cap" class="sr-only">
                          Budget cap amount USD
                        </label>
                        <input
                          id="settings-budget-cap"
                          type="number"
                          min="0"
                          step="10"
                          aria-label="Budget cap amount in USD"
                          value={budgetCapAmount()}
                          onInput={(e) => setBudgetCapAmount(Number(e.currentTarget.value) || 0)}
                          class="input"
                          style={{ 'font-size': 'var(--fs-sm)', width: '90px', padding: '6px 8px' }}
                        />
                        USD / month
                      </div>

                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '700',
                          color: 'var(--fg-muted)',
                          'letter-spacing': '0.04em',
                          'text-transform': 'uppercase',
                          'margin-top': '4px',
                        }}
                      >
                        Guardrails
                      </div>
                      <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                        <label
                          style={{
                            display: 'inline-flex',
                            'align-items': 'center',
                            gap: '6px',
                            'font-size': 'var(--fs-sm)',
                            color: 'var(--fg)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={guardEnforce()}
                            onChange={(e) => setGuardEnforce(e.currentTarget.checked)}
                            aria-label="Enforce guardrails"
                          />
                          Enforce
                        </label>
                        <span class="settings-hint" style={{ margin: '0' }}>
                          Block outside allowed roots.
                        </span>
                      </div>
                      <div
                        style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '10px' }}
                      >
                        <div class="settings-field">
                          <label for="settings-guard-roots" class="settings-label">
                            Allowed roots
                          </label>
                          <input
                            id="settings-guard-roots"
                            class="input"
                            value={guardAllowedRoots()}
                            onInput={(e) => setGuardAllowedRoots(e.currentTarget.value)}
                            placeholder="/srv/projects, /home/me/code"
                            autocomplete="off"
                            spellcheck={false}
                          />
                          <span class="settings-hint">Comma separated.</span>
                        </div>
                        <div class="settings-field">
                          <label for="settings-guard-blocked" class="settings-label">
                            Blocked paths
                          </label>
                          <input
                            id="settings-guard-blocked"
                            class="input"
                            value={guardBlockedPaths()}
                            onInput={(e) => setGuardBlockedPaths(e.currentTarget.value)}
                            placeholder="**/.env, **/secrets/**"
                            autocomplete="off"
                            spellcheck={false}
                          />
                          <span class="settings-hint">Glob patterns.</span>
                        </div>
                      </div>
                      <div class="settings-field">
                        <label for="settings-guard-max" class="settings-label">
                          Max output bytes
                        </label>
                        <input
                          id="settings-guard-max"
                          class="input"
                          type="number"
                          min="1024"
                          value={guardMaxBytes()}
                          onInput={(e) => setGuardMaxBytes(e.currentTarget.value)}
                          placeholder="1048576"
                          autocomplete="off"
                        />
                        <span class="settings-hint">Truncate tool output.</span>
                      </div>

                      <div
                        class="settings-card"
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '8px',
                          padding: '10px 12px',
                          background: 'var(--bg-app)',
                          border: '1px dashed var(--border)',
                        }}
                      >
                        <div
                          style={{
                            'font-size': 'var(--fs-xs)',
                            'font-weight': '700',
                            color: 'var(--fg-muted)',
                            'letter-spacing': '0.04em',
                            'text-transform': 'uppercase',
                          }}
                        >
                          Guardrails audit preview
                        </div>
                        <div
                          style={{
                            display: 'grid',
                            'grid-template-columns': '110px 1fr auto',
                            gap: '8px',
                            'align-items': 'end',
                          }}
                        >
                          <div class="settings-field">
                            <label class="settings-label" for="guard-test-tool">
                              Tool
                            </label>
                            <select
                              id="guard-test-tool"
                              class="input"
                              value={guardTestTool()}
                              onChange={(e) => setGuardTestTool(e.currentTarget.value)}
                            >
                              <option value="read">read</option>
                              <option value="write">write</option>
                              <option value="edit">edit</option>
                              <option value="bash">bash</option>
                              <option value="glob">glob</option>
                              <option value="webfetch">webfetch</option>
                            </select>
                          </div>
                          <div class="settings-field">
                            <label class="settings-label" for="guard-test-path">
                              Path / command / URL
                            </label>
                            <input
                              id="guard-test-path"
                              class="input"
                              value={guardTestPath()}
                              onInput={(e) => setGuardTestPath(e.currentTarget.value)}
                              placeholder="/path/to/file or rm -rf /"
                              spellcheck={false}
                              autocomplete="off"
                            />
                          </div>
                          <button
                            type="button"
                            class="btn btn-outline"
                            disabled={guardTesting()}
                            aria-busy={guardTesting() ? 'true' : 'false'}
                            aria-label="Test guardrails dry-run"
                            onClick={() => void handleTestGuardrails()}
                            style={{
                              padding: '7px 12px',
                              'font-size': 'var(--fs-sm)',
                              height: '36px',
                              'min-height': '36px',
                            }}
                          >
                            {guardTesting() ? 'Testing…' : 'Test'}
                          </button>
                        </div>
                        <Show when={guardResult()}>
                          <span
                            style={{
                              'font-size': 'var(--fs-xs)',
                              color: guardResult().startsWith('✓')
                                ? 'var(--ok)'
                                : guardResult().startsWith('✗')
                                  ? 'var(--danger)'
                                  : 'var(--warn)',
                              'font-family': 'var(--font-mono)',
                              'word-break': 'break-word',
                            }}
                          >
                            {guardResult()}
                          </span>
                        </Show>
                        <span class="settings-hint">
                          Dry-run GuardrailsManager.check — respects enforce +
                          allowedRoots/blockedPaths. Like Test in Providers/MCP.
                        </span>
                      </div>

                      <div
                        style={{
                          'font-size': 'var(--fs-xs)',
                          'font-weight': '700',
                          color: 'var(--fg-muted)',
                          'letter-spacing': '0.04em',
                          'text-transform': 'uppercase',
                          'margin-top': '4px',
                        }}
                      >
                        Features
                      </div>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                        <label
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            'font-size': 'var(--fs-sm)',
                            color: 'var(--fg)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={featInject()}
                            onChange={(e) => setFeatInject(e.currentTarget.checked)}
                            aria-label="Inject todos into loadContext"
                          />
                          Inject todos into loadContext
                        </label>
                        <label
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            'font-size': 'var(--fs-sm)',
                            color: 'var(--fg)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={featLane()}
                            onChange={(e) => setFeatLane(e.currentTarget.checked)}
                            aria-label="Enforce lane contracts"
                          />
                          Enforce lane contracts (tool allowlist)
                        </label>
                        <label
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            'font-size': 'var(--fs-sm)',
                            color: 'var(--fg)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={featPerAgent()}
                            onChange={(e) => setFeatPerAgent(e.currentTarget.checked)}
                            aria-label="Per-agent permission profiles"
                          />
                          Per-agent permission profiles
                        </label>
                        <span class="settings-hint">
                          Saved to mira.json → features. Controls context injection and agent tool
                          filtering.
                        </span>
                      </div>

                      <div class="settings-field">
                        <span id="settings-theme-label" class="settings-label">
                          Theme
                        </span>
                        <div
                          role="radiogroup"
                          aria-labelledby="settings-theme-label"
                          style={{ display: 'flex', gap: '6px' }}
                          onKeyDown={(e) => {
                            const order: ThemeChoice[] = ['light', 'dark', 'system']
                            const idx = order.indexOf(theme())
                            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                              e.preventDefault()
                              const next = order[(idx + 1) % order.length]!
                              setThemeLocal(next)
                              props.store.setTheme(next)
                            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                              e.preventDefault()
                              const prev = order[(idx - 1 + order.length) % order.length]!
                              setThemeLocal(prev)
                              props.store.setTheme(prev)
                            }
                          }}
                        >
                          <For each={['light', 'dark', 'system'] as ThemeChoice[]}>
                            {(choice) => (
                              <button
                                type="button"
                                role="radio"
                                aria-checked={theme() === choice ? 'true' : 'false'}
                                tabindex={theme() === choice ? 0 : -1}
                                onClick={() => {
                                  setThemeLocal(choice)
                                  props.store.setTheme(choice)
                                }}
                                style={{
                                  flex: '1',
                                  padding: '8px 10px',
                                  'border-radius': 'var(--r-md)',
                                  border:
                                    theme() === choice
                                      ? '1px solid var(--accent-border)'
                                      : '1px solid var(--border)',
                                  background:
                                    theme() === choice ? 'var(--accent-soft)' : 'var(--bg-app)',
                                  color: theme() === choice ? 'var(--fg)' : 'var(--fg-muted)',
                                  'font-size': 'var(--fs-sm)',
                                  'font-weight': theme() === choice ? '600' : '500',
                                  cursor: 'pointer',
                                }}
                              >
                                {choice === 'light'
                                  ? '☀ Light'
                                  : choice === 'dark'
                                    ? '☾ Dark'
                                    : '◐ System'}
                              </button>
                            )}
                          </For>
                        </div>
                        <span class="settings-hint">
                          System follows your OS preference via{' '}
                          <code style={{ 'font-family': 'var(--font-mono)' }}>
                            prefers-color-scheme
                          </code>
                          . Stored in localStorage.
                        </span>
                      </div>
                      <div class="settings-field" style={{ 'margin-top': '10px' }}>
                        <span id="settings-send-key-label" class="settings-label">
                          Chat composer send key
                        </span>
                        <div
                          role="radiogroup"
                          aria-labelledby="settings-send-key-label"
                          data-slot="settings-send-key"
                          style={{ display: 'flex', gap: '6px' }}
                        >
                          <For
                            each={[
                              {
                                id: 'newline' as SendKeyMode,
                                label: '↵ Enter = newline (⌘↵ sends)',
                              },
                              { id: 'send' as SendKeyMode, label: '↵ Enter = send (⇧↵ newline)' },
                            ]}
                          >
                            {(choice) => (
                              <button
                                type="button"
                                role="radio"
                                aria-checked={sendKeyMode() === choice.id ? 'true' : 'false'}
                                onClick={() => setSendKeyMode(choice.id)}
                                style={{
                                  flex: '1',
                                  padding: '8px 10px',
                                  'border-radius': 'var(--r-md)',
                                  border:
                                    sendKeyMode() === choice.id
                                      ? '1px solid var(--accent-border)'
                                      : '1px solid var(--border)',
                                  background:
                                    sendKeyMode() === choice.id
                                      ? 'var(--accent-soft)'
                                      : 'var(--bg-app)',
                                  color:
                                    sendKeyMode() === choice.id ? 'var(--fg)' : 'var(--fg-muted)',
                                  'font-size': 'var(--fs-sm)',
                                  'font-weight': sendKeyMode() === choice.id ? '600' : '500',
                                  cursor: 'pointer',
                                }}
                              >
                                {choice.label}
                              </button>
                            )}
                          </For>
                        </div>
                        <span class="settings-hint">
                          Applies immediately across all chats and is stored in localStorage.
                        </span>
                      </div>
                    </div>

                    <Show when={saveError()}>
                      <div class="alert" role="alert" style={{ 'margin-top': '8px' }}>
                        ⚠ {saveError()}
                      </div>
                    </Show>
                    <Show when={s().error}>
                      <div class="alert" role="alert" style={{ 'margin-top': '8px' }}>
                        ⚠ {s().error}
                      </div>
                    </Show>
                    <div style={{ display: 'flex', gap: '8px', 'justify-content': 'flex-end' }}>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={props.onClose}
                        style={{ padding: '7px 14px', 'font-size': 'var(--fs-sm)' }}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        class="btn btn-solid"
                        disabled={generalSaving() || props.store.saving()}
                        aria-busy={generalSaving() || props.store.saving() ? 'true' : 'false'}
                        style={{ padding: '7px 14px', 'font-size': 'var(--fs-sm)', gap: '6px' }}
                      >
                        <Show when={generalSaving() || props.store.saving()} fallback={null}>
                          <span class="spinner" aria-hidden="true" />
                        </Show>
                        {generalSaving() || props.store.saving() ? 'Saving…' : 'Save'}
                      </button>
                    </div>

                    <Show when={!s().config && !s().loading}>
                      <div
                        style={{
                          padding: '10px 12px',
                          'border-radius': 'var(--r-md)',
                          border: '1px dashed var(--border-strong)',
                          color: 'var(--fg-faint)',
                          'font-size': 'var(--fs-xs)',
                          'text-align': 'center',
                        }}
                      >
                        No config endpoint — server may be older. Settings still apply to theme
                        locally.
                      </div>
                    </Show>
                  </form>
                </div>
              </Show>

              {/* ── Providers ───────────────────────────────────────── */}
              <Show when={tab() === 'providers'}>
                <ProvidersTab
                  providersSettings={providersSettings}
                  s={s}
                  store={props.store}
                  setTab={setTab}
                />
              </Show>

              {/* ── Benchmarks ──────────────────────────────────────── */}
              <Show when={tab() === 'benchmark'}>
                <ModelBenchmarkView
                  open={props.open}
                  active={tab() === 'benchmark'}
                  providers={s().providers}
                  defaultModel={s().config?.model ?? ''}
                  smallModel={s().config?.smallModel ?? ''}
                  saving={props.store.saving()}
                  onSetDefaultModel={async (modelId) => {
                    const ok = await props.store.saveConfig({ model: modelId })
                    if (ok) {
                      setModel(modelId)
                      toast.success(`Default model set to ${modelId}`)
                    } else {
                      toast.error(s().error ?? 'Failed to update default model')
                    }
                  }}
                  onSetSmallModel={async (modelId) => {
                    const ok = await props.store.saveConfig({ smallModel: modelId })
                    if (ok) {
                      setSmallModel(modelId)
                      toast.success(`Small model set to ${modelId}`)
                    } else {
                      toast.error(s().error ?? 'Failed to update small model')
                    }
                  }}
                />
              </Show>

              {/* ── Permissions ─────────────────────────────────────── */}
              <Show when={tab() === 'permissions'}>
                <PermissionsTab
                  permissionsSettings={permissionsSettings}
                  s={s}
                  store={props.store}
                />
              </Show>

              {/* ── Connectors (MCP) ────────────────────────────────── */}
              <Show when={tab() === 'connectors'}>
                <ConnectorsTab mcpSettings={mcpSettings} s={s} store={props.store} />
              </Show>

              {/* ── Agents ──────────────────────────────────────────── */}
              <Show when={tab() === 'agents'}>
                <AgentsTab
                  s={s}
                  agentPreview={agentPreview}
                  agentPreviewResult={agentPreviewResult}
                  handlePreviewAgent={handlePreviewAgent}
                />
              </Show>

              {/* ── Commands ────────────────────────────────────────── */}
              <Show when={tab() === 'commands'}>
                <CommandsTab s={s} />
              </Show>

              {/* ── Community (P3.4) ───────────────────────────────── */}
              <Show when={tab() === 'community'}>
                <div
                  id="settings-panel-community"
                  role="tabpanel"
                  aria-labelledby="settings-tab-community"
                >
                  <div class="settings-section-title">Community</div>
                  <div class="settings-hint" style={{ 'margin-bottom': '12px' }}>
                    Install shareable artifacts from the curated registry — skill packs, custom
                    agents and knowledge modules. Installs take effect without a restart.
                  </div>
                  <CommunityPanel onInstalled={() => void props.store.loadSkills()} />
                </div>
              </Show>

              {/* ── Terminal ────────────────────────────────────────── */}
              <Show when={tab() === 'terminal'}>
                <TerminalTab
                  store={props.store}
                  termEnabled={termEnabled}
                  setTermEnabled={setTermEnabled}
                  termSandbox={termSandbox}
                  setTermSandbox={setTermSandbox}
                  termAllowed={termAllowed}
                  setTermAllowed={setTermAllowed}
                  termTimeout={termTimeout}
                  setTermTimeout={setTermTimeout}
                  termTesting={termTesting}
                  termResult={termResult}
                  terminalSaving={terminalSaving}
                  handleSaveTerminal={handleSaveTerminal}
                  handleTestTerminal={handleTestTerminal}
                />
              </Show>
              <Show when={tab() === 'autopilot'}>
                <div
                  id="settings-panel-autopilot"
                  role="tabpanel"
                  aria-labelledby="settings-tab-autopilot"
                >
                  <AutopilotPanel />
                </div>
              </Show>
            </div>
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={() => confirmRemoveProvider() !== null}
        title="Remove provider?"
        message={
          confirmRemoveProvider()
            ? `This will permanently remove the provider "${confirmRemoveProvider()!}" and its API key from mira.json. This cannot be undone.`
            : ''
        }
        confirmLabel="Remove"
        danger
        onConfirm={async () => {
          const id = confirmRemoveProvider()
          setConfirmRemoveProvider(null)
          if (id) {
            const ok = await props.store.removeProvider(id)
            if (ok) {
              await props.store.loadProviders()
              toast.success(`Provider "${id}" removed`)
            }
          }
        }}
        onCancel={() => setConfirmRemoveProvider(null)}
      />
      <ConfirmDialog
        open={() => confirmRemovePermission() !== null}
        title="Remove permission?"
        message={
          confirmRemovePermission()
            ? `Remove permission "${confirmRemovePermission()!.tool}${confirmRemovePermission()!.pattern ? ':' + confirmRemovePermission()!.pattern : ''}"? This will revert to default policy.`
            : ''
        }
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          const p = confirmRemovePermission()
          if (p) void performRemovePermission(p.tool, p.pattern)
        }}
        onCancel={() => setConfirmRemovePermission(null)}
      />
      <ConfirmDialog
        open={() => confirmRemoveMcp() !== null}
        title="Remove MCP server?"
        message={
          confirmRemoveMcp()
            ? `This will permanently remove the MCP server "${confirmRemoveMcp()!}" from mira.json. This cannot be undone.`
            : ''
        }
        confirmLabel="Remove"
        danger
        onConfirm={async () => {
          const name = confirmRemoveMcp()
          setConfirmRemoveMcp(null)
          if (name) {
            const ok = await props.store.removeMcp(name)
            if (ok) toast.success(`MCP server "${name}" removed`)
            else toast.error(props.store.state.error ?? 'Failed to remove MCP server')
          }
        }}
        onCancel={() => setConfirmRemoveMcp(null)}
      />
    </Show>
  )
}
