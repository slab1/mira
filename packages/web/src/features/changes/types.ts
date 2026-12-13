import type { ChangeEntry, RevertChangeResult } from '../../api/client'

export type { ChangeEntry, RevertChangeResult }

export type ChangeFilterType = 'all' | 'create' | 'update'

export interface ChangesFilterOptions {
  filterType: ChangeFilterType
  searchQuery: string
  sessionFilter: string
}

export interface ChangesFeatureState extends ChangesFilterOptions {
  selectedChangeId: string | null
  showAll: boolean
}
