/**
 * Mira Settings Store — SolidJS reactive state for the Settings system.
 *
 * Wires to backend:
 *   GET /config, PATCH /config, GET /config/schema,
 *   GET /providers, GET /mcp, GET /commands, GET /skills,
 *   GET /agents, GET /permission
 *
 * Gracefully handles missing endpoints (404) — every fetch is try/catch
 * with empty fallbacks so the UI never dead-ends when the server is older.
 *
 * Theme: persists `mira_theme` (light/dark/system) in localStorage,
 * applies `data-theme` on <html>, respects prefers-color-scheme for "system".
 */

import { createStore } from 'solid-js/store'
import { createSignal, onCleanup } from 'solid-js'
import {
  api,
  ApiError,
  type MiraConfig,
  type ConfigSchema,
  type ProviderEntry,
  type ProviderConfig,
  type MCPServerConfig,
  type MCPServerEntry,
  type AgentEntry,
  type CommandEntry,
  type SkillEntry,
  type SkillsDiagnosticsResponse,
  type PermissionMatrix,
  type ThemeChoice,
} from '../api/client'

// ── Theme ──────────────────────────────────────────────────────────

const THEME_KEY = 'mira_theme'

function getInitialTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY)
    if (v === 'light' || v === 'dark' || v === 'system') return v
  } catch {}
  return 'system'
}

function resolveTheme(choice: ThemeChoice): 'light' | 'dark' {
  if (choice !== 'system') return choice
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: light)').matches)
    return 'light'
  return 'dark'
}

function applyTheme(choice: ThemeChoice): void {
  if (typeof document === 'undefined') return
  const resolved = resolveTheme(choice)
  document.documentElement.setAttribute('data-theme', resolved)
  try {
    localStorage.setItem(THEME_KEY, choice)
  } catch {}
}

// ── Helpers ────────────────────────────────────────────────────────

function maskKey(key: string): string {
  if (!key) return '— not set —'
  if (key.length <= 8) return '••••' + key.slice(-2)
  return key.slice(0, 3) + '••••' + key.slice(-4)
}

/** Raw server entry — every field optional so all-absent payloads can't crash us. */
type RawProviderEntry = {
  id?: unknown
  name?: unknown
  hasKey?: unknown
  isLocal?: unknown
  masked?: unknown
  maskedKey?: unknown
  status?: unknown
  baseURL?: unknown
  models?: Array<string | { id?: unknown; name?: unknown } | null | undefined> | null | undefined
}

function normalizeModel(
  m: string | { id?: unknown; name?: unknown } | null | undefined,
): { id: string; name: string } | null {
  if (typeof m === 'string') {
    const t = m.trim()
    return t ? { id: t, name: t } : null
  }
  if (m && typeof m === 'object' && typeof m.id === 'string' && m.id) {
    return { id: m.id, name: typeof m.name === 'string' && m.name ? m.name : m.id }
  }
  return null
}

function normalizeProviderEntry(p: RawProviderEntry | null | undefined): ProviderEntry {
  const r = (p && typeof p === 'object' ? p : {}) as RawProviderEntry
  const id = typeof r.id === 'string' ? r.id : ''
  const isLocal = r.isLocal === true || r.status === 'local'
  const hasKey = r.hasKey === true || isLocal
  const rawStatus = typeof r.status === 'string' ? r.status : ''
  const status: ProviderEntry['status'] =
    rawStatus === 'error'
      ? 'error'
      : rawStatus === 'local'
        ? 'local'
        : rawStatus === 'ok' || rawStatus === 'configured' || hasKey
          ? 'ok'
          : 'unknown'
  const maskedKey =
    typeof r.maskedKey === 'string' && r.maskedKey
      ? r.maskedKey
      : typeof r.masked === 'string' && r.masked
        ? r.masked
        : undefined
  const models = Array.isArray(r.models)
    ? (r.models.map(normalizeModel).filter(Boolean) as Array<{ id: string; name: string }>)
    : []
  return {
    id,
    name: typeof r.name === 'string' && r.name ? r.name : id,
    hasKey,
    ...(isLocal ? { isLocal: true } : {}),
    ...(maskedKey !== undefined ? { maskedKey } : {}),
    ...(typeof r.baseURL === 'string' ? { baseURL: r.baseURL } : {}),
    status,
    models,
  }
}

