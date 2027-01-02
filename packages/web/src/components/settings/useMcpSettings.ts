import { createSignal } from 'solid-js'
import { toast } from '../Toast'
import type { SettingsStore } from '../../stores/settings'

/** State and handlers for the connectors settings tab. */
export function useMcpSettings(store: SettingsStore) {
  // MCP add form (mira parity: env + headers)
  const [mcpName, setMcpName] = createSignal('')

  const [mcpType, setMcpType] = createSignal<'local' | 'remote'>('local')

  const [mcpCommand, setMcpCommand] = createSignal('')

  const [mcpUrl, setMcpUrl] = createSignal('')

  const [mcpEnv, setMcpEnv] = createSignal('')

  const [mcpHeaders, setMcpHeaders] = createSignal('')

  const [mcpTesting, setMcpTesting] = createSignal<string | null>(null)

  const [mcpResult, setMcpResult] = createSignal<Record<string, string>>({})

  const [confirmRemoveMcp, setConfirmRemoveMcp] = createSignal<string | null>(null)

  const handleAddMcp = async (e: Event) => {
    e.preventDefault()
    const name = mcpName().trim()
    if (!name) {
      toast.error('MCP server name is required')
      return
    }
    if (!/^[a-z0-9_-]+$/i.test(name)) {
      toast.error('MCP name must be alphanumeric, dash or underscore')
      return
    }
    // Validate env/headers JSON if provided
    const validateJsonField = (raw: string, field: string): boolean => {
      const s = raw.trim()
      if (!s) return true
      try {
        const j = JSON.parse(s)
        if (j && typeof j === 'object' && !Array.isArray(j)) return true
      } catch {}
      // also allow KEY=val format — if it contains '=', consider valid
      if (s.includes('=')) return true
      toast.error(`${field} must be valid JSON or KEY=val pairs`)
      return false
    }
    if (!validateJsonField(mcpEnv(), 'Env')) return
    if (!validateJsonField(mcpHeaders(), 'Headers')) return
    const parseRecord = (raw: string): Record<string, string> | undefined => {
      const s = raw.trim()
      if (!s) return undefined
      try {
        const j = JSON.parse(s)
        if (j && typeof j === 'object' && !Array.isArray(j)) {
          const out: Record<string, string> = {}
          for (const [k, v] of Object.entries(j as Record<string, string>)) out[k] = String(v)
          return out
        }
      } catch {}
      const out: Record<string, string> = {}
      for (const pair of s.split(/[,\n]+/)) {
        const i = pair.indexOf('=')
        if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim()
      }
      return Object.keys(out).length ? out : undefined
    }
    const env = parseRecord(mcpEnv())
    const headers = parseRecord(mcpHeaders())
    const body: {
      name: string
      type: 'local' | 'remote'
      command?: string[]
      url?: string
      enabled?: boolean
      env?: Record<string, string>
      headers?: Record<string, string>
    } = {
      name,
      type: mcpType(),
      enabled: true,
      env,
      headers,
    }
    if (mcpType() === 'local') {
      const cmd = mcpCommand().trim()
      if (!cmd) {
        toast.error('Command is required for local MCP servers')
        return
      }
      body.command = cmd.split(/\s+/).filter(Boolean)
    } else {
      const url = mcpUrl().trim()
      if (!url) {
        toast.error('URL is required for remote MCP servers')
        return
      }
      try {
        const u = new URL(url)
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('bad')
      } catch {
        toast.error('MCP URL must be a valid http(s) URL')
        return
      }
      body.url = url
    }
    const created = await store.addMcp(body)
    if (created) {
      setMcpName('')
      setMcpCommand('')
      setMcpUrl('')
      setMcpEnv('')
      setMcpHeaders('')
      toast.success(`MCP server "${name}" added`)
    } else {
      toast.error(store.state.error ?? 'Failed to add MCP server')
    }
  }

  const handleToggleMcp = async (name: string, enabled: boolean) => {
    await store.toggleMcp(name, enabled)
  }

  const handleTestMcp = async (name: string) => {
    setMcpTesting(name)
    const r = await store.testMcp(name)
    setMcpResult((prev) => ({
      ...prev,
      [name]: r.ok ? `✓ ${r.toolCount ?? 0} tools` : `✗ ${r.error ?? 'failed'}`,
    }))
    setMcpTesting(null)
  }

  return {
    mcpName,
    mcpType,
    mcpCommand,
    mcpUrl,
    mcpEnv,
    mcpHeaders,
    mcpTesting,
    mcpResult,
    confirmRemoveMcp,
    setMcpName,
    setMcpType,
    setMcpCommand,
    setMcpUrl,
    setMcpEnv,
    setMcpHeaders,
    setMcpTesting,
    setMcpResult,
    setConfirmRemoveMcp,
    handleAddMcp,
    handleToggleMcp,
    handleTestMcp,
  }
}

export type McpSettings = ReturnType<typeof useMcpSettings>
