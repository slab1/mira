import { createSignal, ErrorBoundary, onMount, Show, onCleanup } from 'solid-js'
import './index.css'
import './m3-expressive.css'
import { createAppStore } from './stores/app'
import { createSettingsStore } from './stores/settings'
import { ToastViewport } from './components/Toast'
import { SettingsPanel, type SettingsTabId } from './components/SettingsPanel'
import { CommandPalette } from './components/CommandPalette'
import { dispatchSlashCommand } from './components/commandHelpers'
import { TraceViewer } from './components/TraceViewer'
import { ConnectModal } from './components/ConnectModal'
import { MeModal } from './components/Me'
import { LazyBoundary, lazyWithRetry } from './components/LazyBoundary'
const MiraGoldLayout = lazyWithRetry(() =>
  import('./components/MiraGoldLayout').then((mod) => ({ default: mod.MiraGoldLayout })),
)
import { HelpOverlay } from './components/HelpOverlay'

import {
  api,
  getToken,
  setToken,
  ensureToken,
  validateToken,
  getApiUrl,
  defaultApiUrl,
  setApiUrl,
  hasUnconfirmedApiUrl,
  isValidApiUrl,
  resolveApiOrigin,
  isSameOriginApiUrl,
} from './api/client'

function AuthGate(props: { onReady: () => void }) {
  const [value, setValue] = createSignal(getToken())
  const [apiUrl, setApiUrlValue] = createSignal(getApiUrl())
  const [tokenEdited, setTokenEdited] = createSignal(false)
  const [error, setError] = createSignal('')
  const [checking, setChecking] = createSignal(false)

  onMount(() => {
    let disposed = false
    let completed = false
    const finish = () => {
      if (disposed || completed) return
      completed = true
      props.onReady()
    }

    const autoLogin = async () => {
      // Cross-origin `?api=` links require an explicit Connect click in AuthGate.
      if (hasUnconfirmedApiUrl()) return
      const disc = await ensureToken().catch(() => '')
      if (disposed || completed) return
      const cand = disc || getToken() || ''
      if (cand && cand !== 'dev-local-token-not-secret') {
        setValue(cand)
        setToken(cand)
        try {
          const ok = await validateToken().catch(() => false)
          if (disposed || completed) return
          if (ok) {
            finish()
            return
          }
        } catch {}
      }
    }
    void autoLogin()

    const onTokenChange = (e: Event): void => {
      if (disposed || completed || checking() || hasUnconfirmedApiUrl()) return
      const detail = (e as CustomEvent<{ token?: string }>).detail
      if (detail && typeof detail.token === 'string' && detail.token) {
        setValue(detail.token)
        void validateToken()
          .then((ok) => {
            if (ok) finish()
          })
          .catch(() => {})
      }
    }
    window.addEventListener('mira:token-change', onTokenChange)
    onCleanup(() => {
      disposed = true
      window.removeEventListener('mira:token-change', onTokenChange)
    })
  })

  async function connect(e?: Event): Promise<void> {
    e?.preventDefault()
    let urlTrimmed = apiUrl()
      .trim()
      .replace(/\/$/, '')
      .replace(/\/healthz\/?$/i, '')
      .replace(/\/health\/?$/i, '')
      .replace(/\/$/, '')
    if (
      typeof window !== 'undefined' &&
      window.location.hostname !== 'localhost' &&
      window.location.hostname !== '127.0.0.1' &&
      /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(urlTrimmed)
    ) {
      urlTrimmed = ''
      setApiUrlValue('')
    }
    if (urlTrimmed && !isValidApiUrl(urlTrimmed)) {
      setError('Invalid server URL — use an http(s) URL without credentials')
      return
    }
    const targetOrigin = resolveApiOrigin(urlTrimmed)
    const switchingOrigin = targetOrigin !== resolveApiOrigin()
    let trimmed = value().trim()
    if (switchingOrigin && !tokenEdited()) {
      // Never forward a token prefilled for a different server to a new origin.
      trimmed = ''
      setValue('')
    }
    if (/^MIRA_TOKEN\s*=/i.test(trimmed))
      trimmed = trimmed.replace(/^MIRA_TOKEN\s*=\s*/i, '').trim()
    trimmed = trimmed.replace(/^["'](.+)["']$/, '$1').trim()
    setError('')
    setChecking(true)
    setApiUrl(urlTrimmed)
    if ((!trimmed || trimmed === 'dev-local-token-not-secret') && isSameOriginApiUrl(urlTrimmed)) {
      // Same-origin local dev only: explicit Connect may re-discover `/auth/token`
      // (e.g. after token rotation); cross-origin targets never get page tokens.
      trimmed = await ensureToken({ forceDiscovery: true }).catch(() => '')
    }
    setToken(trimmed)
    try {
      const ok = await validateToken()
      if (!ok) {
        if (isSameOriginApiUrl(urlTrimmed)) {
          const fresh = await ensureToken({ forceDiscovery: true }).catch(() => '')
          if (fresh && fresh !== trimmed) {
            setValue(fresh)
            setToken(fresh)
            const retryOk = await validateToken().catch(() => false)
            if (retryOk) {
              props.onReady()
              return
            }
          }
        }
        setError('Invalid token')
        return
      }
      props.onReady()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'unauthorized' || msg.includes('401')) {
        setError(trimmed ? 'Invalid token' : 'This server requires an access token')
      } else if (
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        msg.includes('timeout')
      ) {
        setError(
          `Cannot reach server at ${urlTrimmed || getApiUrl() || defaultApiUrl()} — check API URL / tunnel`,
        )
      } else {
        setError(msg)
      }
    } finally {
      setChecking(false)
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'center',
        height: '100dvh',
        width: '100vw',
        padding: '16px',
        background: 'var(--bg-app)',
        color: 'var(--fg)',
      }}
    >
      <form
        onSubmit={connect}
        style={{
          width: 'min(380px, calc(100vw - 32px))',
          padding: '24px',
          border: '1px solid var(--accent-border)',
          'border-radius': '16px',
          background: 'var(--bg-canvas)',
          'box-shadow': 'var(--shadow-pop)',
          display: 'flex',
          'flex-direction': 'column',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
          <div
            style={{
              width: '36px',
              height: '36px',
              'border-radius': '10px',
              background: 'var(--grad-brand)',
              color: 'var(--on-accent)',
              'font-weight': '900',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'center',
              'font-size': '20px',
            }}
          >
            M
          </div>
          <span
            style={{
              'font-size': '20px',
              'font-weight': '700',
              'letter-spacing': '-0.02em',
              color: 'var(--accent)',
            }}
          >
            Mira
          </span>
          <span
            style={{
              padding: '2px 8px',
              'border-radius': '12px',
              background: 'var(--accent-soft)',
              color: 'var(--accent)',
              'font-size': '11px',
              'font-weight': '600',
            }}
          >
            web
          </span>
        </div>

        <div>
          <div
            style={{
              'font-size': '14px',
              'font-weight': '600',
              'margin-bottom': '4px',
              color: 'var(--fg)',
            }}
          >
            Connect to your Mira workspace
          </div>
          <div style={{ 'font-size': '12px', color: 'var(--fg-muted)', 'line-height': '1.55' }}>
            Enter your server address and access token to continue. Leave Server URL blank on local
            connections.
          </div>
        </div>

        <label
          for="mira-api-url"
          style={{ 'font-size': '11px', 'font-weight': '600', color: 'var(--fg-muted)' }}
        >
          Server URL
        </label>
        <input
          id="mira-api-url"
          type="url"
          class="input"
          value={apiUrl()}
          placeholder="Auto-detect local server (or https://...)"
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => setApiUrlValue(e.currentTarget.value)}
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-strong)',
            color: 'var(--fg)',
            padding: '8px 12px',
            'border-radius': '8px',
          }}
        />

        <label
          for="mira-token"
          style={{ 'font-size': '11px', 'font-weight': '600', color: 'var(--fg-muted)' }}
        >
          Access token
        </label>
        <input
          id="mira-token"
          type="password"
          class="input"
          value={value()}
          placeholder="Paste your workspace access token"
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => {
            setTokenEdited(true)
            setValue(e.currentTarget.value)
          }}
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-strong)',
            color: 'var(--fg)',
            padding: '8px 12px',
            'border-radius': '8px',
          }}
        />

        <details
          style={{
            'font-size': '11.5px',
            color: 'var(--fg-subtle)',
            'line-height': '1.5',
          }}
        >
          <summary style={{ cursor: 'pointer', color: 'var(--fg-muted)', 'font-weight': '500' }}>
            Where do I find my access token?
          </summary>
          <div style={{ 'padding-top': '6px' }}>
            Look up <code style={{ 'font-family': 'var(--font-mono)' }}>MIRA_TOKEN</code> in{' '}
            <code style={{ 'font-family': 'var(--font-mono)' }}>.mira/mira.env</code> or{' '}
            <code style={{ 'font-family': 'var(--font-mono)' }}>~/.mira/mira.env</code> on your host
            machine, or paste the remote tunnel URL (e.g.{' '}
            <code style={{ 'font-family': 'var(--font-mono)' }}>trycloudflare.com</code>) above.
          </div>
        </details>

        <Show when={error()}>
          <div id="auth-error" role="alert" style={{ 'font-size': '12px', color: 'var(--danger)' }}>
            ⚠ {error()}
          </div>
        </Show>

        <button
          type="submit"
          disabled={checking()}
          style={{
            padding: '10px 14px',
            'font-size': '14px',
            'font-weight': '600',
            'margin-top': '4px',
            background: 'var(--grad-brand)',
            color: 'var(--on-accent)',
            border: 'none',
            'border-radius': '8px',
            cursor: checking() ? 'wait' : 'pointer',
          }}
        >
          {checking() ? 'Checking…' : 'Connect →'}
        </button>
      </form>
    </div>
  )
}

