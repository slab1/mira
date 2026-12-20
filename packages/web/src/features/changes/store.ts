import { createSignal } from 'solid-js'
import type { OperationalState } from '../../components/DataState'
import { fetchChanges, revertChange } from './api'
import type {
  ChangeEntry,
  ChangeFilterType,
  ChangesFeatureState,
  ChangesFilterOptions,
  RevertChangeResult,
} from './types'

export function filterChangesList(
  entries: readonly ChangeEntry[],
  opts: ChangesFilterOptions,
): ChangeEntry[] {
  const query = opts.searchQuery.trim().toLowerCase()
  const session = opts.sessionFilter.trim()
  return entries.filter((entry) => {
    if (opts.filterType !== 'all' && entry.type !== opts.filterType) {
      return false
    }
    if (session && (entry.sessionId ?? '') !== session) {
      return false
    }
    if (query) {
      const pathMatch = entry.path.toLowerCase().includes(query)
      const agentMatch = (entry.agent ?? '').toLowerCase().includes(query)
      const idMatch = entry.id.toLowerCase().includes(query)
      if (!pathMatch && !agentMatch && !idMatch) {
        return false
      }
    }
    return true
  })
}

export function createChangesFeatureStore(initialSelectedId: string | null = null) {
  const [state, setState] = createSignal<ChangesFeatureState>({
    selectedChangeId: initialSelectedId,
    showAll: false,
    filterType: 'all',
    searchQuery: '',
    sessionFilter: '',
  })
  const [changes, setChanges] = createSignal<ChangeEntry[]>([])
  const [operationalState, setOperationalState] = createSignal<OperationalState>('loading')
  const [error, setError] = createSignal<string | null>(null)
  const [revertingId, setRevertingId] = createSignal<string | null>(null)

  const filteredChanges = () =>
    filterChangesList(changes(), {
      filterType: state().filterType,
      searchQuery: state().searchQuery,
      sessionFilter: state().sessionFilter,
    })

  const visibleCount = () => (state().showAll ? Infinity : 5)

  const visibleChanges = () => {
    const filtered = filteredChanges()
    if (state().showAll) return filtered
    const top = filtered.slice(0, 5)
    const selectedId = state().selectedChangeId
    if (selectedId && !top.some((c) => c.id === selectedId)) {
      const selected = filtered.find((c) => c.id === selectedId)
      if (selected) return [selected, ...top.slice(0, 4)]
    }
    return top
  }

  const hasHidden = () => filteredChanges().length > 5

  const stats = () => {
    const all = changes()
    let creates = 0
    let updates = 0
    for (const c of all) {
      if (c.type === 'create') creates++
      else updates++
    }
    return {
      total: all.length,
      creates,
      updates,
      filtered: filteredChanges().length,
    }
  }

  async function loadChanges(limit = 100): Promise<ChangeEntry[]> {
    setOperationalState('loading')
    setError(null)
    try {
      const list = await fetchChanges({ limit })
      setChanges(list)
      setOperationalState(list.length > 0 ? 'live' : 'empty')
      return list
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message)
      setOperationalState('error')
      return []
    }
  }

  async function revertChangeById(id: string): Promise<RevertChangeResult> {
    setRevertingId(id)
    try {
      const result = await revertChange(id)
      setChanges((prev) => {
        const next = prev.filter((item) => item.id !== id)
        setOperationalState(next.length > 0 ? 'live' : 'empty')
        return next
      })
      setState((prev) =>
        prev.selectedChangeId === id ? { ...prev, selectedChangeId: null } : prev,
      )
      // Re-fetch so preceding snapshots for the same file refresh their `after` & diff
      try {
        const refreshed = await fetchChanges({ limit: 100 })
        setChanges(refreshed)
        setOperationalState(refreshed.length > 0 ? 'live' : 'empty')
      } catch {
        // Keep the optimistic removal if background refresh fails
      }
      return result
    } finally {
      setRevertingId((cur) => (cur === id ? null : cur))
    }
  }

  function toggleShowAll() {
    setState((s) => ({ ...s, showAll: !s.showAll }))
  }

  function setFilter(filterType: ChangeFilterType) {
    setState((s) => ({ ...s, filterType }))
  }

  function setSearchQuery(searchQuery: string) {
    setState((s) => ({ ...s, searchQuery }))
  }

  function setSessionFilter(sessionFilter: string) {
    setState((s) => ({ ...s, sessionFilter }))
  }

  function selectChange(selectedChangeId: string | null) {
    setState((s) => ({ ...s, selectedChangeId }))
  }

  return {
    state,
    changes,
    filteredChanges,
    visibleChanges,
    visibleCount,
    hasHidden,
    stats,
    operationalState,
    error,
    revertingId,
    loadChanges,
    revertChangeById,
    toggleShowAll,
    setFilter,
    setSearchQuery,
    setSessionFilter,
    selectChange,
  }
}
