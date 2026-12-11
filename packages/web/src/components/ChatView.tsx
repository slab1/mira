import {
  For,
  Show,
  Switch,
  Match,
  createSignal,
  createEffect,
  createMemo,
  onMount,
  onCleanup,
  createResource,
} from 'solid-js'
import type { AppStore } from '../stores/app'
import type { SettingsStore } from '../stores/settings'
import type { Message, Job, ResearchMode, ResearchRunDTO, AttachmentPayload } from '../api/client'
import { api, sessionParentId, addPermissionRule } from '../api/client'
import { SlashAutocomplete, filterCommands } from './CommandPalette'
import { toast } from './Toast'
import { TurnList } from './SessionTurn'
import { PromptInput, type FilePill } from './PromptInput'
import {
  extractMessageDisplayText,
  findMissingKeyProvider,
  pickFirstConfiguredModel,
} from './promptHelpers'
import { BranchExplorerDrawer } from './BranchExplorerDrawer'
import { CheckpointDrawer } from './CheckpointDrawer'
import { ResearchTimeline } from './ResearchTimeline'

const EXAMPLE_PROMPTS = [
  "Explain this repo's architecture",
  'Write tests for the utils module',
  'Find and fix TODO comments',
]

const contentOf = (m: Message) => extractMessageDisplayText(m)

// ── Error recovery card ───────────────────────────────────────────────

function ErrorCard(props: { message: string; onRetry?: () => void; onDismiss: () => void }) {
  const missingProvider = () => {
    const m = /No API key configured for provider "([^"]+)"/i.exec(props.message)
    return m?.[1]
  }
  const isMissingKey = () => /no api key configured|NO_API_KEY/i.test(props.message)

  return (
    <div class="error-card" role="alert">
      <div class="error-card-title">
        {isMissingKey() ? 'Provider API key required' : 'Something went wrong'}
      </div>
      <div class="error-card-why">
        <strong>What happened:</strong> {props.message}
      </div>
      <div class="error-card-why">
        <strong>Why:</strong>{' '}
        {isMissingKey()
          ? 'No API key is configured for this model or provider yet. Connect a provider key or switch to a configured model.'
          : 'The request failed or the agent encountered an error. Check your connection and try again.'}
      </div>
      <div class="error-card-next">
        <Show when={isMissingKey()}>
          <button
            type="button"
            class="btn btn-solid"
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent('mira:open-connect', {
                  detail: missingProvider() ? { provider: missingProvider() } : undefined,
                }),
              )
              props.onDismiss()
            }}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            Connect API Key
          </button>
        </Show>
        <Show when={props.onRetry && !isMissingKey()}>
          <button
            type="button"
            class="btn btn-solid"
            onClick={props.onRetry}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            Retry
          </button>
        </Show>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={props.onDismiss}
          style={{
            padding: '6px 12px',
            'font-size': 'var(--fs-xs)',
            border: '1px solid var(--border)',
            'border-radius': 'var(--r-md)',
          }}
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}

// ── Main ChatView ─────────────────────────────────────────────────────