function normalizeProviders(
  raw: ProviderEntry[] | Record<string, ProviderConfig> | null,
): ProviderEntry[] {
  if (!raw) return []
  // Server array entries carry {id,name} model objects + hasKey/masked/status
  // strings ('configured'/'missing-key') — map them onto the client shape.
  if (Array.isArray(raw)) return raw.map((p) => normalizeProviderEntry(p as RawProviderEntry))
  // Record<string, ProviderConfig> → ProviderEntry[]
  return Object.entries(raw).map(([id, cfg]) => ({
    id,
    name: cfg.name || id,
    maskedKey: cfg.options?.apiKey ? maskKey(cfg.options.apiKey) : '— not set —',
    baseURL: cfg.options?.baseURL,
    status: cfg.options?.apiKey ? 'ok' : 'unknown',
    models: Object.keys(cfg.models ?? {}),
  }))
}

function normalizeCommands(raw: CommandEntry[] | string[] | null): CommandEntry[] {
  if (!raw || !Array.isArray(raw)) return []
  if (raw.length === 0) return []
  // string[] → CommandEntry[]
  if (typeof raw[0] === 'string') {
    return (raw as string[]).map((name) => ({
      name: name.startsWith('/') ? name : `/${name}`,
      description: '',
      source: 'command' as const,
    }))
  }
  return raw as CommandEntry[]
}

function normalizeSkills(raw: SkillEntry[] | string[] | null): SkillEntry[] {
  if (!raw || !Array.isArray(raw)) return []
  if (raw.length === 0) return []
  if (typeof raw[0] === 'string') {
    return (raw as string[]).map((name) => ({ name, description: '' }))
  }
  return raw as SkillEntry[]
}

// ── State ──────────────────────────────────────────────────────────

export type SettingsState = {
  config: MiraConfig | null
  schema: ConfigSchema | null
  providers: ProviderEntry[]
  mcp: MCPServerEntry[]
  agents: AgentEntry[]
  commands: CommandEntry[]
  skills: SkillEntry[]
  skillsDiagnostics: SkillsDiagnosticsResponse | null
  permission: PermissionMatrix | null
  loading: boolean
  error: string | null
  theme: ThemeChoice
  resolvedTheme: 'light' | 'dark'
}

