import { createSignal } from 'solid-js'
import { MiraConfig, api } from '../../api/client'
import { toast } from '../Toast'
import type { SettingsStore } from '../../stores/settings'

/** State and handlers for the permissions settings tab. */
export function usePermissionsSettings(store: SettingsStore) {
  const s = () => store.state
  // Permission add form
  const [permTool, setPermTool] = createSignal('')

  const [permPattern, setPermPattern] = createSignal('')

  const [permAction, setPermAction] = createSignal<'allow' | 'deny' | 'ask'>('allow')

  // Permission dry-run (5-layer preview like providers/mcp Test)
  const [permTestTool, setPermTestTool] = createSignal('bash')

  const [permTestArgs, setPermTestArgs] = createSignal('{"command":"ls -la"}')

  const [permTestAgent, setPermTestAgent] = createSignal('')

  const [permTesting, setPermTesting] = createSignal(false)

  const [permTestResult, setPermTestResult] = createSignal('')

  const [confirmRemovePermission, setConfirmRemovePermission] = createSignal<{
    tool: string
    pattern?: string
  } | null>(null)

  const handleAddPermission = async (e: Event) => {
    e.preventDefault()
    const tool = permTool().trim()
    const pattern = permPattern().trim()
    const action = permAction()
    if (!tool) {
      toast.error('Tool name is required')
      return
    }
    if (!/^[a-z0-9_-]+$/i.test(tool) && tool !== '*') {
      toast.error('Tool must be alphanumeric or *')
      return
    }
    const current = { ...(s().config?.permission ?? {}) } as Record<
      string,
      string | Record<string, string>
    >
    let next: Record<string, string | Record<string, string>>
    if (pattern) {
      const existing = current[tool]
      const rec =
        typeof existing === 'object' && existing !== null
          ? { ...(existing as Record<string, string>), [pattern]: action }
          : { [pattern]: action }
      next = { ...current, [tool]: rec }
    } else {
      next = { ...current, [tool]: action }
    }
    const res = await store.saveConfig({ permission: next } as Partial<MiraConfig>)
    if (res) {
      setPermTool('')
      setPermPattern('')
      toast.success(`Permission ${tool}${pattern ? `:${pattern}` : ''} → ${action}`)
    } else {
      toast.error(store.state.error ?? 'Failed to save permission')
    }
  }

  const handleRemovePermission = async (tool: string, pattern?: string) => {
    setConfirmRemovePermission({ tool, pattern })
  }

  const performRemovePermission = async (tool: string, pattern?: string) => {
    setConfirmRemovePermission(null)
    const current = { ...(s().config?.permission ?? {}) } as Record<
      string,
      string | Record<string, string>
    >
    if (pattern) {
      const rec = current[tool]
      if (typeof rec === 'object' && rec !== null) {
        const copy = { ...(rec as Record<string, string>) }
        delete copy[pattern]
        if (Object.keys(copy).length === 0) delete current[tool]
        else current[tool] = copy
      }
    } else {
      delete current[tool]
    }
    const res = await store.saveConfig({ permission: current } as Partial<MiraConfig>)
    if (res) toast.success('Permission removed')
  }

  const handleTestPermission = async () => {
    setPermTesting(true)
    setPermTestResult('')
    try {
      const tool = permTestTool().trim() || 'bash'
      let args: Record<string, unknown> = {}
      const raw = permTestArgs().trim()
      if (raw) {
        try {
          args = JSON.parse(raw) as Record<string, unknown>
        } catch {
          args = { command: raw }
        }
      }
      const agent = permTestAgent().trim() || undefined
      const body: Record<string, unknown> = { tool, args, sessionID: 'preview' }
      if (agent) body.agent = agent
      const res = await api.checkPermission(
        body as Record<string, import('../../api/client').JsonValue>,
      )
      const lane = (res as { lane?: { agent: string; permissions: string } }).lane
        ? ` · lane:${(res as { lane: { agent: string; permissions: string } }).lane.agent}/${(res as { lane: { agent: string; permissions: string } }).lane.permissions}`
        : ''
      const pat = (res as { matchedPattern?: string }).matchedPattern
        ? ` · pattern:${(res as { matchedPattern: string }).matchedPattern}`
        : ''
      const arity =
        (res as { arity?: number }).arity != null
          ? ` · arity:${(res as { arity: number }).arity}`
          : ''
      const act =
        ((res as { action?: string }).action ?? (res as { allowed?: boolean }).allowed)
          ? 'allow'
          : 'deny'
      const icon = act === 'allow' ? '✓' : act === 'deny' ? '✗' : '?'
      setPermTestResult(`${icon} ${act}${lane}${pat}${arity} — ${res.reason ?? ''}`)
    } catch (err) {
      setPermTestResult(`✗ ${(err as Error).message}`)
    } finally {
      setPermTesting(false)
    }
  }

  return {
    permTool,
    permPattern,
    permAction,
    permTestTool,
    permTestArgs,
    permTestAgent,
    permTesting,
    permTestResult,
    confirmRemovePermission,
    setPermTool,
    setPermPattern,
    setPermAction,
    setPermTestTool,
    setPermTestArgs,
    setPermTestAgent,
    setPermTesting,
    setPermTestResult,
    setConfirmRemovePermission,
    handleAddPermission,
    handleRemovePermission,
    performRemovePermission,
    handleTestPermission,
  }
}

export type PermissionsSettings = ReturnType<typeof usePermissionsSettings>