export function ChatView(props: {
  store: AppStore
  settings?: SettingsStore
  onPaletteOpen?: () => void
  sessionsOpen?: boolean
  onToggleSessions?: () => void
  activityOpen?: boolean
  onToggleActivity?: () => void
}) {
  const s = () => props.store.state
  const activeSession = () => s().sessions.find((sess) => sess.id === s().currentId)
  const parentSession = createMemo(() => {
    const cur = activeSession()
    if (!cur) return null
    const pid = sessionParentId(cur)
    if (!pid) return null
    return s().sessions.find((sess) => sess.id === pid) ?? { id: pid, title: undefined }
  })
  const childSessions = createMemo(() => {
    const id = s().currentId
    if (!id) return []
    return s().sessions.filter((sess) => sessionParentId(sess) === id)
  })
  let scrollRef: HTMLDivElement | undefined
  let inputRef: HTMLTextAreaElement | undefined

  // Pinned messages
  const [pinnedIds, setPinnedIds] = createSignal<Set<string>>(new Set())
  const togglePin = (id: string) => {
    setPinnedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // File pills for @ mentions and uploaded/pasted attachments
  const [filePills, setFilePills] = createSignal<FilePill[]>([])
  const addFilePill = (pillOrPath: string | FilePill) => {
    const next: FilePill =
      typeof pillOrPath === 'string'
        ? { path: pillOrPath, source: 'mention' }
        : { ...pillOrPath, source: pillOrPath.source ?? 'mention' }
    setFilePills((prev) => {
      if (next.source === 'attachment') {
        if (next.id && prev.some((p) => p.id === next.id)) return prev
        return [...prev, next]
      }
      return prev.some((p) => p.source !== 'attachment' && p.path === next.path)
        ? prev
        : [...prev, next]
    })
  }
  const removeFilePill = (index: number) => {
    setFilePills((prev) => prev.filter((_, i) => i !== index))
  }
  const extractAttachmentsPayload = (pills: FilePill[]): AttachmentPayload[] =>
    pills
      .filter((p) => p.source === 'attachment')
      .map((p) => ({
        ...(p.id ? { id: p.id } : {}),
        name: p.name ?? p.path,
        mimeType: p.mimeType ?? 'application/octet-stream',
        size: p.size ?? 0,
        kind: p.kind ?? 'file',
        ...(p.textContent !== undefined ? { textContent: p.textContent } : {}),
        ...(p.dataUrl ? { dataUrl: p.dataUrl } : {}),
      }))
  const buildEffectivePrompt = (rawText: string, pills: FilePill[]): string => {
    const mentions = pills
      .filter((p) => p.source !== 'attachment')
      .map((p) => `@${p.path}`)
      .filter((m) => !rawText.includes(m))
    if (mentions.length === 0) return rawText
    return rawText ? `${rawText}\n${mentions.join(' ')}` : mentions.join(' ')
  }

  // Inline HITL selections (mirrors QuestionPrompt but anchored above composer so mobile keeps it visible)
  const [inlineSel, setInlineSel] = createSignal<Record<string, string[]>>({})
  const toggleInline = (header: string, label: string, multiple: boolean) => {
    setInlineSel((prev) => {
      const cur = prev[header] ?? []
      if (multiple)
        return {
          ...prev,
          [header]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label],
        }
      return { ...prev, [header]: [label] }
    })
  }
  const submitInline = () => {
    const q = s().pendingQuestion
    if (!q) return
    const answers = q.questions.map((qq) => ({
      header: qq.header,
      selections: inlineSel()[qq.header] ?? [],
    }))
    props.store.answerQuestion(q.questionID, answers)
    setInlineSel({})
  }

  // Model selector — sync with active session model if set
  const [selectedModel, setSelectedModel] = createSignal('')
  createEffect(() => {
    const sess = activeSession()
    setSelectedModel(sess?.model ?? '')
  })
  const activeEffectiveModel = () =>
    selectedModel() || activeSession()?.model || props.settings?.state.config?.model || ''
  const missingKeyProvider = createMemo(() => {
    const providers = props.settings?.state.providers ?? []
    const model = activeEffectiveModel()
    const sess = activeSession()
    return findMissingKeyProvider(
      model,
      providers,
      !selectedModel() || selectedModel() === sess?.model ? sess?.provider : undefined,
    )
  })

  // Mira Branches & Checkpoints & Live Online Research state
  const [branchesOpen, setBranchesOpen] = createSignal(false)
  const [checkpointsOpen, setCheckpointsOpen] = createSignal(false)
  const [researchMode, setResearchMode] = createSignal<'off' | ResearchMode>('off')
  const [sessionResearchRuns, setSessionResearchRuns] = createSignal<ResearchRunDTO[]>([])
  const [activeResearchRun, setActiveResearchRun] = createSignal<ResearchRunDTO | null>(null)
  const [researchDismissed, setResearchDismissed] = createSignal(false)
  let researchStreamAbort: AbortController | null = null
  let researchPollTimer: number | undefined

  const stopResearchStreaming = () => {
    researchStreamAbort?.abort()
    researchStreamAbort = null
    if (researchPollTimer) {
      clearTimeout(researchPollTimer)
      researchPollTimer = undefined
    }
  }

  onCleanup(stopResearchStreaming)

  // Clear per-session ephemeral UI state when switching sessions
  let prevChatSessionId: string | null = null
  createEffect(() => {
    const id = s().currentId
    if (prevChatSessionId !== id) {
      stopResearchStreaming()
      setSessionResearchRuns([])
      setActiveResearchRun(null)
      setResearchDismissed(false)
      if (prevChatSessionId !== null) {
        setPinnedIds(new Set<string>())
        setFilePills([])
        setInlineSel({})
        setPinned(true)
      }
    }
    prevChatSessionId = id
  })

  const upsertSessionResearchRun = (run: ResearchRunDTO) => {
    const curSid = s().currentId
    if (run.sessionID && curSid && run.sessionID !== curSid && run.branchSessionID !== curSid) {
      return
    }
    setActiveResearchRun(run)
    setSessionResearchRuns((prev) => [run, ...prev.filter((x) => x.id !== run.id)])
    setResearchDismissed(false)
  }

  const scheduleResearchRecoveryPoll = (
    runId: string,
    expectedSessionId: string | null,
    ctrl: AbortController,
  ) => {
    if (researchPollTimer) clearTimeout(researchPollTimer)
    researchPollTimer = window.setTimeout(() => {
      if (ctrl.signal.aborted || s().currentId !== expectedSessionId) return
      void api
        .getResearchRun(runId)
        .then((latest) => {
          if (ctrl.signal.aborted || s().currentId !== expectedSessionId) return
          upsertSessionResearchRun(latest)
          if (latest.status === 'planning' || latest.status === 'running') {
            scheduleResearchRecoveryPoll(runId, expectedSessionId, ctrl)
          }
        })
        .catch(() => {})
    }, 2000)
  }

  const subscribeSessionResearch = (runId: string) => {
    stopResearchStreaming()
    const ctrl = new AbortController()
    researchStreamAbort = ctrl
    const expectedSessionId = s().currentId
    void api
      .streamResearchRun(
        runId,
        (ev) => {
          if (ctrl.signal.aborted) return
          if (ev.run) upsertSessionResearchRun(ev.run)
        },
        ctrl.signal,
      )
      .then(() => {
        if (ctrl.signal.aborted || s().currentId !== expectedSessionId) return
        const cur = activeResearchRun()
        if (cur && cur.id === runId && (cur.status === 'planning' || cur.status === 'running')) {
          scheduleResearchRecoveryPoll(runId, expectedSessionId, ctrl)
        }
      })
      .catch(() => {
        if (ctrl.signal.aborted || s().currentId !== expectedSessionId) return
        scheduleResearchRecoveryPoll(runId, expectedSessionId, ctrl)
      })
  }

  const launchSessionResearch = async (query: string, mode: ResearchMode) => {
    const q = query.trim()
    if (!q) {
      toast.info('Enter a topic or question to research.')
      return
    }
    let sid = s().currentId
    if (!sid) {
      try {
        const created = await props.store.createSession(q.slice(0, 48))
        sid = created?.id ?? s().currentId
      } catch (e) {
        toast.error(`Could not create session for research: ${(e as Error).message}`)
        return
      }
    }
    if (!sid) {
      toast.error('No active session available for research.')
      return
    }
    try {
      const run = await api.startResearchRun({
        query: q,
        mode,
        autoRun: mode === 'quick-grounded',
        sessionID: sid,
      })
      upsertSessionResearchRun(run)
      subscribeSessionResearch(run.id)
      toast.success(
        mode === 'deep-investigation'
          ? 'Drafted deep research plan — review & approve below'
          : 'Started live online grounded research',
      )
    } catch (e) {
      toast.error(`Research failed: ${(e as Error).message}`)
    }
  }

  createEffect(() => {
    const id = s().currentId
    if (!id) return
    void api
      .listResearchRuns(id)
      .then((runs) => {
        if (s().currentId !== id) return
        setSessionResearchRuns(runs)
        if (runs.length > 0) {
          const preferred =
            runs.find(
              (r) =>
                r.status === 'running' ||
                r.status === 'planning' ||
                r.status === 'awaiting_approval',
            ) ?? runs[0]!
          setActiveResearchRun(preferred)
          if (
            preferred.status === 'running' ||
            preferred.status === 'planning' ||
            preferred.status === 'awaiting_approval'
          ) {
            subscribeSessionResearch(preferred.id)
          }
        } else {
          setActiveResearchRun(null)
        }
      })
      .catch(() => {})
  })

  // Live 1s ticker while waiting on any tool approval gate
  const [nowMs, setNowMs] = createSignal(Date.now())
  let permTimer: number | undefined
  onCleanup(() => {
    if (permTimer) clearInterval(permTimer)
  })
  createEffect(() => {
    const hasPending = s().pendingPermissions.length > 0
    if (permTimer) {
      clearInterval(permTimer)
      permTimer = undefined
    }
    if (hasPending) {
      setNowMs(Date.now())
      permTimer = window.setInterval(() => setNowMs(Date.now()), 1000)
    }
  })
  const currentCwd = createMemo(() => {
    const sess = s().sessions.find((sess) => sess.id === s().currentId) as
      { cwd?: string | null } | undefined
    if (sess?.cwd?.trim()) return sess.cwd.trim()
    return props.store.selectedWorkspacePath().trim() || null
  })

  // Slash autocomplete
  const slashQuery = () => {
    const v = props.store.input()
    return v.startsWith('/') ? v : ''
  }
  const slashCommands = () => {
    const base = props.settings?.allCommands() ?? []
    const extras = [
      {
        name: '/research',
        description: 'Run live online deep research with citations & editable plan',
        source: 'built-in' as const,
      },
      {
        name: '/fanout',
        description: 'Fan out competing hypotheses: /fanout Option A | Option B',
        source: 'built-in' as const,
      },
      {
        name: '/checkpoint',
        description: 'Save a named session checkpoint (files, chat & todos): /checkpoint [label]',
        source: 'built-in' as const,
      },
    ]
    const seen = new Set(base.map((c) => c.name))
    return [...base, ...extras.filter((e) => !seen.has(e.name))]
  }
  const slashFiltered = () => filterCommands(slashQuery(), slashCommands())
  const [slashIndex, setSlashIndex] = createSignal(0)
  const [slashDismissed, setSlashDismissed] = createSignal(false)
  const slashVisible = () =>
    slashQuery().startsWith('/') &&
    !slashDismissed() &&
    (slashFiltered().length > 0 || !!props.settings?.state.loading)
  createEffect(() => {
    void slashQuery()
    setSlashIndex(0)
    setSlashDismissed(false)
  })
  // Re-evaluate after commands load (fixes first "/" async race)
  createEffect(() => {
    void slashCommands().length
    void props.settings?.state.loading
  })
  const handleSlashSelect = (name: string) => {
    props.store.setInput(name + ' ')
    inputRef?.focus()
    autoGrow()
  }

  // Auto-scroll pinning
  const [pinned, setPinned] = createSignal(true)

  // Background jobs — poll every 4s while a session is active
  const [jobs, { refetch: refetchJobs }] = createResource(
    () => s().currentId,
    (id) => api.listJobs(id).catch(() => [] as Job[]),
  )
  let jobsTimer: number | undefined
  // Register cleanup at component level so the interval is always cleared on unmount,
  // regardless of whether currentId changed before unmount (fixes leak when component
  // unmounts between effect re-runs).
  onCleanup(() => {
    if (jobsTimer) {
      clearInterval(jobsTimer)
      jobsTimer = undefined
    }
  })
  createEffect(() => {
    const id = s().currentId
    if (jobsTimer) {
      clearInterval(jobsTimer)
      jobsTimer = undefined
    }
    if (!id) return
    // Skip polling while the tab is hidden; refresh immediately when it becomes visible again.
    jobsTimer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') refetchJobs()
    }, 4000)
  })
  const runningJobs = () => (jobs() ?? []).filter((j: Job) => j.status === 'running')

  const scrollToBottom = (smooth: boolean) => {
    const el = scrollRef
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  }

  createEffect(() => {
    void s().messages.length
    if (pinned()) queueMicrotask(() => scrollToBottom(true))
  })
  createEffect(() => {
    void s().streamText
    if (pinned()) queueMicrotask(() => scrollToBottom(false))
  })
  createEffect(() => {
    const r = activeResearchRun()
    if (!r) return
    void r.status
    void r.steps?.length
    void r.reportMarkdown
    if (pinned() && !researchDismissed()) queueMicrotask(() => scrollToBottom(false))
  })

  // Screen readers: announce only the start and end of a response, not every streamed token.
  const [liveStatus, setLiveStatus] = createSignal('')
  let wasStreaming = false
  createEffect(() => {
    const streaming = !!s().streaming
    if (streaming && !wasStreaming) setLiveStatus('Mira is responding')
    else if (!streaming && wasStreaming) setLiveStatus('Response complete')
    wasStreaming = streaming
  })

  const onScroll = () => {
    const el = scrollRef
    if (!el) return
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80)
  }

  onMount(() => inputRef?.focus())

  // Keyboard shortcuts
  const onGlobalKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement)?.tagName?.toLowerCase()
    const isInput =
      tag === 'input' || tag === 'textarea' || (e.target as HTMLElement)?.isContentEditable
    if ((e.metaKey || e.ctrlKey) && (e.key ?? '').toLowerCase() === 'k') {
      e.preventDefault()
      props.onPaletteOpen?.()
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isInput) {
      e.preventDefault()
      const pills = filePills()
      const attachments = extractAttachmentsPayload(pills)
      const effectiveText = buildEffectivePrompt(props.store.input().trim(), pills)
      if (!effectiveText && attachments.length === 0) return
      setFilePills([])
      void props.store.sendPrompt(
        effectiveText,
        selectedModel() || undefined,
        attachments.length > 0 ? attachments : undefined,
      )
    }
    if (e.key === 'Escape' && s().streaming) {
      // Don't auto-stop; user must click Stop explicitly
    }
  }
  onMount(() => {
    window.addEventListener('keydown', onGlobalKey)
    onCleanup(() => window.removeEventListener('keydown', onGlobalKey))
  })

  const submitComposerPrompt = () => {
    const raw = props.store.input().trim()
    const low = raw.toLowerCase()
    if (low === '/me' || low.startsWith('/me ')) {
      const nextName = raw.slice('/me'.length).trim()
      props.store.setInput('')
      if (!nextName) {
        window.dispatchEvent(new CustomEvent('mira:open-me'))
      } else {
        void api
          .updateMe({ name: nextName })
          .then((updated) => {
            window.dispatchEvent(new CustomEvent('mira:me-updated', { detail: updated }))
            toast.success(`Mira will remember you as ${updated.name}`)
          })
          .catch((err) => {
            toast.error(
              `Failed to update name: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
      }
      return
    }
    if (low === '/research' || low.startsWith('/research ')) {
      const q = raw.slice('/research'.length).trim()
      props.store.setInput('')
      if (!q) {
        setResearchMode('deep-investigation')
        toast.info('Deep Research mode active — enter a topic and press Send')
        queueMicrotask(() => inputRef?.focus())
        return
      }
      void launchSessionResearch(q, 'deep-investigation')
      return
    }
    if (low === '/fanout' || low.startsWith('/fanout ')) {
      const spec = raw.slice('/fanout'.length).trim()
      const parts = spec
        .split('|')
        .map((p) => p.trim())
        .filter(Boolean)
      const sid = s().currentId
      props.store.setInput('')
      if (!parts.length) {
        toast.info('Use /fanout Option A | Option B to launch parallel branches')
        queueMicrotask(() => inputRef?.focus())
        return
      }
      if (sid && parts.length > 0) {
        void api
          .fanoutSession(sid, {
            mode: 'research',
            researchTier: 'quick-grounded',
            autoRun: true,
            hypotheses: parts.slice(0, 4).map((q, i) => ({
              label: `Track ${String.fromCharCode(65 + i)}: ${q.slice(0, 28)}`,
              query: q,
            })),
          })
          .then((res) => {
            toast.success(`Launched ${res.branches.length} parallel branches`)
            setBranchesOpen(true)
            void props.store.loadSessions?.()
          })
          .catch((err) => toast.error(`Fan-out failed: ${(err as Error).message}`))
      }
      return
    }
    if (low === '/checkpoint' || low.startsWith('/checkpoint ')) {
      const label = raw.slice('/checkpoint'.length).trim()
      const sid = s().currentId
      props.store.setInput('')
      if (!sid) {
        toast.info('Create or select a session before saving a checkpoint')
        return
      }
      if (!label) {
        setBranchesOpen(false)
        setCheckpointsOpen(true)
        return
      }
      void api
        .createCheckpoint(sid, { label, kind: 'manual' })
        .then((chk) => {
          toast.success(`Saved checkpoint "${chk.label}"`)
          setBranchesOpen(false)
          setCheckpointsOpen(true)
        })
        .catch((err) => toast.error(`Checkpoint failed: ${(err as Error).message}`))
      return
    }
    if (researchMode() !== 'off' && raw) {
      const mode = researchMode() as ResearchMode
      props.store.setInput('')
      void launchSessionResearch(raw, mode)
      return
    }
    const pills = filePills()
    const attachments = extractAttachmentsPayload(pills)
    const effectiveText = buildEffectivePrompt(raw, pills)
    if (!effectiveText && attachments.length === 0) return
    setFilePills([])
    void props.store.sendPrompt(
      effectiveText,
      selectedModel() || undefined,
      attachments.length > 0 ? attachments : undefined,
    )
  }

  const handleSubmit = (e: Event) => {
    e.preventDefault()
    if (s().streaming) return
    submitComposerPrompt()
    inputRef?.focus()
  }

  const autoGrow = () => {
    const el = inputRef
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 160) + 'px'
  }

  const useExample = (text: string) => {
    props.store.setInput(text)
    queueMicrotask(() => {
      inputRef?.focus()
      autoGrow()
    })
  }

  // Branch: fork session from a message boundary (with parentID link)
  const branchFrom = (m: Message) => {
    const text = contentOf(m).slice(0, 200)
    const title = `Branch: ${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`
    if (typeof props.store.forkSession === 'function') {
      void props.store
        .forkSession(m.id, title)
        .then(() => toast.success('Branched into child session'))
        .catch((err) => toast.error((err as Error).message || 'Failed to fork session'))
      return
    }
    void props.store
      .createSession(title, { parentID: s().currentId ?? undefined })
      .catch((err) => toast.error((err as Error).message || 'Failed to create session'))
  }

  // Save a checkpoint anchored at a specific message turn
  const checkpointAt = (m: Message) => {
    const sid = s().currentId
    if (!sid) return
    const snippet = contentOf(m).trim().replace(/\s+/g, ' ').slice(0, 36)
    const label = snippet
      ? `At: ${snippet}${contentOf(m).trim().length > 36 ? '…' : ''}`
      : undefined
    void api
      .createCheckpoint(sid, { messageID: m.id, label, kind: 'manual' })
      .then((chk) => {
        toast.success(`Saved checkpoint "${chk.label}"`)
        setBranchesOpen(false)
        setCheckpointsOpen(true)
      })
      .catch((err) => toast.error(`Checkpoint failed: ${(err as Error).message}`))
  }

  return (
    <section
      style={{
        flex: '1',
        display: 'flex',
        'flex-direction': 'column',
        background: 'var(--bg-canvas)',
        'min-width': '0',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      {/* Compact Session Bar */}
      <div
        class="mira-agent-bar"
        style={{ 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '8px' }}
      >
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            gap: '8px',
            'min-width': '0',
            flex: '1',
          }}
        >
          <Show when={props.onToggleSessions}>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => props.onToggleSessions?.()}
              aria-expanded={props.sessionsOpen ? 'true' : 'false'}
              title="Toggle sessions list"
              aria-label="Toggle sessions list"
              style={{
                padding: '4px 8px',
                'min-height': '28px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                background: props.sessionsOpen ? 'var(--accent-soft)' : 'transparent',
                color: props.sessionsOpen ? 'var(--accent)' : 'var(--fg-muted)',
                'flex-shrink': '0',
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
              >
                <rect width="18" height="18" x="3" y="3" rx="2" />
                <path d="M9 3v18" />
              </svg>
              <span>Sessions</span>
              <span
                class="tabular-nums"
                style={{ opacity: '0.75', 'font-family': 'var(--font-mono)' }}
              >
                {s().sessions.length}
              </span>
            </button>
          </Show>
          <span
            style={{
              'font-weight': '600',
              color: 'var(--fg)',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
            title={activeSession()?.title || s().currentId || 'No active session'}
          >
            {activeSession()?.title ||
              (s().currentId ? `Session ${s().currentId?.slice(0, 8) ?? ''}` : 'No active session')}
          </span>
          <span
            class={`pill ${s().streaming ? 'pill-warn' : s().connected ? 'pill-ok' : ''}`}
            style={{ 'font-size': '10.5px', padding: '1px 7px', 'flex-shrink': '0' }}
          >
            <span
              class={`dot ${s().streaming ? 'dot-pulse' : ''}`}
              style={{
                width: '6px',
                height: '6px',
                background: s().streaming
                  ? 'var(--warn)'
                  : s().connected
                    ? 'var(--ok)'
                    : 'var(--fg-faint)',
              }}
            />
            {s().streaming ? 'Streaming' : s().connected ? 'Ready' : 'Offline'}
          </span>
        </div>
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-shrink': '0' }}>
          <Show when={s().currentId}>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => {
                const next = !checkpointsOpen()
                setCheckpointsOpen(next)
                if (next) setBranchesOpen(false)
              }}
              aria-expanded={checkpointsOpen() ? 'true' : 'false'}
              title="Save, inspect, restore, or branch from session checkpoints"
              style={{
                padding: '4px 9px',
                'min-height': '28px',
                'font-size': 'var(--fs-xs)',
                border: checkpointsOpen()
                  ? '1px solid var(--accent-border)'
                  : '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                background: checkpointsOpen() ? 'var(--accent-soft)' : 'transparent',
                color: checkpointsOpen() ? 'var(--accent)' : 'var(--fg-muted)',
              }}
            >
              ⚑ Checkpoints
            </button>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => {
                const next = !branchesOpen()
                setBranchesOpen(next)
                if (next) setCheckpointsOpen(false)
              }}
              aria-expanded={branchesOpen() ? 'true' : 'false'}
              title="Open visual branch tree, parallel fan-out, compare & merge"
              style={{
                padding: '4px 9px',
                'min-height': '28px',
                'font-size': 'var(--fs-xs)',
                border: branchesOpen()
                  ? '1px solid var(--accent-border)'
                  : '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                background: branchesOpen() ? 'var(--accent-soft)' : 'transparent',
                color: branchesOpen() ? 'var(--accent)' : 'var(--fg-muted)',
              }}
            >
              ⎇ Branches
            </button>
          </Show>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => {
              void props.store.createSession().catch((err) => {
                toast.error((err as Error).message || 'Failed to create session')
              })
            }}
            title="Start a new session"
            style={{
              padding: '4px 9px',
              'min-height': '28px',
              'font-size': 'var(--fs-xs)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-sm)',
              color: 'var(--accent)',
            }}
          >
            + New
          </button>
          <Show when={props.onToggleActivity}>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => props.onToggleActivity?.()}
              aria-expanded={props.activityOpen ? 'true' : 'false'}
              title="Toggle activity & governance inspector"
              aria-label="Toggle activity inspector"
              style={{
                padding: '4px 9px',
                'min-height': '28px',
                'font-size': 'var(--fs-xs)',
                border: '1px solid var(--border)',
                'border-radius': 'var(--r-sm)',
                background: props.activityOpen ? 'var(--accent-soft)' : 'transparent',
                color: props.activityOpen ? 'var(--accent)' : 'var(--fg-muted)',
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
              </svg>
              <span>Activity</span>
            </button>
          </Show>
        </div>
      </div>

      {/* Authoritative Project & Workspace Boundary Strip */}
      <Switch>
        <Match when={activeSession()?.projectContext}>
          {(ctx) => (
            <div
              aria-label="Project workspace context"
              title={`Repo: ${ctx().repositoryRoot}\nSelected: ${ctx().selectedWorkingDirectory}\nIsolated: ${ctx().isolatedWorkingDirectory}\nWorkspace: ${ctx().workspaceId}`}
              style={{
                display: 'flex',
                'align-items': 'center',
                gap: '10px',
                'flex-wrap': 'wrap',
                padding: '5px 14px',
                'border-bottom': '1px solid var(--border)',
                background: 'var(--bg-surface)',
                'font-size': 'var(--fs-2xs)',
                'font-family': 'var(--font-mono)',
                color: 'var(--fg-muted)',
              }}
            >
              <span style={{ color: 'var(--fg)', 'font-weight': '600' }}>{ctx().projectName}</span>
              <span style={{ color: 'var(--fg-faint)' }}>id:{ctx().projectId.slice(0, 12)}</span>
              <span>branch:{ctx().branch}</span>
              <span>folder:{ctx().selectedSubpath || '.'}</span>
              <span>
                policy:{ctx().rolePolicy}·{ctx().autonomyLevel}
              </span>
              <span style={{ color: 'var(--fg-faint)' }}>ws:{ctx().workspaceId.slice(0, 10)}</span>
            </div>
          )}
        </Match>
        <Match when={activeSession()?.projectId || activeSession()?.cwd}>
          <div
            aria-label="Project workspace context"
            title={`cwd: ${activeSession()?.selectedWorkingDirectory ?? activeSession()?.cwd ?? ''}`}
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: '10px',
              'flex-wrap': 'wrap',
              padding: '5px 14px',
              'border-bottom': '1px solid var(--border)',
              background: 'var(--bg-surface)',
              'font-size': 'var(--fs-2xs)',
              'font-family': 'var(--font-mono)',
              color: 'var(--fg-muted)',
            }}
          >
            <Show when={activeSession()?.projectId}>
              <span style={{ color: 'var(--fg)', 'font-weight': '600' }}>
                project:{activeSession()?.projectId}
              </span>
            </Show>
            <Show when={activeSession()?.selectedWorkingDirectory ?? activeSession()?.cwd}>
              <span
                style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}
              >
                dir:{activeSession()?.selectedWorkingDirectory ?? activeSession()?.cwd}
              </span>
            </Show>
            <Show when={activeSession()?.workspaceId}>
              <span style={{ color: 'var(--fg-faint)' }}>ws:{activeSession()?.workspaceId}</span>
            </Show>
          </div>
        </Match>
        <Match when={props.store.selectedWorkspacePath() || props.store.selectedProjectId()}>
          <div
            aria-label="Selected target project"
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: '10px',
              'flex-wrap': 'wrap',
              padding: '5px 14px',
              'border-bottom': '1px solid var(--border)',
              background: 'var(--bg-surface)',
              'font-size': 'var(--fs-2xs)',
              'font-family': 'var(--font-mono)',
              color: 'var(--fg-muted)',
            }}
          >
            <span>Target project:</span>
            <span style={{ color: 'var(--fg)', 'font-weight': '600' }}>
              {props.store.selectedWorkspacePath() || props.store.selectedProjectId()}
            </span>
            <Show when={props.store.selectedTargetFolder()}>
              <span>folder:{props.store.selectedTargetFolder()}</span>
            </Show>
          </div>
        </Match>
      </Switch>

      {/* Parent / child session lineage strip */}
      <Show when={parentSession() || childSessions().length > 0}>
        <div
          aria-label="Session hierarchy"
          style={{
            display: 'flex',
            'align-items': 'center',
            gap: '8px',
            'flex-wrap': 'wrap',
            padding: '6px 14px',
            'border-bottom': '1px solid var(--border)',
            background: 'var(--bg-app)',
            'font-size': 'var(--fs-2xs)',
          }}
        >
          <Show when={parentSession()}>
            {(p) => (
              <button
                type="button"
                class="btn btn-ghost"
                onClick={() => void props.store.selectSession(p().id)}
                title={`Return to parent session (${p().id})`}
                style={{
                  padding: '2px 8px',
                  'min-height': '24px',
                  'font-size': 'var(--fs-2xs)',
                  border: '1px solid var(--accent-border)',
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  'border-radius': 'var(--r-sm)',
                }}
              >
                ← Parent: {p().title || `Session ${p().id.slice(0, 8)}`}
              </button>
            )}
          </Show>
          <Show when={childSessions().length > 0}>
            <span style={{ color: 'var(--fg-faint)', 'font-family': 'var(--font-mono)' }}>
              Children ({childSessions().length}):
            </span>
            <For each={childSessions()}>
              {(child) => (
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => void props.store.selectSession(child.id)}
                  title={`Open child session: ${child.title || child.id}`}
                  style={{
                    padding: '2px 8px',
                    'min-height': '24px',
                    'font-size': 'var(--fs-2xs)',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--fg-muted)',
                    'border-radius': 'var(--r-sm)',
                    'max-width': '220px',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'white-space': 'nowrap',
                  }}
                >
                  ↳ {child.title || `Session ${child.id.slice(0, 6)}`}
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>

      {/* Mira Branches Explorer Drawer (SVG Tree, Fan-Out, Compare, Merge) */}
      <Show when={branchesOpen() && s().currentId}>
        <BranchExplorerDrawer
          sessionId={s().currentId!}
          onSelectSession={(id) => void props.store.selectSession(id)}
          onRefreshSessions={() => void props.store.loadSessions?.()}
          onClose={() => setBranchesOpen(false)}
        />
      </Show>

      {/* Session Checkpoints Drawer (Savepoints, Diff & Restore) */}
      <Show when={checkpointsOpen() && s().currentId}>
        <CheckpointDrawer
          sessionId={s().currentId!}
          onRestored={async () => {
            const sid = s().currentId
            if (!sid) return
            await Promise.all([props.store.loadMessages(sid), props.store.loadTodos(sid)])
          }}
          onSelectSession={(id) => void props.store.selectSession(id)}
          onRefreshSessions={() => void props.store.loadSessions?.()}
          onClose={() => setCheckpointsOpen(false)}
        />
      </Show>

      {/* messages */}
      <div style={{ flex: '1', position: 'relative', 'min-height': '0' }}>
        <div
          class="scroll"
          ref={scrollRef}
          onScroll={onScroll}
          style={{ position: 'absolute', inset: '0' }}
        >
          <div
            style={{
              'max-width': 'calc(68ch + 48px)',
              margin: '0 auto',
              padding: 'var(--sp-5) var(--sp-6)',
              display: 'flex',
              'flex-direction': 'column',
              gap: 'var(--sp-4)',
              'min-height': '100%',
            }}
          >
            <Show
              when={s().currentId}
              fallback={
                <div
                  style={{
                    flex: '1',
                    display: 'grid',
                    'place-items': 'center',
                    'text-align': 'center',
                    padding: 'var(--sp-6)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      'align-items': 'center',
                      gap: '12px',
                    }}
                  >
                    <div
                      style={{
                        width: '46px',
                        height: '46px',
                        'border-radius': 'var(--r-md)',
                        background: 'var(--grad-brand)',
                        display: 'grid',
                        'place-items': 'center',
                        color: 'var(--on-accent)',
                        'font-size': '20px',
                        'box-shadow': 'var(--shadow-card)',
                      }}
                    >
                      ✦
                    </div>
                    <div
                      style={{
                        'font-weight': '700',
                        color: 'var(--fg)',
                        'font-size': 'var(--fs-lg)',
                      }}
                    >
                      Welcome to Mira
                    </div>
                    <div
                      style={{
                        'font-size': 'var(--fs-sm)',
                        color: 'var(--fg-subtle)',
                        'max-width': '44ch',
                        'line-height': '1.6',
                      }}
                    >
                      A self-hosted coding agent with streaming answers, tool execution, and
                      snapshot undo. Create a session to start.
                    </div>
                    <button
                      type="button"
                      class="btn btn-solid"
                      onClick={() => {
                        void props.store.createSession().catch((err) => {
                          toast.error((err as Error).message || 'Failed to create session')
                        })
                      }}
                      style={{
                        padding: '8px 14px',
                        'font-size': 'var(--fs-sm)',
                        'margin-top': '4px',
                      }}
                    >
                      ＋ New session
                    </button>
                  </div>
                </div>
              }
            >
              <Show
                when={s().messages.length > 0 || (activeResearchRun() && !researchDismissed())}
                fallback={
                  <div
                    style={{
                      flex: '1',
                      display: 'grid',
                      'place-items': 'center',
                      'text-align': 'center',
                      padding: 'var(--sp-6)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        'align-items': 'center',
                        gap: '10px',
                      }}
                    >
                      <div
                        aria-hidden="true"
                        style={{
                          width: '38px',
                          height: '38px',
                          'border-radius': 'var(--r-md)',
                          background: 'var(--accent-soft)',
                          border: '1px solid var(--accent-border)',
                          display: 'grid',
                          'place-items': 'center',
                          color: 'var(--accent)',
                          'font-size': '16px',
                        }}
                      >
                        ✦
                      </div>
                      <div
                        style={{
                          'font-weight': '600',
                          color: 'var(--fg)',
                          'font-size': 'var(--fs-md)',
                        }}
                      >
                        Start the conversation
                      </div>
                      <div
                        style={{
                          'font-size': 'var(--fs-sm)',
                          color: 'var(--fg-subtle)',
                          'max-width': '42ch',
                          'line-height': '1.55',
                        }}
                      >
                        Ask anything — Mira streams the answer, runs tools, and edits files with
                        undo.
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          'flex-wrap': 'wrap',
                          gap: '6px',
                          'justify-content': 'center',
                          'margin-top': '6px',
                        }}
                      >
                        <For each={EXAMPLE_PROMPTS}>
                          {(ex) => (
                            <button type="button" class="chip" onClick={() => useExample(ex)}>
                              {ex}
                            </button>
                          )}
                        </For>
                      </div>
                      <Show when={researchDismissed() && sessionResearchRuns().length > 0}>
                        <button
                          type="button"
                          class="btn btn-ghost"
                          onClick={() => setResearchDismissed(false)}
                          style={{
                            'margin-top': '6px',
                            padding: '5px 11px',
                            'font-size': 'var(--fs-xs)',
                            border: '1px solid var(--accent-border)',
                            color: 'var(--accent)',
                            'border-radius': 'var(--r-sm)',
                          }}
                        >
                          🌐 Show Session Research ({sessionResearchRuns().length})
                        </button>
                      </Show>
                    </div>
                  </div>
                }
              >
                <Show when={s().messages.length > 0}>
                  {/* Pinned messages strip */}
                  <Show when={pinnedIds().size > 0}>
                    <div
                      data-slot="pinned-strip"
                      style={{
                        display: 'flex',
                        gap: '6px',
                        'flex-wrap': 'wrap',
                        'align-items': 'center',
                        padding: '6px 0',
                        'border-bottom': '1px solid var(--border)',
                        'margin-bottom': '4px',
                      }}
                    >
                      <span
                        style={{
                          'font-size': 'var(--fs-2xs)',
                          color: 'var(--fg-faint)',
                          'font-weight': '600',
                          'letter-spacing': '0.04em',
                          'text-transform': 'uppercase',
                        }}
                      >
                        Pinned
                      </span>
                      <For each={s().messages.filter((m) => pinnedIds().has(m.id))}>
                        {(m) => (
                          <span class="msg-pinned-badge">
                            {m.role === 'user' ? 'You' : 'Mira'}: {contentOf(m).slice(0, 40)}…
                            <button
                              type="button"
                              onClick={() => togglePin(m.id)}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                cursor: 'pointer',
                                color: 'inherit',
                                'font-size': '10px',
                                padding: '0 2px',
                              }}
                              aria-label="Unpin"
                            >
                              ✕
                            </button>
                          </span>
                        )}
                      </For>
                    </div>
                  </Show>

                  <TurnList
                    messages={s().messages}
                    streaming={s().streaming}
                    error={s().error}
                    pinnedIds={pinnedIds()}
                    onCopy={() => toast.success('Copied')}
                    onBranch={branchFrom}
                    onCheckpoint={checkpointAt}
                    onFanout={() => setBranchesOpen(true)}
                    onResearchFromTurn={(m) => {
                      let snippet = contentOf(m).trim().slice(0, 220)
                      if (snippet.replace(/\s+/g, '').length < 2) {
                        const msgs = s().messages
                        const idx = msgs.findIndex((msg) => msg.id === m.id)
                        const prevSearchable = msgs
                          .slice(0, idx >= 0 ? idx : msgs.length)
                          .reverse()
                          .map((msg) => contentOf(msg).trim())
                          .find((txt) => txt.replace(/\s+/g, '').length >= 2)
                        snippet = (prevSearchable ?? '').slice(0, 220)
                      }
                      if (!snippet || snippet.replace(/\s+/g, '').length < 2) {
                        toast.info(
                          'Turn has no searchable text — enter a topic in the prompt bar to research.',
                        )
                        return
                      }
                      void launchSessionResearch(snippet, 'quick-grounded')
                    }}
                    onRewind={(m) => {
                      const sessionId = props.store.state.currentId
                      const messageId = m.id
                      if (!sessionId || !messageId) return
                      void api
                        .revertSession(sessionId, messageId)
                        .then(() => {
                          props.store.loadMessages(sessionId)
                          toast.success('Rewound to message')
                        })
                        .catch((e) => toast.error(`Rewind failed: ${(e as Error).message}`))
                    }}
                    onPin={togglePin}
                    onClearError={() => props.store.clearError()}
                  />
                </Show>

                {/* Session Research Run Switcher (when > 1 run exists in this session) */}
                <Show when={!researchDismissed() && sessionResearchRuns().length > 1}>
                  <div
                    data-slot="research-run-switcher"
                    style={{
                      display: 'flex',
                      gap: '6px',
                      'flex-wrap': 'wrap',
                      'align-items': 'center',
                      'font-size': 'var(--fs-xs)',
                    }}
                  >
                    <span style={{ color: 'var(--fg-subtle)', 'font-weight': '600' }}>
                      Research ({sessionResearchRuns().length}):
                    </span>
                    <For each={sessionResearchRuns().slice(0, 6)}>
                      {(r) => (
                        <button
                          type="button"
                          class="btn btn-ghost"
                          onClick={() => {
                            setActiveResearchRun(r)
                            if (
                              r.status === 'running' ||
                              r.status === 'planning' ||
                              r.status === 'awaiting_approval'
                            ) {
                              subscribeSessionResearch(r.id)
                            }
                          }}
                          style={{
                            padding: '3px 9px',
                            'font-size': 'var(--fs-xs)',
                            border:
                              activeResearchRun()?.id === r.id
                                ? '1px solid var(--accent-border)'
                                : '1px solid var(--border)',
                            background:
                              activeResearchRun()?.id === r.id
                                ? 'var(--accent-soft)'
                                : 'var(--bg-surface)',
                            color:
                              activeResearchRun()?.id === r.id
                                ? 'var(--accent)'
                                : 'var(--fg-muted)',
                            'border-radius': 'var(--r-sm)',
                          }}
                        >
                          {r.query.slice(0, 28)}
                          {r.query.length > 28 ? '…' : ''} · {r.status.replace('_', ' ')}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>

                {/* Inline Live Online Research Run card for active session */}
                <Show when={!researchDismissed() && activeResearchRun()}>
                  {(run) => (
                    <ResearchTimeline
                      run={run()}
                      onUpdated={(updated) => {
                        upsertSessionResearchRun(updated)
                        if (updated.status === 'running' || updated.status === 'planning') {
                          subscribeSessionResearch(updated.id)
                        }
                      }}
                      onOpenBranch={(id) => void props.store.selectSession(id)}
                      onRetry={(r) => void launchSessionResearch(r.query, r.mode)}
                      onInsertToChat={(r) => {
                        const summary = (r.reportMarkdown || '').slice(0, 1400)
                        const cites = (r.citations ?? [])
                          .slice(0, 6)
                          .map((c) => `[${c.index}] ${c.title || c.url} — ${c.url}`)
                          .join('\n')
                        const draft = `Using this verified research on "${r.query}":\n\n${summary}${cites ? `\n\nSources:\n${cites}` : ''}\n\n`
                        props.store.setInput(draft)
                        setResearchMode('off')
                        toast.success('Research summary inserted into prompt')
                        queueMicrotask(() => {
                          inputRef?.focus()
                          autoGrow()
                        })
                      }}
                      onDismiss={() => setResearchDismissed(true)}
                    />
                  )}
                </Show>

                <Show when={researchDismissed() && sessionResearchRuns().length > 0}>
                  <div style={{ display: 'flex', 'justify-content': 'flex-end' }}>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => setResearchDismissed(false)}
                      style={{
                        padding: '4px 10px',
                        'font-size': 'var(--fs-xs)',
                        border: '1px solid var(--border)',
                        'border-radius': 'var(--r-sm)',
                        color: 'var(--accent)',
                      }}
                    >
                      🌐 Show Research ({sessionResearchRuns().length})
                    </button>
                  </div>
                </Show>

                {/* ARIA live region for streaming */}
                <div role="status" aria-live="polite" aria-atomic="true" class="sr-only">
                  {liveStatus()}
                </div>
              </Show>
              <div style={{ height: '4px', 'flex-shrink': '0' }} />
            </Show>
          </div>
        </div>

        <Show when={!pinned()}>
          <button
            type="button"
            class="jump-pill"
            onClick={() => {
              setPinned(true)
              scrollToBottom(true)
            }}
          >
            ↓ Jump to latest
          </button>
        </Show>
      </div>

      {/* composer */}
      <Show when={s().currentId}>
        <div style={{ padding: '0 var(--sp-4) var(--sp-3)' }}>
          <Show when={runningJobs().length > 0}>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '6px',
                'margin-bottom': '8px',
              }}
            >
              <For each={runningJobs()}>
                {(job) => (
                  <div
                    class="card"
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      padding: '8px 10px',
                      background: 'var(--warn-soft)',
                      border: '1px solid var(--warn-border)',
                    }}
                  >
                    <span
                      class="dot dot-pulse"
                      style={{
                        background: 'var(--warn)',
                        width: '8px',
                        height: '8px',
                        flex: 'none',
                      }}
                    />
                    <span
                      style={{
                        flex: '1',
                        'min-width': '0',
                        'font-size': 'var(--fs-xs)',
                        color: 'var(--fg)',
                        'white-space': 'nowrap',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                      }}
                    >
                      {job.agent ? `${job.agent}: ` : ''}
                      {job.prompt.slice(0, 100)}
                      {job.prompt.length > 100 ? '…' : ''}
                    </span>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() =>
                        void api
                          .cancelJob(job.id)
                          .then(() => {
                            void refetchJobs()
                            toast.success('Job cancelled')
                          })
                          .catch((e) => toast.error(`Cancel failed: ${(e as Error).message}`))
                      }
                      title="Cancel background job"
                      aria-label="Cancel background job"
                      style={{
                        padding: '3px 8px',
                        'font-size': 'var(--fs-xs)',
                        border: '1px solid var(--border)',
                        'border-radius': 'var(--r-full)',
                        flex: 'none',
                        'min-height': '28px',
                      }}
                    >
                      ✕ cancel
                    </button>
                  </div>
                )}
              </For>
            </div>
          </Show>
          <Show when={s().doomLoop}>
            {(dl) => {
              const d = dl()
              return (
                <div
                  role="alert"
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    gap: '8px',
                    padding: '8px 10px',
                    'margin-bottom': '8px',
                    background: 'var(--warn-soft)',
                    border: '1px solid var(--warn-border)',
                    'border-radius': 'var(--r-md)',
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg)',
                  }}
                >
                  <span style={{ flex: '1', 'min-width': '0' }}>
                    ⚠ Doom-loop detected: {d.reason} — tool "{d.tool}"
                    {d.pattern ? ` · ${d.pattern.slice(0, 3).join(' → ')}` : ''}
                  </span>
                  <button
                    type="button"
                    class="btn btn-warn-ghost"
                    onClick={() => void props.store.rewindDoomLoop()}
                    aria-label="Rewind doom-loop"
                    style={{
                      padding: '4px 10px',
                      'font-size': 'var(--fs-xs)',
                      'border-radius': 'var(--r-md)',
                      flex: 'none',
                      'min-height': '28px',
                    }}
                  >
                    ↩ Rewind
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={async () => {
                      const tool = d.tool
                      try {
                        await addPermissionRule(tool, '*', 'deny')
                        toast.success(`Will never repeat ${tool}`)
                        props.store.clearDoomLoop()
                      } catch (e) {
                        toast.error(`Failed to add deny rule: ${(e as Error).message}`)
                      }
                    }}
                    style={{
                      padding: '4px 10px',
                      'font-size': 'var(--fs-xs)',
                      'border-radius': 'var(--r-md)',
                      flex: 'none',
                      'min-height': '28px',
                    }}
                    title="Never repeat this pattern — add deny rule"
                    aria-label="Never repeat this tool"
                  >
                    ⛔ Never repeat
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => props.store.clearDoomLoop()}
                    aria-label="Dismiss doom-loop warning"
                    style={{
                      padding: '4px 8px',
                      'font-size': 'var(--fs-xs)',
                      flex: 'none',
                      'min-height': '28px',
                    }}
                  >
                    ✕
                  </button>
                </div>
              )
            }}
          </Show>
          <Show when={s().budgetWarning}>
            {(msg) => (
              <div
                role="alert"
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '8px',
                  padding: '8px 10px',
                  'margin-bottom': '8px',
                  background: 'var(--warn-soft)',
                  border: '1px solid var(--warn-border)',
                  'border-radius': 'var(--r-md)',
                  'font-size': 'var(--fs-xs)',
                  color: 'var(--fg)',
                }}
              >
                <span style={{ flex: '1', 'min-width': '0' }}>⚠ {msg()}</span>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => props.store.clearBudgetWarning()}
                  aria-label="Dismiss budget warning"
                  style={{
                    padding: '4px 8px',
                    'font-size': 'var(--fs-xs)',
                    flex: 'none',
                    'min-height': '28px',
                  }}
                >
                  ✕
                </button>
              </div>
            )}
          </Show>
          <Show when={s().queued.length > 0}>
            <div
              style={{ padding: '0 2px 6px', 'font-size': 'var(--fs-xs)', color: 'var(--warn)' }}
              role="status"
            >
              ⏳ {s().queued.length} message{s().queued.length === 1 ? '' : 's'} queued — will run
              after the current turn
            </div>
          </Show>
          {/* silent SSE — streaming with no delta yet (event:error store path keeps ErrorCard wired) */}
          <Show
            when={
              s().streaming &&
              !s().streamText &&
              !s().error &&
              !s().messages[s().messages.length - 1]?.content
            }
          >
            <div class="mira-silent-sse" role="status" aria-live="polite">
              <span
                class="dot dot-pulse"
                style={{ background: 'var(--accent)', width: '8px', height: '8px', flex: 'none' }}
              />
              <span>Agent is thinking — waiting for the first token…</span>
              <span
                style={{
                  'margin-left': 'auto',
                  'font-size': 'var(--fs-2xs)',
                  color: 'var(--fg-faint)',
                  'font-family': 'var(--font-mono)',
                }}
              >
                SSE stream open
              </span>
            </div>
          </Show>
          {/* inline tool permission gates */}
          <Show when={s().pendingPermissions.length > 0}>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '8px',
                'margin-bottom': '8px',
              }}
            >
              <For each={s().pendingPermissions}>
                {(perm) => {
                  const remainingSec = () =>
                    perm.expiresAt
                      ? Math.max(0, Math.ceil((perm.expiresAt - nowMs()) / 1000))
                      : null
                  const argsPreview = () => {
                    const a = perm.args
                    if (!a || typeof a !== 'object') return ''
                    if (typeof (a as { command?: unknown }).command === 'string') {
                      return (a as { command: string }).command
                    }
                    try {
                      return JSON.stringify(a, null, 2).slice(0, 320)
                    } catch {
                      return String(a)
                    }
                  }
                  return (
                    <div
                      class="approval-gate"
                      role="dialog"
                      aria-label={`Permission required for ${perm.tool}`}
                      style={{
                        border: '1px solid var(--warn-border)',
                        background: 'var(--bg-surface)',
                      }}
                    >
                      <div
                        class="approval-gate-title"
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                          gap: '8px',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <span
                          style={{ display: 'inline-flex', 'align-items': 'center', gap: '8px' }}
                        >
                          <span>🛡 Permission required</span>
                          <code
                            style={{
                              'font-family': 'var(--font-mono)',
                              'font-size': 'var(--fs-xs)',
                              padding: '1px 6px',
                              'border-radius': 'var(--r-sm)',
                              background: 'var(--warn-soft)',
                              color: 'var(--warn)',
                              border: '1px solid var(--warn-border)',
                            }}
                          >
                            {perm.tool}
                          </code>
                          <Show when={perm.risk && perm.risk !== 'low'}>
                            <span
                              style={{
                                'font-size': 'var(--fs-2xs)',
                                color:
                                  perm.risk === 'critical' || perm.risk === 'high'
                                    ? 'var(--danger)'
                                    : 'var(--warn)',
                                'text-transform': 'uppercase',
                                'font-weight': '700',
                              }}
                            >
                              {perm.risk}
                            </span>
                          </Show>
                        </span>
                        <Show when={remainingSec() !== null}>
                          <span
                            class="tabular-nums"
                            style={{
                              'font-size': 'var(--fs-2xs)',
                              'font-family': 'var(--font-mono)',
                              color: remainingSec()! <= 30 ? 'var(--danger)' : 'var(--fg-faint)',
                            }}
                          >
                            {remainingSec()}s left
                          </span>
                        </Show>
                      </div>
                      <Show when={argsPreview()}>
                        <pre
                          style={{
                            margin: '0',
                            padding: '8px 10px',
                            'border-radius': 'var(--r-sm)',
                            background: 'var(--bg-app)',
                            border: '1px solid var(--border)',
                            'font-family': 'var(--font-mono)',
                            'font-size': 'var(--fs-xs)',
                            'white-space': 'pre-wrap',
                            'word-break': 'break-word',
                            'max-height': '140px',
                            overflow: 'auto',
                            color: 'var(--fg)',
                          }}
                        >
                          {argsPreview()}
                        </pre>
                      </Show>
                      <Show when={perm.reason}>
                        <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                          {perm.reason}
                        </div>
                      </Show>
                      <div
                        style={{
                          display: 'flex',
                          gap: '8px',
                          'flex-wrap': 'wrap',
                          'margin-top': '2px',
                        }}
                      >
                        <button
                          type="button"
                          class="btn btn-solid"
                          onClick={() =>
                            void props.store.answerPermission(perm.toolCallID, perm.nonce, 'allow')
                          }
                          style={{
                            padding: '6px 12px',
                            'font-size': 'var(--fs-xs)',
                            'min-height': '32px',
                          }}
                        >
                          ✓ Allow Once
                        </button>
                        <button
                          type="button"
                          class="btn btn-outline"
                          onClick={() =>
                            void props.store.answerPermission(
                              perm.toolCallID,
                              perm.nonce,
                              'allow',
                              {
                                alwaysAllowTool: perm.tool,
                              },
                            )
                          }
                          style={{
                            padding: '6px 12px',
                            'font-size': 'var(--fs-xs)',
                            'min-height': '32px',
                          }}
                        >
                          Always Allow {perm.tool}
                        </button>
                        <button
                          type="button"
                          class="btn btn-danger-ghost"
                          onClick={() =>
                            void props.store.answerPermission(perm.toolCallID, perm.nonce, 'deny')
                          }
                          style={{
                            padding: '6px 12px',
                            'font-size': 'var(--fs-xs)',
                            'min-height': '32px',
                          }}
                        >
                          ✕ Deny
                        </button>
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
          {/* inline HITL — same wiring as floating QuestionPrompt, but anchored above composer so mobile keeps it visible */}
          <Show when={s().pendingQuestion}>
            {(q) => (
              <div
                class="approval-gate"
                role="dialog"
                aria-label="Mira needs your input"
                style={{ 'margin-bottom': '8px' }}
              >
                <div class="approval-gate-title">
                  ▣ Mira needs your input · {q().questionID.slice(0, 8)}
                </div>
                <For each={q().questions}>
                  {(qq) => (
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                      <div
                        style={{
                          display: 'flex',
                          gap: '8px',
                          'align-items': 'baseline',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <span
                          class="pill pill-accent"
                          style={{ 'font-size': 'var(--fs-2xs)', padding: '1px 7px' }}
                        >
                          {qq.header}
                        </span>
                        <span style={{ 'font-size': 'var(--fs-sm)', 'font-weight': '600' }}>
                          {qq.question}
                        </span>
                        <span style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                          {qq.multiple ? 'select all that apply' : 'select one'}
                        </span>
                      </div>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                        <For each={qq.options}>
                          {(opt) => {
                            const selected = () =>
                              (inlineSel()[qq.header] ?? []).includes(opt.label)
                            return (
                              <button
                                type="button"
                                onClick={() => toggleInline(qq.header, opt.label, !!qq.multiple)}
                                aria-pressed={selected() ? 'true' : 'false'}
                                style={{
                                  display: 'flex',
                                  gap: '10px',
                                  'align-items': 'flex-start',
                                  'text-align': 'left',
                                  padding: '9px 12px',
                                  'border-radius': 'var(--r-md)',
                                  border: selected()
                                    ? '1px solid var(--accent-border)'
                                    : '1px solid var(--border-strong)',
                                  background: selected() ? 'var(--accent-soft)' : 'var(--bg-app)',
                                  color: 'var(--fg)',
                                  cursor: 'pointer',
                                }}
                              >
                                <span
                                  aria-hidden="true"
                                  style={{
                                    width: '15px',
                                    height: '15px',
                                    'border-radius': qq.multiple ? '4px' : '50%',
                                    border: selected()
                                      ? '1px solid var(--accent)'
                                      : '1px solid var(--border-strong)',
                                    background: selected() ? 'var(--accent)' : 'transparent',
                                    display: 'grid',
                                    'place-items': 'center',
                                    color: 'var(--on-accent)',
                                    'font-size': '9px',
                                    flex: 'none',
                                    'margin-top': '2px',
                                  }}
                                >
                                  {selected() ? '✓' : ''}
                                </span>
                                <span style={{ flex: '1' }}>
                                  <span
                                    style={{
                                      display: 'block',
                                      'font-size': 'var(--fs-sm)',
                                      'font-weight': '600',
                                    }}
                                  >
                                    {opt.label}
                                  </span>
                                  <Show when={opt.description}>
                                    <span
                                      style={{
                                        display: 'block',
                                        'font-size': 'var(--fs-xs)',
                                        color: 'var(--fg-subtle)',
                                        'margin-top': '2px',
                                      }}
                                    >
                                      {opt.description}
                                    </span>
                                  </Show>
                                </span>
                              </button>
                            )
                          }}
                        </For>
                      </div>
                    </div>
                  )}
                </For>
                <button
                  type="button"
                  class="btn btn-solid"
                  onClick={submitInline}
                  disabled={Object.values(inlineSel()).every((a) => a.length === 0)}
                  style={{ padding: '9px', 'font-size': 'var(--fs-sm)', 'margin-top': '4px' }}
                >
                  Reply →
                </button>
              </div>
            )}
          </Show>
          <Show when={!s().error && missingKeyProvider()}>
            {(mkp) => {
              const prov = mkp()
              const providers = () => props.settings?.state.providers ?? []
              const fallbackModel = () =>
                pickFirstConfiguredModel(providers(), props.settings?.state.config?.model)
              return (
                <div
                  role="alert"
                  data-slot="missing-key-model-banner"
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'flex-wrap': 'wrap',
                    gap: '8px',
                    padding: '8px 10px',
                    'margin-bottom': '8px',
                    background: 'var(--warn-soft)',
                    border: '1px solid var(--warn-border)',
                    'border-radius': 'var(--r-md)',
                    'font-size': 'var(--fs-xs)',
                    color: 'var(--fg)',
                  }}
                >
                  <span style={{ flex: '1', 'min-width': '200px' }}>
                    ⚠ Model{' '}
                    <code style={{ 'font-family': 'var(--font-mono)' }}>
                      {activeEffectiveModel()}
                    </code>{' '}
                    has no API key configured for provider <strong>{prov.name || prov.id}</strong>{' '}
                    on this device.
                  </span>
                  <button
                    type="button"
                    class="btn btn-solid"
                    onClick={() => {
                      window.dispatchEvent(
                        new CustomEvent('mira:open-connect', {
                          detail: { provider: prov.id },
                        }),
                      )
                    }}
                    style={{
                      padding: '4px 10px',
                      'font-size': 'var(--fs-xs)',
                      'border-radius': 'var(--r-md)',
                      'min-height': '28px',
                      flex: 'none',
                    }}
                  >
                    Connect {prov.id} Key
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => {
                      const next = fallbackModel()
                      setSelectedModel(next)
                      const sid = s().currentId
                      if (sid) void props.store.updateSession(sid, { model: next })
                      toast.info(`Switched model to ${next}`)
                    }}
                    style={{
                      padding: '4px 10px',
                      'font-size': 'var(--fs-xs)',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-md)',
                      'min-height': '28px',
                      flex: 'none',
                    }}
                  >
                    Switch to {fallbackModel()}
                  </button>
                </div>
              )
            }}
          </Show>
          <Show when={s().error}>
            <div style={{ 'margin-bottom': '8px' }}>
              <ErrorCard
                message={s().error!}
                onDismiss={() => props.store.clearError()}
                onRetry={() => {
                  props.store.clearError()
                }}
              />
            </div>
          </Show>
          <form
            onSubmit={handleSubmit}
            class="composer"
            data-slot="composer"
            style={{
              display: 'flex',
              'flex-direction': 'column',
              padding: '10px 12px 9px',
              gap: '8px',
              position: 'relative',
            }}
          >
            <Show when={slashVisible()}>
              <SlashAutocomplete
                query={slashQuery()}
                commands={slashCommands()}
                selected={slashIndex()}
                onSelect={handleSlashSelect}
                onClose={() => setSlashDismissed(true)}
              />
            </Show>
            <PromptInput
              value={props.store.input()}
              onInput={(v) => {
                props.store.setInput(v)
                if (v.startsWith('/')) void props.settings?.loadAll()
              }}
              onSubmit={() => {
                if (s().streaming) return
                submitComposerPrompt()
              }}
              onQueue={() => {
                const raw = props.store.input().trim()
                const pills = filePills()
                const attachments = extractAttachmentsPayload(pills)
                const effectiveText = buildEffectivePrompt(raw, pills)
                if (!effectiveText && attachments.length === 0) return
                setFilePills([])
                void props.store.sendPrompt(
                  effectiveText,
                  selectedModel() || undefined,
                  attachments.length > 0 ? attachments : undefined,
                )
              }}
              onStop={() => props.store.stopStream()}
              streaming={s().streaming}
              disabled={s().streaming}
              settings={props.settings}
              selectedModel={selectedModel()}
              onModelSelect={(m) => {
                setSelectedModel(m)
                const id = s().currentId
                if (id) void props.store.updateSession(id, { model: m })
              }}
              selectedAgent={s().sessions.find((x) => x.id === s().currentId)?.agent || ''}
              onAgentSelect={(a) => {
                const id = s().currentId
                if (id) void props.store.updateSession(id, { agent: a })
              }}
              filePills={filePills()}
              onRemovePill={removeFilePill}
              onAddPill={addFilePill}
              slashCommands={slashCommands()}
              cwd={currentCwd()}
              researchMode={researchMode()}
              onResearchModeChange={setResearchMode}
            />
          </form>
        </div>
      </Show>
    </section>
  )
}
