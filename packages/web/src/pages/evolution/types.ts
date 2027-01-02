import type { EngineFailingCheck } from '../../api/client'

export type EngineHealth = {
  id: string
  status: string
  healthy: boolean
  message?: string
  failingChecks?: EngineFailingCheck[]
  remediation?: string[]
}
export type LedgerEntry = {
  id: string
  title?: string
  type?: string
  risk?: string
  priority?: string
  affectedEngine?: string
  verdict?: string
  evidence?: unknown
  createdAt?: number
}

export type HealthSummary = {
  enginesHealthy: number
  enginesTotal: number
  activeExperiments: number
  pendingApproval: number
  recentImprovements: number
}

export type CycleResult = {
  cycleId: string
  state: string
  verdict?: string
  synthesized?: boolean
  hasCandidate?: boolean
  variantMaterialized?: boolean
  governanceProposalId?: string
  shadowId?: string
  error?: string
}
