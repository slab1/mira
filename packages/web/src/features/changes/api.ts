import { api, type ChangeEntry, type RevertChangeResult } from '../../api/client'

export interface ListChangesParams {
  limit?: number
  sessionId?: string
  type?: 'create' | 'update'
  q?: string
}

export async function fetchChanges(params?: ListChangesParams): Promise<ChangeEntry[]> {
  return api.listChanges(params)
}

export async function fetchChange(id: string): Promise<ChangeEntry> {
  return api.getChange(id)
}

export async function revertChange(id: string): Promise<RevertChangeResult> {
  return api.revertChange(id)
}
