import { api, req, type KnowledgeGraph } from '../../api/client'
import type { IntelligenceDashboardPayload, MemoryEntry } from './types'

export async function fetchKnowledgeGraph(limit = 100): Promise<KnowledgeGraph> {
  return api.getKnowledgeGraph(limit)
}

export async function fetchMemoryEntries(opts?: {
  limit?: number
  tier?: string
}): Promise<MemoryEntry[]> {
  const params = new URLSearchParams()
  if (opts?.limit) params.set('limit', String(opts.limit))
  if (opts?.tier && opts.tier !== 'all') params.set('tier', opts.tier)
  const qs = params.toString()
  return req<MemoryEntry[]>(qs ? `/memory?${qs}` : '/memory')
}

export async function fetchIntelligenceDashboard(): Promise<IntelligenceDashboardPayload> {
  return req<IntelligenceDashboardPayload>('/dashboard')
}