export default function App() {
  const store = createAppStore()
  const settings = createSettingsStore()
  const [authState, setAuthState] = createSignal<'checking' | 'authorized' | 'unauthenticated'>(
    'checking',
  )
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const [settingsTab, setSettingsTab] = createSignal<SettingsTabId | undefined>(undefined)
  const [paletteOpen, setPaletteOpen] = createSignal(false)
  const [paletteInitialQuery, setPaletteInitialQuery] = createSignal('')
  const [paletteFiles, setPaletteFiles] = createSignal<string[]>([])
  const [traceOpen, setTraceOpen] = createSignal(false)
  const [connectOpen, setConnectOpen] = createSignal(false)
  const [connectProvider, setConnectProvider] = createSignal<string | undefined>(undefined)
  const [meOpen, setMeOpen] = createSignal(false)
  const [helpOpen, setHelpOpen] = createSignal(false)

  const loadPaletteFiles = async (force = false) => {
    const activeSess = store.state.sessions.find((s) => s.id === store.state.currentId)
    const cwd = activeSess?.cwd?.trim() || store.selectedWorkspacePath().trim() || undefined
    if (!cwd) return
    if (!force && paletteFiles().length > 0) return
    try {
      const res = await api.getWorkspaceTreePage({ cwd, limit: 400, includeDirs: false })
      const files = Array.isArray(res.files)
        ? res.files.filter((f) => !f.isDir).map((f) => f.path)
        : []
      setPaletteFiles(files)
    } catch {
      // ignore if workspace tree unavailable
    }
  }

  const openPalette = (initialQuery = '') => {
    setPaletteInitialQuery(initialQuery)
    setPaletteOpen(true)
    void loadPaletteFiles()
  }

  const openConnect = (provider?: string) => {
    setConnectProvider(provider?.trim() || undefined)
    setConnectOpen(true)
  }

  let disposed = false
  let authRejected = false
  let workspaceBooted = false
  let bootPromise: Promise<void> | null = null
  let lastBootToken = ''

  const bootWorkspace = (forceReconnect = false): Promise<void> => {
    const currentToken = getToken()
    const tokenChanged = Boolean(currentToken && currentToken !== lastBootToken)
    const ws = store.socket.ws
    if (forceReconnect || tokenChanged) {
      if (ws) store.socket.reconnect()
      else store.socket.connect()
    } else if (
      !ws ||
      (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)
    ) {
      store.socket.connect()
    }
    lastBootToken = currentToken
    if (workspaceBooted && !forceReconnect) {
      return bootPromise ?? Promise.resolve()
    }
    if (bootPromise && !forceReconnect) return bootPromise
    workspaceBooted = true
    const run = Promise.allSettled([
      store.loadSessions(),
      store.loadCost(),
      store.loadWorkspaces(),
      settings.loadAll(),
    ]).then(() => {
      if (bootPromise === run) bootPromise = null
    })
    bootPromise = run
    return run
  }

  onMount(() => {
    onCleanup(() => {
      disposed = true
      store.socket.disconnect()
    })

    const onAuthInvalid = () => {
      authRejected = true
      workspaceBooted = false
      bootPromise = null
      setAuthState('unauthenticated')
    }
    window.addEventListener('mira:auth-invalid', onAuthInvalid)

    const probe = async (): Promise<void> => {
      authRejected = false
      if (hasUnconfirmedApiUrl()) {
        // Shareable `?api=` cross-origin links must not auto-authenticate with
        // stored tokens — AuthGate asks the user to explicitly connect.
        setAuthState('unauthenticated')
        return
      }
      let token = await ensureToken().catch(() => '')
      if (disposed) return
      if (!token || token === 'dev-local-token-not-secret') {
        token = getToken()
      }
      if (token && token !== 'dev-local-token-not-secret') {
        setToken(token)
      }
      let ok = await validateToken().catch(() => null)
      if (disposed) return
      // Retry once briefly if server is warming up / transient non-401 failure
      if (ok === null && !authRejected) {
        await new Promise((r) => setTimeout(r, 400))
        if (disposed) return
        ok = await validateToken().catch(() => null)
      }
      if (disposed) return
      if (ok === false || authRejected) {
        setAuthState('unauthenticated')
        return
      }
      setAuthState('authorized')
      void bootWorkspace(false)
    }
    void probe()

    const onPaletteEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ initialQuery?: string }>).detail
      openPalette(detail?.initialQuery ?? '')
    }
    window.addEventListener('mira:open-palette', onPaletteEvent)

    const onTreeChanged = () => {
      setPaletteFiles([])
    }
    window.addEventListener('mira:workspace-tree-changed', onTreeChanged)

    const onSettingsEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ tab?: 'general' | 'providers' }>).detail
      setSettingsTab(detail?.tab)
      setSettingsOpen(true)
    }
    window.addEventListener('mira:open-settings', onSettingsEvent)

    const onHelpEvent = () => setHelpOpen(true)
    window.addEventListener('mira:open-help', onHelpEvent)

    const onConnectEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ provider?: string }>).detail
      openConnect(detail?.provider)
    }
    window.addEventListener('mira:open-connect', onConnectEvent)

    const onTraceEvent = () => setTraceOpen(true)
    window.addEventListener('mira:open-trace', onTraceEvent)

    const onMeEvent = () => setMeOpen(true)
    window.addEventListener('mira:open-me', onMeEvent)

    const onSignOut = () => {
      workspaceBooted = false
      bootPromise = null
      lastBootToken = ''
      setToken('')
      store.socket.disconnect()
      setAuthState('unauthenticated')
    }
    const onProvidersRefresh = () => {
      void Promise.all([settings.loadConfig(), settings.loadProviders()])
    }
    window.addEventListener('mira:providers-refresh', onProvidersRefresh)

    window.addEventListener('mira:sign-out', onSignOut)

    const unsubConfigBus = store.subscribeBus((e) => {
      if (e.type === 'config.updated') {
        void Promise.all([
          settings.loadConfig(),
          settings.loadProviders(),
          settings.loadPermission(),
        ])
      }
    })

    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      const tag = el?.tagName?.toLowerCase()
      const isInput =
        tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable
      const k = (e.key ?? '').toLowerCase()
      if ((e.ctrlKey || e.metaKey) && (k === 'k' || k === 'p')) {
        e.preventDefault()
        if (paletteOpen()) setPaletteOpen(false)
        else {
          const fromGlobalSearch =
            el?.id === 'mira-global-search' ? ((el as HTMLInputElement).value ?? '').trim() : ''
          if (fromGlobalSearch && el instanceof HTMLElement) el.blur()
          openPalette(fromGlobalSearch)
        }
        return
      }
      if (e.key === ',' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        setSettingsTab('general')
        setSettingsOpen(true)
        return
      }
      const anyModalOpen =
        paletteOpen() || settingsOpen() || helpOpen() || connectOpen() || meOpen() || traceOpen()
      if (anyModalOpen) return
      if (
        ((e.altKey && k === 'n' && !e.ctrlKey && !e.metaKey) ||
          ((e.metaKey || e.ctrlKey) && e.shiftKey && k === 'n')) &&
        !isInput &&
        !el?.closest?.('[data-slot="workspace-explorer"]')
      ) {
        e.preventDefault()
        store.startDraft()
        window.dispatchEvent(
          new CustomEvent('mira:navigate-workspace', {
            detail: { workspace: 'work', subTab: 'chat' },
          }),
        )
        queueMicrotask(() => window.dispatchEvent(new CustomEvent('mira:focus-composer')))
        return
      }
      if (isInput || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === '?') {
        e.preventDefault()
        setHelpOpen(true)
        return
      }
      if (e.key === ':') {
        e.preventDefault()
        openPalette()
        return
      }
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => {
      unsubConfigBus()
      window.removeEventListener('mira:auth-invalid', onAuthInvalid)
      window.removeEventListener('mira:open-palette', onPaletteEvent)
      window.removeEventListener('mira:workspace-tree-changed', onTreeChanged)
      window.removeEventListener('mira:open-settings', onSettingsEvent)
      window.removeEventListener('mira:open-help', onHelpEvent)
      window.removeEventListener('mira:open-connect', onConnectEvent)
      window.removeEventListener('mira:open-trace', onTraceEvent)
      window.removeEventListener('mira:open-me', onMeEvent)
      window.removeEventListener('mira:providers-refresh', onProvidersRefresh)
      window.removeEventListener('mira:sign-out', onSignOut)
      window.removeEventListener('keydown', onKey)
    })
  })

  const handlePaletteInsert = (text: string) => {
    const handled = dispatchSlashCommand(text, {
      store,
      settings,
      openSettings: (tab) => {
        setSettingsTab((tab as SettingsTabId) ?? 'general')
        setSettingsOpen(true)
      },
      openConnect,
      openMe: () => setMeOpen(true),
      openHelp: () => setHelpOpen(true),
      openTrace: () => setTraceOpen(true),
    })
    if (!handled) {
      store.setInput(text)
    }
  }

  const loadingSplash = (
    <div
      style={{
        height: '100dvh',
        display: 'grid',
        'place-items': 'center',
        background: 'var(--bg-app)',
        color: 'var(--fg-muted)',
      }}
    >
      Loading Mira…
    </div>
  )

  const renderCrashFallback = (err: unknown, reset: () => void) => {
    const message =
      err instanceof Error ? err.message || String(err) : String(err ?? 'Unknown error')
    const stack = err instanceof Error && err.stack ? err.stack : ''
    const details = stack ? `${message}\n\n${stack}` : message
    return (
      <div
        role="alert"
        style={{
          height: '100dvh',
          width: '100vw',
          display: 'grid',
          'place-items': 'center',
          padding: '20px',
          background: 'var(--bg-app)',
          color: 'var(--fg)',
        }}
      >
        <div
          style={{
            width: 'min(520px, calc(100vw - 40px))',
            padding: '24px',
            border: '1px solid var(--border-strong)',
            'border-radius': '12px',
            background: 'var(--bg-canvas)',
            'box-shadow': 'var(--shadow-pop)',
            display: 'flex',
            'flex-direction': 'column',
            gap: '12px',
          }}
        >
          <div style={{ 'font-size': '16px', 'font-weight': '700', color: 'var(--danger)' }}>
            Mira hit an unexpected error
          </div>
          <div style={{ 'font-size': '13px', color: 'var(--fg-muted)', 'line-height': '1.5' }}>
            Something went wrong while rendering this view. Try again or reload the page.
          </div>
          <pre
            style={{
              margin: 0,
              padding: '10px 12px',
              'border-radius': '8px',
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              color: 'var(--fg)',
              'font-family': 'var(--font-mono)',
              'font-size': '12px',
              'white-space': 'pre-wrap',
              'word-break': 'break-word',
              'max-height': '180px',
              overflow: 'auto',
            }}
          >
            {message}
          </pre>
          <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '4px' }}>
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => reset()}
              aria-label="Try again"
            >
              Try again
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => window.location.reload()}
              aria-label="Reload page"
            >
              Reload page
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => {
                try {
                  void navigator.clipboard?.writeText(details)
                } catch {
                  // ignore clipboard failure in restricted iframes
                }
              }}
              aria-label="Copy error details"
            >
              Copy details
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <ErrorBoundary fallback={renderCrashFallback}>
      <Show when={authState() !== 'checking'} fallback={loadingSplash}>
        <Show
          when={authState() === 'authorized'}
          fallback={
            <AuthGate
              onReady={() => {
                authRejected = false
                setAuthState('authorized')
                void bootWorkspace(true)
              }}
            />
          }
        >
          <LazyBoundary label="Mira workspace" fullHeight fallback={loadingSplash}>
            <MiraGoldLayout store={store} settings={settings} />
          </LazyBoundary>
          <SettingsPanel
            store={settings}
            open={settingsOpen()}
            initialTab={settingsTab()}
            onClose={() => {
              setSettingsOpen(false)
              setSettingsTab(undefined)
            }}
          />
          <CommandPalette
            settings={settings}
            store={store}
            files={paletteFiles()}
            open={paletteOpen()}
            initialQuery={paletteInitialQuery()}
            onClose={() => {
              setPaletteOpen(false)
              setPaletteInitialQuery('')
            }}
            onInsert={handlePaletteInsert}
            onOpenTrace={() => setTraceOpen(true)}
            onOpenHelp={() => setHelpOpen(true)}
          />
          <HelpOverlay
            open={helpOpen()}
            onClose={() => setHelpOpen(false)}
            settings={settings}
            onSelectCommand={handlePaletteInsert}
          />
          <TraceViewer
            sessionID={store.state.currentId}
            open={traceOpen()}
            onClose={() => setTraceOpen(false)}
          />
          <ConnectModal
            open={connectOpen()}
            onClose={() => setConnectOpen(false)}
            initialProvider={connectProvider()}
            settings={settings}
          />
          <MeModal open={meOpen()} onClose={() => setMeOpen(false)} />
          <ToastViewport />
        </Show>
      </Show>
    </ErrorBoundary>
  )
}
