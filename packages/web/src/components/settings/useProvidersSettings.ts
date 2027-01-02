import { createSignal } from 'solid-js'
import { toast } from '../Toast'
import type { SettingsStore } from '../../stores/settings'

/** State and handlers for the providers settings tab. */
export function useProvidersSettings(store: SettingsStore) {
  // Providers add form
  const [provName, setProvName] = createSignal('')

  const [provKey, setProvKey] = createSignal('')

  const [provUrl, setProvUrl] = createSignal('')

  const [provTesting, setProvTesting] = createSignal<string | null>(null)

  const [provResult, setProvResult] = createSignal<Record<string, string>>({})

  const handleAddProvider = async (e: Event) => {
    e.preventDefault()
    const name = provName().trim()
    const key = provKey().trim()
    if (!name || !key) {
      toast.error('Provider id and API key are required')
      return
    }
    if (!/^[a-z0-9_-]+$/i.test(name)) {
      toast.error('Provider id must be alphanumeric, dash or underscore')
      return
    }
    const urlTrimmed = provUrl().trim()
    if (urlTrimmed) {
      try {
        const u = new URL(urlTrimmed)
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('bad protocol')
      } catch {
        toast.error('Base URL must be a valid http(s) URL')
        return
      }
    }
    const res = await store.connectProvider({
      id: name,
      apiKey: key,
      baseURL: urlTrimmed || undefined,
      setDefaultModel: true,
    })
    if (res.ok) {
      setProvName('')
      setProvKey('')
      setProvUrl('')
      if (res.modelCount > 0) {
        toast.success(`Provider "${name}" added · ${res.modelCount} models loaded`)
      } else if (res.warning) {
        toast.warn(`Provider "${name}" saved, model refresh: ${res.warning}`)
      } else {
        toast.success(`Provider "${name}" added`)
      }
    } else {
      toast.error(res.error ?? store.state.error ?? 'Failed to add provider')
    }
  }

  const handleTestProvider = async (id: string) => {
    if (provTesting()) return
    setProvTesting(id)
    try {
      const r = await store.testProvider(id)
      setProvResult((prev) => ({
        ...prev,
        [id]: r.ok ? `✓ ok${r.latencyMs ? ` · ${r.latencyMs}ms` : ''}` : `✗ ${r.error ?? 'failed'}`,
      }))
      if (r.ok) {
        toast.success(`Provider "${id}" reachable`)
      } else if (
        r.error?.includes('missing apiKey') ||
        r.error?.includes('not configured') ||
        r.error?.includes('Unauthorized') ||
        r.error?.includes('Invalid API key') ||
        r.error?.includes('401') ||
        r.error?.includes('400')
      ) {
        toast.warn(`Provider "${id}": ${r.error}`)
      } else {
        toast.error(`Provider "${id}" test failed: ${r.error ?? 'unknown'}`)
      }
    } finally {
      setProvTesting(null)
    }
  }

  const [provRefreshing, setProvRefreshing] = createSignal<string | null>(null)

  const handleRefreshModels = async (id: string) => {
    if (provRefreshing()) return
    setProvRefreshing(id)
    try {
      const r = await store.refreshProviderModels(id, { refresh: true })
      if (!r.ok) {
        const err = r.error ?? 'unknown error'
        if (err.includes('missing apiKey')) {
          toast.warn(
            `Provider "${id}" has no API key configured. Add one via Connect or set ${id.toUpperCase()}_API_KEY in ~/.mira/mira.env.`,
          )
        } else {
          toast.error(`Refresh failed for "${id}": ${err}`)
        }
        return
      }
      toast.success(
        `Refreshed ${r.models.length} model${r.models.length === 1 ? '' : 's'} for "${id}"`,
      )
    } catch (e) {
      const msg = (e as Error).message ?? String(e)
      if (msg.includes('missing apiKey')) {
        toast.warn(
          `Provider "${id}" has no API key configured. Add one via Connect or set ${id.toUpperCase()}_API_KEY in ~/.mira/mira.env.`,
        )
      } else {
        toast.error(`Refresh failed for "${id}": ${msg}`)
      }
    } finally {
      setProvRefreshing(null)
    }
  }

  const [confirmRemoveProvider, setConfirmRemoveProvider] = createSignal<string | null>(null)

  const handleRemoveProvider = async (id: string) => {
    setConfirmRemoveProvider(id)
  }

  return {
    provName,
    provKey,
    provUrl,
    provTesting,
    provResult,
    provRefreshing,
    confirmRemoveProvider,
    setProvName,
    setProvKey,
    setProvUrl,
    setProvTesting,
    setProvResult,
    setProvRefreshing,
    setConfirmRemoveProvider,
    handleAddProvider,
    handleTestProvider,
    handleRefreshModels,
    handleRemoveProvider,
  }
}

export type ProvidersSettings = ReturnType<typeof useProvidersSettings>
