import * as vscode from 'vscode'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  consumeChatSseStream,
  TERMINAL_CHAT_STREAM_STATUSES,
  type ChatSseEvent,
  type ChatSseProgress,
} from './chatSse'

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

type Session = {
  id: string
  title: string
  model: string
  provider: string
  createdAt: number
  updatedAt: number
}

function getApiUrl(): string {
  const cfg = vscode.workspace.getConfiguration('mira')
  // API destinations are security-sensitive: never let a checked-out workspace
  // redirect the user's stored token. Honor only user/global configuration.
  const configured =
    cfg.inspect<string>('apiUrl')?.globalValue ??
    cfg.inspect<string>('apiUrl')?.defaultValue ??
    'http://127.0.0.1:4096'
  let url: URL
  try {
    url = new URL(String(configured))
  } catch {
    throw new Error('Mira API URL must be a valid absolute HTTP(S) URL in user settings')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Mira API URL must be an HTTP(S) URL without credentials, query, or fragment')
  }
  return url.href.replace(/\/$/, '')
}

async function getToken(context: vscode.ExtensionContext): Promise<string> {
  const stored = await context.secrets.get('mira.token')
  if (stored) return stored
  const cfg = vscode.workspace.getConfiguration('mira')
  // Legacy token settings remain supported only when supplied by the user;
  // workspace settings are not a safe credential source.
  const cfgToken =
    cfg.inspect<string>('mira.token')?.globalValue ??
    cfg.inspect<string>('token')?.globalValue ??
    ''
  return String(cfgToken ?? '')
}

function authHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function miraFetch(
  context: vscode.ExtensionContext,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const base = getApiUrl()
  const token = await getToken(context)
  const endpoint = new URL(path.replace(/^\/+/, ''), `${base}/`)
  if (endpoint.origin !== new URL(base).origin)
    throw new Error('Mira API path escaped configured origin')
  const res = await fetch(endpoint, {
    ...init,
    redirect: 'error',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(token),
      ...(init?.headers as Record<string, string> | undefined),
    },
  })
  if (res.status === 401) {
    vscode.window.showWarningMessage('Mira: unauthorized — run "Mira: Set API Token"')
  }
  return res
}

async function listSessions(context: vscode.ExtensionContext): Promise<Session[]> {
  const res = await miraFetch(context, '/session')
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  return (await res.json()) as Session[]
}

