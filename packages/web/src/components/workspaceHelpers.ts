import type { ChangeEntry } from '../api/client'

export type WorkspaceId =
  | 'work'
  | 'missions'
  | 'intelligence'
  | 'changes'
  | 'system'
  | 'evolution'
  | 'dashboard'
  | 'playbooks'

export type WorkSubTabId = 'chat' | 'brio' | 'terminal' | 'agents' | 'tools' | 'files'
export type WorkbenchTab = 'files' | 'changes' | 'terminal'

export interface WorkspaceNavItem {
  id: WorkspaceId
  label: string
  icon: string
  desc: string
}

export const WORKSPACE_ITEMS: WorkspaceNavItem[] = [
  { id: 'work', label: 'Work', icon: 'work', desc: 'Chat, workspace files, and tools' },
  { id: 'missions', label: 'Missions', icon: 'missions', desc: 'Autonomous execution cockpit' },
  {
    id: 'playbooks',
    label: 'Playbooks',
    icon: 'playbooks',
    desc: 'Operational procedures & proof',
  },
  {
    id: 'intelligence',
    label: 'Intelligence',
    icon: 'intelligence',
    desc: 'Memory & knowledge graph',
  },
  { id: 'changes', label: 'Changes', icon: 'changes', desc: 'File diffs & snapshots' },
  { id: 'system', label: 'System', icon: 'system', desc: 'Health, security & config' },
  { id: 'evolution', label: 'Evolution', icon: 'evolution', desc: 'Proposals & canary gates' },
  { id: 'dashboard', label: 'Analytics', icon: 'dashboard', desc: 'Reliability & token spend' },
]

export const WORK_SUBTAB_ITEMS: Array<{ id: WorkSubTabId; label: string }> = [
  { id: 'chat', label: 'Chat' },
  { id: 'brio', label: 'Brio' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'agents', label: 'Agents' },
  { id: 'tools', label: 'Tools' },
  { id: 'files', label: 'Files' },
]

export const WORKBENCH_TABS: Array<{ id: WorkbenchTab; label: string; desc: string }> = [
  { id: 'files', label: 'Files', desc: 'Browse & attach project files' },
  { id: 'changes', label: 'Changes', desc: 'Inspect recent file diffs & rewind' },
  { id: 'terminal', label: 'Terminal', desc: 'Run shell commands beside chat' },
]

export interface WorkbenchState {
  open: boolean
  tab: WorkbenchTab
}

const WORKBENCH_STORAGE_KEY = 'mira.workbench'

export function isWorkbenchTab(v: unknown): v is WorkbenchTab {
  return v === 'files' || v === 'changes' || v === 'terminal'
}

export function loadWorkbenchState(storage?: Pick<Storage, 'getItem'> | null): WorkbenchState {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    const raw = store?.getItem(WORKBENCH_STORAGE_KEY)
    if (!raw) return { open: false, tab: 'files' }
    const parsed = JSON.parse(raw) as { open?: unknown; tab?: unknown }
    return {
      open: parsed?.open === true,
      tab: isWorkbenchTab(parsed?.tab) ? parsed.tab : 'files',
    }
  } catch {
    return { open: false, tab: 'files' }
  }
}

export function saveWorkbenchState(
  state: WorkbenchState,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    store?.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // ignore storage quota / restricted environment errors
  }
}

export function nextWorkbenchState(
  current: WorkbenchState,
  requestedTab?: WorkbenchTab,
  forceOpen?: boolean,
): WorkbenchState {
  if (forceOpen === true) {
    return {
      open: true,
      tab: requestedTab ?? current.tab,
    }
  }
  if (forceOpen === false) {
    return {
      open: false,
      tab: requestedTab ?? current.tab,
    }
  }
  if (requestedTab) {
    if (current.open && current.tab === requestedTab) {
      return { open: false, tab: requestedTab }
    }
    return { open: true, tab: requestedTab }
  }
  return { open: !current.open, tab: current.tab }
}

/**
 * Keeps at most one right-hand inspector drawer (Coding Workbench OR Activity) open
 * in the Chat workspace so the central conversation column never gets squeezed.
 */
export function resolveRightInspectorState(params: {
  target: 'workbench' | 'activity'
  workbench: WorkbenchState
  activityOpen: boolean
  workbenchTab?: WorkbenchTab
  forceOpen?: boolean
}): { workbench: WorkbenchState; activityOpen: boolean } {
  if (params.target === 'workbench') {
    const nextWb = nextWorkbenchState(params.workbench, params.workbenchTab, params.forceOpen)
    return {
      workbench: nextWb,
      activityOpen: nextWb.open ? false : params.activityOpen,
    }
  }
  const nextActivity = params.forceOpen !== undefined ? params.forceOpen : !params.activityOpen
  return {
    workbench: nextActivity ? { ...params.workbench, open: false } : params.workbench,
    activityOpen: nextActivity,
  }
}

export function filterQuickChanges(
  changes: ChangeEntry[],
  query: string,
  sessionId?: string | null,
): ChangeEntry[] {
  const q = query.trim().toLowerCase()
  const filtered = q
    ? changes.filter(
        (c) =>
          c.path.toLowerCase().includes(q) ||
          c.type.toLowerCase().includes(q) ||
          (c.agent ?? '').toLowerCase().includes(q),
      )
    : changes
  // Prioritize changes from the active session while keeping recent workspace edits visible
  if (!sessionId) return filtered
  return [...filtered].sort((a, b) => {
    const aMatch = a.sessionId === sessionId ? 1 : 0
    const bMatch = b.sessionId === sessionId ? 1 : 0
    if (aMatch !== bMatch) return bMatch - aMatch
    return (b.createdAt || 0) - (a.createdAt || 0)
  })
}

export function formatChangeActionText(change: ChangeEntry): string {
  const verb = change.type === 'create' ? 'Created' : 'Updated'
  if (change.approval === 'approved' || change.approval === 'merged') {
    return `${verb} · ${change.approval}`
  }
  if (change.verification) {
    return `${verb} · ${change.verification.toLowerCase().replace(/_/g, ' ')}`
  }
  return verb
}
