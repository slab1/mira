import { For, Show, createSignal, createEffect, createMemo, onMount, onCleanup } from 'solid-js'
import type { AppStore } from '../stores/app'
import type { SettingsStore } from '../stores/settings'
import type { Message, Job, ResearchMode, ResearchRunDTO, AttachmentPayload } from '../api/client'
import { api, createIdempotencyKey, sessionParentId, addPermissionRule } from '../api/client'
import { SlashAutocomplete, filterCommands } from './CommandPalette'
import { CHAT_WORKFLOW_COMMANDS, dispatchSlashCommand } from './commandHelpers'
import { toast } from './Toast'
import { TurnList } from './SessionTurn'
import { resolveScrollPinState } from './scrollHelpers'
import { EMPTY_LIVE_SNAPSHOT, nextLiveStatus, type LiveSnapshot } from './liveStatus'
import { PromptInput, type FilePill } from './PromptInput'
import { PreviewModal, type PreviewResource } from './PreviewModal'
import { uxMode } from '../stores/uxMode'
import {
  deriveScopedPermissionPattern,
  extractMessageDisplayText,
  extractSlashTokenQuery,
  findMissingKeyProvider,
  OFFLINE_LOCAL_MODEL,
  pickFirstConfiguredModel,
} from './promptHelpers'
import { BranchExplorerDrawer } from './BranchExplorerDrawer'
import { CheckpointDrawer } from './CheckpointDrawer'
import { ResearchTimeline } from './ResearchTimeline'
import type { WorkbenchTab } from './workspaceHelpers'
import {
  classifyModelThinking,
  clearComposerDraft,
  crossSessionPromptHistory,
  mergePromptHistory,
  pushPromptHistory,
  readComposerDraft,
  removePromptHistory,
  saveComposerDraft,
  sendKeyMode,
} from '../stores/chatPrefs'
import { speakMiraText, stopMiraSpeech, voiceAutoSpeak } from '../stores/voice'

const WORKSPACE_STARTER_PROMPTS = [
  "Explain this project's architecture",
  'Find likely bugs or fragile error paths',
  'Summarize recent changes and suggest tests',
]

const GENERAL_STARTER_PROMPTS = [
  'Help me break down a technical architecture problem',
  'Draft a checklist for reviewing production code',
  'Search the web for latest best practices on…',
]

const contentOf = (m: Message) => extractMessageDisplayText(m)

// ── Error recovery card ───────────────────────────────────────────────