async function createSession(context: vscode.ExtensionContext, title?: string): Promise<Session> {
  const cfg = vscode.workspace.getConfiguration('mira')
  const model = cfg.get<string>('model') ?? 'openrouter/anthropic/claude-sonnet-4'
  const res = await miraFetch(context, '/session', {
    method: 'POST',
    body: JSON.stringify({ title: title ?? 'VS Code Session', model }),
  })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${await res.text()}`)
  return (await res.json()) as Session
}

async function handlePermissionPrompt(
  context: vscode.ExtensionContext,
  payload: Record<string, unknown> | undefined,
  post: (msg: Record<string, unknown>) => void,
) {
  const toolCallID = typeof payload?.toolCallID === 'string' ? payload.toolCallID : ''
  const nonce = typeof payload?.nonce === 'string' ? payload.nonce : ''
  const tool = typeof payload?.tool === 'string' ? payload.tool : 'tool'
  if (!toolCallID || !nonce) return
  const reason = typeof payload?.reason === 'string' && payload.reason ? ` (${payload.reason})` : ''
  const choice = await vscode.window.showWarningMessage(
    `Mira requests permission to run "${tool}"${reason}`,
    { modal: false },
    'Allow',
    'Deny',
  )
  if (!choice) return
  const decision = choice === 'Allow' ? 'allow' : 'deny'
  try {
    await miraFetch(context, '/permission/reply', {
      method: 'POST',
      body: JSON.stringify({ toolCallID, nonce, decision }),
    })
    post({ type: 'status', text: `Permission ${decision}ed for ${tool}` })
  } catch (err) {
    post({ type: 'error', text: `Failed to send permission reply: ${String(err)}` })
  }
}

async function createChatWebview(
  context: vscode.ExtensionContext,
  opts: { sessionID?: string; title?: string } = {},
): Promise<vscode.WebviewPanel> {
  const panelTitle = opts.sessionID
    ? `Mira Chat — ${opts.title ?? opts.sessionID.slice(0, 8)}`
    : 'Mira Chat'
  const panel = vscode.window.createWebviewPanel('miraChat', panelTitle, vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [],
  })
  const nonce = randomBytes(16).toString('hex')
  // JSON embedded in a script must also escape HTML-significant characters so
  // values such as a session ID can never terminate the script element.
  const sessionIdJson = JSON.stringify(opts.sessionID ?? null).replace(
    /[<>&\u2028\u2029]/g,
    (c) => {
      const escapes: Record<string, string> = {
        '<': '\\u003c',
        '>': '\\u003e',
        '&': '\\u0026',
        '\u2028': '\\u2028',
        '\u2029': '\\u2029',
      }
      return escapes[c]!
    },
  )
  let sessionID = opts.sessionID
  let activeController: AbortController | null = null
  const post = (message: Record<string, unknown>) => panel.webview.postMessage(message)

  panel.onDidDispose(() => {
    activeController?.abort()
    activeController = null
  })

  panel.webview.html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<style>
  body{font-family:var(--vscode-font-family);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);margin:0;padding:12px}
  #log{white-space:pre-wrap;font-family:var(--vscode-editor-font-family);font-size:13px;border:1px solid var(--vscode-panel-border);border-radius:6px;padding:10px;min-height:300px;max-height:70vh;overflow:auto}
  #input{width:100%;box-sizing:border-box;margin-top:8px;padding:8px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground)}
  .controls{display:flex;gap:8px;margin-top:8px;align-items:center}
  button{padding:6px 12px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;border-radius:4px;cursor:pointer}
  button:disabled{opacity:0.45;cursor:not-allowed}
  button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
  .hint{opacity:0.7;font-size:11px;margin-top:6px}
</style></head>
<body>
  <div style="font-weight:700;margin-bottom:6px">Mira</div>
  <div id="log">Connecting to Mira …</div>
  <textarea id="input" rows="3" placeholder="Ask Mira… (Enter to send, Shift+Enter for newline)"></textarea>
  <div class="controls">
    <button id="send">Send</button>
    <button id="stop" class="secondary" disabled>Stop</button>
  </div>
  <div class="hint">Uses <code>mira.apiUrl</code> + secret <code>mira.token</code>. Resumable SSE via <code>POST /session/:id/prompt</code> &amp; <code>GET /session/:id/stream</code>.</div>
<script nonce="${nonce}">
  const vscodeApi = acquireVsCodeApi();
  const log = document.getElementById('log');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const stopBtn = document.getElementById('stop');
  let sessionId = ${sessionIdJson};
  let streaming = false;
  let inReasoning = false;
  function setStreaming(active){
    streaming = Boolean(active);
    stopBtn.disabled = !streaming;
    sendBtn.disabled = streaming;
  }
  function send(){
    if(streaming) return;
    const text = input.value.trim();
    if(!text) return;
    input.value = '';
    inReasoning = false;
    log.textContent += '\\n\\n▶ ' + text + '\\n';
    vscodeApi.postMessage({type:'send', text});
  }
  stopBtn.onclick = ()=>{
    if(!streaming) return;
    vscodeApi.postMessage({type:'abort'});
  };
  window.addEventListener('message', (event)=>{
    const m = event.data || {};
    if(m.type==='stream_state') {
      setStreaming(Boolean(m.streaming));
      if(!m.streaming) inReasoning = false;
    }
    else if(m.type==='status') { inReasoning = false; log.textContent += '\\n' + String(m.text || ''); }
    else if(m.type==='session') { sessionId = String(m.id || ''); log.textContent += '\\n● session ' + sessionId; }
    else if(m.type==='reasoning_delta') {
      if(!inReasoning){ log.textContent += '\\n💭 '; inReasoning = true; }
      log.textContent += String(m.text || '');
    }
    else if(m.type==='delta') {
      if(inReasoning){ log.textContent += '\\n'; inReasoning = false; }
      log.textContent += String(m.text || '');
    }
    else if(m.type==='tool_call' || m.type==='tool_execute') {
      inReasoning = false;
      log.textContent += '\\n⚙ ' + String(m.text || 'tool') + '\\n';
    }
    else if(m.type==='tool_result') {
      inReasoning = false;
      log.textContent += '\\n↳ ' + String(m.text || 'result') + '\\n';
    }
    else if(m.type==='permission_ask' || m.type==='permission_timeout' || m.type==='doom_loop' || m.type==='doom_loop_adjusted' || m.type==='compaction' || m.type==='workspace_escalated') {
      inReasoning = false;
      log.textContent += '\\n⚠ ' + String(m.text || m.type) + '\\n';
    }
    else if(m.type==='aborted') {
      inReasoning = false;
      log.textContent += '\\n■ ' + String(m.text || 'Aborted') + '\\n';
    }
    else if(m.type==='stream_status') {
      if(m.text && m.text !== 'completed') log.textContent += '\\n● stream ' + String(m.text);
    }
    else if(m.type==='stream_resync_required' || m.type==='stream_overflow') {
      inReasoning = false;
      log.textContent += '\\n↻ ' + String(m.text || m.type) + '\\n';
    }
    else if(m.type==='error') { inReasoning = false; log.textContent += '\\n✗ ' + String(m.text || 'Request failed'); }
    log.scrollTop = log.scrollHeight;
  });
  sendBtn.onclick = send;
  input.onkeydown = (e)=>{ if(e.key==='Enter'&&!e.shiftKey){ e.preventDefault(); send(); } };
  if(sessionId) log.textContent += '\\n● resuming session ' + sessionId;
  vscodeApi.postMessage({type:'ready'});
</script>
</body></html>`

  const emitSseEvent = (ev: ChatSseEvent) => {
    if (ev.type === 'permission_ask') {
      void handlePermissionPrompt(context, ev.payload, post)
    }
    post({ type: ev.type, text: ev.text })
  }

  const fetchStreamStatus = async (
    sid: string,
    opts?: { streamId?: string; idempotencyKey?: string },
  ): Promise<{
    activeStream?: {
      streamId: string
      status: string
      currentSequence: number
    } | null
  } | null> => {
    try {
      const q = new URLSearchParams()
      if (opts?.streamId) q.set('streamId', opts.streamId)
      if (opts?.idempotencyKey) q.set('idempotencyKey', opts.idempotencyKey)
      const qs = q.toString() ? `?${q.toString()}` : ''
      const res = await miraFetch(
        context,
        `/session/${encodeURIComponent(sid)}/stream/status${qs}`,
      )
      if (!res.ok) return null
      return (await res.json()) as {
        activeStream?: { streamId: string; status: string; currentSequence: number } | null
      }
    } catch {
      return null
    }
  }

  const runResumeLoop = async (
    sid: string,
    progress: ChatSseProgress,
    controller: AbortController,
    idempotencyKey?: string,
  ): Promise<void> => {
    let resumeAttempt = 0
    let lastResumeErr: unknown = null
    while (
      !progress.sawTerminal &&
      !controller.signal.aborted &&
      (progress.lastEventId || progress.streamId) &&
      resumeAttempt < 3
    ) {
      resumeAttempt++
      const delayMs = 400 * 2 ** (resumeAttempt - 1)
      await new Promise((r) => setTimeout(r, delayMs))
      if (controller.signal.aborted) break
      const cursor = progress.lastEventId ?? `${progress.streamId}:0`
      try {
        const q = new URLSearchParams()
        if (cursor) q.set('lastEventId', cursor)
        if (progress.streamId) q.set('streamId', progress.streamId)
        const resumeRes = await miraFetch(
          context,
          `/session/${encodeURIComponent(sid)}/stream?${q.toString()}`,
          {
            method: 'GET',
            headers: {
              Accept: 'text/event-stream',
              'Last-Event-ID': cursor,
            },
            signal: controller.signal,
          },
        )
        if (resumeRes.status === 404 || resumeRes.status === 409) break
        if (!resumeRes.ok || !resumeRes.body) {
          lastResumeErr = new Error(`Resume failed ${resumeRes.status} ${resumeRes.statusText}`)
          continue
        }
        await consumeChatSseStream(resumeRes.body, emitSseEvent, progress)
        lastResumeErr = null
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') break
        lastResumeErr = err
      }
    }

    if (!progress.sawTerminal && !controller.signal.aborted) {
      const statusCheck = await fetchStreamStatus(sid, {
        streamId: progress.streamId,
        idempotencyKey,
      })
      const active = statusCheck?.activeStream
      if (active && TERMINAL_CHAT_STREAM_STATUSES.has(active.status)) {
        post({
          type: 'stream_status',
          text: active.status,
        })
        progress.sawTerminal = true
        return
      }
      const msg =
        lastResumeErr instanceof Error
          ? lastResumeErr.message
          : 'STREAM_RECOVERY_EXHAUSTED: stream disconnected before completion'
      throw new Error(msg)
    }
  }

  panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (!message || typeof message !== 'object') return
    const data = message as Record<string, unknown>
    if (data.type === 'ready') {
      try {
        const res = await miraFetch(context, '/health')
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
        const health = (await res.json()) as { version?: string; tools?: number }
        post({
          type: 'status',
          text: `✓ ${String(health.version ?? '')} · ${String(health.tools ?? 0)} tools`,
        })
      } catch {
        post({ type: 'status', text: '✗ cannot reach Mira' })
      }
      if (sessionID) {
        const statusCheck = await fetchStreamStatus(sessionID)
        if (statusCheck?.activeStream?.status === 'running') {
          activeController?.abort()
          const controller = new AbortController()
          activeController = controller
          post({ type: 'stream_state', streaming: true })
          try {
            const progress: ChatSseProgress = {
              streamId: statusCheck.activeStream.streamId,
              lastEventId: `${statusCheck.activeStream.streamId}:0`,
              sawTerminal: false,
              lastAppliedSeqByStream: new Map(),
            }
            await runResumeLoop(sessionID, progress, controller)
          } catch (err) {
            if (!controller.signal.aborted) {
              post({ type: 'error', text: String(err) })
            }
          } finally {
            if (activeController === controller) activeController = null
            post({ type: 'stream_state', streaming: false })
          }
        }
      }
      return
    }
    if (data.type === 'abort') {
      activeController?.abort()
      activeController = null
      post({ type: 'stream_state', streaming: false })
      if (sessionID) {
        try {
          await miraFetch(context, `/session/${encodeURIComponent(sessionID)}/abort`, {
            method: 'POST',
          })
          post({ type: 'aborted', text: 'Generation stopped' })
        } catch (err) {
          post({ type: 'error', text: `Abort failed: ${String(err)}` })
        }
      }
      return
    }
    if (data.type !== 'send' || typeof data.text !== 'string') return
    const prompt = data.text.trim()
    if (!prompt) return

    activeController?.abort()
    const controller = new AbortController()
    activeController = controller
    post({ type: 'stream_state', streaming: true })
    const idempotencyKey = randomUUID()

    try {
      if (!sessionID) {
        const session = await createSession(context, 'VS Code Chat')
        sessionID = session.id
        post({ type: 'session', id: session.id })
      }

      const sendPromptPost = async () => {
        const res = await miraFetch(
          context,
          `/session/${encodeURIComponent(sessionID!)}/prompt`,
          {
            method: 'POST',
            headers: {
              Accept: 'text/event-stream',
              'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify({ prompt, idempotencyKey }),
            signal: controller.signal,
          },
        )
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '')
          throw new Error(`${res.status} ${res.statusText}${text ? `: ${text}` : ''}`)
        }
        return res
      }

      const progress: ChatSseProgress = {
        lastEventId: undefined,
        streamId: undefined,
        sawTerminal: false,
        lastAppliedSeqByStream: new Map(),
      }
      const runInitial = async () => {
        const res = await sendPromptPost()
        await consumeChatSseStream(res.body!, emitSseEvent, progress)
      }

      try {
        await runInitial()
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') throw err
        if (!progress.lastEventId) {
          const statusCheck = await fetchStreamStatus(sessionID, { idempotencyKey })
          if (statusCheck?.activeStream) {
            progress.streamId = statusCheck.activeStream.streamId
            if (TERMINAL_CHAT_STREAM_STATUSES.has(statusCheck.activeStream.status)) {
              post({ type: 'stream_status', text: statusCheck.activeStream.status })
              progress.sawTerminal = true
              return
            }
            progress.lastEventId = `${statusCheck.activeStream.streamId}:0`
          } else {
            await new Promise((r) => setTimeout(r, 300))
            if (controller.signal.aborted) throw err
            await runInitial()
          }
        }
      }

      await runResumeLoop(sessionID, progress, controller, idempotencyKey)
    } catch (error) {
      if (!controller.signal.aborted && (error as Error)?.name !== 'AbortError') {
        post({ type: 'error', text: String(error) })
      }
    } finally {
      if (activeController === controller) {
        activeController = null
      }
      post({ type: 'stream_state', streaming: false })
    }
  })
  return panel
}

