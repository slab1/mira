export interface IntelligenceFeatureState {
  selectedNodeId: string | null
  searchQuery: string
  tierFilter: 'all' | 'episodic' | 'semantic' | 'procedural'
}

export interface MemoryEntry {
  id: string
  tier: string
  source: string
  title: string
  content: string
  tags: string[]
  provenance: string
  confidence: number
  createdAt: number
  updatedAt: number
}

export interface RepoStats {
  nodes: number
  edges: number
  byKind: Record<string, number>
}

export interface WorkspaceIntelligenceSummary {
  summary: Record<string, number>
  openItems: number
}

export interface IntelligenceDashboardPayload {
  repo?: RepoStats
  nodes?: number
  edges?: number
  byKind?: Record<string, number>
  workspace?: WorkspaceIntelligenceSummary
}