function ErrorCard(props: {
  message: string
  errorCode?: string | null
  fallbackModel?: string
  onSwitchModel?: () => void
  onUseOfflineMode?: () => void
  onResetWorkspace?: () => void
  onReconnect?: () => void
  onRetry?: () => void
  /** Continue an interrupted turn from the saved partial response. */
  onContinue?: () => void
  onDismiss: () => void
}) {
  const missingProvider = () => {
    const m = /No API key configured for provider "([^"]+)"/i.exec(props.message)
    return m?.[1]
  }
  const isMissingKey = () => /no api key configured|NO_API_KEY/i.test(props.message)
  const isMissingLocalRuntime = () =>
    /local runtime ["']?llama-server["']? is not installed/i.test(props.message)
  const [installingRuntime, setInstallingRuntime] = createSignal(false)
  const [runtimeInstallText, setRuntimeInstallText] = createSignal<string | null>(null)
  let runtimePollTimer: ReturnType<typeof setInterval> | null = null

  const clearRuntimePoll = () => {
    if (runtimePollTimer !== null) {
      clearInterval(runtimePollTimer)
      runtimePollTimer = null
    }
  }
  onCleanup(clearRuntimePoll)

  const handleInstallRuntime = async () => {
    if (installingRuntime()) return
    setInstallingRuntime(true)
    setRuntimeInstallText('Starting runtime install…')
    try {
      const res = await api.installOfflineRuntime()
      setRuntimeInstallText(res.job?.detail || 'Downloading llama-server…')
      clearRuntimePoll()
      runtimePollTimer = setInterval(() => {
        void (async () => {
          try {
            const st = await api.getOfflineRuntime()
            const job = st.runtime.job
            if (job) {
              setRuntimeInstallText(
                `${job.detail}${job.progressPct !== null && job.status === 'downloading' ? ` (${job.progressPct}%)` : ''}`,
              )
            }
            if (st.runtime.installed || job?.status === 'ready') {
              clearRuntimePoll()
              setInstallingRuntime(false)
              setRuntimeInstallText('Runtime installed — click Retry to continue.')
              window.dispatchEvent(new CustomEvent('mira:providers-refresh'))
              toast('llama-server runtime installed', 'success')
            } else if (job?.status === 'failed') {
              clearRuntimePoll()
              setInstallingRuntime(false)
              setRuntimeInstallText(job.error || job.detail || 'Runtime installation failed.')
            }
          } catch {
            // Keep polling on transient error
          }
        })()
      }, 1000)
    } catch (err) {
      setInstallingRuntime(false)
      setRuntimeInstallText(err instanceof Error ? err.message : String(err))
    }
  }

  const isWorkspaceErr = () =>
    /WORKSPACE_LIFECYCLE_ERROR|missing or unavailable|Isolated working directory .* is missing|WORKSPACE_FORBIDDEN|WORKSPACE_CONFINEMENT_VIOLATION/i.test(
      props.message,
    )
  const isRateLimit = () => /429|rate limit|quota|overloaded|too many requests/i.test(props.message)
  const isSessionNotFound = () =>
    props.errorCode === 'SESSION_NOT_FOUND' || /session not found/i.test(props.message)
  const isStreamExhausted = () =>
    props.errorCode === 'STREAM_RECOVERY_EXHAUSTED' ||
    /STREAM_RECOVERY_EXHAUSTED|stream connection lost|could not be verified/i.test(props.message)
  const isStreamInterrupted = () =>
    props.errorCode === 'STREAM_INTERRUPTED' ||
    /STREAM_INTERRUPTED|interrupted by a server restart/i.test(props.message)

  const title = () => {
    if (isMissingLocalRuntime()) return 'Local runtime required'
    if (isMissingKey()) return 'Provider API key required'
    if (isWorkspaceErr()) return 'Workspace unavailable'
    if (isSessionNotFound()) return 'Chat session expired'
    if (isStreamInterrupted()) return 'Generation interrupted'
    if (isStreamExhausted()) return 'Stream connection lost'
    if (isRateLimit()) return 'Model rate limit reached'
    return 'Could not complete request'
  }

  const whyText = () => {
    if (isMissingLocalRuntime()) {
      return 'Your downloaded GGUF model is ready on disk, but the llama-server engine is not installed yet. Install the verified runtime once (it loads models automatically and unloads when idle), or switch to built-in offline mode.'
    }
    if (isMissingKey()) {
      return 'No API key is configured for this model or provider yet. Connect a provider key or switch to a configured model.'
    }
    if (isWorkspaceErr()) {
      return 'The session workspace folder could not be accessed (for example after a server restart or moved directory). Start a fresh chat or choose a workspace.'
    }
    if (isSessionNotFound()) {
      return 'This chat session no longer exists on the server (for example after a server restart or reset). Start a fresh chat or retry to send in a new session.'
    }
    if (isStreamInterrupted()) {
      return 'The previous response was interrupted while streaming (for example during a server restart). Reconnect to sync the saved transcript or retry.'
    }
    if (isStreamExhausted()) {
      return 'The live response stream dropped before finishing and automatic reconnects could not verify completion. Reconnect to check server status and sync messages.'
    }
    if (isRateLimit()) {
      return 'The upstream model provider temporarily throttled requests. Switch models or retry in a moment.'
    }
    return 'The request failed or the agent encountered an error. Review the details below and retry.'
  }

  return (
    <div class="error-card" role="alert">
      <div class="error-card-title">{title()}</div>
      <div class="error-card-why">
        <strong>What happened:</strong> {props.message}
      </div>
      <div class="error-card-why">
        <strong>Why:</strong> {whyText()}
      </div>
      <Show when={runtimeInstallText()}>
        <div class="error-card-why" style={{ color: 'var(--fg)' }}>
          {runtimeInstallText()}
        </div>
      </Show>
      <div class="error-card-next">
        <Show when={isMissingLocalRuntime()}>
          <button
            type="button"
            class="btn btn-solid"
            disabled={installingRuntime()}
            onClick={() => void handleInstallRuntime()}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            {installingRuntime() ? 'Installing Runtime…' : 'Install Runtime'}
          </button>
          <Show when={props.onUseOfflineMode}>
            <button
              type="button"
              class="btn btn-outline"
              onClick={() => {
                props.onUseOfflineMode?.()
                props.onDismiss()
              }}
              style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
            >
              Use Offline Mode
            </button>
          </Show>
        </Show>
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
          <Show when={props.onUseOfflineMode}>
            <button
              type="button"
              class="btn btn-outline"
              onClick={() => {
                props.onUseOfflineMode?.()
                props.onDismiss()
              }}
              style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
            >
              Use Offline Mode
            </button>
          </Show>
        </Show>
        <Show
          when={(isMissingKey() || isRateLimit()) && props.onSwitchModel && props.fallbackModel}
        >
          <button
            type="button"
            class="btn btn-outline"
            onClick={() => {
              props.onSwitchModel?.()
              props.onDismiss()
            }}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            Switch to {props.fallbackModel}
          </button>
        </Show>
        <Show when={(isWorkspaceErr() || isSessionNotFound()) && props.onResetWorkspace}>
          <button
            type="button"
            class="btn btn-solid"
            onClick={() => {
              props.onResetWorkspace?.()
              props.onDismiss()
            }}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            Start fresh chat
          </button>
        </Show>
        <Show when={(isStreamExhausted() || isStreamInterrupted()) && props.onReconnect}>
          <button
            type="button"
            class="btn btn-solid"
            onClick={() => props.onReconnect?.()}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            Reconnect &amp; sync
          </button>
        </Show>
        <Show when={isStreamInterrupted() && props.onContinue}>
          <button
            type="button"
            class="btn btn-solid"
            onClick={() => props.onContinue?.()}
            style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)' }}
          >
            Continue from partial response
          </button>
        </Show>
        <Show when={props.onRetry && !isMissingKey()}>
          <button
            type="button"
            class={
              isMissingLocalRuntime() ||
              isWorkspaceErr() ||
              isSessionNotFound() ||
              isStreamExhausted() ||
              isStreamInterrupted()
                ? 'btn btn-outline'
                : 'btn btn-solid'
            }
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

const CONTINUE_PROMPT = 'Continue from where you left off.'

function describePermissionAction(
  tool: string,
  args: unknown,
): { action: string; target: string; raw: string } {
  const t = tool.toLowerCase()
  const obj = args && typeof args === 'object' ? (args as Record<string, unknown>) : null
  let raw = ''
  if (obj) {
    try {
      raw = JSON.stringify(obj, null, 2)
    } catch {
      raw = String(args)
    }
  } else if (args !== undefined) {
    raw = String(args)
  }

  if (t === 'bash' || t === 'shell' || t === 'exec') {
    const cmd = typeof obj?.command === 'string' ? obj.command : raw
    return { action: 'Run shell command', target: cmd.slice(0, 240), raw }
  }
  if (t === 'edit' || t === 'patch') {
    const p =
      typeof obj?.path === 'string' ? obj.path : typeof obj?.file === 'string' ? obj.file : ''
    return { action: 'Edit workspace file', target: p || '(unspecified file)', raw }
  }
  if (t === 'write') {
    const p =
      typeof obj?.path === 'string' ? obj.path : typeof obj?.file === 'string' ? obj.file : ''
    return { action: 'Write workspace file', target: p || '(unspecified file)', raw }
  }
  if (t === 'delete' || t === 'remove' || t === 'rm') {
    const p = typeof obj?.path === 'string' ? obj.path : ''
    return { action: 'Delete file', target: p || raw.slice(0, 140), raw }
  }
  if (t === 'webfetch' || t === 'fetch' || t === 'websearch') {
    const u =
      typeof obj?.url === 'string' ? obj.url : typeof obj?.query === 'string' ? obj.query : ''
    return { action: 'Access web resource', target: u || '(external URL)', raw }
  }
  const fallbackTarget =
    typeof obj?.path === 'string'
      ? obj.path
      : typeof obj?.command === 'string'
        ? obj.command
        : raw.slice(0, 140)
  return { action: `Run tool: ${tool}`, target: fallbackTarget, raw }
}

function PermissionGateCard(props: {
  perm: {
    toolCallID: string
    tool: string
    args?: unknown
    nonce: string
    reason?: string
    risk?: string
    blastRadius?: string
    canUndo?: boolean
    expiresAt?: number
  }
  onAllowOnce: () => void
  onAlwaysAllow: () => void
  onDeny: () => void
}) {
  const [showRaw, setShowRaw] = createSignal(false)
  const [nowMs, setNowMs] = createSignal(Date.now())
  let allowOnceBtnRef: HTMLButtonElement | undefined
  let timer: number | undefined
  onMount(() => {
    const previousFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
    queueMicrotask(() => {
      if (allowOnceBtnRef && !document.activeElement?.closest?.('.approval-gate[role="dialog"]')) {
        allowOnceBtnRef.focus()
      }
    })
    // Only tick when there is a countdown to show.
    if (props.perm.expiresAt) timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    onCleanup(() => {
      if (timer) clearInterval(timer)
      queueMicrotask(() => {
        if (typeof document === 'undefined') return
        const nextGateBtn = document.querySelector<HTMLElement>(
          '.approval-gate button:not([disabled])',
        )
        if (nextGateBtn) {
          nextGateBtn.focus()
          return
        }
        if (
          previousFocus &&
          previousFocus.isConnected &&
          typeof previousFocus.focus === 'function'
        ) {
          previousFocus.focus()
          return
        }
        const composer = document.querySelector<HTMLElement>(
          '[data-slot="prompt-textarea"], [data-slot="composer"] textarea',
        )
        composer?.focus()
      })
    })
  })
  const summary = createMemo(() => describePermissionAction(props.perm.tool, props.perm.args))
  const scopedPattern = createMemo(() =>
    deriveScopedPermissionPattern(props.perm.tool, props.perm.args),
  )
  const remainingSec = () =>
    props.perm.expiresAt ? Math.max(0, Math.ceil((props.perm.expiresAt - nowMs()) / 1000)) : null
  const riskLabel = () => {
    const r = props.perm.risk
    if (!r) return null
    if (r === 'critical' || r === 'high') return { text: `${r} risk`, color: 'var(--danger)' }
    if (r === 'medium') return { text: 'medium risk', color: 'var(--warn)' }
    return { text: 'low risk', color: 'var(--fg-muted)' }
  }

  return (
    <div
      class="approval-gate"
      role="dialog"
      aria-label={`Permission required for ${props.perm.tool}`}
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
          style={{
            display: 'inline-flex',
            'align-items': 'center',
            gap: '8px',
            'flex-wrap': 'wrap',
          }}
        >
          <span>🛡 Permission required</span>
          <span style={{ 'font-weight': '700', color: 'var(--fg)' }}>{summary().action}</span>
          <Show when={riskLabel()}>
            {(rl) => (
              <span
                style={{
                  'font-size': 'var(--fs-2xs)',
                  color: rl().color,
                  'text-transform': 'uppercase',
                  'font-weight': '700',
                }}
              >
                {rl().text}
              </span>
            )}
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

      <div class="mira-perm-grid">
        <Show when={summary().target}>
          <div class="mira-perm-row">
            <span class="mira-perm-key">Target</span>
            <code class="mira-perm-val">{summary().target}</code>
          </div>
        </Show>
        <Show when={props.perm.reason}>
          <div class="mira-perm-row">
            <span class="mira-perm-key">Why</span>
            <span class="mira-perm-text">{props.perm.reason}</span>
          </div>
        </Show>
        <Show when={props.perm.blastRadius || typeof props.perm.canUndo === 'boolean'}>
          <div class="mira-perm-row">
            <span class="mira-perm-key">Impact</span>
            <span class="mira-perm-text">
              {[
                props.perm.blastRadius,
                typeof props.perm.canUndo === 'boolean'
                  ? props.perm.canUndo
                    ? 'Reversible via snapshot'
                    : 'Not automatically reversible'
                  : undefined,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
        </Show>
      </div>

      <Show when={showRaw() && summary().raw}>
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
          {summary().raw.slice(0, 600)}
        </pre>
      </Show>

      <div
        style={{
          display: 'flex',
          gap: '8px',
          'flex-wrap': 'wrap',
          'align-items': 'center',
          'margin-top': '2px',
        }}
      >
        <button
          ref={allowOnceBtnRef}
          type="button"
          class="btn btn-solid"
          onClick={props.onAllowOnce}
          style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)', 'min-height': '32px' }}
        >
          ✓ Allow once
        </button>
        <button
          type="button"
          class="btn btn-outline"
          onClick={props.onAlwaysAllow}
          title={`Persist allow rule: ${props.perm.tool} → ${scopedPattern()}`}
          style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)', 'min-height': '32px' }}
        >
          {scopedPattern() === props.perm.tool
            ? `Always allow ${props.perm.tool}`
            : `Always allow ${props.perm.tool} (${scopedPattern()})`}
        </button>
        <button
          type="button"
          class="btn btn-danger-ghost"
          onClick={props.onDeny}
          style={{ padding: '6px 12px', 'font-size': 'var(--fs-xs)', 'min-height': '32px' }}
        >
          ✕ Deny
        </button>
        <Show when={summary().raw}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setShowRaw((v) => !v)}
            aria-expanded={showRaw() ? 'true' : 'false'}
            style={{
              'margin-left': 'auto',
              padding: '4px 8px',
              'font-size': 'var(--fs-2xs)',
              color: 'var(--fg-subtle)',
              'min-height': '28px',
            }}
          >
            {showRaw() ? 'Hide raw payload' : 'Show raw payload'}
          </button>
        </Show>
      </div>
    </div>
  )
}