export function createSettingsStore() {
  const [state, setState] = createStore<SettingsState>({
    config: null,
    schema: null,
    providers: [],
    mcp: [],
    agents: [],
    commands: [],
    skills: [],
    skillsDiagnostics: null,
    permission: null,
    loading: false,
    error: null,
    theme: getInitialTheme(),
    resolvedTheme: resolveTheme(getInitialTheme()),
  })

  const [saving, setSaving] = createSignal(false)

  // Apply initial theme + listen for system changes when choice is "system"
  if (typeof window !== 'undefined') {
    applyTheme(state.theme)
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = () => {
      if (state.theme === 'system') {
        const r = resolveTheme('system')
        document.documentElement.setAttribute('data-theme', r)
        setState('resolvedTheme', r)
      }
    }
    // Modern browsers: addEventListener, fallback to addListener
    try {
      mq.addEventListener('change', onChange)
      onCleanup(() => mq.removeEventListener('change', onChange))
    } catch {
      // Safari <14 fallback
      const legacy = mq as MediaQueryList & {
        addListener: (cb: () => void) => void
        removeListener: (cb: () => void) => void
      }
      legacy.addListener(onChange)
      onCleanup(() => legacy.removeListener(onChange))
    }
  }

  function setTheme(choice: ThemeChoice): void {
    setState({ theme: choice, resolvedTheme: resolveTheme(choice) })
    applyTheme(choice)
  }

  async function loadConfig(cwd?: string): Promise<void> {
    try {
      const cfg = await api.getConfig(cwd)
      setState('config', cfg)
    } catch (e) {
      // 404 = no config endpoint on older server — keep null, UI shows fallback
      // 401 = token invalid — don't surface as error, auth gate handles it
      const msg = String((e as Error).message)
      if (e instanceof ApiError && e.status === 401) return
      if (msg.includes('401') || msg.includes('unauthorized')) return
      if (!msg.includes('404')) {
        console.warn('[mira] loadConfig failed:', msg)
        setState('error', (e as Error).message)
      }
    }
  }

  async function loadWorkspaceTree(cwd?: string): Promise<string[]> {
    try {
      return await api.getWorkspaceTree(cwd)
    } catch (e) {
      console.warn('[mira] loadWorkspaceTree failed:', (e as Error).message)
      return []
    }
  }

  async function loadSchema(): Promise<void> {
    try {
      const s = await api.getConfigSchema()
      setState('schema', s)
    } catch (e) {
      console.warn('[mira] loadSchema failed:', (e as Error).message)
    }
  }

  async function loadProviders(): Promise<void> {
    try {
      const raw = await api.listProviders()
      setState(
        'providers',
        normalizeProviders(raw as ProviderEntry[] | Record<string, ProviderConfig>),
      )
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return
      if (String((e as Error).message).includes('401')) return
      console.warn('[mira] loadProviders failed:', (e as Error).message)
      // fallback: derive from config.provider if /providers missing
      if (state.config?.provider) {
        setState(
          'providers',
          normalizeProviders(state.config.provider as Record<string, ProviderConfig>),
        )
      }
    }
  }

  async function loadMcp(): Promise<void> {
    try {
      const list = await api.listMcp()
      setState('mcp', list)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setState('mcp', [])
        return
      }
      if (String((e as Error).message).includes('401')) {
        setState('mcp', [])
        return
      }
      console.warn('[mira] loadMcp failed:', (e as Error).message)
      if (!String((e as Error).message).includes('404')) setState('error', (e as Error).message)
      setState('mcp', [])
    }
  }

  async function loadAgents(): Promise<void> {
    try {
      const list = await api.listAgents()
      setState('agents', list)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setState('agents', [])
        return
      }
      console.warn('[mira] loadAgents failed:', (e as Error).message)
      setState('agents', [])
    }
  }

  async function loadCommands(): Promise<void> {
    try {
      const raw = await api.listCommands()
      setState('commands', normalizeCommands(raw as CommandEntry[] | string[]))
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setState('commands', [])
        return
      }
      console.warn('[mira] loadCommands failed:', (e as Error).message)
      setState('commands', [])
    }
  }

  async function loadSkills(cwd?: string): Promise<void> {
    try {
      const [raw, diag] = await Promise.all([
        api.listSkills(),
        api.getSkillsDiagnostics(cwd).catch(() => null),
      ])
      setState('skills', normalizeSkills(raw as SkillEntry[] | string[]))
      setState(
        'skillsDiagnostics',
        diag && Array.isArray(diag.skills) ? diag : null,
      )
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setState({ skills: [], skillsDiagnostics: null })
        return
      }
      console.warn('[mira] loadSkills failed:', (e as Error).message)
      setState({ skills: [], skillsDiagnostics: null })
    }
  }

  async function loadPermission(cwd?: string): Promise<void> {
    try {
      const perm = await api.getPermission(cwd)
      setState('permission', perm)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return
      if (String((e as Error).message).includes('401')) return
      console.warn('[mira] loadPermission failed:', (e as Error).message)
      // fallback to config.permission if endpoint missing
      if (state.config?.permission)
        setState('permission', state.config.permission as PermissionMatrix)
      else setState('permission', null)
    }
  }

  const inFlightLoadAll = new Map<string, Promise<void>>()

  async function loadAll(cwd?: string): Promise<void> {
    const key = cwd ?? ''
    const existing = inFlightLoadAll.get(key)
    if (existing) return existing
    const p = (async () => {
      setState({ loading: true, error: null })
      try {
        await Promise.all([
          loadConfig(cwd),
          loadSchema(),
          loadMcp(),
          loadAgents(),
          loadCommands(),
          loadSkills(cwd),
        ])
        // providers & permission may depend on config, load after
        await Promise.all([loadProviders(), loadPermission(cwd)])
        // also warm workspace tree for cwd if provided
        if (cwd) await loadWorkspaceTree(cwd)
      } finally {
        setState('loading', false)
        inFlightLoadAll.delete(key)
      }
    })()
    inFlightLoadAll.set(key, p)
    return p
  }

  async function saveConfig(
    patch: Partial<MiraConfig>,
    cwd?: string,
  ): Promise<MiraConfig | null> {
    setSaving(true)
    setState('error', null)
    try {
      const updated = await api.patchConfig(patch, cwd)
      setState('config', updated)
      return updated
    } catch (e) {
      setState('error', (e as Error).message)
      return null
    } finally {
      setSaving(false)
    }
  }

  async function patchConfigField(
    key: string,
    value: string | number | boolean | null,
  ): Promise<MiraConfig | null> {
    // Support dot notation: "model", "smallModel", "permission.bash", "mcp.myserver.enabled"
    if (!key.includes('.')) return saveConfig({ [key]: value } as Partial<MiraConfig>)
    const parts = key.split('.')
    const top = parts[0]
    // Build nested patch for mcp / permission subkeys
    if (parts.length === 2) {
      const sub = parts[1]
      const current =
        (state.config?.[top as keyof MiraConfig] as Record<string, string | number | boolean>) ?? {}
      return saveConfig({ [top]: { ...current, [sub]: value } } as Partial<MiraConfig>)
    }
    if (parts.length === 3 && top === 'mcp') {
      const server = parts[1]
      const field = parts[2]
      const mcp: Record<string, MCPServerConfig> = { ...(state.config?.mcp ?? {}) }
      const srv: Record<
        string,
        string | number | boolean | string[] | Record<string, string> | undefined
      > = { ...(mcp[server] ?? { type: 'local' as const, enabled: true }) }
      srv[field] = value as string | number | boolean
      mcp[server] = srv as MCPServerConfig
      return saveConfig({ mcp } as Partial<MiraConfig>)
    }
    return saveConfig({ [key]: value } as Partial<MiraConfig>)
  }

  async function testProvider(
    id: string,
  ): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
    try {
      return await api.testProvider(id)
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }

  async function removeProvider(id: string): Promise<boolean> {
    try {
      await api.removeProvider(id)
      setState('providers', (prev) => prev.filter((p) => p.id !== id))
      // also drop from config if present
      if (state.config?.provider?.[id]) {
        const next = { ...state.config.provider }
        delete next[id]
        setState('config', (prev) => (prev ? { ...prev, provider: next } : prev))
      }
      return true
    } catch (e) {
      setState('error', (e as Error).message)
      return false
    }
  }

  async function addMcp(body: {
    name: string
    type: 'local' | 'remote'
    command?: string[]
    url?: string
    enabled?: boolean
    env?: Record<string, string>
    headers?: Record<string, string>
  }): Promise<MCPServerEntry | null> {
    try {
      const created = await api.addMcp(body)
      await loadMcp()
      return created
    } catch (e) {
      setState('error', (e as Error).message)
      return null
    }
  }

  async function toggleMcp(name: string, enabled: boolean): Promise<MCPServerEntry | null> {
    try {
      const updated = await api.toggleMcp(name, enabled)
      // Optimistic update
      setState('mcp', (prev) =>
        prev.map((s) =>
          s.name === name
            ? {
                ...s,
                status: enabled ? 'connected' : 'disabled',
                config: { ...(s.config ?? { type: 'local' as const, enabled }), enabled },
              }
            : s,
        ),
      )
      return updated
    } catch (e) {
      setState('error', (e as Error).message)
      return null
    }
  }

  async function testMcp(
    name: string,
  ): Promise<{ ok: boolean; toolCount?: number; error?: string }> {
    try {
      return await api.testMcp(name)
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }

  async function removeMcp(name: string): Promise<boolean> {
    try {
      await api.removeMcp(name)
      setState('mcp', (prev) => prev.filter((s) => s.name !== name))
      return true
    } catch (e) {
      setState('error', (e as Error).message)
      return false
    }
  }

  // Combined command+skill list for palette (slash commands + skills)
  const allCommands = (): CommandEntry[] => {
    const cmds = state.commands
    const skillCmds: CommandEntry[] = state.skills.map((s) => ({
      name: s.name.startsWith('/') ? s.name : `/${s.name}`,
      description: s.description || `Skill: ${s.name}`,
      source: 'skill' as const,
    }))
    // Synthetic /connect, /me, & chat workflow commands (always available, even if server doesn't list them)
    const synthetic: CommandEntry[] = [
      {
        name: '/me',
        description: 'View or update your name & profile so Mira remembers you',
        source: 'command' as const,
      },
      {
        name: '/connect',
        description: 'Connect a provider — add API key (e.g. /connect openai)',
        source: 'command' as const,
      },
      {
        name: '/research',
        description: 'Run live online deep research with citations & editable plan',
        source: 'built-in' as const,
      },
      {
        name: '/fanout',
        description: 'Fan out competing hypotheses: /fanout Option A | Option B',
        source: 'built-in' as const,
      },
      {
        name: '/checkpoint',
        description: 'Save a named session checkpoint (files, chat & todos): /checkpoint [label]',
        source: 'built-in' as const,
      },
      {
        name: '/playbook',
        description: 'Bind an approved operational playbook: /playbook <id> <prompt>',
        source: 'built-in' as const,
      },
    ]
    // Deduplicate by name
    const seen = new Set<string>()
    const merged: CommandEntry[] = []
    for (const c of [...synthetic, ...cmds, ...skillCmds]) {
      if (!seen.has(c.name)) {
        seen.add(c.name)
        merged.push(c)
      }
    }
    return merged
  }

  const PROVIDER_DEFAULTS: Record<string, { npm: string; kind: string; baseURL: string }> = {
    anthropic: { npm: '@ai-sdk/anthropic', kind: 'anthropic', baseURL: 'https://api.anthropic.com' },
    openai: { npm: '@ai-sdk/openai', kind: 'openai', baseURL: 'https://api.openai.com/v1' },
    google: {
      npm: '@ai-sdk/google',
      kind: 'google',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    },
    openrouter: {
      npm: '@ai-sdk/openai-compatible',
      kind: 'openrouter',
      baseURL: 'https://openrouter.ai/api/v1',
    },
    deepseek: {
      npm: '@ai-sdk/openai-compatible',
      kind: 'deepseek',
      baseURL: 'https://api.deepseek.com',
    },
    nvidia: {
      npm: '@ai-sdk/openai-compatible',
      kind: 'nvidia',
      baseURL: 'https://integrate.api.nvidia.com/v1',
    },
  }

  function resolveProviderDefaults(id: string) {
    const low = id.toLowerCase().trim()
    return (
      PROVIDER_DEFAULTS[low] ?? {
        npm: '@ai-sdk/openai-compatible',
        kind: undefined,
        baseURL: 'https://api.openai.com/v1',
      }
    )
  }

  function formatFullModelId(providerId: string, rawModelId: string): string {
    const trimmed = rawModelId.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith(`${providerId}/`)) return trimmed
    return `${providerId}/${trimmed}`
  }

  async function refreshProviderModels(
    id: string,
    opts: { refresh?: boolean; selectDefaultIfUnset?: boolean } = {},
  ): Promise<{ ok: boolean; models: Array<{ id: string; name?: string }>; warning?: string; error?: string }> {
    const r = await api.listProviderModels(id, opts.refresh ?? true)
    if (!r.ok || !r.models) {
      return { ok: false, models: [], error: r.error ?? 'Failed to fetch models' }
    }
    const existing = state.config?.provider?.[id]
    const NON_CHAT_MODEL_RE =
      /starcoder|embed|retriever|rerank|nvclip|nemoguard|safety[-_]?guard|content[-_]?safety|video[-_]?detector|ising-calibration|cosmos-reason2|whisper|\btts\b|-tts$|transcribe|robotics|computer-use|-image$|nano-banana|lyria|antigravity|deep-research|sdxl|flux|bria|gemma-3-(?:4b|12b)-it/i
    const merged: Record<string, { name: string; limit: { context: number; output: number } }> = {}
    if (r.models.length === 0) {
      for (const [k, v] of Object.entries(existing?.models ?? {})) {
        if (!NON_CHAT_MODEL_RE.test(k)) merged[k] = v
      }
    } else {
      for (const m of r.models) {
        const mid = m?.id
        if (!mid || NON_CHAT_MODEL_RE.test(mid)) continue
        const fullId = formatFullModelId(id, mid)
        merged[fullId] = {
          name: m.name || mid,
          limit:
            existing?.models?.[fullId]?.limit ??
            existing?.models?.[mid]?.limit ??
            { context: 128000, output: 4096 },
        }
      }
    }
    const defaults = resolveProviderDefaults(id)
    const nextOptions: Record<string, unknown> = {
      ...(existing?.options ?? {}),
      baseURL: existing?.options?.baseURL || defaults.baseURL,
    }
    const curApiKey = nextOptions.apiKey
    const isRedactedOrEmptyKey =
      !curApiKey ||
      (typeof curApiKey === 'string' && (!curApiKey.trim() || /^\*+$/.test(curApiKey.trim()))) ||
      (Array.isArray(curApiKey) &&
        curApiKey.every((k) => typeof k !== 'string' || !k.trim() || /^\*+$/.test(k.trim())))
    if (isRedactedOrEmptyKey) {
      delete nextOptions.apiKey
    }
    if (nextOptions.headers && typeof nextOptions.headers === 'object') {
      const cleanHeaders: Record<string, string> = {}
      for (const [hk, hv] of Object.entries(nextOptions.headers as Record<string, unknown>)) {
        if (typeof hv === 'string' && !/^\*+$/.test(hv.trim())) {
          cleanHeaders[hk] = hv
        }
      }
      nextOptions.headers = cleanHeaders
    }
    const patch: Partial<MiraConfig> = {
      provider: {
        [id]: {
          npm: existing?.npm ?? defaults.npm,
          ...(existing?.kind ? { kind: existing.kind } : defaults.kind ? { kind: defaults.kind } : {}),
          name: existing?.name ?? id,
          options: nextOptions as ProviderConfig['options'],
          models: merged,
        },
      },
    }
    let selectedModelPatch: string | undefined
    if (opts.selectDefaultIfUnset && r.models.length > 0) {
      const curModel = (state.config?.model ?? '').trim()
      const curProvider = curModel.includes('/') ? curModel.split('/')[0]!.toLowerCase() : ''
      const hasConfiguredCurProvider = Boolean(
        curProvider &&
          curProvider !== 'offline' &&
          state.providers.some(
            (p) =>
              p.id.toLowerCase() === curProvider &&
              (p.hasKey || p.status === 'configured' || p.status === 'ok'),
          ),
      )
      if (
        !curModel ||
        curProvider === 'offline' ||
        NON_CHAT_MODEL_RE.test(curModel) ||
        !hasConfiguredCurProvider
      ) {
        selectedModelPatch = formatFullModelId(id, r.models[0].id)
        patch.model = selectedModelPatch
      }
    }
    const saved = await saveConfig(patch)
    if (!saved) {
      return { ok: false, models: r.models, error: state.error ?? 'Failed to save discovered models' }
    }
    if (selectedModelPatch && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('mira:model-selected', { detail: { model: selectedModelPatch } }),
      )
    }
    await Promise.all([loadConfig(), loadProviders()])
    return { ok: true, models: r.models, warning: r.warning }
  }

  async function connectProvider(input: {
    id: string
    apiKey: string
    baseURL?: string
    npm?: string
    name?: string
    setDefaultModel?: boolean
  }): Promise<{ ok: boolean; modelCount: number; warning?: string; error?: string }> {
    const id = input.id.trim().toLowerCase()
    const defaults = resolveProviderDefaults(id)
    const existing = state.config?.provider?.[id]
    const baseURL = (input.baseURL ?? '').trim() || existing?.options?.baseURL || defaults.baseURL
    const npm = input.npm || defaults.npm
    const kind = existing?.kind ?? defaults.kind

    const initialPatch: Partial<MiraConfig> = {
      provider: {
        [id]: {
          npm,
          ...(kind ? { kind } : {}),
          name: input.name || existing?.name || id,
          options: { baseURL, apiKey: input.apiKey.trim() },
          models: existing?.models ?? {},
        },
      },
    }
    const saved = await saveConfig(initialPatch)
    if (!saved) {
      return { ok: false, modelCount: 0, error: state.error ?? 'Failed to save provider config' }
    }
    const storedApiKey = saved.provider?.[id]?.options?.apiKey
    const wasKeyStored =
      typeof storedApiKey === 'string'
        ? Boolean(storedApiKey.trim())
        : Array.isArray(storedApiKey)
          ? storedApiKey.some((k) => typeof k === 'string' && Boolean(k.trim()))
          : false
    if (!wasKeyStored) {
      return {
        ok: false,
        modelCount: 0,
        error: `The server could not store the API key for "${id}". Make sure you pasted a valid, full API key.`,
      }
    }

    let discoveredCount = 0
    let warning: string | undefined
    const shouldSelectDefault = input.setDefaultModel ?? true
    try {
      const disc = await refreshProviderModels(id, {
        refresh: true,
        selectDefaultIfUnset: shouldSelectDefault,
      })
      if (disc.ok) {
        discoveredCount = disc.models.length
        warning = disc.warning
      } else {
        warning = disc.error
        await Promise.all([loadConfig(), loadProviders()])
      }
    } catch (e) {
      warning = (e as Error).message
      await Promise.all([loadConfig(), loadProviders()])
    }
    if (shouldSelectDefault && discoveredCount === 0) {
      const curModel = (state.config?.model ?? '').trim()
      const curProvider = curModel.includes('/') ? curModel.split('/')[0]!.toLowerCase() : ''
      const curProviderConfigured = Boolean(
        curProvider &&
          curProvider !== 'offline' &&
          state.providers.some(
            (p) =>
              p.id.toLowerCase() === curProvider &&
              (p.hasKey || p.status === 'configured' || p.status === 'ok'),
          ),
      )
      if (!curModel || curProvider === 'offline' || !curProviderConfigured) {
        const provEntry = state.providers.find((p) => p.id.toLowerCase() === id)
        const knownModels = provEntry?.models?.map((m) => (typeof m === 'string' ? m : m.id)) ?? []
        const configModels = Object.keys(state.config?.provider?.[id]?.models ?? {})
        const candidate = knownModels[0] ?? configModels[0]
        if (candidate) {
          const fullModel = formatFullModelId(id, candidate)
          const updated = await saveConfig({ model: fullModel })
          if (updated && typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('mira:model-selected', { detail: { model: fullModel } }),
            )
          }
        }
      }
    }
    return { ok: true, modelCount: discoveredCount, warning }
  }

  return {
    state,
    saving,
    // theme
    setTheme,
    // loaders
    loadAll,
    loadConfig,
    loadProviders,
    loadMcp,
    loadAgents,
    loadCommands,
    loadSkills,
    loadPermission,
    // mutations
    saveConfig,
    patchConfigField,
    connectProvider,
    refreshProviderModels,
    testProvider,
    removeProvider,
    addMcp,
    toggleMcp,
    testMcp,
    removeMcp,
    // derived
    allCommands,
  }
}

export type SettingsStore = ReturnType<typeof createSettingsStore>
