import { createSignal, createMemo, createEffect, onMount, onCleanup, Show, For } from 'solid-js'
import type { AppStore } from '../stores/app'
import type { SettingsStore } from '../stores/settings'
import {
  req,
  api,
  resolveServerHost,
  type AgentEntry,
  type ToolInfo,
  type PatchProposal,
  type AuditEntry,
  type MeProfile,
  type ThemeChoice,
} from '../api/client'
import { type WorkspaceId } from './TopNav'
import { getInitialDeepLink, isValidWorkspace, updateUrl } from '../routing/deepLinks'
import { WorkspaceRouter } from './WorkspaceRouter'
import { HeaderModelSelector } from './HeaderSelectors'
import { TerminalView } from './TerminalView'
import { ChatView } from './ChatView'
import { SessionList } from './SessionList'
import { ActivityPanel } from './ActivityPanel'
import { initialsForName, displayNameForMe } from './Me'
import { toast } from './Toast'
import { UXModeSwitcher } from './UXModeSwitcher'
import { WorkspaceExplorer } from './WorkspaceExplorer'
import {
  WORKSPACE_VIEW_SHORTCUTS,
  buildGlobalSearchResults,
  dispatchSlashCommand,
  type GlobalSearchResultItem,
} from './commandHelpers'
import {
  uxMode,
  UX_MODES,
  visibleWorkspaces,
  visibleWorkSubTabs,
  telemetryDrawerEnabled,
} from '../stores/uxMode'
import { LazyBoundary, lazyWithRetry } from './LazyBoundary'
import { CodingWorkbenchPane } from './CodingWorkbenchPane'
import {
  WORKSPACE_ITEMS,
  WORK_SUBTAB_ITEMS,
  loadWorkbenchState,
  saveWorkbenchState,
  nextWorkbenchState,
  resolveRightInspectorState,
  type WorkSubTabId,
  type WorkbenchState,
  type WorkbenchTab,
} from './workspaceHelpers'
const BrioPage = lazyWithRetry(() => import('../pages/Brio'))

function NavIcon(props: { name: string; size?: number }) {
  const s = () => props.size ?? 16
  switch (props.name) {
    case 'work':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      )
    case 'missions':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
        </svg>
      )
    case 'playbooks':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
          <path d="M9 10l2 2 4-4" />
        </svg>
      )
    case 'intelligence':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="5" r="2.5" />
          <circle cx="5" cy="18" r="2.5" />
          <circle cx="19" cy="18" r="2.5" />
          <path d="M10.5 7 6.5 15.8M13.5 7l4 8.8M7.5 18h9" />
        </svg>
      )
    case 'changes':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="18" cy="18" r="3" />
          <circle cx="6" cy="6" r="3" />
          <path d="M6 9v12M13 6h3a2 2 0 0 1 2 2v7" />
        </svg>
      )
    case 'evolution':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z" />
        </svg>
      )
    case 'system':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
      )
    case 'dashboard':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M3 3v18h18" />
          <path d="M7 15v-3M12 15V8M17 15v-5" />
        </svg>
      )
    case 'brio':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polygon points="12 2 22 12 12 22 2 12 12 2" />
        </svg>
      )
    case 'terminal':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" x2="20" y1="19" y2="19" />
        </svg>
      )
    case 'agents':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M9 9h6v6H9z" />
        </svg>
      )
    case 'tools':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      )
    case 'files':
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        </svg>
      )
    default:
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <line x1="4" x2="20" y1="6" y2="6" />
          <line x1="4" x2="20" y1="12" y2="12" />
          <line x1="4" x2="20" y1="18" y2="18" />
        </svg>
      )
  }
}