export function activate(context: vscode.ExtensionContext) {
  const hello = vscode.commands.registerCommand('mira.hello', () => {
    vscode.window.showInformationMessage('Mira: agent platform — try "Mira: Create Session"')
  })

  const openWeb = vscode.commands.registerCommand('mira.openWeb', () => {
    const cfgUrl = getApiUrl().replace(':4096', ':5173')
    vscode.env.openExternal(vscode.Uri.parse(cfgUrl))
  })

  const createSessCmd = vscode.commands.registerCommand('mira.createSession', async () => {
    const title = await vscode.window.showInputBox({
      prompt: 'Session title',
      value: 'VS Code Session',
    })
    if (title === undefined) return
    try {
      const s = await createSession(context, title)
      vscode.window.showInformationMessage(`Mira session ${s.id} (${s.model})`)
    } catch (e) {
      vscode.window.showErrorMessage(`Mira create failed: ${String(e)}`)
    }
  })

  const listSessCmd = vscode.commands.registerCommand('mira.listSessions', async () => {
    try {
      const sessions = await listSessions(context)
      const pick = await vscode.window.showQuickPick(
        sessions.map((s) => ({
          label: s.title || s.id.slice(0, 8),
          description: `${s.model} · ${new Date(s.updatedAt).toLocaleString()}`,
          id: s.id,
        })),
        { placeHolder: 'Select Mira session' },
      )
      if (pick && typeof pick === 'object' && 'id' in pick) {
        const id = (pick as { id: string }).id
        const title = sessions.find((s) => s.id === id)?.title
        await createChatWebview(context, { sessionID: id, title })
        vscode.window.showInformationMessage(`Opened session ${id.slice(0, 8)}`)
      }
    } catch (e) {
      vscode.window.showErrorMessage(`Mira list failed: ${String(e)}`)
    }
  })

  const setTokenCmd = vscode.commands.registerCommand('mira.setToken', async () => {
    const token = await vscode.window.showInputBox({
      prompt: 'Mira API token (Bearer, stored in SecretStorage)',
      password: true,
    })
    if (token === undefined) return
    await context.secrets.store('mira.token', token)
    vscode.window.showInformationMessage(token ? 'Mira token saved' : 'Mira token cleared')
  })

  const termCmd = vscode.commands.registerCommand('mira.openTerminal', async () => {
    // PTY via VS Code Pseudoterminal → WS /terminal
    const writeEmitter = new vscode.EventEmitter<string>()
    let ws: WebSocket | null = null
    let authed = false
    const buffer: string[] = []
    const sendToWs = (data: string) => {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'terminal.input', data }))
      else buffer.push(data)
    }
    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      open: () => {
        writeEmitter.fire('Mira terminal — connecting to /terminal …\r\n')
        // Minimal WS bridge — runs in extension host (Node has global WebSocket in VS Code 1.99+ via `ws` polyfill fallback)
        const base = getApiUrl()
        const url = base.replace(/^http/, 'ws') + '/terminal'
        getToken(context)
          .then((token) => {
            ws = new WebSocket(url)
            ws.onopen = () => {
              if (token) ws?.send(JSON.stringify({ type: 'auth', token }))
              authed = true
              writeEmitter.fire('● connected\r\n')
              // Flush input typed before the socket was ready
              for (const d of buffer.splice(0)) sendToWs(d)
            }
            ws.onmessage = (ev: MessageEvent) => {
              try {
                const m = JSON.parse(String(ev.data)) as {
                  type: string
                  payload?: Record<string, JsonValue>
                }
                if (m.type === 'terminal.output') writeEmitter.fire(String(m.payload?.data ?? ''))
                else if (m.type === 'terminal.exit') {
                  writeEmitter.fire(`\r\n[exit ${String(m.payload?.code ?? '')}]\r\n`)
                  try {
                    ws?.close(1000, 'terminal exit')
                  } catch {}
                  ws = null
                }
              } catch {}
            }
            ws.onclose = () => writeEmitter.fire('\r\n[closed]\r\n')
            ws.onerror = () => writeEmitter.fire('\r\n[error]\r\n')
          })
          .catch((e) => writeEmitter.fire(`\r\n[failed: ${String(e)}]\r\n`))
      },
      close: () => {
        // Terminal closed by user — tear down the WS cleanly
        try {
          if (ws && ws.readyState <= 1) ws.close(1000, 'terminal closed by user')
        } catch {}
        ws = null
      },
      handleInput: (data: string) => {
        if (!authed) {
          // Socket not ready yet — buffer the input
          buffer.push(data)
          return
        }
        sendToWs(data)
      },
    }
    const term = vscode.window.createTerminal({ name: 'Mira PTY', pty })
    term.show()
  })

  // Also expose a Chat webview
  const chatCmd = vscode.commands.registerCommand('mira.openChat', async () => {
    await createChatWebview(context)
  })

  context.subscriptions.push(
    hello,
    openWeb,
    createSessCmd,
    listSessCmd,
    setTokenCmd,
    termCmd,
    chatCmd,
  )

  // Inline autocomplete (Kilo K4) — ghost-text via POST /complete
  let autocompleteEnabled =
    vscode.workspace.getConfiguration('mira').get<boolean>('autocomplete') ?? true
  const toggleAutocomplete = vscode.commands.registerCommand(
    'mira.toggleAutocomplete',
    async () => {
      autocompleteEnabled = !autocompleteEnabled
      await vscode.workspace
        .getConfiguration('mira')
        .update('autocomplete', autocompleteEnabled, vscode.ConfigurationTarget.Global)
      vscode.window.showInformationMessage(
        `Mira autocomplete ${autocompleteEnabled ? 'enabled' : 'disabled'}`,
      )
    },
  )
  context.subscriptions.push(toggleAutocomplete)
  vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('mira.autocomplete')) {
      autocompleteEnabled =
        vscode.workspace.getConfiguration('mira').get<boolean>('autocomplete') ?? true
    }
  })

  const provider: vscode.InlineCompletionItemProvider = {
    async provideInlineCompletionItems(
      document: vscode.TextDocument,
      position: vscode.Position,
      inlineContext: vscode.InlineCompletionContext,
      token: vscode.CancellationToken,
    ): Promise<vscode.InlineCompletionList | vscode.InlineCompletionItem[]> {
      if (!autocompleteEnabled) return []
      if (token.isCancellationRequested) return []
      // Skip if triggered by explicit request and empty prefix
      const linePrefix = document.lineAt(position.line).text.slice(0, position.character)
      if (
        linePrefix.trim().length === 0 &&
        inlineContext.triggerKind === vscode.InlineCompletionTriggerKind.Automatic
      )
        return []

      const prefix = document.getText(new vscode.Range(new vscode.Position(0, 0), position))
      const suffix = document.getText(
        new vscode.Range(position, new vscode.Position(document.lineCount, 0)),
      )
      // Truncate to last 2000 chars of prefix and first 1000 of suffix (server also truncates)
      const truncatedPrefix = prefix.slice(-2000)
      const truncatedSuffix = suffix.slice(0, 1000)
      const cfg = vscode.workspace.getConfiguration('mira')
      const model = cfg.get<string>('autocompleteModel') || undefined
      try {
        const res = await miraFetch(context, '/complete', {
          method: 'POST',
          body: JSON.stringify({
            prefix: truncatedPrefix,
            suffix: truncatedSuffix,
            file: document.fileName,
            ...(model ? { model } : {}),
          }),
        })
        if (!res.ok) return []
        const data = (await res.json()) as { text?: string }
        const text = String(data.text ?? '').trim()
        if (!text) return []
        // Return as inline completion — no full-file replacement, just insertion at cursor
        return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))]
      } catch {
        return []
      }
    },
  }
  const selector: vscode.DocumentSelector = [{ pattern: '**' }]
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(selector, provider),
  )

  // Status bar
  const sb = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  sb.text = '$(hubot) Mira'
  sb.tooltip = getApiUrl()
  sb.command = 'mira.hello'
  sb.show()
  context.subscriptions.push(sb)

  // status bar already wired
}

export function deactivate() {}