function QuestionGateCard(props: {
  question: {
    questionID: string
    questions: Array<{
      question: string
      header: string
      options: Array<{ label: string; description: string }>
      multiple?: boolean
    }>
  }
  selections: Record<string, string[]>
  onToggle: (header: string, label: string, multiple: boolean) => void
  onSubmit: () => void
  onDefer: () => void
}) {
  let gateRef: HTMLDivElement | undefined
  onMount(() => {
    const previousFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
    queueMicrotask(() => {
      if (gateRef && !document.activeElement?.closest?.('.approval-gate[role="dialog"]')) {
        const firstOpt = gateRef.querySelector<HTMLElement>('button:not([disabled])')
        firstOpt?.focus()
      }
    })
    onCleanup(() => {
      queueMicrotask(() => {
        if (typeof document === 'undefined') return
        const nextGateBtn = document.querySelector<HTMLElement>(
          '.approval-gate button:not([disabled])',
        )
        if (nextGateBtn) {
          nextGateBtn.focus()
          return
        }
        if (
          previousFocus &&
          previousFocus.isConnected &&
          typeof previousFocus.focus === 'function'
        ) {
          previousFocus.focus()
          return
        }
        const composer = document.querySelector<HTMLElement>(
          '[data-slot="prompt-textarea"], [data-slot="composer"] textarea',
        )
        composer?.focus()
      })
    })
  })

  const handleGroupKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const group = e.currentTarget as HTMLElement | null
    if (!group) return
    const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
    if (buttons.length === 0) return
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (idx === -1) return
    e.preventDefault()
    const nextIdx =
      e.key === 'ArrowDown'
        ? (idx + 1) % buttons.length
        : (idx - 1 + buttons.length) % buttons.length
    buttons[nextIdx]?.focus()
  }

  return (
    <div
      ref={gateRef}
      class="approval-gate"
      role="dialog"
      aria-labelledby="mira-question-title"
      data-slot="question-gate"
      style={{ 'margin-bottom': '8px' }}
      onKeyDown={(e) => {
        // Escape defers the question (it stays pending) and returns focus to the composer.
        if (e.key === 'Escape') {
          e.stopPropagation()
          props.onDefer()
        }
      }}
    >
      <div class="approval-gate-title" id="mira-question-title">
        ▣ Mira needs your input · {(props.question.questionID ?? '').slice(0, 8)}
      </div>
      <For each={props.question.questions ?? []}>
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
            <div
              role="group"
              aria-label={`${qq.header}: ${qq.question}`}
              onKeyDown={handleGroupKeyDown}
              style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}
            >
              <For each={qq.options ?? []}>
                {(opt) => {
                  const selected = () => (props.selections[qq.header] ?? []).includes(opt.label)
                  return (
                    <button
                      type="button"
                      onClick={() => props.onToggle(qq.header, opt.label, !!qq.multiple)}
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
        onClick={props.onSubmit}
        disabled={Object.values(props.selections).every((a) => a.length === 0)}
        style={{ padding: '9px', 'font-size': 'var(--fs-sm)', 'margin-top': '4px' }}
      >
        Reply →
      </button>
    </div>
  )
}

function PlaybookPreflightGateCard(props: {
  preflight: NonNullable<AppStore['state']['pendingPreflight']>
  onConfirm: (answers: Record<string, string>) => void
  onDismiss: () => void
}) {
  const [answers, setAnswers] = createSignal<Record<string, string>>({})
  let gateRef: HTMLDivElement | undefined

  onMount(() => {
    queueMicrotask(() => {
      const target = gateRef?.querySelector<HTMLElement>('input, button:not([disabled])')
      target?.focus()
    })
  })

  const missingUnanswered = () =>
    props.preflight.missingFields.some((f) => !(answers()[f.key] ?? '').trim())

  return (
    <div
      ref={gateRef}
      class="approval-gate"
      role="dialog"
      aria-labelledby="mira-preflight-title"
      data-slot="playbook-preflight-gate"
      style={{ 'margin-bottom': '8px' }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          props.onDismiss()
        }
      }}
    >
      <div class="approval-gate-title" id="mira-preflight-title">
        ▣ Pre-flight Gate L{props.preflight.gateLevel} · {props.preflight.playbookId}@
        {props.preflight.version}
      </div>
      <Show when={props.preflight.stopExplanation}>
        {(exp) => (
          <div
            data-slot="preflight-stop-banner"
            style={{
              padding: '8px 10px',
              background: 'var(--warn-soft)',
              border: '1px solid var(--warn-border)',
              'border-radius': 'var(--r-sm)',
              'font-size': 'var(--fs-xs)',
              color: 'var(--fg)',
              'line-height': '1.45',
            }}
          >
            {exp()}
          </div>
        )}
      </Show>
      <Show when={props.preflight.approvedPlan}>
        {(plan) => (
          <div
            data-slot="approved-mission-plan"
            style={{
              padding: '8px 10px',
              background: 'var(--bg-app)',
              border: '1px solid var(--border)',
              'border-radius': 'var(--r-sm)',
              'font-size': 'var(--fs-xs)',
              display: 'flex',
              'flex-direction': 'column',
              gap: '4px',
            }}
          >
            <div style={{ 'font-weight': '600', color: 'var(--fg)' }}>
              Approved Mission Plan Preview
            </div>
            <div style={{ color: 'var(--fg-muted)', 'font-family': 'var(--font-mono)' }}>
              Scope: {plan().scope ?? 'workspace'} · Permissions:{' '}
              {plan().permissions ?? 'readonly'}
            </div>
            <Show when={(plan().procedure ?? []).length > 0}>
              <div style={{ color: 'var(--fg-subtle)' }}>
                Procedure: {(plan().procedure ?? []).join(' → ')}
              </div>
            </Show>
            <Show when={(plan().verificationCriteria ?? []).length > 0}>
              <div style={{ color: 'var(--fg-subtle)', 'font-family': 'var(--font-mono)' }}>
                Proof: {(plan().verificationCriteria ?? []).join(' · ')}
              </div>
            </Show>
          </div>
        )}
      </Show>
      <For each={props.preflight.missingFields}>
        {(field) => (
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
            <label
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '600',
                color: 'var(--fg)',
              }}
            >
              {field.prompt}{' '}
              <span style={{ 'font-family': 'var(--font-mono)', color: 'var(--fg-faint)' }}>
                ({field.key})
              </span>
            </label>
            <Show when={(field.options ?? []).length > 0}>
              <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '6px' }}>
                <For each={field.options ?? []}>
                  {(opt) => {
                    const active = () => (answers()[field.key] ?? '') === opt
                    return (
                      <button
                        type="button"
                        class="btn btn-ghost"
                        onClick={() =>
                          setAnswers((prev) => ({ ...prev, [field.key]: opt }))
                        }
                        style={{
                          padding: '4px 10px',
                          'font-size': 'var(--fs-xs)',
                          border: active()
                            ? '1px solid var(--accent-border)'
                            : '1px solid var(--border-strong)',
                          background: active() ? 'var(--accent-soft)' : 'var(--bg-app)',
                        }}
                      >
                        {opt}
                      </button>
                    )
                  }}
                </For>
              </div>
            </Show>
            <input
              type="text"
              value={answers()[field.key] ?? ''}
              onInput={(e) =>
                setAnswers((prev) => ({ ...prev, [field.key]: e.currentTarget.value }))
              }
              placeholder={`Enter ${field.key}…`}
              style={{
                padding: '7px 10px',
                'border-radius': 'var(--r-sm)',
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-app)',
                color: 'var(--fg)',
                'font-size': 'var(--fs-xs)',
              }}
            />
          </div>
        )}
      </For>
      <div style={{ display: 'flex', gap: '8px', 'margin-top': '4px' }}>
        <button
          type="button"
          class="btn btn-solid"
          disabled={missingUnanswered()}
          onClick={() => props.onConfirm(answers())}
          style={{ flex: '1', padding: '8px 12px', 'font-size': 'var(--fs-xs)' }}
        >
          Confirm & Execute Plan →
        </button>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={props.onDismiss}
          style={{ padding: '8px 12px', 'font-size': 'var(--fs-xs)' }}
        >
          Cancel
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
  workbenchOpen?: boolean
  workbenchTab?: WorkbenchTab
  onToggleWorkbench?: (tab?: WorkbenchTab) => void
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
  let scrollContentRef: HTMLDivElement | undefined
  let inputRef: HTMLTextAreaElement | undefined
  let composerFormRef: HTMLFormElement | undefined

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
    const answers = (q.questions ?? []).map((qq) => ({
      header: qq.header,
      selections: inlineSel()[qq.header] ?? [],
    }))
    props.store.answerQuestion(q.questionID, answers)
    setInlineSel({})
  }

  // Model selector — sync only on explicit session switch so draft selection sticks
  const [selectedModel, setSelectedModel] = createSignal('')
  let prevModelSid: string | null | undefined = undefined
  createEffect(() => {
    const id = s().currentId
    if (id !== prevModelSid) {
      const isInitialMount = prevModelSid === undefined
      prevModelSid = id
      const sess = activeSession()
      if (sess?.model) {
        const isLegacyOffline =
          (sess.provider ?? '').toLowerCase() === 'offline' && !sess.model.startsWith('offline/')
        setSelectedModel(isLegacyOffline ? 'offline/mira-local' : sess.model)
      } else if (!id) {
        // Keep user's draft selection when starting a fresh draft
      } else {
        setSelectedModel('')
      }
      // Restore saved unsent draft when switching sessions (skip clobbering on initial mount if already populated).
      const restored = readComposerDraft(id)
      if (!isInitialMount || !props.store.input()) {
        props.store.setInput(restored)
        queueMicrotask(autoGrow)
      }
    }
  })
  const activeEffectiveModel = () =>
    selectedModel() || activeSession()?.model || props.settings?.state.config?.model || ''
  const fallbackConfiguredModel = createMemo(() =>
    pickFirstConfiguredModel(
      props.settings?.state.providers ?? [],
      props.settings?.state.config?.model,
    ),
  )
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

  // Workspace details popover, compact lineage/pinned disclosure, banner queue, preview-first rewind, and last prompt tracking for retry
  const [workspaceDetailsOpen, setWorkspaceDetailsOpen] = createSignal(false)
  const [childrenMenuOpen, setChildrenMenuOpen] = createSignal(false)
  const [pinnedStripOpen, setPinnedStripOpen] = createSignal(false)
  const [showAllNotices, setShowAllNotices] = createSignal(false)
  const [pendingRewindMsg, setPendingRewindMsg] = createSignal<Message | null>(null)
  const [skipRewindPreview, setSkipRewindPreview] = createSignal<boolean>(
    (() => {
      try {
        return localStorage.getItem('mira.skipRewindPreview') === '1'
      } catch {
        return false
      }
    })(),
  )
  const [lastSubmittedPrompt, setLastSubmittedPrompt] = createSignal<{
    sessionId: string | null
    text: string
    attachments?: AttachmentPayload[]
    idempotencyKey: string
  } | null>(null)

  // Mira Branches & Checkpoints & Live Online Research state
  const [branchesOpen, setBranchesOpen] = createSignal(false)
  const [checkpointsOpen, setCheckpointsOpen] = createSignal(false)
  const [researchMode, setResearchMode] = createSignal<'off' | ResearchMode>('off')
  const [reasoningEffort, setReasoningEffort] = createSignal<'none' | 'low' | 'medium' | 'high'>(
    (() => {
      try {
        const stored = localStorage.getItem('mira.reasoningEffort')
        if (stored === 'none' || stored === 'low' || stored === 'medium' || stored === 'high') {
          return stored
        }
      } catch {}
      return 'medium'
    })(),
  )
  const updateReasoningEffort = (next: 'none' | 'low' | 'medium' | 'high') => {
    setReasoningEffort(next)
    try {
      localStorage.setItem('mira.reasoningEffort', next)
    } catch {}
  }
  const [rejectedReasoningModels, setRejectedReasoningModels] = createSignal<string[]>([])
  const refreshThinkingStatus = () => {
    void api
      .getThinkingStatus()
      .then((res) => {
        if (res && Array.isArray(res.rejectedReasoningEffort)) {
          setRejectedReasoningModels(res.rejectedReasoningEffort)
        }
      })
      .catch(() => {})
  }
  onMount(() => {
    refreshThinkingStatus()
  })
  let wasStreamingForThinking = false
  let lastAutoSpokenMsgId: string | null = null
  let lastVoiceSessionId: string | null = null
  createEffect(() => {
    const curSessionId = s().currentId ?? null
    const nowStreaming = s().streaming
    const msgs = s().messages
    if (curSessionId !== lastVoiceSessionId) {
      stopMiraSpeech()
      lastVoiceSessionId = curSessionId
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant')
      lastAutoSpokenMsgId = lastAssistant?.id ?? null
    }
    if (wasStreamingForThinking && !nowStreaming) {
      refreshThinkingStatus()
      if (voiceAutoSpeak()) {
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant')
        if (lastAssistant && lastAssistant.id !== lastAutoSpokenMsgId) {
          const text = extractMessageDisplayText(lastAssistant)
          if (text.trim()) {
            lastAutoSpokenMsgId = lastAssistant.id
            void speakMiraText(`auto-${lastAssistant.id}`, text)
          }
        }
      }
    }
    wasStreamingForThinking = nowStreaming
  })
  const thinkingCapability = createMemo(() =>
    classifyModelThinking(activeEffectiveModel(), rejectedReasoningModels()),
  )
  const promptHistory = createMemo<string[]>(() => {
    const sessionItems: string[] = []
    const last = lastSubmittedPrompt()
    if (last && (!last.sessionId || last.sessionId === s().currentId)) {
      sessionItems.push(last.text)
    }
    const msgs = s().messages
    for (let i = msgs.length - 1; i >= 0 && sessionItems.length < 30; i--) {
      const m = msgs[i]
      if (m?.role !== 'user') continue
      const content =
        typeof m.content === 'string' && m.content.trim()
          ? m.content
          : (m.parts ?? [])
              .filter((p) => p.type === 'text')
              .map((p) => p.text ?? '')
              .join('\n')
      if (content.trim()) sessionItems.push(content)
    }
    return mergePromptHistory(sessionItems, crossSessionPromptHistory())
  })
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
      setWorkspaceDetailsOpen(false)
      setChildrenMenuOpen(false)
      setPinnedStripOpen(false)
      setShowAllNotices(false)
      if (prevChatSessionId !== null) {
        setPinnedIds(new Set<string>())
        setFilePills([])
        setInlineSel({})
        setPinned(true)
        setLastSubmittedPrompt(null)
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

  const currentCwd = createMemo(() => {
    const sess = s().sessions.find((sess) => sess.id === s().currentId) as
      { cwd?: string | null } | undefined
    if (sess?.cwd?.trim()) return sess.cwd.trim()
    return props.store.selectedWorkspacePath().trim() || null
  })

  // Slash autocomplete (leading command token only — closes once whitespace begins)
  const slashQuery = () => extractSlashTokenQuery(props.store.input())
  const slashCommands = () => {
    const base = props.settings?.allCommands() ?? []
    const seen = new Set(base.map((c) => c.name))
    const merged = [...base, ...CHAT_WORKFLOW_COMMANDS.filter((e) => !seen.has(e.name))]
    if (uxMode() !== 'beginner') return merged
    return merged.map((c) =>
      c.name === '/fanout' || c.name === '/checkpoint'
        ? { ...c, description: `${c.description} (Pro)` }
        : c,
    )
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
    queueMicrotask(() => {
      inputRef?.focus()
      autoGrow()
    })
  }

  // Auto-scroll pinning
  const [pinned, setPinned] = createSignal(true)

  // Background jobs — poll every 4s while a session is active
  // NOTE: a plain signal, NOT createResource. A resource read under the app's Suspense
  // boundary flips it to its fallback on every refetch, which unmounted the whole chat
  // every 4s (screen flash, lost input focus, dropped keystrokes).
  const [jobs, setJobs] = createSignal<Job[]>([])
  let jobsRequestSeq = 0
  const refetchJobs = async (): Promise<void> => {
    const id = s().currentId
    const seq = ++jobsRequestSeq
    if (!id) {
      setJobs([])
      return
    }
    const next = await api.listJobs(id).catch(() => [] as Job[])
    // Drop stale responses (session switched or a newer request started).
    if (seq === jobsRequestSeq && s().currentId === id) {
      setJobs((prev) => {
        if (prev.length === next.length && prev.every((p, i) => {
          const n = next[i]
          return n && p.id === n.id && p.status === n.status && p.agent === n.agent && p.prompt === n.prompt
        })) {
          return prev
        }
        return next
      })
    }
  }
  createEffect(() => {
    void s().currentId
    void refetchJobs()
  })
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

  let isProgrammaticScroll = false
  let programmaticTimer: number | undefined
  let programmaticRaf: number | undefined
  let lastScrollTop = 0

  const scrollToBottom = (smooth: boolean) => {
    const el = scrollRef
    if (!el) return
    isProgrammaticScroll = true
    if (programmaticTimer) {
      clearTimeout(programmaticTimer)
      programmaticTimer = undefined
    }
    if (programmaticRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(programmaticRaf)
      programmaticRaf = undefined
    }
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      lastScrollTop = el.scrollTop
      programmaticTimer = window.setTimeout(() => {
        isProgrammaticScroll = false
        programmaticTimer = undefined
        if (scrollRef) lastScrollTop = scrollRef.scrollTop
      }, 450)
      return
    }
    el.scrollTop = el.scrollHeight
    lastScrollTop = el.scrollTop
    if (typeof requestAnimationFrame === 'function') {
      programmaticRaf = requestAnimationFrame(() => {
        programmaticRaf = undefined
        if (scrollRef && pinned()) {
          scrollRef.scrollTop = scrollRef.scrollHeight
          lastScrollTop = scrollRef.scrollTop
        }
        isProgrammaticScroll = false
      })
    } else {
      isProgrammaticScroll = false
    }
  }

  const followLatest = () => {
    if (!pinned()) return
    queueMicrotask(() => {
      if (pinned()) scrollToBottom(false)
    })
  }

  createEffect(() => {
    const msgs = s().messages
    void msgs.length
    const last = msgs[msgs.length - 1]
    if (last) {
      void last.id
      void last.content
      void last.parts?.length
      const lastPart = last.parts?.[last.parts.length - 1]
      if (lastPart) {
        void lastPart.text
        void lastPart.output
      }
    }
    followLatest()
  })
  createEffect(() => {
    void s().streamText
    // Never re-pin here: this effect re-runs on every streamed delta, so pinning would yank
    // a reader who scrolled up back to the bottom. Pinning happens only on send, on
    // session select, and when the user returns to the bottom (jump pill / scroll).
    void s().liveStreamEvents.length
    void s().error
    void s().pendingQuestion
    void s().pendingPermissions.length
    followLatest()
  })
  createEffect(() => {
    const r = activeResearchRun()
    if (!r) return
    void r.status
    void r.steps?.length
    void r.reportMarkdown
    if (!researchDismissed()) followLatest()
  })

  onMount(() => {
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (pinned()) scrollToBottom(false)
    })
    if (scrollRef) ro.observe(scrollRef)
    if (scrollContentRef) ro.observe(scrollContentRef)
    onCleanup(() => {
      ro.disconnect()
      if (programmaticTimer) clearTimeout(programmaticTimer)
      if (programmaticRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(programmaticRaf)
      }
    })
  })

  // Screen readers: announce start/end, permission gates, and stream loss transitions concisely.
  const [liveStatus, setLiveStatus] = createSignal('')
  let prevLive: LiveSnapshot = EMPTY_LIVE_SNAPSHOT
  createEffect(() => {
    const cur: LiveSnapshot = {
      streaming: !!s().streaming,
      stoppedByUser: !!s().stoppedByUser,
      permissionTools: s().pendingPermissions.map((p) => p.tool),
      errorCode: s().errorCode ?? null,
      questionId: s().pendingQuestion?.questionID ?? null,
    }
    const msg = nextLiveStatus(prevLive, cur)
    if (msg) setLiveStatus(msg)
    prevLive = cur
  })

  const markManualScroll = () => {
    if (isProgrammaticScroll) {
      isProgrammaticScroll = false
      if (programmaticTimer) {
        clearTimeout(programmaticTimer)
        programmaticTimer = undefined
      }
    }
  }

  const onScroll = () => {
    const el = scrollRef
    if (!el) return
    const next = resolveScrollPinState({
      currentlyPinned: pinned(),
      isProgrammaticScroll,
      scrollTop: el.scrollTop,
      lastScrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    })
    lastScrollTop = next.nextLastScrollTop
    if (next.pinned !== pinned()) setPinned(next.pinned)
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
      const idempotencyKey = createIdempotencyKey()
      setFilePills([])
      clearComposerDraft(s().currentId)
      pushPromptHistory(effectiveText)
      setLastSubmittedPrompt({
        sessionId: s().currentId ?? null,
        text: effectiveText,
        attachments: attachments.length > 0 ? attachments : undefined,
        idempotencyKey,
      })
      setPinned(true)
      scrollToBottom(false)
      void props.store.sendPrompt(
        effectiveText,
        selectedModel() || undefined,
        attachments.length > 0 ? attachments : undefined,
        undefined,
        { idempotencyKey, reasoningEffort: reasoningEffort() },
      )
    }
    if (e.key === 'Escape' && s().streaming) {
      // Don't auto-stop; user must click Stop explicitly
    }
  }
  const handleComposerKeyDownCapture = (e: KeyboardEvent) => {
    if (!slashVisible()) return
    const target = e.target as HTMLElement | null
    if (target?.dataset?.slot !== 'prompt-textarea') return
    const list = slashFiltered().slice(0, 8)
    if (e.key === 'ArrowDown' && list.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      setSlashIndex((i) => Math.min(i + 1, list.length - 1))
    } else if (e.key === 'ArrowUp' && list.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      setSlashIndex((i) => Math.max(i - 1, 0))
    } else if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && list.length > 0) {
      const pick = list[slashIndex()]
      if (pick) {
        e.preventDefault()
        e.stopPropagation()
        handleSlashSelect(pick.name)
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setSlashDismissed(true)
    }
  }
  onMount(() => {
    const onFocusComposer = () => {
      queueMicrotask(() => {
        inputRef?.focus()
        autoGrow()
      })
    }
    const onModelSelected = (e: Event) => {
      const m = (e as CustomEvent<{ model?: string }>).detail?.model
      if (typeof m === 'string') {
        setSelectedModel(m)
        const sid = s().currentId
        const sess = activeSession()
        if (
          sid &&
          m &&
          sess &&
          (sess.provider ?? '').toLowerCase() === 'offline' &&
          m !== OFFLINE_LOCAL_MODEL
        ) {
          void props.store.updateSession(sid, { model: m })
        }
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    window.addEventListener('mira:focus-composer', onFocusComposer)
    window.addEventListener('mira:model-selected', onModelSelected)
    composerFormRef?.addEventListener('keydown', handleComposerKeyDownCapture, true)
    onCleanup(() => {
      window.removeEventListener('keydown', onGlobalKey)
      window.removeEventListener('mira:focus-composer', onFocusComposer)
      window.removeEventListener('mira:model-selected', onModelSelected)
      composerFormRef?.removeEventListener('keydown', handleComposerKeyDownCapture, true)
    })
  })

  const submitComposerPrompt = () => {
    const raw = props.store.input().trim()
    const low = raw.toLowerCase()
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
    if (
      props.settings &&
      dispatchSlashCommand(
        raw,
        {
          store: props.store,
          settings: props.settings,
          focusComposer: () => inputRef?.focus(),
        },
        { fromComposerSubmit: true },
      )
    ) {
      return
    }
    if (researchMode() !== 'off' && raw) {
      const mode = researchMode() as ResearchMode
      clearComposerDraft(s().currentId)
      pushPromptHistory(raw)
      props.store.setInput('')
      void launchSessionResearch(raw, mode)
      return
    }
    const pills = filePills()
    const attachments = extractAttachmentsPayload(pills)
    const effectiveText = buildEffectivePrompt(raw, pills)
    if (!effectiveText && attachments.length === 0) return
    const idempotencyKey = createIdempotencyKey()
    setFilePills([])
    clearComposerDraft(s().currentId)
    pushPromptHistory(effectiveText)
    setLastSubmittedPrompt({
      sessionId: s().currentId ?? null,
      text: effectiveText,
      attachments: attachments.length > 0 ? attachments : undefined,
      idempotencyKey,
    })
    setPinned(true)
    scrollToBottom(false)
    void props.store.sendPrompt(
      effectiveText,
      selectedModel() || undefined,
      attachments.length > 0 ? attachments : undefined,
      undefined,
      { idempotencyKey, reasoningEffort: reasoningEffort() },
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

  const executeRewind = (m: Message) => {
    const sessionId = props.store.state.currentId
    const messageId = m.id
    if (!sessionId || !messageId) return
    const restoreText = m.role === 'user' ? contentOf(m).trim() : ''
    void api
      .revertSession(sessionId, messageId)
      .then((res) => {
        void props.store.loadMessages(sessionId)
        if (restoreText) {
          props.store.setInput(restoreText)
          queueMicrotask(() => inputRef?.focus())
        }
        toast.success(
          res.reverted > 0
            ? `Rewound ${res.reverted} file change${res.reverted === 1 ? '' : 's'}${restoreText ? ' — prompt restored to composer' : ''}`
            : restoreText
              ? 'Rewound turn — prompt restored to composer'
              : 'Rewound conversation to message',
        )
      })
      .catch((e) => toast.error(`Rewind failed: ${(e as Error).message}`))
  }

  const executeUndoFiles = (m: Message) => {
    const sessionId = props.store.state.currentId
    const messageId = m.id
    if (!sessionId || !messageId) return
    void api
      .revertSession(sessionId, messageId, { filesOnly: true })
      .then((res) => {
        void props.store.loadMessages(sessionId)
        toast.success(
          res.reverted > 0
            ? `Undid ${res.reverted} file change${res.reverted === 1 ? '' : 's'} (messages kept)`
            : 'No file snapshots to undo for this turn',
        )
      })
      .catch((e) => toast.error(`Undo files failed: ${(e as Error).message}`))
  }

  const requestRewind = (m: Message) => {
    if (skipRewindPreview()) {
      executeRewind(m)
      return
    }
    setPendingRewindMsg(m)
  }

  const rewindPreviewResources = createMemo<PreviewResource[]>(() => {
    const target = pendingRewindMsg()
    if (!target) return []
    const msgs = s().messages
    const idx = msgs.findIndex((msg) => msg.id === target.id)
    if (idx === -1) return []
    // Backend revertToMessage uses inclusive (created_at, rowid) >= boundary
    const affected = msgs.slice(idx)
    const out: PreviewResource[] = []
    if (affected.length > 0) {
      out.push({
        name: `${affected.length} ${affected.length === 1 ? 'message' : 'messages'} (including selected turn) will be removed`,
        type: 'Conversation',
      })
    }
    if (target.role === 'user' && contentOf(target).trim()) {
      out.push({
        name: 'Your prompt text will be restored to the composer to edit and resend',
        type: 'Composer',
      })
    }
    const seenFiles = new Set<string>()
    for (const msg of affected) {
      for (const part of msg.parts ?? []) {
        if (part.type !== 'tool_call' && part.type !== 'tool_result') continue
        const t = String(part.tool || '').toLowerCase()
        if (t !== 'write' && t !== 'edit' && t !== 'patch') continue
        const inp = (part.input && typeof part.input === 'object' ? part.input : {}) as Record<
          string,
          unknown
        >
        const p = typeof inp.path === 'string' ? inp.path.trim() : ''
        if (p && !seenFiles.has(p)) {
          seenFiles.add(p)
          out.push({ name: p, type: 'Revert file' })
        }
      }
    }
    if (out.length === 0) {
      out.push({
        name: 'Restore workspace & conversation state to selected turn',
        type: 'Snapshot',
      })
    }
    return out
  })

  const starterPrompts = createMemo(() =>
    currentCwd() ? WORKSPACE_STARTER_PROMPTS : GENERAL_STARTER_PROMPTS,
  )
  const workspaceDisplayName = createMemo(() => {
    const ctx = activeSession()?.projectContext
    if (ctx?.projectName) return ctx.projectName
    const cwd = currentCwd()
    if (!cwd) return null
    const clean = cwd.replace(/\/+$/, '').split('/').filter(Boolean)
    return clean[clean.length - 1] || cwd
  })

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
              class="btn btn-ghost mira-bar-btn"
              data-active={props.sessionsOpen ? 'true' : 'false'}
              onClick={() => props.onToggleSessions?.()}
              aria-expanded={props.sessionsOpen ? 'true' : 'false'}
              title="Toggle sessions list"
              aria-label="Toggle sessions list"
              style={{ padding: '4px 8px' }}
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
            title={activeSession()?.title || s().currentId || 'New chat'}
          >
            {activeSession()?.title ||
              (s().currentId ? `Session ${s().currentId?.slice(0, 8) ?? ''}` : 'New chat')}
          </span>
          <Show when={s().streaming || !s().connected}>
            <span
              style={{
                display: 'inline-flex',
                'align-items': 'center',
                gap: '5px',
                'font-size': 'var(--fs-2xs)',
                color: s().streaming ? 'var(--warn)' : 'var(--danger)',
                'font-weight': '600',
                'flex-shrink': '0',
              }}
            >
              <span
                class={s().streaming ? 'dot dot-pulse' : 'dot'}
                style={{
                  width: '6px',
                  height: '6px',
                  background: s().streaming ? 'var(--warn)' : 'var(--danger)',
                }}
              />
              {s().streaming ? 'Working' : 'Offline'}
            </span>
          </Show>
        </div>
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-shrink': '0' }}>
          <Show when={s().currentId && uxMode() !== 'beginner'}>
            <button
              type="button"
              class="btn btn-ghost mira-bar-btn"
              data-active={checkpointsOpen() ? 'true' : 'false'}
              onClick={() => {
                const next = !checkpointsOpen()
                setCheckpointsOpen(next)
                if (next) setBranchesOpen(false)
              }}
              aria-expanded={checkpointsOpen() ? 'true' : 'false'}
              title="Save, inspect, restore, or branch from session checkpoints"
            >
              ⚑ Checkpoints
            </button>
            <button
              type="button"
              class="btn btn-ghost mira-bar-btn"
              data-active={branchesOpen() ? 'true' : 'false'}
              onClick={() => {
                const next = !branchesOpen()
                setBranchesOpen(next)
                if (next) setCheckpointsOpen(false)
              }}
              aria-expanded={branchesOpen() ? 'true' : 'false'}
              title="Open visual branch tree, parallel fan-out, compare & merge"
            >
              ⎇ Branches
            </button>
          </Show>
          <button
            type="button"
            class="btn btn-ghost mira-bar-btn"
            onClick={() => {
              props.store.startDraft()
              queueMicrotask(() => inputRef?.focus())
            }}
            title="Start a new chat"
            style={{ color: 'var(--accent)' }}
          >
            + New
          </button>
          <Show when={props.onToggleWorkbench}>
            <button
              type="button"
              class="btn btn-ghost mira-bar-btn"
              data-active={props.workbenchOpen ? 'true' : 'false'}
              onClick={() => props.onToggleWorkbench?.()}
              aria-expanded={props.workbenchOpen ? 'true' : 'false'}
              title="Toggle coding workbench — Files, Changes & Terminal (⌘J)"
              aria-label="Toggle coding workbench"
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
                <rect width="18" height="18" x="3" y="3" rx="2" />
                <path d="M15 3v18" />
              </svg>
              <span>Workbench</span>
            </button>
          </Show>
          <Show when={props.onToggleActivity}>
            <button
              type="button"
              class="btn btn-ghost mira-bar-btn"
              data-active={props.activityOpen ? 'true' : 'false'}
              onClick={() => props.onToggleActivity?.()}
              aria-expanded={props.activityOpen ? 'true' : 'false'}
              title="Toggle activity & governance inspector"
              aria-label="Toggle activity inspector"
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

      {/* Unified Workspace Context & Session Lineage Strip */}
      <Show
        when={
          activeSession()?.projectContext ||
          currentCwd() ||
          props.store.selectedProjectId() ||
          parentSession() ||
          childSessions().length > 0
        }
      >
        <div
          class="mira-workspace-crumb"
          aria-label="Workspace context"
          style={{ position: 'relative' }}
        >
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              gap: '8px',
              'min-width': '0',
              flex: '1 1 200px',
              'flex-wrap': 'wrap',
            }}
          >
            <Show
              when={
                activeSession()?.projectContext || currentCwd() || props.store.selectedProjectId()
              }
            >
              <span
                class="mira-crumb-seg"
                title={workspaceDisplayName() || props.store.selectedProjectId() || 'Workspace'}
                style={{ color: 'var(--fg)', 'font-weight': '600' }}
              >
                {workspaceDisplayName() || props.store.selectedProjectId() || 'Workspace'}
              </span>
              <Show when={activeSession()?.projectContext?.branch}>
                <span
                  class="mira-crumb-seg"
                  title={activeSession()?.projectContext?.branch}
                  style={{ color: 'var(--fg-subtle)', 'font-family': 'var(--font-mono)' }}
                >
                  · {activeSession()?.projectContext?.branch}
                </span>
              </Show>
              <Show
                when={
                  activeSession()?.projectContext?.selectedSubpath &&
                  activeSession()?.projectContext?.selectedSubpath !== '.'
                }
              >
                <span
                  class="mira-crumb-seg"
                  title={activeSession()?.projectContext?.selectedSubpath}
                  style={{ color: 'var(--fg-subtle)', 'font-family': 'var(--font-mono)' }}
                >
                  · {activeSession()?.projectContext?.selectedSubpath}
                </span>
              </Show>
              <Show when={!activeSession()?.projectContext && props.store.selectedTargetFolder()}>
                <span
                  class="mira-crumb-seg"
                  title={props.store.selectedTargetFolder()}
                  style={{ color: 'var(--fg-subtle)', 'font-family': 'var(--font-mono)' }}
                >
                  · {props.store.selectedTargetFolder()}
                </span>
              </Show>
            </Show>

            <Show when={parentSession() || childSessions().length > 0}>
              <div
                aria-label="Session hierarchy"
                style={{
                  display: 'inline-flex',
                  'align-items': 'center',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'min-width': '0',
                }}
              >
                <Show when={parentSession()}>
                  {(p) => (
                    <button
                      type="button"
                      class="btn btn-ghost mira-crumb-btn"
                      data-active="true"
                      onClick={() => void props.store.selectSession(p().id)}
                      title={`Return to parent session (${p().id})`}
                      style={{
                        'max-width': '200px',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      ← {p().title || `Parent ${p().id.slice(0, 6)}`}
                    </button>
                  )}
                </Show>
                <Show when={childSessions().length > 0}>
                  <button
                    type="button"
                    class="btn btn-ghost mira-crumb-btn"
                    data-active={childrenMenuOpen() ? 'true' : 'false'}
                    onClick={() => {
                      setChildrenMenuOpen((v) => !v)
                      setWorkspaceDetailsOpen(false)
                    }}
                    aria-expanded={childrenMenuOpen() ? 'true' : 'false'}
                    aria-label={`View ${childSessions().length} child sessions`}
                  >
                    ↳ {childSessions().length} branch{childSessions().length === 1 ? '' : 'es'} ▾
                  </button>
                </Show>
              </div>
            </Show>
          </div>

          <Show
            when={
              activeSession()?.projectContext || currentCwd() || props.store.selectedProjectId()
            }
          >
            <button
              type="button"
              class="btn btn-ghost mira-crumb-btn"
              data-active={workspaceDetailsOpen() ? 'true' : 'false'}
              onClick={() => {
                setWorkspaceDetailsOpen((v) => !v)
                setChildrenMenuOpen(false)
              }}
              aria-expanded={workspaceDetailsOpen() ? 'true' : 'false'}
              aria-label="Inspect workspace details"
              style={{ border: 'none', background: 'transparent' }}
            >
              {workspaceDetailsOpen() ? 'Hide details' : 'Workspace details'}
            </button>
          </Show>

          <Show when={childrenMenuOpen() && childSessions().length > 0}>
            <div
              class="mira-workspace-popover"
              role="region"
              aria-label="Child sessions"
              style={{ gap: '6px' }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  'font-size': 'var(--fs-xs)',
                  'font-weight': '600',
                  color: 'var(--fg)',
                }}
              >
                <span>Child Sessions ({childSessions().length})</span>
                <button
                  type="button"
                  class="btn btn-ghost"
                  aria-label="Close child sessions"
                  onClick={() => setChildrenMenuOpen(false)}
                  style={{ padding: '2px 6px', 'font-size': 'var(--fs-xs)' }}
                >
                  ✕
                </button>
              </div>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px', 'max-height': '220px', overflow: 'auto' }}>
                <For each={childSessions()}>
                  {(child) => (
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => {
                        setChildrenMenuOpen(false)
                        void props.store.selectSession(child.id)
                      }}
                      title={`Open child session: ${child.title || child.id}`}
                      style={{
                        'justify-content': 'flex-start',
                        padding: '6px 8px',
                        'font-size': 'var(--fs-xs)',
                        border: '1px solid var(--border)',
                        background: 'var(--bg-app)',
                        color: 'var(--fg)',
                        'border-radius': 'var(--r-sm)',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      ↳ {child.title || `Session ${child.id.slice(0, 6)}`}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={workspaceDetailsOpen()}>
            <div class="mira-workspace-popover" role="region" aria-label="Workspace details">
              <Show when={activeSession()?.projectContext}>
                {(ctx) => (
                  <>
                    <div class="mira-perm-row">
                      <span class="mira-perm-key">Project</span>
                      <code class="mira-perm-val">
                        {ctx().projectName} ({ctx().projectId})
                      </code>
                    </div>
                    <div class="mira-perm-row">
                      <span class="mira-perm-key">Branch</span>
                      <code class="mira-perm-val">{ctx().branch}</code>
                    </div>
                    <div class="mira-perm-row">
                      <span class="mira-perm-key">Repository</span>
                      <code class="mira-perm-val">{ctx().repositoryRoot}</code>
                    </div>
                    <div class="mira-perm-row">
                      <span class="mira-perm-key">Working dir</span>
                      <code class="mira-perm-val">{ctx().selectedWorkingDirectory}</code>
                    </div>
                    <div class="mira-perm-row">
                      <span class="mira-perm-key">Isolated ws</span>
                      <code class="mira-perm-val">
                        {ctx().isolatedWorkingDirectory} ({ctx().workspaceId.slice(0, 12)})
                      </code>
                    </div>
                    <div class="mira-perm-row">
                      <span class="mira-perm-key">Policy</span>
                      <code class="mira-perm-val">
                        {ctx().rolePolicy} · {ctx().autonomyLevel}
                      </code>
                    </div>
                  </>
                )}
              </Show>
              <Show when={!activeSession()?.projectContext}>
                <div class="mira-perm-row">
                  <span class="mira-perm-key">Directory</span>
                  <code class="mira-perm-val">{currentCwd() || 'Not bound'}</code>
                </div>
                <Show when={activeSession()?.workspaceId || props.store.selectedProjectId()}>
                  <div class="mira-perm-row">
                    <span class="mira-perm-key">Identifier</span>
                    <code class="mira-perm-val">
                      {activeSession()?.workspaceId || props.store.selectedProjectId()}
                    </code>
                  </div>
                </Show>
              </Show>
              <div style={{ display: 'flex', 'justify-content': 'flex-end', 'margin-top': '4px' }}>
                <button
                  type="button"
                  class="btn btn-outline"
                  onClick={() => {
                    setWorkspaceDetailsOpen(false)
                    window.dispatchEvent(new CustomEvent('mira:open-settings'))
                  }}
                  style={{ padding: '4px 10px', 'font-size': 'var(--fs-xs)' }}
                >
                  Change workspace
                </button>
              </div>
            </div>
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
          onWheel={(e) => {
            if (e.deltaY < 0) {
              markManualScroll()
              if (scrollRef && scrollRef.scrollHeight > scrollRef.clientHeight + 8) {
                setPinned(false)
              }
            }
          }}
          onTouchStart={markManualScroll}
          onPointerDown={(e) => {
            if (e.target === scrollRef) markManualScroll()
          }}
          style={{ position: 'absolute', inset: '0' }}
        >
          <div
            ref={scrollContentRef}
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
              when={
                s().currentId &&
                (s().messages.length > 0 ||
                  s().loadingMessages ||
                  (activeResearchRun() && !researchDismissed()))
              }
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
                        width: '40px',
                        height: '40px',
                        'border-radius': 'var(--r-md)',
                        background: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        display: 'grid',
                        'place-items': 'center',
                        color: 'var(--accent)',
                        'font-size': '17px',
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
                      {s().currentId ? 'Start the conversation' : 'Ready when you are'}
                    </div>
                    <div
                      style={{
                        'font-size': 'var(--fs-sm)',
                        color: 'var(--fg-subtle)',
                        'max-width': '44ch',
                        'line-height': '1.55',
                      }}
                    >
                      {workspaceDisplayName()
                        ? `Working in ${workspaceDisplayName()}. Ask Mira to explore code, edit files safely with diffs, or run commands.`
                        : 'Type directly below to begin — Mira streams answers, cites sources, and tracks every file change with undo.'}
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
                      <For each={starterPrompts()}>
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
                <Show when={s().hasEarlierMessages}>
                  <div style={{ display: 'flex', 'justify-content': 'center', padding: '4px 0' }}>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      disabled={s().loadingEarlierMessages}
                      onClick={() => void props.store.loadEarlierMessages()}
                      aria-label="Load earlier messages"
                      style={{
                        padding: '5px 12px',
                        'font-size': 'var(--fs-xs)',
                        border: '1px solid var(--border)',
                        'border-radius': 'var(--r-md)',
                        color: 'var(--fg-muted)',
                      }}
                    >
                      {s().loadingEarlierMessages
                        ? 'Loading earlier messages…'
                        : 'Load earlier messages'}
                    </button>
                  </div>
                </Show>

                {/* Collapsible Pinned messages strip */}
                <Show when={pinnedIds().size > 0}>
                  {(() => {
                    const pinnedMessages = () =>
                      s().messages.filter((m) => pinnedIds().has(m.id))
                    const firstPinned = () => pinnedMessages()[0]
                    return (
                      <div
                        data-slot="pinned-strip"
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '6px',
                          padding: '6px 10px',
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border)',
                          'border-radius': 'var(--r-md)',
                          'margin-bottom': '4px',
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
                          <button
                            type="button"
                            class="btn btn-ghost"
                            onClick={() => setPinnedStripOpen((v) => !v)}
                            aria-expanded={pinnedStripOpen() ? 'true' : 'false'}
                            style={{
                              padding: '2px 4px',
                              'min-height': '24px',
                              'font-size': 'var(--fs-xs)',
                              color: 'var(--fg)',
                              'justify-content': 'flex-start',
                              flex: '1',
                              'min-width': '0',
                              gap: '6px',
                            }}
                          >
                            <span>📌</span>
                            <span style={{ 'font-weight': '600' }}>
                              Pinned ({pinnedIds().size})
                            </span>
                            <Show when={!pinnedStripOpen() && firstPinned()}>
                              {(fp) => (
                                <span
                                  style={{
                                    color: 'var(--fg-subtle)',
                                    overflow: 'hidden',
                                    'text-overflow': 'ellipsis',
                                    'white-space': 'nowrap',
                                    'font-weight': '400',
                                  }}
                                >
                                  — {contentOf(fp()).slice(0, 48)}
                                  {contentOf(fp()).length > 48 ? '…' : ''}
                                </span>
                              )}
                            </Show>
                          </button>
                          <button
                            type="button"
                            class="btn btn-ghost"
                            onClick={() => setPinnedStripOpen((v) => !v)}
                            aria-label={
                              pinnedStripOpen() ? 'Collapse pinned messages' : 'Show all pinned messages'
                            }
                            style={{
                              padding: '2px 6px',
                              'min-height': '24px',
                              'font-size': 'var(--fs-2xs)',
                              color: 'var(--fg-muted)',
                              'flex-shrink': '0',
                            }}
                          >
                            {pinnedStripOpen() ? 'Hide ▴' : 'Show ▾'}
                          </button>
                        </div>
                        <Show when={pinnedStripOpen()}>
                          <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                            <For each={pinnedMessages()}>
                              {(m) => (
                                <span class="msg-pinned-badge">
                                  {m.role === 'user' ? 'You' : 'Mira'}: {contentOf(m).slice(0, 40)}
                                  …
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
                      </div>
                    )
                  })()}
                </Show>

                <TurnList
                  messages={s().messages}
                  streaming={s().streaming}
                  liveStreamEvents={s().liveStreamEvents}
                  todos={s().todos}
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
                  onRewind={requestRewind}
                  onUndoFiles={executeUndoFiles}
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
                            activeResearchRun()?.id === r.id ? 'var(--accent)' : 'var(--fg-muted)',
                          'border-radius': 'var(--r-sm)',
                        }}
                      >
                        {(r.query ?? '').slice(0, 28)}
                        {(r.query ?? '').length > 28 ? '…' : ''} · {(r.status ?? '').replace('_', ' ')}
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
              <Show when={s().stoppedByUser && !s().streaming && !s().error}>
                <div class="mira-stopped-note" data-slot="stopped-by-user">
                  <span>Stopped by user. Partial output is kept.</span>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() =>
                      void props.store.sendPrompt(CONTINUE_PROMPT, selectedModel() || undefined)
                    }
                  >
                    Continue
                  </button>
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

      {/* composer — always visible & ready even before a session exists */}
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
                    {(job.prompt ?? '').slice(0, 100)}
                    {(job.prompt ?? '').length > 100 ? '…' : ''}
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
        {/* Priority-queued advisory notices (blocking gates & errors stay always visible below) */}
        {(() => {
          const activeNotices = () => {
            const list: Array<'doomLoop' | 'missingKey' | 'budgetWarning' | 'playbook'> = []
            if (s().doomLoop) list.push('doomLoop')
            if (!s().error && missingKeyProvider()) list.push('missingKey')
            if (s().budgetWarning) list.push('budgetWarning')
            if (s().activePlaybook || s().lastPlaybookProof) list.push('playbook')
            return list
          }
          const visibleNotices = () => {
            const all = activeNotices()
            if (showAllNotices() || all.length <= 1) return all
            return all.slice(0, 1)
          }
          const extraCount = () => Math.max(0, activeNotices().length - visibleNotices().length)
          return (
            <Show when={activeNotices().length > 0}>
              <div data-slot="advisory-banner-queue" style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'margin-bottom': '8px' }}>
                <Show when={visibleNotices().includes('doomLoop') && s().doomLoop}>
                  {(dl) => {
                    const d = dl()
                    return (
                      <div
                        role="alert"
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          'flex-wrap': 'wrap',
                          gap: '8px',
                          padding: '8px 10px',
                          background: 'var(--warn-soft)',
                          border: '1px solid var(--warn-border)',
                          'border-radius': 'var(--r-md)',
                          'font-size': 'var(--fs-xs)',
                          color: 'var(--fg)',
                        }}
                      >
                        <span style={{ flex: '1', 'min-width': '160px' }}>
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

                <Show when={visibleNotices().includes('missingKey') && missingKeyProvider()}>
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
                          {prov.isLocal
                            ? `uses local provider `
                            : `has no API key configured for provider `}
                          <strong>{prov.name || prov.id}</strong>
                          {prov.isLocal
                            ? ` which is not active on this device.`
                            : ` on this device.`}
                        </span>
                        <Show when={!prov.isLocal}>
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
                        </Show>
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
                        <button
                          type="button"
                          class="btn btn-outline"
                          onClick={() => {
                            setSelectedModel(OFFLINE_LOCAL_MODEL)
                            const sid = s().currentId
                            if (sid) void props.store.updateSession(sid, { model: OFFLINE_LOCAL_MODEL })
                            toast.info('Switched to Offline Mode (no API key required)')
                          }}
                          style={{
                            padding: '4px 10px',
                            'font-size': 'var(--fs-xs)',
                            'border-radius': 'var(--r-md)',
                            'min-height': '28px',
                            flex: 'none',
                          }}
                        >
                          Use Offline Mode
                        </button>
                      </div>
                    )
                  }}
                </Show>

                <Show when={visibleNotices().includes('budgetWarning') && s().budgetWarning}>
                  {(msg) => (
                    <div
                      role="alert"
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        padding: '8px 10px',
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

                <Show
                  when={
                    visibleNotices().includes('playbook') &&
                    (s().activePlaybook || s().lastPlaybookProof)
                  }
                >
                  <div
                    data-slot="playbook-status-strip"
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      'flex-wrap': 'wrap',
                      gap: '8px',
                      padding: '6px 10px',
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                      'border-radius': 'var(--r-sm)',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-muted)',
                      'font-family': 'var(--font-mono)',
                    }}
                  >
                    <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                      <Show when={s().activePlaybook}>
                        {(pb) => (
                          <span>
                            Playbook {pb().playbookId}@{pb().version} ·{' '}
                            {pb().permissionsCap ?? 'readonly'} · Preflight L{pb().gateLevel ?? 0}
                          </span>
                        )}
                      </Show>
                      <Show when={s().lastPlaybookProof}>
                        {(pr) => (
                          <span
                            style={{
                              color:
                                pr().verdict === 'VERIFIED'
                                  ? 'var(--ok)'
                                  : pr().verdict === 'FAILED_VERIFICATION'
                                    ? 'var(--danger)'
                                    : 'var(--warn)',
                              'font-weight': '600',
                            }}
                          >
                            · Proof {pr().verdict}
                          </span>
                        )}
                      </Show>
                    </div>
                    <Show when={s().activePlaybook}>
                      {(pb) => (
                        <a
                          href={`#/playbooks/${encodeURIComponent(pb().playbookId)}`}
                          style={{
                            color: 'var(--accent)',
                            'text-decoration': 'none',
                            'font-size': 'var(--fs-xs)',
                          }}
                        >
                          Inspect Playbook →
                        </a>
                      )}
                    </Show>
                  </div>
                </Show>

                <Show when={activeNotices().length > 1}>
                  <div style={{ display: 'flex', 'justify-content': 'flex-end' }}>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => setShowAllNotices((v) => !v)}
                      style={{
                        padding: '2px 8px',
                        'min-height': '22px',
                        'font-size': 'var(--fs-2xs)',
                        color: 'var(--fg-subtle)',
                      }}
                    >
                      {showAllNotices()
                        ? 'Collapse extra notices'
                        : `+${extraCount()} more notice${extraCount() === 1 ? '' : 's'}`}
                    </button>
                  </div>
                </Show>
              </div>
            </Show>
          )
        })()}

        <Show when={s().queued.length > 0}>
          <div
            style={{ padding: '0 2px 6px', 'font-size': 'var(--fs-xs)', color: 'var(--warn)' }}
            role="status"
          >
            ⏳ {s().queued.length} message{s().queued.length === 1 ? '' : 's'} queued — will run
            after the current turn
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
              {(perm) => (
                <PermissionGateCard
                  perm={perm}
                  onAllowOnce={() =>
                    void props.store.answerPermission(perm.toolCallID, perm.nonce, 'allow')
                  }
                  onAlwaysAllow={() =>
                    void props.store.answerPermission(perm.toolCallID, perm.nonce, 'allow', {
                      alwaysAllowTool: perm.tool,
                      pattern: deriveScopedPermissionPattern(perm.tool, perm.args),
                    })
                  }
                  onDeny={() =>
                    void props.store.answerPermission(perm.toolCallID, perm.nonce, 'deny')
                  }
                />
              )}
            </For>
          </div>
        </Show>
        {/* inline HITL — same wiring as floating QuestionPrompt, but anchored above composer so mobile keeps it visible */}
        <Show when={s().pendingQuestion}>
          {(q) => (
            <QuestionGateCard
              question={q()}
              selections={inlineSel()}
              onToggle={toggleInline}
              onSubmit={submitInline}
              onDefer={() => inputRef?.focus()}
            />
          )}
        </Show>
        {/* inline Playbook Preflight Gate — 3-part stop explanation, Approved Plan preview & HITL confirm */}
        <Show when={s().pendingPreflight}>
          {(pf) => (
            <PlaybookPreflightGateCard
              preflight={pf()}
              onConfirm={(ans) => void props.store.submitPreflightPause(ans, true)}
              onDismiss={() => {
                props.store.dismissPreflightPause()
                inputRef?.focus()
              }}
            />
          )}
        </Show>
        <Show when={s().error}>
          <div style={{ 'margin-bottom': '8px' }}>
            <ErrorCard
              message={s().error!}
              errorCode={s().errorCode}
              fallbackModel={fallbackConfiguredModel()}
              onSwitchModel={() => {
                const next = fallbackConfiguredModel()
                setSelectedModel(next)
                const sid = s().currentId
                if (sid) void props.store.updateSession(sid, { model: next })
                toast.info(`Switched model to ${next}`)
              }}
              onUseOfflineMode={() => {
                setSelectedModel(OFFLINE_LOCAL_MODEL)
                const sid = s().currentId
                if (sid) void props.store.updateSession(sid, { model: OFFLINE_LOCAL_MODEL })
                toast.info('Switched to Offline Mode (no API key required)')
              }}
              onResetWorkspace={() => {
                props.store.startDraft()
                queueMicrotask(() => inputRef?.focus())
              }}
              onReconnect={() => {
                props.store.clearError()
                void props.store.reconnectActiveStream()
              }}
              onDismiss={() => props.store.clearError()}
              onContinue={() => {
                props.store.clearError()
                void props.store.sendPrompt(CONTINUE_PROMPT, selectedModel() || undefined)
              }}
              onRetry={() => {
                props.store.clearError()
                const prev = lastSubmittedPrompt()
                const curSessionId = s().currentId ?? null
                if (prev && (prev.sessionId === curSessionId || curSessionId === null)) {
                  // Explicit retry after a surfaced error should start a fresh turn attempt
                  // rather than replaying a terminal failed stream idempotency record.
                  const freshKey = createIdempotencyKey()
                  setLastSubmittedPrompt({
                    ...prev,
                    sessionId: curSessionId,
                    idempotencyKey: freshKey,
                  })
                  void props.store.sendPrompt(
                    prev.text,
                    selectedModel() || undefined,
                    prev.attachments,
                    undefined,
                    { idempotencyKey: freshKey },
                  )
                } else {
                  setLastSubmittedPrompt(null)
                  queueMicrotask(() => inputRef?.focus())
                }
              }}
            />
          </div>
        </Show>
        <form
          ref={composerFormRef}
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
              loading={!!props.settings?.state.loading}
              onSelect={handleSlashSelect}
              onClose={() => setSlashDismissed(true)}
            />
          </Show>
          <PromptInput
            value={props.store.input()}
            onInput={(v) => {
              props.store.setInput(v)
              saveComposerDraft(s().currentId, v)
              if (v === '/') void props.settings?.loadAll()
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
              const idempotencyKey = createIdempotencyKey()
              setFilePills([])
              clearComposerDraft(s().currentId)
              pushPromptHistory(effectiveText)
              setLastSubmittedPrompt({
                sessionId: s().currentId ?? null,
                text: effectiveText,
                attachments: attachments.length > 0 ? attachments : undefined,
                idempotencyKey,
              })
              setPinned(true)
              scrollToBottom(false)
              void props.store.sendPrompt(
                effectiveText,
                selectedModel() || undefined,
                attachments.length > 0 ? attachments : undefined,
                undefined,
                { idempotencyKey, reasoningEffort: reasoningEffort() },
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
            selectedAgent={
              s().currentId
                ? s().sessions.find((x) => x.id === s().currentId)?.agent || ''
                : props.store.draftAgent()
            }
            onAgentSelect={(a) => {
              const id = s().currentId
              if (id) void props.store.updateSession(id, { agent: a })
              else props.store.setDraftAgent(a)
            }}
            filePills={filePills()}
            onRemovePill={removeFilePill}
            onAddPill={addFilePill}
            slashCommands={slashCommands()}
            cwd={currentCwd()}
            researchMode={researchMode()}
            onResearchModeChange={setResearchMode}
            reasoningEffort={reasoningEffort()}
            onReasoningEffortChange={updateReasoningEffort}
            thinkingCapability={thinkingCapability()}
            sendKeyMode={sendKeyMode()}
            promptHistory={promptHistory()}
            onRemoveHistoryItem={(text) => removePromptHistory(text)}
            onTextareaRef={(el) => {
              inputRef = el
            }}
          />
        </form>
      </div>

      <PreviewModal
        open={pendingRewindMsg() !== null}
        title="Preview rewind"
        description="Rewinding restores workspace snapshots, removes the selected turn and any later messages, and restores your prompt to the composer so you can edit and resend."
        resources={rewindPreviewResources()}
        confirmLabel="Rewind to here"
        cancelLabel="Keep current state"
        showDontShowAgain={true}
        onDontShowAgain={(checked) => {
          setSkipRewindPreview(checked)
          try {
            localStorage.setItem('mira.skipRewindPreview', checked ? '1' : '0')
          } catch {}
        }}
        onConfirm={() => {
          const target = pendingRewindMsg()
          setPendingRewindMsg(null)
          if (target) executeRewind(target)
        }}
        onCancel={() => setPendingRewindMsg(null)}
      />
    </section>
  )
}
