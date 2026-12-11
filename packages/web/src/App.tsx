import {
  createSignal,
  onMount,
  Show,
  onCleanup,
} from 'solid-js'
import './index.css'
import './m3-expressive.css'
import { createAppStore } from './stores/app'
import { createSettingsStore } from './stores/settings'
import { ToastViewport, toast } from './components/Toast'
import { SettingsPanel } from './components/SettingsPanel'
import { CommandPalette } from './components/CommandPalette'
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
} from './api/client'

function AuthGate(props: { onReady: () => void }) {
  const [value, setValue] = createSignal(getToken())
  const [apiUrl, setApiUrlValue] = createSignal(getApiUrl())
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
      const disc = await ensureToken().catch(() => '')
      if (disposed || completed) return
      const cand = disc || getToken() || (import.meta.env.VITE_MIRA_TOKEN as string) || ''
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
      if (disposed || completed || checking()) return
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
    let trimmed = value().trim()
    if (!trimmed || trimmed === 'dev-local-token-not-secret') {
      trimmed = await ensureToken().catch(() => '')
    }
    if (/^MIRA_TOKEN\s*=/i.test(trimmed))
      trimmed = trimmed.replace(/^MIRA_TOKEN\s*=\s*/i, '').trim()
    trimmed = trimmed.replace(/^["'](.+)["']$/, '$1').trim()
    let urlTrimmed = apiUrl().trim().replace(/\/$/, '')
    urlTrimmed = urlTrimmed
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
    setError('')
    setChecking(true)
    setApiUrl(urlTrimmed)
    setToken(trimmed)
    try {
      const ok = await validateToken()
      if (!ok) {
        const fresh = await ensureToken().catch(() => '')
        if (fresh && fresh !== trimmed) {
          setValue(fresh)
          setToken(fresh)
          const retryOk = await validateToken().catch(() => false)
          if (retryOk) {
            props.onReady()
            return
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
            style={{ 'font-size': '14px', 'font-weight': '600', 'margin-bottom': '4px', color: 'var(--fg)' }}
          >
            Connect to your server
          </div>
          <div
            style={{ 'font-size': '12px', color: 'var(--fg-muted)', 'line-height': '1.55' }}
          >
            Server URL = mira server address; Access token = MIRA_TOKEN from ~/.mira/mira.env.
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
          placeholder="https://...trycloudflare.com (blank = auto-detect)"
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
          placeholder="64-hex MIRA_TOKEN from ~/.mira/mira.env"
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => setValue(e.currentTarget.value)}
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-strong)',
            color: 'var(--fg)',
            padding: '8px 12px',
            'border-radius': '8px',
          }}
        />

        <Show when={error()}>
          <div
            id="auth-error"
            role="alert"
            style={{ 'font-size': '12px', color: 'var(--danger)' }}
          >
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
  const [authState, setAuthState] = createSignal<'checking' | 'authorized' | 'unauthenticated'>('checking')
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const [paletteOpen, setPaletteOpen] = createSignal(false)
  const [traceOpen, setTraceOpen] = createSignal(false)
  const [connectOpen, setConnectOpen] = createSignal(false)
  const [connectProvider, setConnectProvider] = createSignal<string | undefined>(undefined)
  const [meOpen, setMeOpen] = createSignal(false)
  const [helpOpen, setHelpOpen] = createSignal(false)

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
    } else if (!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)) {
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
      let token = await ensureToken().catch(() => '')
      if (disposed) return
      if (!token || token === 'dev-local-token-not-secret') {
        token = getToken() || (import.meta.env.VITE_MIRA_TOKEN as string) || ''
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

    const onPaletteEvent = () => setPaletteOpen(true)
    window.addEventListener('mira:open-palette', onPaletteEvent)

    const onSettingsEvent = () => setSettingsOpen(true)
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
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase()
      const isInput =
        tag === 'input' || tag === 'textarea' || (e.target as HTMLElement)?.isContentEditable
      const k = (e.key ?? '').toLowerCase()
      if ((e.ctrlKey || e.metaKey) && (k === 'k' || k === 'p')) {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      }
      if (e.key === ',' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        setSettingsOpen(true)
      }
      if ((e.key === '?' || e.key === '/') && !isInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === '?') {
          e.preventDefault()
          setHelpOpen(true)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => {
      unsubConfigBus()
      window.removeEventListener('mira:auth-invalid', onAuthInvalid)
      window.removeEventListener('mira:open-palette', onPaletteEvent)
      window.removeEventListener('mira:open-settings', onSettingsEvent)
      window.removeEventListener('mira:open-help', onHelpEvent)
      window.removeEventListener('mira:open-connect', onConnectEvent)
      window.removeEventListener('mira:open-trace', onTraceEvent)
      window.removeEventListener('mira:open-me', onMeEvent)
      window.removeEventListener('mira:sign-out', onSignOut)
      window.removeEventListener('keydown', onKey)
    })
  })

  const handlePaletteInsert = (text: string) => {
    const trimmed = text.trim()
    const low = trimmed.toLowerCase()
    if (low === '/new') {
      store.startDraft()
      return
    }
    if (low === '/clear') {
      store.setInput('')
      return
    }
    if (low === '/settings' || low === '/models') {
      setSettingsOpen(true)
      return
    }
    if (low === '/me' || low.startsWith('/me ')) {
      const nextName = trimmed.slice('/me'.length).trim()
      if (!nextName) {
        setMeOpen(true)
      } else {
        void api
          .updateMe({ name: nextName })
          .then((updated) => {
            window.dispatchEvent(new CustomEvent('mira:me-updated', { detail: updated }))
            toast.success(`Mira will remember you as ${updated.name}`)
          })
          .catch((err) => {
            toast.error(`Failed to update name: ${err instanceof Error ? err.message : String(err)}`)
          })
      }
      return
    }
    if (low === '/connect' || low.startsWith('/connect ')) {
      const arg =
        trimmed === '/connect' ? undefined : trimmed.slice('/connect'.length).trim().split(/\s+/)[0]
      openConnect(arg)
      return
    }
    store.setInput(text)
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

  return (
    <Show
      when={authState() !== 'checking'}
      fallback={loadingSplash}
    >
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
        <LazyBoundary
          label="Mira workspace"
          fullHeight
          fallback={loadingSplash}
        >
          <MiraGoldLayout store={store} settings={settings} />
        </LazyBoundary>
      <SettingsPanel
        store={settings}
        open={settingsOpen()}
        onClose={() => setSettingsOpen(false)}
      />
      <CommandPalette
        settings={settings}
        open={paletteOpen()}
        onClose={() => setPaletteOpen(false)}
        onInsert={handlePaletteInsert}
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
      <MeModal
        open={meOpen()}
        onClose={() => setMeOpen(false)}
      />
      <ToastViewport />
      </Show>
    </Show>
  )
}