export function MiraGoldLayout(props: {
  store: AppStore
  settings: SettingsStore
  initialWorkspace?: WorkspaceId
  initialResourceId?: string | null
  children?: any
}) {
  const initialLink = getInitialDeepLink()
  const initialWorkspace =
    props.initialWorkspace ??
    (isValidWorkspace(initialLink.workspace) ? (initialLink.workspace as WorkspaceId) : 'work')
  const [currentWorkspace, setCurrentWorkspace] = createSignal<WorkspaceId>(initialWorkspace)
  const [activeSubTab, setActiveSubTab] = createSignal<WorkSubTabId>('chat')
  const [searchQuery, setSearchQuery] = createSignal<string>('')
  const [searchOpen, setSearchOpen] = createSignal<boolean>(false)
  const [searchActiveIdx, setSearchActiveIdx] = createSignal<number>(0)
  const [searchFiles, setSearchFiles] = createSignal<string[]>([])
  const [searchFilesCwd, setSearchFilesCwd] = createSignal<string | null>(null)
  const [searchFilesLoading, setSearchFilesLoading] = createSignal<boolean>(false)
  const [requestedExplorerPath, setRequestedExplorerPath] = createSignal<string | null>(null)
  const [loadingState, setLoadingState] = createSignal<boolean>(false)
  const [initialLoaded, setInitialLoaded] = createSignal<boolean>(false)
  let searchInputRef: HTMLInputElement | undefined
  let searchListRef: HTMLDivElement | undefined

  // Layout & Drawer Controls
  const [isMobileScreen, setIsMobileScreen] = createSignal<boolean>(window.innerWidth < 1024)
  const [isMobileMenuOpen, setIsMobileMenuOpen] = createSignal<boolean>(false)
  const [isRightSidebarOpen, setIsRightSidebarOpen] = createSignal<boolean>(false)
  const [showSessions, setShowSessions] = createSignal<boolean>(window.innerWidth >= 1024)
  const [addWorkspaceOpen, setAddWorkspaceOpen] = createSignal<boolean>(false)
  const [workspacePathDraft, setWorkspacePathDraft] = createSignal<string>('')
  let sessionsBackdropPointerDown = false
  const [navCollapsed, setNavCollapsed] = createSignal<boolean>(
    (() => {
      try {
        return localStorage.getItem('mira.navCollapsed') === '1'
      } catch {
        return false
      }
    })(),
  )
  const toggleNavCollapsed = () => {
    setNavCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem('mira.navCollapsed', next ? '1' : '0')
      } catch {}
      return next
    })
  }
  const [showActivity, setShowActivity] = createSignal<boolean>(false)
  const [workbench, setWorkbench] = createSignal<WorkbenchState>(loadWorkbenchState())
  const applyInspectorState = (next: { workbench: WorkbenchState; activityOpen: boolean }) => {
    setWorkbench(next.workbench)
    saveWorkbenchState(next.workbench)
    setShowActivity(next.activityOpen)
    if (next.workbench.open || next.activityOpen) {
      setIsRightSidebarOpen(false)
    }
  }
  const toggleRightSidebar = () => {
    setIsRightSidebarOpen((prev) => {
      const next = !prev
      if (next) {
        if (workbench().open) {
          const closedWb = nextWorkbenchState(workbench(), undefined, false)
          setWorkbench(closedWb)
          saveWorkbenchState(closedWb)
        }
        if (showActivity()) {
          setShowActivity(false)
        }
      }
      return next
    })
  }
  const toggleWorkbench = (tab?: WorkbenchTab, forceOpen?: boolean) => {
    applyInspectorState(
      resolveRightInspectorState({
        target: 'workbench',
        workbench: workbench(),
        activityOpen: showActivity(),
        workbenchTab: tab,
        forceOpen,
      }),
    )
  }
  const toggleActivity = (forceOpen?: boolean) => {
    applyInspectorState(
      resolveRightInspectorState({
        target: 'activity',
        workbench: workbench(),
        activityOpen: showActivity(),
        forceOpen,
      }),
    )
  }
  const [showProfileMenu, setShowProfileMenu] = createSignal<boolean>(false)
  const [meProfile, setMeProfile] = createSignal<MeProfile | null>(null)
  const meDisplayName = () => displayNameForMe(meProfile())
  const meInitials = () => initialsForName(meProfile()?.name)
  const isMeUnnamed = () => {
    const n = meProfile()?.name?.trim().toLowerCase()
    return !n || n === 'user'
  }

  // Live Telemetry State (null until verified from backend)
  const [activeAgentsCount, setActiveAgentsCount] = createSignal<number | null>(null)
  const [systemHealthPct, setSystemHealthPct] = createSignal<number | null>(null)
  const [responseTimeMs, setResponseTimeMs] = createSignal<number | null>(null)
  const [memoryUsageGb, setMemoryUsageGb] = createSignal<number | null>(null)
  const [latencySec, setLatencySec] = createSignal<number | null>(null)

  // Real Backend Data Lists
  const [realAgents, setRealAgents] = createSignal<AgentEntry[]>([])
  const [realTools, setRealTools] = createSignal<ToolInfo[]>([])
  const [proposals, setProposals] = createSignal<PatchProposal[]>([])
  const [auditLogs, setAuditLogs] = createSignal<AuditEntry[]>([])
  const [gatewayHealth, setGatewayHealth] = createSignal<any>(null)

  // Interactive Modal States
  const [showCheckGuardrailModal, setShowCheckGuardrailModal] = createSignal<boolean>(false)
  const [guardrailToolInput, setGuardrailToolInput] = createSignal<string>('bash')
  const [guardrailResult, setGuardrailResult] = createSignal<string>('')

  const loadAllRealData = async () => {
    setLoadingState(true)
    try {
      const [healthData, gatewayData, agentsData, toolsData, propsData, auditData, meData] =
        await Promise.all([
          req<any>('/health').catch(() => null),
          api.getGatewayHealth().catch(() => null),
          api.listAgents().catch(() => []),
          api.listToolsCached().catch(() => []),
          req<{ proposals: PatchProposal[] }>('/evolution/proposals').catch(() => ({
            proposals: [],
          })),
          api.listAuditTrail({ limit: 30 }).catch(() => ({ entries: [] })),
          api.getMe().catch(() => null),
        ])

      if (meData) {
        setMeProfile(meData)
      }
      if (Array.isArray(agentsData)) {
        setRealAgents(agentsData)
        setActiveAgentsCount(agentsData.length)
      }
      if (Array.isArray(toolsData)) {
        setRealTools(toolsData)
      }
      if (propsData?.proposals) {
        setProposals(propsData.proposals)
      }
      if (auditData?.entries) {
        setAuditLogs(auditData.entries)
      }
      if (gatewayData?.gateway) {
        setGatewayHealth(gatewayData)
        if (typeof gatewayData.gateway.avgLatencyMs === 'number') {
          setResponseTimeMs(gatewayData.gateway.avgLatencyMs)
          setLatencySec(Number((gatewayData.gateway.avgLatencyMs / 1000).toFixed(2)))
        }
      }
      if (healthData?.ok) {
        const score =
          typeof healthData.healthScore === 'number'
            ? healthData.healthScore
            : healthData.status === 'healthy' || healthData.ok === true
              ? 100
              : null
        setSystemHealthPct(score)
        if (healthData?.memoryUsage) {
          setMemoryUsageGb(Number((healthData.memoryUsage / 1024 / 1024 / 1024).toFixed(2)))
        }
      }
    } catch (e) {
      console.warn('Real data sync error:', e)
    } finally {
      setLoadingState(false)
      setInitialLoaded(true)
    }
  }

  onMount(() => {
    void loadAllRealData()

    const handleResize = () => {
      const mobile = window.innerWidth < 1024
      const wasMobile = isMobileScreen()
      if (mobile === wasMobile) return
      setIsMobileScreen(mobile)
      if (!mobile) {
        setIsMobileMenuOpen(false)
        setShowSessions(true)
      } else {
        setShowSessions(false)
      }
    }
    window.addEventListener('resize', handleResize)

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = e.target as HTMLElement | null
        const tag = target?.tagName?.toLowerCase()
        if (
          tag !== 'input' &&
          tag !== 'textarea' &&
          tag !== 'select' &&
          !target?.isContentEditable
        ) {
          e.preventDefault()
          const el =
            searchInputRef ??
            (document.getElementById('mira-global-search') as HTMLInputElement | null)
          el?.focus()
          el?.select?.()
          if (searchQuery().trim()) setSearchOpen(true)
          void ensureSearchFiles()
        }
      }
      if ((e.metaKey || e.ctrlKey) && (e.key ?? '').toLowerCase() === 'j') {
        e.preventDefault()
        if (currentWorkspace() !== 'work' || activeSubTab() !== 'chat') {
          setCurrentWorkspace('work')
          setActiveSubTab('chat')
          updateUrl('work')
          toggleWorkbench(undefined, true)
        } else {
          toggleWorkbench()
        }
        return
      }
      if (e.key === 'Escape') {
        setSearchOpen(false)
        setIsMobileMenuOpen(false)
        setIsRightSidebarOpen(false)
        setShowCheckGuardrailModal(false)
        setShowProfileMenu(false)
        if (isMobileScreen()) {
          setShowSessions(false)
          setShowActivity(false)
          if (workbench().open) {
            toggleWorkbench(undefined, false)
          }
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)

    const handlePopState = () => {
      const link = getInitialDeepLink()
      if (isValidWorkspace(link.workspace)) {
        setCurrentWorkspace(link.workspace as WorkspaceId)
      }
    }
    window.addEventListener('popstate', handlePopState)

    const handleHash = () => {
      const h = window.location.hash.replace(/^#\/?/, '')
      const parts = h.split('/').filter(Boolean)
      if (parts.length > 0 && isValidWorkspace(parts[0])) {
        setCurrentWorkspace(parts[0] as WorkspaceId)
      }
    }
    window.addEventListener('hashchange', handleHash)
    handleHash()

    const onNavigateWorkspace = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          workspace: WorkspaceId
          subTab?: WorkSubTabId
          hash?: string
          path?: string
          filePath?: string
        }>
      ).detail
      if (detail?.workspace && isValidWorkspace(detail.workspace)) {
        setCurrentWorkspace(detail.workspace)
        if (detail.subTab && detail.workspace === 'work') {
          setActiveSubTab(detail.subTab)
        }
        if (detail.filePath) {
          setRequestedExplorerPath(detail.filePath)
        }
        if (detail.hash) {
          window.location.hash = detail.hash
        } else if (detail.path) {
          updateUrl(detail.workspace, detail.path)
        } else {
          updateUrl(detail.workspace)
        }
      }
    }
    window.addEventListener('mira:navigate-workspace', onNavigateWorkspace)

    const onOpenSessions = () => {
      setCurrentWorkspace('work')
      setActiveSubTab('chat')
      setShowSessions(true)
    }
    window.addEventListener('mira:open-sessions', onOpenSessions)

    const onTreeChanged = () => {
      setSearchFilesCwd(null)
    }
    window.addEventListener('mira:workspace-tree-changed', onTreeChanged)

    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (showProfileMenu() && !target?.closest('[data-slot="profile-menu-root"]')) {
        setShowProfileMenu(false)
      }
      if (searchOpen() && !target?.closest('[data-slot="global-search-root"]')) {
        setSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutsideClick)

    const onMeUpdated = (e: Event) => {
      const detail = (e as CustomEvent<MeProfile>).detail
      if (detail?.name) {
        setMeProfile(detail)
      } else {
        void api
          .getMe()
          .then((me) => setMeProfile(me))
          .catch(() => {})
      }
    }
    window.addEventListener('mira:me-updated', onMeUpdated)

    const unsubMeBus = props.store.subscribeBus((ev) => {
      if (ev.type === 'me.updated') {
        const p = ev.payload as { name?: unknown } | undefined
        if (p && typeof p.name === 'string') {
          setMeProfile((prev) => (prev ? { ...prev, name: p.name as string } : prev))
        }
        void api
          .getMe()
          .then((me) => setMeProfile(me))
          .catch(() => {})
      }
    })

    onCleanup(() => {
      unsubMeBus()
      window.removeEventListener('mira:me-updated', onMeUpdated)
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('popstate', handlePopState)
      window.removeEventListener('hashchange', handleHash)
      window.removeEventListener('mira:navigate-workspace', onNavigateWorkspace)
      window.removeEventListener('mira:open-sessions', onOpenSessions)
      window.removeEventListener('mira:workspace-tree-changed', onTreeChanged)
      document.removeEventListener('mousedown', handleOutsideClick)
    })
  })

  const navItems = WORKSPACE_ITEMS

  const workSubTabs = WORK_SUBTAB_ITEMS

  const filteredNavItems = createMemo(() => {
    const allowed = visibleWorkspaces(uxMode())
    return navItems.filter((item) => allowed.includes(item.id))
  })

  const filteredWorkSubTabs = createMemo(() => {
    const allowed = visibleWorkSubTabs(uxMode())
    return workSubTabs.filter((tab) => allowed.includes(tab.id))
  })

  const filteredMobileBottomNavItems = createMemo(() => {
    const allowed = visibleWorkspaces(uxMode())
    const priority: Array<{ id: WorkspaceId; label: string }> = [
      { id: 'work', label: 'Work' },
      { id: 'changes', label: 'Changes' },
      { id: 'missions', label: 'Missions' },
      { id: 'evolution', label: 'Evolution' },
      { id: 'system', label: 'System' },
    ]
    const picked = priority.filter((item) => allowed.includes(item.id)).slice(0, 4)
    return [...picked, { id: 'menu' as const, label: 'More' }]
  })

  createEffect(() => {
    const m = uxMode()
    if (!visibleWorkspaces(m).includes(currentWorkspace())) {
      setCurrentWorkspace('work')
    }
    if (!visibleWorkSubTabs(m).includes(activeSubTab())) {
      setActiveSubTab('chat')
    }
    if (!telemetryDrawerEnabled(m) && isRightSidebarOpen()) {
      setIsRightSidebarOpen(false)
    }
  })

  const activeSession = createMemo(
    () => props.store.state.sessions.find((s) => s.id === props.store.state.currentId) ?? null,
  )

  const activeWorkspaceCwd = createMemo(() => {
    const sessionCwd = activeSession()?.cwd?.trim()
    if (sessionCwd) return sessionCwd
    return props.store.selectedWorkspacePath().trim() || undefined
  })

  const selectWorkspace = (id: WorkspaceId, subTab?: WorkSubTabId) => {
    setCurrentWorkspace(id)
    if (subTab && id === 'work') {
      setActiveSubTab(subTab)
    }
    updateUrl(id)
    if (isMobileScreen()) {
      setIsMobileMenuOpen(false)
    }
  }

  const handleTestGuardrail = async () => {
    setGuardrailResult('Checking guardrail...')
    try {
      const res = await api.checkGuardrails({ tool: guardrailToolInput().trim() })
      setGuardrailResult(
        `Decision: ${res.decision.toUpperCase()} ${res.reason ? `(${res.reason})` : ''}`,
      )
    } catch (err) {
      setGuardrailResult(
        `Error checking guardrail: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const filteredAgents = createMemo(() => {
    const q = searchQuery().toLowerCase().trim()
    const list = realAgents()
    if (!q) return list
    return list.filter(
      (a) =>
        (a.name || '').toLowerCase().includes(q) || (a.description || '').toLowerCase().includes(q),
    )
  })

  const filteredTools = createMemo(() => {
    const q = searchQuery().toLowerCase().trim()
    const list = realTools()
    if (!q) return list
    return list.filter(
      (t) =>
        (t.name || '').toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q),
    )
  })

  const ensureSearchFiles = async () => {
    const cwd = activeWorkspaceCwd()?.trim()
    if (!cwd) {
      setSearchFiles([])
      setSearchFilesCwd(null)
      return
    }
    if (searchFilesLoading() || searchFilesCwd() === cwd) return
    setSearchFilesLoading(true)
    try {
      const res = await api.getWorkspaceTreePage({
        cwd,
        limit: 500,
        includeDirs: false,
      })
      const files = Array.isArray(res.files)
        ? res.files.filter((f) => !f.isDir).map((f) => f.path)
        : []
      setSearchFiles(files)
      setSearchFilesCwd(cwd)
    } catch {
      // Keep prior files if workspace tree fails
    } finally {
      setSearchFilesLoading(false)
    }
  }

  const allowedSearchViews = createMemo(() => {
    const allowedWs = new Set(visibleWorkspaces(uxMode()))
    const allowedTabs = new Set(visibleWorkSubTabs(uxMode()))
    return WORKSPACE_VIEW_SHORTCUTS.filter((v) => {
      if (!allowedWs.has(v.workspace as WorkspaceId)) return false
      if (v.workspace === 'work' && v.subTab && !allowedTabs.has(v.subTab as WorkSubTabId)) {
        return false
      }
      return true
    })
  })

  const globalSearchResults = createMemo(() =>
    buildGlobalSearchResults({
      query: searchQuery(),
      sessions: props.store.state.sessions,
      files: searchFiles(),
      agents: realAgents(),
      tools: realTools(),
      commands: props.settings.allCommands(),
      views: allowedSearchViews(),
      onOpenSettings: (tab) => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mira:open-settings', { detail: { tab } }))
        }
      },
      onOpenTrace: () => {
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('mira:open-trace'))
      },
      onOpenHelp: () => {
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('mira:open-help'))
      },
      onSetTheme: (t) => props.settings.setTheme(t),
    }),
  )

  createEffect(() => {
    const len = globalSearchResults().length
    if (len === 0 || searchActiveIdx() >= len || searchActiveIdx() < 0) {
      setSearchActiveIdx(0)
    }
  })

  createEffect(() => {
    if (!searchOpen()) return
    const idx = searchActiveIdx()
    const el = searchListRef?.querySelector(`[data-search-idx="${idx}"]`) as HTMLElement | null
    el?.scrollIntoView?.({ block: 'nearest' })
  })

  const activateSearchResult = (item: GlobalSearchResultItem) => {
    setSearchOpen(false)
    if (item.kind === 'view') {
      selectWorkspace(
        item.view.workspace as WorkspaceId,
        item.view.subTab as WorkSubTabId | undefined,
      )
      return
    }
    if (item.kind === 'action') {
      item.run()
      return
    }
    if (item.kind === 'session') {
      void props.store.selectSession(item.session.id)
      selectWorkspace('work', 'chat')
      return
    }
    if (item.kind === 'file') {
      setRequestedExplorerPath(item.path)
      if (currentWorkspace() === 'work' && activeSubTab() === 'chat' && !isMobileScreen()) {
        toggleWorkbench('files', true)
      } else {
        selectWorkspace('work', 'files')
      }
      return
    }
    if (item.kind === 'agent') {
      setSearchQuery(item.agent.name)
      selectWorkspace('work', 'agents')
      return
    }
    if (item.kind === 'tool') {
      setSearchQuery(item.tool.name)
      selectWorkspace('work', 'tools')
      return
    }
    if (item.kind === 'command') {
      setSearchQuery('')
      const handled = dispatchSlashCommand(item.command.name + ' ', {
        store: props.store,
        settings: props.settings,
        openSettings: (tab) => {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mira:open-settings', { detail: { tab } }))
          }
        },
        openConnect: (provider) => {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mira:open-connect', { detail: { provider } }))
          }
        },
        openMe: () => {
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('mira:open-me'))
        },
        openHelp: () => {
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('mira:open-help'))
        },
        openTrace: () => {
          if (typeof window !== 'undefined')
            window.dispatchEvent(new CustomEvent('mira:open-trace'))
        },
        navigateToChat: () => selectWorkspace('work', 'chat'),
        focusComposer: () => {
          selectWorkspace('work', 'chat')
          if (typeof window !== 'undefined') {
            queueMicrotask(() => window.dispatchEvent(new CustomEvent('mira:focus-composer')))
          }
        },
        openSessionsDrawer: () => {
          selectWorkspace('work', 'chat')
          setShowSessions(true)
        },
        openChangesView: () => selectWorkspace('changes'),
      })
      if (!handled) {
        props.store.setInput(item.command.name + ' ')
        selectWorkspace('work', 'chat')
      }
    }
  }

  const handleGlobalSearchKeyDown = (e: KeyboardEvent) => {
    const list = globalSearchResults()
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!searchOpen() && searchQuery().trim()) setSearchOpen(true)
      if (list.length === 0) return
      setSearchActiveIdx((i) => (i + 1 >= list.length ? 0 : i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (list.length === 0) return
      setSearchActiveIdx((i) => (i - 1 < 0 ? list.length - 1 : i - 1))
    } else if (e.key === 'Home' && list.length > 0) {
      e.preventDefault()
      setSearchActiveIdx(0)
    } else if (e.key === 'End' && list.length > 0) {
      e.preventDefault()
      setSearchActiveIdx(list.length - 1)
    } else if (e.key === 'Enter') {
      const pick = list[searchActiveIdx()] ?? list[0]
      if (pick) {
        e.preventDefault()
        activateSearchResult(pick)
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (searchQuery()) {
        setSearchQuery('')
        setSearchActiveIdx(0)
      } else {
        setSearchOpen(false)
        searchInputRef?.blur()
      }
    }
  }

  const themeOptions: Array<{ id: ThemeChoice; label: string }> = [
    { id: 'light', label: 'Light' },
    { id: 'dark', label: 'Dark' },
    { id: 'system', label: 'Auto' },
  ]

  // Recent Activity derived exclusively from real backend data (audit logs, proposals, sessions)
  const recentActivityCache = new Map<
    string,
    { id: string; label: string; kind: 'ok' | 'warn' | 'accent'; time: number }
  >()
  const recentActivityItems = createMemo(() => {
    const items: Array<{
      id: string
      label: string
      kind: 'ok' | 'warn' | 'accent'
      time: number
    }> = []
    for (const log of auditLogs().slice(0, 3)) {
      const id = `audit-${log.id}`
      const label = `${log.tool} (${log.decision})`
      const kind = log.decision === 'allow' ? 'ok' : 'warn'
      const time =
        typeof log.createdAt === 'number'
          ? log.createdAt
          : Date.parse(String(log.createdAt || '')) || 0
      let it = recentActivityCache.get(id)
      if (it) {
        it.label = label
        it.kind = kind
        it.time = time
      } else {
        it = { id, label, kind, time }
        recentActivityCache.set(id, it)
      }
      items.push(it)
    }
    for (const p of proposals().slice(0, 2)) {
      const id = `prop-${p.id}`
      const label = `${p.id}: ${p.state}`
      const kind = p.state.includes('FAILED') ? 'warn' : 'accent'
      const time =
        typeof p.createdAt === 'number' ? p.createdAt : Date.parse(String(p.createdAt || '')) || 0
      let it = recentActivityCache.get(id)
      if (it) {
        it.label = label
        it.kind = kind
        it.time = time
      } else {
        it = { id, label, kind, time }
        recentActivityCache.set(id, it)
      }
      items.push(it)
    }
    if (items.length === 0) {
      for (const s of props.store.state.sessions.slice(0, 3)) {
        const id = `sess-${s.id}`
        const label = s.title || `Session ${s.id.slice(0, 6)}`
        const kind = 'accent'
        const rawTs =
          typeof s.updatedAt === 'number'
            ? s.updatedAt
            : Date.parse(String(s.updatedAt || s.createdAt || ''))
        const time = Number.isFinite(rawTs) ? rawTs : 0
        let it = recentActivityCache.get(id)
        if (it) {
          it.label = label
          it.kind = kind
          it.time = time
        } else {
          it = { id, label, kind, time }
          recentActivityCache.set(id, it)
        }
        items.push(it)
      }
    }
    return items.slice(0, 5)
  })

  const pendingProposalsCount = createMemo(
    () => proposals().filter((p) => p.state === 'PROPOSED' || p.state.endsWith('_PENDING')).length,
  )

  const ringCircumference = 201.06
  const ringOffset = createMemo(() => {
    const pct = systemHealthPct()
    if (pct === null) return ringCircumference
    const clamped = Math.max(0, Math.min(100, pct))
    return ringCircumference * (1 - clamped / 100)
  })

  const serverLabel = () => resolveServerHost('same-origin')

  const WorkContent = () => (
    <div
      style={{
        flex: '1',
        background: 'var(--bg-canvas)',
        display: 'flex',
        'flex-direction': 'column',
        overflow: 'hidden',
        'min-height': '0',
        height: '100%',
      }}
    >
      {/* UNDERLINE SEGMENTED SUBTAB BAR (Compact Chrome, Zero Pill Clutter) */}
      <div
        role="tablist"
        aria-label="Work workspace tools"
        style={{
          display: 'flex',
          gap: '2px',
          padding: '0 10px',
          'border-bottom': '1px solid var(--border)',
          background: 'var(--bg-app)',
          'flex-shrink': '0',
          'overflow-x': 'auto',
          'white-space': 'nowrap',
          'scrollbar-width': 'none',
        }}
      >
        <For each={filteredWorkSubTabs()}>
          {(tab) => {
            const active = () => activeSubTab() === tab.id
            return (
              <button
                type="button"
                role="tab"
                aria-selected={active()}
                onClick={() => setActiveSubTab(tab.id as any)}
                style={{
                  padding: '7px 11px',
                  'min-height': '34px',
                  background: 'transparent',
                  border: 'none',
                  'border-bottom': active() ? '2px solid var(--accent)' : '2px solid transparent',
                  color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                  'font-weight': active() ? '700' : '500',
                  'font-size': '12px',
                  cursor: 'pointer',
                  transition: 'color 0.15s ease, border-color 0.15s ease',
                  'white-space': 'nowrap',
                }}
              >
                {tab.label}
              </button>
            )
          }}
        </For>
      </div>
      {/* SUBTAB CONTENT */}
      <div
        style={{
          flex: '1',
          overflow: 'hidden',
          display: 'flex',
          'flex-direction': 'column',
          'min-height': '0',
        }}
      >
        {/* 1. CHAT WORKBENCH (Sessions + ChatView + ActivityPanel) */}
        <Show when={activeSubTab() === 'chat'}>
          <div
            style={{
              flex: '1',
              display: 'flex',
              overflow: 'hidden',
              'min-height': '0',
              position: 'relative',
            }}
          >
            {/* Desktop Session Sidebar */}
            <Show when={showSessions() && !isMobileScreen()}>
              <SessionList
                store={props.store}
                open={true}
                width={264}
                addWorkspaceOpen={addWorkspaceOpen()}
                onAddWorkspaceOpenChange={setAddWorkspaceOpen}
                workspacePathDraft={workspacePathDraft()}
                onWorkspacePathDraftChange={setWorkspacePathDraft}
              />
            </Show>
            {/* Mobile Session Drawer */}
            <Show when={showSessions() && isMobileScreen()}>
              <div
                role="presentation"
                class="mira-gold-drawer-sessions"
                onPointerDown={(e) => {
                  sessionsBackdropPointerDown = e.target === e.currentTarget
                }}
                onClick={(e) => {
                  if (sessionsBackdropPointerDown && e.target === e.currentTarget) {
                    setShowSessions(false)
                  }
                  sessionsBackdropPointerDown = false
                }}
                style={{
                  position: 'fixed',
                  inset: '0',
                  background: 'rgba(0, 0, 0, 0.7)',
                  'z-index': '980',
                  display: 'flex',
                }}
              >
                <div
                  role="presentation"
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    height: '100%',
                    'max-height': '100%',
                    overflow: 'hidden',
                    display: 'flex',
                    'flex-direction': 'column',
                    background: 'var(--bg-app)',
                    'border-right': '1px solid var(--border)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      padding: '8px 12px',
                      'border-bottom': '1px solid var(--border)',
                      background: 'var(--bg-canvas)',
                      'flex-shrink': '0',
                    }}
                  >
                    <span
                      style={{ 'font-size': '12px', 'font-weight': '700', color: 'var(--accent)' }}
                    >
                      Sessions
                    </span>
                    <button
                      type="button"
                      class="btn-touch"
                      aria-label="Close sessions drawer"
                      onClick={() => setShowSessions(false)}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--fg-muted)',
                        cursor: 'pointer',
                        width: '32px',
                        height: '32px',
                        display: 'grid',
                        'place-items': 'center',
                        'font-size': '16px',
                      }}
                    >
                      ✕
                    </button>
                  </div>
                  <div
                    style={{ flex: '1', 'min-height': '0', display: 'flex', overflow: 'hidden' }}
                  >
                    <SessionList
                      store={props.store}
                      open={true}
                      width={280}
                      addWorkspaceOpen={addWorkspaceOpen()}
                      onAddWorkspaceOpenChange={setAddWorkspaceOpen}
                      workspacePathDraft={workspacePathDraft()}
                      onWorkspacePathDraftChange={setWorkspacePathDraft}
                      onAfterSelect={() => setShowSessions(false)}
                    />
                  </div>
                </div>
              </div>
            </Show>
            {/* Full Featured ChatView */}
            <ChatView
              store={props.store}
              settings={props.settings}
              onPaletteOpen={() => window.dispatchEvent(new CustomEvent('mira:open-palette'))}
              sessionsOpen={showSessions()}
              onToggleSessions={() => setShowSessions((v) => !v)}
              workbenchOpen={workbench().open}
              workbenchTab={workbench().tab}
              onToggleWorkbench={(tab) => toggleWorkbench(tab)}
              activityOpen={showActivity()}
              onToggleActivity={() => toggleActivity()}
            />
            {/* Integrated Coding Workbench (Files / Changes / Terminal) */}
            <Show when={workbench().open}>
              <CodingWorkbenchPane
                store={props.store}
                tab={workbench().tab}
                onSelectTab={(tab) => toggleWorkbench(tab, true)}
                onClose={() => toggleWorkbench(undefined, false)}
                onOpenFullChanges={() => selectWorkspace('changes')}
                cwd={activeWorkspaceCwd()}
                projectId={
                  activeSession()?.projectId || props.store.selectedProjectId() || undefined
                }
                sessionId={props.store.state.currentId ?? undefined}
                globalSearch={searchQuery()}
                requestedPath={requestedExplorerPath()}
                onRequestedPathHandled={() => setRequestedExplorerPath(null)}
                isMobile={isMobileScreen()}
                onAttachToChat={(path) => {
                  const cur = props.store.input()
                  const prefix = cur && !/\s$/.test(cur) ? ' ' : ''
                  props.store.setInput(`${cur}${prefix}@${path} `)
                  queueMicrotask(() => window.dispatchEvent(new CustomEvent('mira:focus-composer')))
                  toast.info(`Attached @${path} to Chat`)
                }}
              />
            </Show>
            {/* Activity & Governance Panel */}
            <Show when={showActivity()}>
              <Show
                when={!isMobileScreen()}
                fallback={
                  <div
                    role="presentation"
                    onClick={() => toggleActivity(false)}
                    style={{
                      position: 'fixed',
                      inset: '0',
                      background: 'rgba(0, 0, 0, 0.7)',
                      'z-index': '980',
                      display: 'flex',
                      'justify-content': 'flex-end',
                    }}
                  >
                    <div
                      role="presentation"
                      onClick={(e) => e.stopPropagation()}
                      style={{ height: '100%', display: 'flex' }}
                    >
                      <ActivityPanel
                        store={props.store}
                        collapsed={false}
                        onToggle={() => toggleActivity(false)}
                        width={300}
                      />
                    </div>
                  </div>
                }
              >
                <ActivityPanel
                  store={props.store}
                  collapsed={false}
                  onToggle={() => toggleActivity(false)}
                  width={320}
                />
              </Show>
            </Show>
          </div>
        </Show>
        {/* 2. BRIO SCORING */}
        <Show when={activeSubTab() === 'brio'}>
          <div style={{ flex: '1', overflow: 'auto', display: 'flex', 'flex-direction': 'column' }}>
            <LazyBoundary
              label="Brio"
              fallback={
                <div style={{ padding: '24px', color: 'var(--fg-muted)' }}>Loading Brio…</div>
              }
            >
              <BrioPage />
            </LazyBoundary>
          </div>
        </Show>
        {/* 3. TERMINAL */}
        <Show when={activeSubTab() === 'terminal'}>
          <div
            style={{
              flex: '1',
              display: 'flex',
              'flex-direction': 'column',
              padding: isMobileScreen() ? '8px' : '14px',
              'min-height': '0',
            }}
          >
            <TerminalView
              open={activeSubTab() === 'terminal'}
              cwd={activeWorkspaceCwd() || activeSession()?.cwd || undefined}
              projectId={activeSession()?.projectId || props.store.selectedProjectId() || undefined}
            />
          </div>
        </Show>
        {/* 4. AGENTS */}
        <Show when={activeSubTab() === 'agents'}>
          <div
            style={{
              flex: '1',
              overflow: 'auto',
              padding: isMobileScreen() ? '12px' : '20px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                'flex-wrap': 'wrap',
                gap: '8px',
              }}
            >
              <div>
                <div style={{ 'font-size': '16px', 'font-weight': '700', color: 'var(--fg)' }}>
                  Registered Agents (<span class="tabular-nums">{filteredAgents().length}</span>)
                </div>
                <div style={{ 'font-size': '12px', color: 'var(--fg-subtle)' }}>
                  Live backend agent definitions and tool capabilities.
                </div>
              </div>
            </div>
            <Show when={!initialLoaded() && loadingState()}>
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': isMobileScreen() ? '1fr' : 'repeat(2, 1fr)',
                  gap: '12px',
                }}
              >
                <div class="skeleton" style={{ height: '110px' }} />
                <div class="skeleton" style={{ height: '110px' }} />
              </div>
            </Show>
            <Show when={initialLoaded() && filteredAgents().length === 0}>
              <div
                class="card"
                style={{
                  padding: '24px',
                  'text-align': 'center',
                  color: 'var(--fg-muted)',
                  'font-size': '13px',
                }}
              >
                {searchQuery().trim()
                  ? `No agents match "${searchQuery().trim()}".`
                  : 'No backend agents reported. Click Sync in the header to retry.'}
              </div>
            </Show>
            <div
              style={{
                display: 'grid',
                'grid-template-columns': isMobileScreen()
                  ? '1fr'
                  : 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: '12px',
              }}
            >
              <For each={filteredAgents()}>
                {(agent) => (
                  <div
                    style={{
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                      'border-radius': '10px',
                      padding: '14px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        gap: '8px',
                      }}
                    >
                      <div
                        style={{
                          'font-weight': '700',
                          color: 'var(--accent)',
                          'font-size': '14px',
                        }}
                      >
                        {agent.name}
                      </div>
                      <Show when={agent.permissions}>
                        <span
                          style={{
                            'font-family': 'var(--font-mono)',
                            'font-size': '10.5px',
                            color: 'var(--fg-muted)',
                            background: 'var(--bg-app)',
                            border: '1px solid var(--border)',
                            padding: '2px 6px',
                            'border-radius': '4px',
                          }}
                        >
                          {agent.permissions}
                        </span>
                      </Show>
                    </div>
                    <div
                      style={{
                        'font-size': '12px',
                        color: 'var(--fg-muted)',
                        'line-height': '1.45',
                      }}
                    >
                      {agent.description || 'Agent persona configured on server.'}
                    </div>
                    <Show when={Array.isArray(agent.tools) && agent.tools.length > 0}>
                      <div
                        style={{
                          display: 'flex',
                          gap: '6px',
                          'flex-wrap': 'wrap',
                          'margin-top': '2px',
                        }}
                      >
                        <For each={agent.tools}>
                          {(tool) => (
                            <span
                              style={{
                                background: 'var(--bg-app)',
                                border: '1px solid var(--border)',
                                color: 'var(--accent-strong)',
                                padding: '2px 6px',
                                'border-radius': '4px',
                                'font-size': '10.5px',
                                'font-family': 'var(--font-mono)',
                              }}
                            >
                              {tool}
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
        {/* 5. TOOLS */}
        <Show when={activeSubTab() === 'tools'}>
          <div
            style={{
              flex: '1',
              overflow: 'auto',
              padding: isMobileScreen() ? '12px' : '20px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                'flex-wrap': 'wrap',
                gap: '8px',
              }}
            >
              <div>
                <div style={{ 'font-size': '16px', 'font-weight': '700', color: 'var(--fg)' }}>
                  Registered Tools (<span class="tabular-nums">{filteredTools().length}</span>)
                </div>
                <div style={{ 'font-size': '12px', color: 'var(--fg-subtle)' }}>
                  Live server capabilities available to agents.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCheckGuardrailModal(true)}
                style={{
                  background: 'var(--bg-hover)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                  padding: '7px 12px',
                  'border-radius': '8px',
                  'font-size': '12px',
                  'font-weight': '600',
                  cursor: 'pointer',
                  'min-height': '36px',
                }}
              >
                Test Guardrail
              </button>
            </div>
            <Show when={initialLoaded() && filteredTools().length === 0}>
              <div
                class="card"
                style={{
                  padding: '24px',
                  'text-align': 'center',
                  color: 'var(--fg-muted)',
                  'font-size': '13px',
                }}
              >
                {searchQuery().trim()
                  ? `No tools match "${searchQuery().trim()}".`
                  : 'No tools reported by server.'}
              </div>
            </Show>
            <div
              style={{
                display: 'grid',
                'grid-template-columns': isMobileScreen()
                  ? '1fr'
                  : 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: '10px',
              }}
            >
              <For each={filteredTools()}>
                {(tool) => (
                  <div
                    style={{
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                      'border-radius': '10px',
                      padding: '13px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                      }}
                    >
                      <span
                        style={{
                          'font-weight': '700',
                          color: 'var(--accent)',
                          'font-family': 'var(--font-mono)',
                          'font-size': '12.5px',
                        }}
                      >
                        {tool.name}
                      </span>
                      <span
                        style={{
                          'font-size': '10.5px',
                          color: 'var(--fg-subtle)',
                          'font-family': 'var(--font-mono)',
                        }}
                      >
                        Ready
                      </span>
                    </div>
                    <div
                      style={{
                        'font-size': '11.5px',
                        color: 'var(--fg-muted)',
                        'line-height': '1.45',
                      }}
                    >
                      {tool.description || 'Server capability handler.'}
                    </div>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
        {/* 6. FILES (Interactive Tree Explorer, Preview, Git Badges, Chat @Attach, Editor) */}
        <Show when={activeSubTab() === 'files'}>
          <div
            style={{
              flex: '1',
              overflow: 'hidden',
              display: 'flex',
              'flex-direction': 'column',
              'min-height': '0',
            }}
          >
            <WorkspaceExplorer
              cwd={activeWorkspaceCwd()}
              sessionId={props.store.state.currentId ?? undefined}
              globalSearch={searchQuery()}
              requestedPath={requestedExplorerPath()}
              onRequestedPathHandled={() => setRequestedExplorerPath(null)}
              isMobile={isMobileScreen()}
              onAttachToChat={(path) => {
                const cur = props.store.input()
                const prefix = cur && !/\s$/.test(cur) ? ' ' : ''
                props.store.setInput(`${cur}${prefix}@${path} `)
                selectWorkspace('work', 'chat')
                queueMicrotask(() => window.dispatchEvent(new CustomEvent('mira:focus-composer')))
                toast.info(`Attached @${path} to Chat`)
              }}
              onOpenChanges={() => selectWorkspace('changes')}
            />
          </div>
        </Show>
      </div>
    </div>
  )

  return (
    <div
      style={{
        display: 'flex',
        'min-height': '100vh',
        height: '100dvh',
        width: '100vw',
        overflow: 'hidden',
        background: 'var(--bg-app)',
        color: 'var(--fg)',
        'font-family': 'var(--font-sans)',
        position: 'relative',
      }}
    >
      {/* MOBILE DRAWER */}
      <Show when={isMobileScreen() && isMobileMenuOpen()}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          onClick={() => setIsMobileMenuOpen(false)}
          style={{
            position: 'fixed',
            inset: '0',
            background: 'rgba(0, 0, 0, 0.72)',
            'backdrop-filter': 'blur(4px)',
            'z-index': '1000',
            display: 'flex',
          }}
        >
          <div
            role="presentation"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '276px',
              height: '100%',
              background: 'var(--bg-canvas)',
              'border-right': '1px solid var(--border)',
              display: 'flex',
              'flex-direction': 'column',
              padding: '16px 14px',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                'border-bottom': '1px solid var(--border)',
                'padding-bottom': '12px',
              }}
            >
              <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                <div
                  style={{
                    'font-size': '19px',
                    'font-weight': '900',
                    color: 'var(--accent)',
                    'letter-spacing': '0.06em',
                  }}
                >
                  MIRA
                </div>
                <span style={{ 'font-size': '11px', color: 'var(--fg-muted)' }}>Platform</span>
              </div>
              <button
                type="button"
                aria-label="Close navigation menu"
                onClick={() => setIsMobileMenuOpen(false)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--fg-muted)',
                  'font-size': '20px',
                  cursor: 'pointer',
                  'min-height': '44px',
                  'min-width': '44px',
                  display: 'grid',
                  'place-items': 'center',
                }}
              >
                ✕
              </button>
            </div>

            <div style={{ 'padding-bottom': '8px', 'border-bottom': '1px solid var(--border)' }}>
              <HeaderModelSelector settings={props.settings} />
            </div>

            <nav
              aria-label="Primary workspaces"
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
                flex: '1',
                overflow: 'auto',
              }}
            >
              <For each={filteredNavItems()}>
                {(item) => {
                  const active = () => currentWorkspace() === item.id
                  return (
                    <button
                      type="button"
                      onClick={() => selectWorkspace(item.id)}
                      aria-current={active() ? 'page' : undefined}
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        padding: '10px 12px',
                        'border-radius': '10px',
                        border: active()
                          ? '1px solid var(--accent-border)'
                          : '1px solid transparent',
                        background: active() ? 'var(--accent-soft)' : 'transparent',
                        color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                        'font-size': '13.5px',
                        'font-weight': active() ? '700' : '500',
                        cursor: 'pointer',
                        'min-height': '44px',
                        'text-align': 'left',
                      }}
                    >
                      <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
                        <NavIcon name={item.id} size={17} />
                        <span>{item.label}</span>
                      </div>
                      <Show
                        when={item.id === 'evolution' && pendingProposalsCount() > 0 && !active()}
                      >
                        <span
                          class="tabular-nums"
                          style={{
                            background: 'var(--accent-soft)',
                            color: 'var(--accent)',
                            'font-size': '11px',
                            'font-weight': '700',
                            padding: '1px 7px',
                            'border-radius': '9px',
                          }}
                        >
                          {pendingProposalsCount()}
                        </span>
                      </Show>
                      <Show when={active()}>
                        <span style={{ 'font-size': '14px', 'font-weight': '800' }}>›</span>
                      </Show>
                    </button>
                  )
                }}
              </For>
            </nav>

            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
                'padding-top': '10px',
                'border-top': '1px solid var(--border)',
              }}
            >
              <UXModeSwitcher compact />
              <div
                role="radiogroup"
                aria-label="Color theme"
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
                  gap: '3px',
                  padding: '3px',
                  background: 'var(--bg-app)',
                  border: '1px solid var(--border)',
                  'border-radius': 'var(--r-md)',
                }}
              >
                <For each={themeOptions}>
                  {(opt) => {
                    const active = () => props.settings.state.theme === opt.id
                    return (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={active() ? 'true' : 'false'}
                        onClick={() => props.settings.setTheme(opt.id)}
                        style={{
                          padding: '4px 6px',
                          'border-radius': 'calc(var(--r-md) - 3px)',
                          border: active()
                            ? '1px solid var(--accent-border)'
                            : '1px solid transparent',
                          background: active() ? 'var(--bg-surface)' : 'transparent',
                          color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                          'font-size': 'var(--fs-2xs)',
                          'font-weight': active() ? '700' : '500',
                          cursor: 'pointer',
                        }}
                      >
                        {opt.label}
                      </button>
                    )
                  }}
                </For>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsMobileMenuOpen(false)
                  window.dispatchEvent(new CustomEvent('mira:open-palette'))
                }}
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--fg)',
                  padding: '10px 12px',
                  'border-radius': '10px',
                  'font-size': '12.5px',
                  'font-weight': '600',
                  cursor: 'pointer',
                  'text-align': 'left',
                }}
              >
                Command Palette (⌘K)
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsMobileMenuOpen(false)
                  window.dispatchEvent(new CustomEvent('mira:open-connect'))
                }}
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--accent)',
                  padding: '10px 12px',
                  'border-radius': '10px',
                  'font-size': '12.5px',
                  'font-weight': '600',
                  cursor: 'pointer',
                  'text-align': 'left',
                }}
              >
                Provider Connections
              </button>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileMenuOpen(false)
                    void loadAllRealData()
                  }}
                  style={{
                    flex: '1',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--fg-muted)',
                    padding: '9px 10px',
                    'border-radius': '10px',
                    'font-size': '12px',
                    'font-weight': '600',
                    cursor: 'pointer',
                  }}
                >
                  ↻ Sync
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileMenuOpen(false)
                    window.dispatchEvent(new CustomEvent('mira:open-settings'))
                  }}
                  style={{
                    flex: '1',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--fg-muted)',
                    padding: '9px 10px',
                    'border-radius': '10px',
                    'font-size': '12px',
                    'font-weight': '600',
                    cursor: 'pointer',
                  }}
                >
                  Settings
                </button>
              </div>
            </div>
          </div>
        </div>
      </Show>

      {/* 1. DESKTOP LEFT SIDEBAR NAVIGATION */}
      <Show when={!isMobileScreen()}>
        <aside
          aria-label="Primary navigation"
          style={{
            width: navCollapsed() ? '66px' : '204px',
            'flex-shrink': '0',
            background: 'var(--bg-canvas)',
            'border-right': '1px solid var(--border)',
            display: 'flex',
            'flex-direction': 'column',
            padding: navCollapsed() ? '12px 8px' : '14px 12px',
            gap: '12px',
            'user-select': 'none',
            transition: 'width 0.16s ease, padding 0.16s ease',
          }}
        >
          {/* Brand Monogram Header + Collapse Toggle */}
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': navCollapsed() ? 'center' : 'space-between',
              gap: '6px',
              padding: navCollapsed() ? '2px 0 12px' : '4px 4px 12px',
              'border-bottom': '1px solid var(--border)',
              'flex-direction': navCollapsed() ? 'column' : 'row',
            }}
          >
            <button
              type="button"
              onClick={() => selectWorkspace('work', 'chat')}
              title="Go to Mira Chat"
              aria-label="Go to Mira Chat"
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '10px',
                padding: '2px',
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
                'text-align': 'left',
              }}
            >
              <svg width="30" height="24" viewBox="0 0 54 42" fill="none" aria-hidden="true">
                <defs>
                  <linearGradient id="miraGold" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stop-color="#FCE183" />
                    <stop offset="50%" stop-color="#E5B842" />
                    <stop offset="100%" stop-color="#C5962B" />
                  </linearGradient>
                </defs>
                <path
                  d="M4 38 L16 4 L27 28 L38 4 L50 38"
                  stroke="url(#miraGold)"
                  stroke-width="5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                <path
                  d="M12 38 L22 14 L27 24 L32 14 L42 38"
                  stroke="url(#miraGold)"
                  stroke-width="3"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  opacity="0.8"
                />
              </svg>
              <Show when={!navCollapsed()}>
                <div>
                  <div
                    style={{
                      'font-size': '16px',
                      'font-weight': '900',
                      'letter-spacing': '0.08em',
                      color: 'var(--accent)',
                      'line-height': '1.1',
                    }}
                  >
                    MIRA
                  </div>
                  <div
                    style={{ 'font-size': '10px', color: 'var(--fg-subtle)', 'font-weight': '500' }}
                  >
                    Autonomous AI
                  </div>
                </div>
              </Show>
            </button>
            <button
              type="button"
              onClick={toggleNavCollapsed}
              aria-label={navCollapsed() ? 'Expand navigation rail' : 'Collapse navigation rail'}
              title={navCollapsed() ? 'Expand sidebar' : 'Compact sidebar'}
              style={{
                width: '26px',
                height: '26px',
                display: 'grid',
                'place-items': 'center',
                background: 'transparent',
                border: '1px solid var(--border)',
                'border-radius': '6px',
                color: 'var(--fg-subtle)',
                cursor: 'pointer',
                'flex-shrink': '0',
                'font-size': '11px',
              }}
            >
              {navCollapsed() ? '›' : '‹'}
            </button>
          </div>

          {/* Navigation List */}
          <nav
            aria-label="Workspaces"
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: '4px',
              flex: '1',
              overflow: 'auto',
            }}
          >
            <For each={filteredNavItems()}>
              {(item) => {
                const active = () => currentWorkspace() === item.id
                return (
                  <button
                    type="button"
                    onClick={() => selectWorkspace(item.id)}
                    aria-current={active() ? 'page' : undefined}
                    aria-label={item.label}
                    title={`${item.label} — ${item.desc}`}
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': navCollapsed() ? 'center' : 'space-between',
                      padding: navCollapsed() ? '9px' : '8px 11px',
                      'border-radius': '9px',
                      border: active() ? '1px solid var(--accent-border)' : '1px solid transparent',
                      background: active() ? 'var(--accent-soft)' : 'transparent',
                      color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                      'font-size': '13px',
                      'font-weight': active() ? '700' : '500',
                      cursor: 'pointer',
                      transition:
                        'background 0.14s ease, color 0.14s ease, border-color 0.14s ease',
                      'text-align': 'left',
                      'min-height': '38px',
                      position: 'relative',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '10px',
                        'justify-content': navCollapsed() ? 'center' : 'flex-start',
                      }}
                    >
                      <NavIcon name={item.id} size={17} />
                      <Show when={!navCollapsed()}>
                        <span>{item.label}</span>
                      </Show>
                    </div>
                    <Show
                      when={item.id === 'evolution' && pendingProposalsCount() > 0 && !active()}
                    >
                      <span
                        class="tabular-nums"
                        style={{
                          background: 'var(--accent-soft)',
                          color: 'var(--accent)',
                          'font-size': '10px',
                          'font-weight': '700',
                          padding: navCollapsed() ? '0 4px' : '1px 6px',
                          'border-radius': '6px',
                          position: navCollapsed() ? 'absolute' : 'static',
                          top: navCollapsed() ? '4px' : undefined,
                          right: navCollapsed() ? '4px' : undefined,
                        }}
                      >
                        {pendingProposalsCount()}
                      </span>
                    </Show>
                  </button>
                )
              }}
            </For>
          </nav>

          {/* Compact Bottom Rail Utility */}
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': navCollapsed() ? 'center' : 'space-between',
              gap: '6px',
              'padding-top': '10px',
              'border-top': '1px solid var(--border)',
            }}
          >
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('mira:open-palette'))}
              aria-label="Open command palette"
              title="Command Palette (⌘K)"
              style={{
                flex: navCollapsed() ? undefined : '1',
                width: navCollapsed() ? '38px' : undefined,
                height: '34px',
                padding: navCollapsed() ? '0' : '0 10px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--fg-muted)',
                'border-radius': '8px',
                'font-size': '12px',
                'font-weight': '600',
                cursor: 'pointer',
                display: 'inline-flex',
                'align-items': 'center',
                'justify-content': navCollapsed() ? 'center' : 'space-between',
              }}
            >
              <Show when={!navCollapsed()}>
                <span>Commands</span>
              </Show>
              <span class="kbd" style={{ 'font-size': '10.5px' }}>
                ⌘K
              </span>
            </button>
          </div>
        </aside>
      </Show>

      {/* 2. MAIN CONTENT AREA */}
      <div
        style={{
          flex: '1',
          display: 'flex',
          'flex-direction': 'column',
          'min-width': '0',
          height: '100%',
          position: 'relative',
        }}
      >
        {/* TOP HEADER BAR */}
        <header
          class="mira-gold-header"
          style={{
            height: '50px',
            'flex-shrink': '0',
            'border-bottom': '1px solid var(--border)',
            background: 'var(--bg-app)',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            padding: isMobileScreen() ? '0 10px' : '0 16px',
            gap: isMobileScreen() ? '8px' : '10px',
          }}
        >
          {/* Mobile Menu Trigger */}
          <Show when={isMobileScreen()}>
            <button
              type="button"
              onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen())}
              aria-label="Open navigation menu"
              aria-expanded={isMobileMenuOpen() ? 'true' : 'false'}
              style={{
                display: 'grid',
                'place-items': 'center',
                width: '44px',
                height: '44px',
                'border-radius': '10px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-strong)',
                color: 'var(--accent)',
                cursor: 'pointer',
                'flex-shrink': '0',
              }}
            >
              <NavIcon name="menu" size={18} />
            </button>
          </Show>

          {/* Unified Search + Command Palette Bar */}
          <div
            data-slot="global-search-root"
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: '8px',
              flex: '1',
              'min-width': '0',
              'max-width': isMobileScreen() ? '100%' : '440px',
              position: 'relative',
            }}
          >
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '8px',
                background: 'var(--bg-surface)',
                border:
                  searchOpen() && searchQuery().trim()
                    ? '1px solid var(--accent-border)'
                    : '1px solid var(--border-strong)',
                'border-radius': '9px',
                padding: '4px 6px 4px 10px',
                flex: '1',
                'min-width': '0',
                color: 'var(--fg-muted)',
                'min-height': '34px',
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
                style={{ 'flex-shrink': '0', opacity: '0.65' }}
              >
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.3-4.3" />
              </svg>
              <input
                ref={searchInputRef}
                id="mira-global-search"
                type="search"
                role="combobox"
                aria-label="Search sessions, files, agents, tools, and commands"
                aria-expanded={searchOpen() && Boolean(searchQuery().trim()) ? 'true' : 'false'}
                aria-controls="mira-global-search-results"
                aria-activedescendant={
                  searchOpen() && globalSearchResults()[searchActiveIdx()]
                    ? `global-search-opt-${searchActiveIdx()}`
                    : undefined
                }
                placeholder={
                  isMobileScreen() ? 'Search Mira…' : 'Search sessions, files, /cmds, >views… (/)'
                }
                value={searchQuery()}
                onFocus={() => {
                  void ensureSearchFiles()
                  if (searchQuery().trim()) setSearchOpen(true)
                }}
                onInput={(e) => {
                  const val = e.currentTarget.value
                  setSearchQuery(val)
                  setSearchActiveIdx(0)
                  setSearchOpen(Boolean(val.trim()))
                  if (val.trim()) void ensureSearchFiles()
                }}
                onKeyDown={handleGlobalSearchKeyDown}
                style={{
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  color: 'var(--fg)',
                  width: '100%',
                  'font-size': '12.5px',
                }}
              />
              <Show when={searchQuery()}>
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchQuery('')
                    setSearchActiveIdx(0)
                    setSearchOpen(false)
                    searchInputRef?.focus()
                  }}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--fg-muted)',
                    cursor: 'pointer',
                    padding: '2px 4px',
                    'border-radius': '4px',
                    'font-size': '12px',
                    'line-height': '1',
                    'flex-shrink': '0',
                  }}
                >
                  ✕
                </button>
              </Show>
              <Show when={!isMobileScreen() && !searchQuery()}>
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen(false)
                    window.dispatchEvent(
                      new CustomEvent('mira:open-palette', {
                        detail: { initialQuery: searchQuery().trim() },
                      }),
                    )
                  }}
                  aria-label="Open command palette"
                  title="Command Palette (⌘K)"
                  style={{
                    display: 'inline-flex',
                    'align-items': 'center',
                    background: 'var(--bg-app)',
                    border: '1px solid var(--border)',
                    color: 'var(--fg-subtle)',
                    padding: '2px 6px',
                    'border-radius': '5px',
                    'font-size': '10.5px',
                    'font-weight': '600',
                    'font-family': 'var(--font-mono)',
                    cursor: 'pointer',
                    'flex-shrink': '0',
                  }}
                >
                  ⌘K
                </button>
              </Show>
            </div>

            <Show when={searchOpen() && searchQuery().trim()}>
              <div
                ref={searchListRef}
                id="mira-global-search-results"
                role="listbox"
                aria-label="Global search results"
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  left: '0',
                  right: '0',
                  background: 'var(--bg-canvas)',
                  border: '1px solid var(--border-strong)',
                  'border-radius': 'var(--r-lg)',
                  'box-shadow': 'var(--shadow-pop)',
                  'z-index': '400',
                  'max-height': 'min(400px, 65vh)',
                  display: 'flex',
                  'flex-direction': 'column',
                  overflow: 'hidden',
                }}
              >
                <Show
                  when={globalSearchResults().length > 0}
                  fallback={
                    <div
                      style={{
                        padding: '16px 14px',
                        'text-align': 'center',
                        'font-size': '12.5px',
                        color: 'var(--fg-muted)',
                      }}
                    >
                      {searchFilesLoading()
                        ? 'Indexing workspace files…'
                        : `No matches for "${searchQuery().trim()}". Try ⌘K for full palette.`}
                    </div>
                  }
                >
                  <div
                    style={{
                      overflow: 'auto',
                      padding: '6px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '2px',
                    }}
                  >
                    <For each={globalSearchResults()}>
                      {(item, i) => {
                        const active = () => searchActiveIdx() === i()
                        return (
                          <button
                            id={`global-search-opt-${i()}`}
                            type="button"
                            role="option"
                            data-search-idx={i()}
                            aria-selected={active() ? 'true' : 'false'}
                            onMouseEnter={() => setSearchActiveIdx(i())}
                            onClick={() => activateSearchResult(item)}
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '10px',
                              padding: '7px 10px',
                              'border-radius': 'var(--r-md)',
                              border: active()
                                ? '1px solid var(--accent-border)'
                                : '1px solid transparent',
                              background: active() ? 'var(--accent-soft)' : 'transparent',
                              color: 'var(--fg)',
                              cursor: 'pointer',
                              'text-align': 'left',
                              width: '100%',
                            }}
                          >
                            <span
                              style={{
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '1px',
                                'min-width': '0',
                                flex: '1',
                              }}
                            >
                              <span
                                style={{
                                  'font-size': '12.5px',
                                  'font-weight': '600',
                                  'font-family':
                                    item.kind === 'file' ||
                                    item.kind === 'command' ||
                                    item.kind === 'tool'
                                      ? 'var(--font-mono)'
                                      : 'var(--font-sans)',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                  'white-space': 'nowrap',
                                }}
                              >
                                {item.title}
                              </span>
                              <Show when={item.subtitle}>
                                <span
                                  style={{
                                    'font-size': '11px',
                                    color: 'var(--fg-subtle)',
                                    overflow: 'hidden',
                                    'text-overflow': 'ellipsis',
                                    'white-space': 'nowrap',
                                  }}
                                >
                                  {item.subtitle}
                                </span>
                              </Show>
                            </span>
                            <span
                              style={{
                                'font-size': '10.5px',
                                'font-family': 'var(--font-mono)',
                                color: 'var(--fg-faint)',
                                'flex-shrink': '0',
                              }}
                            >
                              {item.category}
                            </span>
                          </button>
                        )
                      }}
                    </For>
                  </div>
                </Show>
                <div
                  style={{
                    padding: '6px 10px',
                    'border-top': '1px solid var(--border)',
                    'font-size': '10.5px',
                    color: 'var(--fg-faint)',
                    display: 'flex',
                    'align-items': 'center',
                    gap: '8px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span>
                    <span class="kbd">↑↓</span> navigate
                  </span>
                  <span>·</span>
                  <span>
                    <span class="kbd">↵</span> open
                  </span>
                  <span>·</span>
                  <span>
                    <span class="kbd">Esc</span> clear
                  </span>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => {
                      const q = searchQuery().trim()
                      setSearchOpen(false)
                      window.dispatchEvent(
                        new CustomEvent('mira:open-palette', {
                          detail: { initialQuery: q },
                        }),
                      )
                    }}
                    style={{
                      padding: '2px 6px',
                      'min-height': '22px',
                      'font-size': '10.5px',
                      color: 'var(--accent)',
                    }}
                  >
                    Full Palette (⌘K)
                  </button>
                  <span style={{ 'margin-left': 'auto', 'font-family': 'var(--font-mono)' }}>
                    {globalSearchResults().length} matches
                  </span>
                </div>
              </div>
            </Show>
          </div>

          {/* Model Selector anchored consistently across all desktop views */}
          <Show when={!isMobileScreen()}>
            <HeaderModelSelector
              settings={props.settings}
              activeSessionModel={
                props.store.state.sessions.find((s) => s.id === props.store.state.currentId)
                  ?.model || ''
              }
              onSelectModel={(id) => {
                const sid = props.store.state.currentId
                if (sid) void props.store.updateSession(sid, { model: id })
              }}
            />
          </Show>

          {/* Right Header Controls */}
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: isMobileScreen() ? '6px' : '8px',
              'flex-shrink': '0',
            }}
          >
            {/* Refresh Telemetry & Settings (Desktop) */}
            <Show when={!isMobileScreen()}>
              <button
                type="button"
                class="mira-header-icon-btn"
                onClick={loadAllRealData}
                disabled={loadingState()}
                aria-label="Sync system telemetry"
                title="Refresh workspace & gateway data"
                style={{
                  color: loadingState() ? 'var(--accent)' : 'var(--fg-muted)',
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                  style={{ animation: loadingState() ? 'spin 1s linear infinite' : 'none' }}
                >
                  <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                  <path d="M16 16h5v5" />
                </svg>
              </button>

              {/* Settings Trigger */}
              <button
                type="button"
                class="mira-header-icon-btn"
                onClick={() => window.dispatchEvent(new CustomEvent('mira:open-settings'))}
                aria-label="Open Settings"
                title="Mira Settings (⌘,)"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
              </button>
            </Show>

            {/* Evolution Proposals Bell (Expert mode only) */}
            <Show when={visibleWorkspaces(uxMode()).includes('evolution')}>
              <button
                type="button"
                class="mira-header-icon-btn"
                data-active={currentWorkspace() === 'evolution' ? 'true' : 'false'}
                onClick={() => selectWorkspace('evolution')}
                aria-label={`View evolution proposals (${pendingProposalsCount()} pending)`}
                title="Evolution proposals & approvals"
                style={{
                  position: 'relative',
                  color: 'var(--accent)',
                }}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                  <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                </svg>
                <Show when={pendingProposalsCount() > 0}>
                  <span
                    class="tabular-nums"
                    style={{
                      position: 'absolute',
                      top: '-4px',
                      right: '-4px',
                      background: 'var(--danger)',
                      color: '#ffffff',
                      'font-size': '10px',
                      'font-weight': '800',
                      'min-width': '16px',
                      height: '16px',
                      padding: '0 4px',
                      'border-radius': '5px',
                      display: 'grid',
                      'place-items': 'center',
                      border: '2px solid var(--bg-app)',
                    }}
                  >
                    {pendingProposalsCount()}
                  </span>
                </Show>
              </button>
            </Show>

            {/* System Overview Drawer Toggle (Expert mode only) */}
            <Show when={telemetryDrawerEnabled(uxMode())}>
              <button
                type="button"
                class="mira-header-icon-btn"
                onClick={toggleRightSidebar}
                aria-label="Toggle System Overview panel"
                aria-expanded={isRightSidebarOpen() ? 'true' : 'false'}
                title="System Overview & Activity"
                style={{
                  background: isRightSidebarOpen() ? 'var(--accent)' : undefined,
                  color: isRightSidebarOpen() ? 'var(--on-accent)' : 'var(--accent)',
                }}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <rect width="18" height="18" x="3" y="3" rx="2" />
                  <path d="M15 3v18" />
                </svg>
              </button>
            </Show>

            {/* Account & Gateway Profile Menu + Active Interface Mode Pill */}
            <div
              data-slot="profile-menu-root"
              style={{
                position: 'relative',
                'flex-shrink': '0',
                display: 'flex',
                'align-items': 'center',
                gap: '6px',
              }}
            >
              <Show when={!isMobileScreen()}>
                <button
                  type="button"
                  onClick={() => setShowProfileMenu((v) => !v)}
                  aria-label={`Interface mode: ${UX_MODES.find((m) => m.id === uxMode())?.label ?? 'Standard'}`}
                  aria-expanded={showProfileMenu() ? 'true' : 'false'}
                  title="Switch interface complexity mode (Standard / Pro / Expert)"
                  style={{
                    height: '30px',
                    padding: '0 9px',
                    'border-radius': '8px',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    color: uxMode() === 'expert' ? 'var(--accent)' : 'var(--fg-muted)',
                    'font-size': '11.5px',
                    'font-weight': '600',
                    cursor: 'pointer',
                    'white-space': 'nowrap',
                  }}
                >
                  {UX_MODES.find((m) => m.id === uxMode())?.label ?? 'Standard'}
                </button>
              </Show>
              <button
                type="button"
                class="mira-header-icon-btn"
                onClick={() => setShowProfileMenu((v) => !v)}
                aria-label={`Account menu (${meDisplayName()})`}
                aria-expanded={showProfileMenu() ? 'true' : 'false'}
                title={isMeUnnamed() ? 'Set your name (/me)' : `Signed in as ${meDisplayName()}`}
                style={{
                  'border-radius': '50%',
                  overflow: 'hidden',
                  border: '2px solid var(--accent-strong)',
                  background: 'var(--grad-brand)',
                  color: 'var(--on-accent)',
                  'font-weight': '800',
                  'font-size': '13px',
                  padding: '0',
                }}
              >
                <span>{meInitials()}</span>
              </button>

              <Show when={showProfileMenu()}>
                <div
                  role="menu"
                  aria-label="Account menu"
                  style={{
                    position: 'absolute',
                    right: '0',
                    top: 'calc(100% + 8px)',
                    width: '248px',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-strong)',
                    'border-radius': '12px',
                    'box-shadow': 'var(--shadow-pop)',
                    padding: '8px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '4px',
                    'z-index': '1100',
                  }}
                >
                  <div
                    style={{
                      padding: '8px 10px',
                      'border-bottom': '1px solid var(--border)',
                      'margin-bottom': '4px',
                    }}
                  >
                    <div style={{ 'font-size': '13px', 'font-weight': '700', color: 'var(--fg)' }}>
                      {isMeUnnamed() ? 'User (unnamed)' : meDisplayName()}
                    </div>
                    <div
                      style={{
                        'font-size': '11px',
                        color: 'var(--fg-subtle)',
                        'font-family': 'var(--font-mono)',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                      }}
                    >
                      {serverLabel()}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowProfileMenu(false)
                      window.dispatchEvent(new CustomEvent('mira:open-me'))
                    }}
                    class="btn btn-ghost"
                    style={{
                      'justify-content': 'space-between',
                      padding: '8px 10px',
                      'font-size': '12.5px',
                      'border-radius': '8px',
                      color: isMeUnnamed() ? 'var(--accent)' : undefined,
                    }}
                  >
                    <span>My Profile (/me)</span>
                    <Show when={isMeUnnamed()}>
                      <span style={{ 'font-size': '11px', 'font-weight': '700' }}>Set name</span>
                    </Show>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowProfileMenu(false)
                      window.dispatchEvent(new CustomEvent('mira:open-connect'))
                    }}
                    class="btn btn-ghost"
                    style={{
                      'justify-content': 'flex-start',
                      padding: '8px 10px',
                      'font-size': '12.5px',
                      'border-radius': '8px',
                    }}
                  >
                    Provider Connections
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowProfileMenu(false)
                      window.dispatchEvent(new CustomEvent('mira:open-settings'))
                    }}
                    class="btn btn-ghost"
                    style={{
                      'justify-content': 'flex-start',
                      padding: '8px 10px',
                      'font-size': '12.5px',
                      'border-radius': '8px',
                    }}
                  >
                    Settings & Config
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowProfileMenu(false)
                      window.dispatchEvent(new CustomEvent('mira:open-trace'))
                    }}
                    class="btn btn-ghost"
                    style={{
                      'justify-content': 'flex-start',
                      padding: '8px 10px',
                      'font-size': '12.5px',
                      'border-radius': '8px',
                    }}
                  >
                    Trace Viewer
                  </button>
                  <div style={{ height: '1px', background: 'var(--border)', margin: '4px 0' }} />
                  <div
                    style={{
                      padding: '4px 6px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                    }}
                  >
                    <div
                      style={{
                        'font-size': '10.5px',
                        'font-weight': '600',
                        color: 'var(--fg-subtle)',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                      }}
                    >
                      Interface Mode
                    </div>
                    <UXModeSwitcher compact />
                    <div
                      style={{
                        'font-size': '10.5px',
                        'font-weight': '600',
                        color: 'var(--fg-subtle)',
                        'text-transform': 'uppercase',
                        'letter-spacing': '0.04em',
                        'margin-top': '2px',
                      }}
                    >
                      Appearance
                    </div>
                    <div
                      role="radiogroup"
                      aria-label="Color theme"
                      style={{
                        display: 'grid',
                        'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
                        gap: '3px',
                        padding: '3px',
                        background: 'var(--bg-app)',
                        border: '1px solid var(--border)',
                        'border-radius': 'var(--r-md)',
                      }}
                    >
                      <For each={themeOptions}>
                        {(opt) => {
                          const active = () => props.settings.state.theme === opt.id
                          return (
                            <button
                              type="button"
                              role="radio"
                              aria-checked={active() ? 'true' : 'false'}
                              onClick={() => props.settings.setTheme(opt.id)}
                              style={{
                                padding: '4px 6px',
                                'border-radius': 'calc(var(--r-md) - 3px)',
                                border: active()
                                  ? '1px solid var(--accent-border)'
                                  : '1px solid transparent',
                                background: active() ? 'var(--bg-surface)' : 'transparent',
                                color: active() ? 'var(--accent)' : 'var(--fg-muted)',
                                'font-size': 'var(--fs-2xs)',
                                'font-weight': active() ? '700' : '500',
                                cursor: 'pointer',
                              }}
                            >
                              {opt.label}
                            </button>
                          )
                        }}
                      </For>
                    </div>
                  </div>
                  <div style={{ height: '1px', background: 'var(--border)', margin: '4px 0' }} />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowProfileMenu(false)
                      toast.info('Disconnected session token')
                      window.dispatchEvent(new CustomEvent('mira:sign-out'))
                    }}
                    class="btn btn-ghost"
                    style={{
                      'justify-content': 'flex-start',
                      padding: '8px 10px',
                      'font-size': '12.5px',
                      color: 'var(--danger)',
                      'border-radius': '8px',
                    }}
                  >
                    Disconnect Server
                  </button>
                </div>
              </Show>
            </div>
          </div>
        </header>

        {/* WORKSPACE & OPTIONAL RIGHT OVERVIEW DRAWER */}
        <div
          style={{
            flex: '1',
            display: 'flex',
            overflow: 'hidden',
            background: 'var(--bg-app)',
            'margin-bottom': isMobileScreen() ? '56px' : '0',
            'min-height': '0',
          }}
        >
          {/* CENTER WORKSPACE */}
          <main
            style={{
              flex: '1',
              display: 'flex',
              'flex-direction': 'column',
              overflow: 'hidden',
              'min-width': '0',
              'min-height': '0',
            }}
          >
            <WorkspaceRouter
              workspace={currentWorkspace()}
              store={props.store}
              onOpenInChat={(id) => {
                void props.store.selectSession(id)
                setCurrentWorkspace('work')
                setActiveSubTab('chat')
              }}
              renderWork={() => <WorkContent />}
            />
          </main>

          {/* 3. ON-DEMAND RIGHT SIDEBAR (SYSTEM OVERVIEW - EXPERT MODE) */}
          <Show when={telemetryDrawerEnabled(uxMode()) && isRightSidebarOpen()}>
            <Show when={isMobileScreen()}>
              <div
                role="presentation"
                onClick={() => setIsRightSidebarOpen(false)}
                style={{
                  position: 'fixed',
                  inset: '0',
                  background: 'rgba(0, 0, 0, 0.65)',
                  'z-index': '890',
                }}
              />
            </Show>
            <aside
              aria-label="System overview"
              style={{
                width: isMobileScreen() ? '300px' : '280px',
                position: isMobileScreen() ? 'fixed' : 'relative',
                right: '0',
                top: isMobileScreen() ? '54px' : '0',
                bottom: isMobileScreen() ? '56px' : '0',
                'z-index': isMobileScreen() ? '900' : '1',
                'flex-shrink': '0',
                'border-left': '1px solid var(--border)',
                background: 'var(--bg-canvas)',
                display: 'flex',
                'flex-direction': 'column',
                padding: '14px',
                gap: '12px',
                overflow: 'auto',
                'box-shadow': isMobileScreen() ? 'var(--shadow-pop)' : 'none',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                }}
              >
                <span style={{ 'font-weight': '700', 'font-size': '13px', color: 'var(--fg)' }}>
                  System Overview
                </span>
                <button
                  type="button"
                  class="btn-touch"
                  onClick={() => setIsRightSidebarOpen(false)}
                  aria-label="Close System Overview"
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--fg-subtle)',
                    cursor: 'pointer',
                    width: '28px',
                    height: '28px',
                    display: 'grid',
                    'place-items': 'center',
                    'border-radius': '6px',
                  }}
                >
                  ✕
                </button>
              </div>

              {/* CARD 1: HEALTH & GATEWAY */}
              <div
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  'border-radius': '12px',
                  padding: '14px',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                  }}
                >
                  <span
                    style={{
                      'font-weight': '700',
                      'font-size': '12px',
                      color: 'var(--fg-muted)',
                      'text-transform': 'uppercase',
                      'letter-spacing': '0.04em',
                    }}
                  >
                    Runtime Health
                  </span>
                  <span
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '5px',
                      color: systemHealthPct() !== null ? 'var(--ok)' : 'var(--fg-subtle)',
                      'font-size': '11px',
                      'font-weight': '600',
                    }}
                  >
                    <span
                      style={{
                        width: '6px',
                        height: '6px',
                        'border-radius': '50%',
                        background: systemHealthPct() !== null ? 'var(--ok)' : 'var(--fg-subtle)',
                      }}
                    />
                    {systemHealthPct() !== null ? 'Live' : 'Pending'}
                  </span>
                </div>

                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: '10px',
                  }}
                >
                  <div
                    style={{
                      position: 'relative',
                      width: '78px',
                      height: '78px',
                      display: 'grid',
                      'place-items': 'center',
                      'flex-shrink': '0',
                    }}
                  >
                    <svg
                      width="78"
                      height="78"
                      viewBox="0 0 82 82"
                      style={{ transform: 'rotate(-90deg)' }}
                    >
                      <circle
                        cx="41"
                        cy="41"
                        r="32"
                        stroke="var(--bg-hover)"
                        stroke-width="7"
                        fill="none"
                      />
                      <circle
                        cx="41"
                        cy="41"
                        r="32"
                        stroke={
                          systemHealthPct() !== null
                            ? systemHealthPct()! >= 80
                              ? 'var(--ok)'
                              : 'var(--warn)'
                            : 'var(--border-strong)'
                        }
                        stroke-width="7"
                        fill="none"
                        stroke-dasharray="201.06"
                        stroke-dashoffset={String(ringOffset())}
                        stroke-linecap="round"
                      />
                    </svg>
                    <div style={{ position: 'absolute', 'text-align': 'center' }}>
                      <div
                        class="tabular-nums"
                        style={{
                          'font-size': '12.5px',
                          'font-weight': '800',
                          color: 'var(--fg)',
                          'line-height': '1.1',
                        }}
                      >
                        {systemHealthPct() !== null ? `${systemHealthPct()}%` : 'Unknown'}
                      </div>
                      <div style={{ 'font-size': '9.5px', color: 'var(--fg-subtle)' }}>Health</div>
                    </div>
                  </div>

                  <div
                    class="tabular-nums"
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                      'font-size': '11.5px',
                      flex: '1',
                    }}
                  >
                    <div style={{ display: 'flex', 'justify-content': 'space-between' }}>
                      <span style={{ color: 'var(--fg-subtle)' }}>Latency</span>
                      <span
                        style={{
                          'font-weight': '700',
                          color: 'var(--fg)',
                          'font-family': 'var(--font-mono)',
                        }}
                      >
                        {responseTimeMs() !== null
                          ? `${responseTimeMs()}ms`
                          : latencySec() !== null
                            ? `${latencySec()}s`
                            : '—'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', 'justify-content': 'space-between' }}>
                      <span style={{ color: 'var(--fg-subtle)' }}>Memory</span>
                      <span
                        style={{
                          'font-weight': '700',
                          color: 'var(--fg)',
                          'font-family': 'var(--font-mono)',
                        }}
                      >
                        {memoryUsageGb() !== null ? `${memoryUsageGb()} GB` : '—'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', 'justify-content': 'space-between' }}>
                      <span style={{ color: 'var(--fg-subtle)' }}>Requests</span>
                      <span
                        style={{
                          'font-weight': '700',
                          color: 'var(--fg)',
                          'font-family': 'var(--font-mono)',
                        }}
                      >
                        {gatewayHealth()?.gateway?.requests ?? '—'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* CARD 2: ACTIVE AGENTS */}
              <div
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  'border-radius': '12px',
                  padding: '14px',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                  }}
                >
                  <span style={{ 'font-weight': '700', 'font-size': '12.5px', color: 'var(--fg)' }}>
                    Agents (
                    <span class="tabular-nums">
                      {activeAgentsCount() !== null ? activeAgentsCount() : '—'}
                    </span>
                    )
                  </span>
                  <button
                    type="button"
                    onClick={() => selectWorkspace('work', 'agents')}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: '0',
                      'font-size': '11px',
                      color: 'var(--accent)',
                      cursor: 'pointer',
                      'font-weight': '600',
                    }}
                  >
                    View All →
                  </button>
                </div>

                <Show
                  when={realAgents().length > 0}
                  fallback={
                    <div
                      style={{ 'font-size': '11.5px', color: 'var(--fg-subtle)', padding: '4px 0' }}
                    >
                      No active backend agents loaded.
                    </div>
                  }
                >
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <For each={realAgents().slice(0, 4)}>
                      {(agent) => (
                        <div
                          style={{
                            padding: '6px 8px',
                            background: 'var(--bg-canvas)',
                            'border-radius': '8px',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <div
                            style={{
                              'font-size': '12px',
                              'font-weight': '600',
                              color: 'var(--accent)',
                            }}
                          >
                            {agent.name}
                          </div>
                          <div
                            style={{
                              'font-size': '10.5px',
                              color: 'var(--fg-subtle)',
                              overflow: 'hidden',
                              'text-overflow': 'ellipsis',
                              'white-space': 'nowrap',
                            }}
                          >
                            {agent.description || 'Configured persona'}
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              {/* CARD 3: RECENT ACTIVITY (100% Real Data) */}
              <div
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  'border-radius': '12px',
                  padding: '14px',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                  }}
                >
                  <span style={{ 'font-weight': '700', 'font-size': '12.5px', color: 'var(--fg)' }}>
                    Recent Activity
                  </span>
                  <button
                    type="button"
                    onClick={() => selectWorkspace('evolution')}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: '0',
                      'font-size': '11px',
                      color: 'var(--accent)',
                      cursor: 'pointer',
                      'font-weight': '600',
                    }}
                  >
                    Evolution →
                  </button>
                </div>

                <Show
                  when={recentActivityItems().length > 0}
                  fallback={
                    <div
                      style={{ 'font-size': '11.5px', color: 'var(--fg-subtle)', padding: '4px 0' }}
                    >
                      No recent audit, proposal, or session events recorded yet.
                    </div>
                  }
                >
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                    <For each={recentActivityItems()}>
                      {(item) => (
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
                            'font-size': '11px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              gap: '7px',
                              'min-width': '0',
                            }}
                          >
                            <span
                              style={{
                                width: '7px',
                                height: '7px',
                                'border-radius': '50%',
                                background:
                                  item.kind === 'ok'
                                    ? 'var(--ok)'
                                    : item.kind === 'warn'
                                      ? 'var(--warn)'
                                      : 'var(--accent)',
                                'flex-shrink': '0',
                              }}
                            />
                            <span
                              style={{
                                color: 'var(--fg)',
                                overflow: 'hidden',
                                'text-overflow': 'ellipsis',
                                'white-space': 'nowrap',
                              }}
                            >
                              {item.label}
                            </span>
                          </div>
                          <span
                            class="tabular-nums"
                            style={{
                              color: 'var(--fg-subtle)',
                              'flex-shrink': '0',
                              'font-family': 'var(--font-mono)',
                              'font-size': '10px',
                            }}
                          >
                            {item.time
                              ? new Date(item.time).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })
                              : '—'}
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </aside>
          </Show>
        </div>

        {/* MOBILE BOTTOM NAVIGATION BAR */}
        <Show when={isMobileScreen()}>
          <nav
            aria-label="Mobile navigation"
            style={{
              position: 'fixed',
              bottom: '0',
              left: '0',
              right: '0',
              height: '56px',
              background: 'var(--bg-canvas)',
              'border-top': '1px solid var(--border)',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-around',
              'z-index': '950',
              padding: '0 4px',
            }}
          >
            <For each={filteredMobileBottomNavItems()}>
              {(item) => {
                const active = () =>
                  item.id === 'menu' ? isMobileMenuOpen() : currentWorkspace() === item.id
                return (
                  <button
                    type="button"
                    aria-current={active() && item.id !== 'menu' ? 'page' : undefined}
                    onClick={() => {
                      if (item.id === 'menu') {
                        setIsMobileMenuOpen(!isMobileMenuOpen())
                      } else {
                        selectWorkspace(item.id)
                      }
                    }}
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      'align-items': 'center',
                      'justify-content': 'center',
                      background: 'transparent',
                      border: 'none',
                      color: active() ? 'var(--accent)' : 'var(--fg-subtle)',
                      'font-size': '10.5px',
                      'font-weight': active() ? '700' : '500',
                      cursor: 'pointer',
                      flex: '1',
                      height: '100%',
                      gap: '3px',
                    }}
                  >
                    <span style={{ position: 'relative', display: 'inline-flex' }}>
                      <NavIcon name={item.id} size={18} />
                      <Show when={item.id === 'evolution' && pendingProposalsCount() > 0}>
                        <span
                          class="tabular-nums"
                          aria-label={`${pendingProposalsCount()} pending`}
                          style={{
                            position: 'absolute',
                            top: '-6px',
                            right: '-10px',
                            'min-width': '16px',
                            height: '16px',
                            padding: '0 4px',
                            'border-radius': '8px',
                            background: 'var(--accent)',
                            color: 'var(--on-accent)',
                            'font-size': '10px',
                            'font-weight': '700',
                            'line-height': '16px',
                            'text-align': 'center',
                          }}
                        >
                          {pendingProposalsCount()}
                        </span>
                      </Show>
                    </span>
                    <span>{item.label}</span>
                  </button>
                )
              }}
            </For>
          </nav>
        </Show>
      </div>

      {/* GUARDRAIL TEST MODAL */}
      <Show when={showCheckGuardrailModal()}>
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="guardrail-modal-title"
          onClick={() => setShowCheckGuardrailModal(false)}
          style={{
            position: 'fixed',
            inset: '0',
            background: 'rgba(0, 0, 0, 0.72)',
            'backdrop-filter': 'blur(4px)',
            display: 'grid',
            'place-items': 'center',
            'z-index': '1000',
            padding: '16px',
          }}
        >
          <div
            role="presentation"
            onClick={(e) => e.stopPropagation()}
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--accent-border)',
              'border-radius': '14px',
              padding: isMobileScreen() ? '16px' : '22px',
              width: 'min(460px, calc(100vw - 32px))',
              'max-height': '90dvh',
              'box-shadow': 'var(--shadow-pop)',
              display: 'flex',
              'flex-direction': 'column',
              gap: '14px',
              'overflow-y': 'auto',
            }}
          >
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
              }}
            >
              <div
                id="guardrail-modal-title"
                style={{ 'font-size': '15px', 'font-weight': '800', color: 'var(--accent)' }}
              >
                Test Tool Guardrail
              </div>
              <button
                type="button"
                aria-label="Close guardrail dialog"
                onClick={() => setShowCheckGuardrailModal(false)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--fg-muted)',
                  'font-size': '18px',
                  cursor: 'pointer',
                  'min-height': '36px',
                  'min-width': '36px',
                  display: 'grid',
                  'place-items': 'center',
                }}
              >
                ✕
              </button>
            </div>
            <div>
              <label
                for="guardrail-tool-input"
                style={{ 'font-size': '11px', 'font-weight': '700', color: 'var(--fg-muted)' }}
              >
                Tool Name
              </label>
              <input
                id="guardrail-tool-input"
                type="text"
                value={guardrailToolInput()}
                onInput={(e) => setGuardrailToolInput(e.currentTarget.value)}
                placeholder="bash, edit, read, etc."
                style={{
                  width: '100%',
                  background: 'var(--bg-app)',
                  border: '1px solid var(--border)',
                  color: 'var(--fg)',
                  padding: '9px 10px',
                  'border-radius': '8px',
                  'margin-top': '6px',
                  'font-size': '13px',
                  'font-family': 'var(--font-mono)',
                }}
              />
            </div>
            <Show when={guardrailResult()}>
              <div
                style={{
                  background: 'var(--bg-app)',
                  border: '1px solid var(--border)',
                  padding: '10px 12px',
                  'border-radius': '8px',
                  'font-size': '12px',
                  color: 'var(--ok)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                {guardrailResult()}
              </div>
            </Show>
            <div style={{ display: 'flex', gap: '8px', 'justify-content': 'flex-end' }}>
              <button
                type="button"
                onClick={() => setShowCheckGuardrailModal(false)}
                style={{
                  background: 'transparent',
                  border: '1px solid var(--border)',
                  color: 'var(--fg-muted)',
                  padding: '8px 14px',
                  'border-radius': '8px',
                  'font-weight': '600',
                  cursor: 'pointer',
                  'min-height': '36px',
                }}
              >
                Close
              </button>
              <button
                type="button"
                onClick={handleTestGuardrail}
                style={{
                  background: 'var(--grad-brand)',
                  color: 'var(--on-accent)',
                  border: 'none',
                  padding: '8px 16px',
                  'border-radius': '8px',
                  'font-weight': '700',
                  cursor: 'pointer',
                  'min-height': '36px',
                }}
              >
                Evaluate
              </button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  )
}
