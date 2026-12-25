import * as vscode from 'vscode'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  consumeChatSseStream,
  runChatResumeLoop,
  TERMINAL_CHAT_STREAM_STATUSES,
  type ChatSseEvent,
  type ChatSseProgress,
} from './chatSse'
import {
  buildApprovalQuickPickDescription,
  buildApproveRequestBody,
  buildL5LeaseQuickPickDescription,
  buildSessionCreateBody,
  classifyWsClose,
  formatHttpErrorMessage,
  resolveWebPanelUrl,
  type EvolutionApprovalSummary,
  type L5LeaseSummary,
} from './helpers'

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
  if (!res.ok) throw new Error(formatHttpErrorMessage(res.status, res.statusText, await res.text()))
  return (await res.json()) as Session[]
}

async function createSession(context: vscode.ExtensionContext, title?: string): Promise<Session> {
  const cfg = vscode.workspace.getConfiguration('mira')
  const body = buildSessionCreateBody({
    title,
    model: cfg.get<string>('model'),
  })
  const res = await miraFetch(context, '/session', {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(formatHttpErrorMessage(res.status, res.statusText, await res.text()))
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
      const res = await miraFetch(context, `/session/${encodeURIComponent(sid)}/stream/status${qs}`)
      if (!res.ok) return null
      return (await res.json()) as {
        activeStream?: { streamId: string; status: string; currentSequence: number } | null
      }
    } catch {
      return null
    }
  }

  const runResumeLoop = (
    sid: string,
    progress: ChatSseProgress,
    controller: AbortController,
    idempotencyKey?: string,
  ): Promise<void> =>
    runChatResumeLoop({
      progress,
      signal: controller.signal,
      resume: (cursor, streamId) => {
        const q = new URLSearchParams()
        if (cursor) q.set('lastEventId', cursor)
        if (streamId) q.set('streamId', streamId)
        return miraFetch(context, `/session/${encodeURIComponent(sid)}/stream?${q.toString()}`, {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Last-Event-ID': cursor },
          signal: controller.signal,
        })
      },
      onEvent: emitSseEvent,
      fetchStatus: () => fetchStreamStatus(sid, { streamId: progress.streamId, idempotencyKey }),
      onVerifiedTerminal: (status) => post({ type: 'stream_status', text: status }),
    })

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
        const res = await miraFetch(context, `/session/${encodeURIComponent(sessionID!)}/prompt`, {
          method: 'POST',
          headers: {
            Accept: 'text/event-stream',
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({ prompt, idempotencyKey }),
          signal: controller.signal,
        })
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

  const outputChannel = vscode.window.createOutputChannel('Mira')
  context.subscriptions.push(outputChannel)

  const openWeb = vscode.commands.registerCommand('mira.openWeb', () => {
    try {
      const cfg = vscode.workspace.getConfiguration('mira')
      const webOverride = cfg.inspect<string>('webUrl')?.globalValue ?? cfg.get<string>('webUrl')
      const targetUrl = resolveWebPanelUrl(getApiUrl(), webOverride)
      vscode.env.openExternal(vscode.Uri.parse(targetUrl))
    } catch (e) {
      vscode.window.showErrorMessage(`Mira open web failed: ${String(e)}`)
    }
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
    let disposed = false
    let lastDimensions: vscode.TerminalDimensions | null = null
    const buffer: string[] = []
    const sendToWs = (data: string) => {
      if (ws && ws.readyState === 1 && authed) {
        ws.send(JSON.stringify({ type: 'terminal.input', data }))
      } else {
        buffer.push(data)
      }
    }
    const sendResize = (dimensions: vscode.TerminalDimensions) => {
      if (
        ws &&
        ws.readyState === 1 &&
        authed &&
        dimensions.columns > 0 &&
        dimensions.rows > 0
      ) {
        ws.send(
          JSON.stringify({
            type: 'terminal.resize',
            cols: dimensions.columns,
            rows: dimensions.rows,
          }),
        )
      }
    }
    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      open: (initialDimensions?: vscode.TerminalDimensions) => {
        if (initialDimensions) lastDimensions = initialDimensions
        writeEmitter.fire('Mira terminal — connecting to /terminal …\r\n')
        // Minimal WS bridge — runs in extension host (Node has global WebSocket in VS Code 1.99+ via `ws` polyfill fallback)
        const base = getApiUrl()
        const url = base.replace(/^http/, 'ws') + '/terminal'
        getToken(context)
          .then((token) => {
            if (disposed) return
            const sock = new WebSocket(url)
            ws = sock
            sock.onopen = () => {
              if (ws !== sock) return
              if (token) sock.send(JSON.stringify({ type: 'auth', token }))
            }
            sock.onmessage = (ev: MessageEvent) => {
              if (ws !== sock) return
              try {
                const m = JSON.parse(String(ev.data)) as {
                  type: string
                  payload?: Record<string, JsonValue>
                }
                if (m.type === 'terminal.connected') {
                  authed = true
                  writeEmitter.fire('● connected\r\n')
                  if (lastDimensions) sendResize(lastDimensions)
                  for (const d of buffer.splice(0)) sendToWs(d)
                } else if (m.type === 'terminal.output') {
                  writeEmitter.fire(String(m.payload?.data ?? ''))
                } else if (m.type === 'terminal.exit') {
                  authed = false
                  writeEmitter.fire(`\r\n[exit ${String(m.payload?.code ?? '')}]\r\n`)
                  try {
                    sock.close(1000, 'terminal exit')
                  } catch {}
                  ws = null
                }
              } catch {}
            }
            sock.onclose = (ev: { code?: number; reason?: string }) => {
              if (ws !== sock) return
              ws = null
              authed = false
              const info = classifyWsClose(ev?.code, ev?.reason)
              writeEmitter.fire(`\r\n${info.message}\r\n`)
              if (info.unauthorized) {
                void vscode.window
                  .showWarningMessage(info.message, 'Set API Token')
                  .then((choice) => {
                    if (choice === 'Set API Token') {
                      void vscode.commands.executeCommand('mira.setToken')
                    }
                  })
              }
            }
            sock.onerror = () => {
              if (ws !== sock) return
              writeEmitter.fire('\r\n[error]\r\n')
            }
          })
          .catch((e) => {
            if (!disposed) writeEmitter.fire(`\r\n[failed: ${String(e)}]\r\n`)
          })
      },
      close: () => {
        disposed = true
        authed = false
        const target = ws
        ws = null
        if (target) {
          target.onopen = null
          target.onmessage = null
          target.onclose = null
          target.onerror = null
          try {
            if (target.readyState <= 1) target.close(1000, 'terminal closed by user')
          } catch {}
        }
        writeEmitter.dispose()
      },
      setDimensions: (dimensions: vscode.TerminalDimensions) => {
        lastDimensions = dimensions
        sendResize(dimensions)
      },
      handleInput: (data: string) => {
        if (!authed) {
          // Wait for terminal.connected before forwarding keystrokes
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

  const doctorCmd = vscode.commands.registerCommand('mira.checkDoctor', async () => {
    try {
      const apiUrl = getApiUrl()
      const healthRes = await miraFetch(context, '/health')
      if (!healthRes.ok) {
        throw new Error(
          formatHttpErrorMessage(healthRes.status, healthRes.statusText, await healthRes.text()),
        )
      }
      const health = (await healthRes.json()) as {
        status?: string
        version?: string
        tools?: number
        model?: string
      }
      let sandboxLine = 'unavailable'
      try {
        const sbRes = await miraFetch(context, '/sandbox/status')
        if (sbRes.ok) {
          const sb = (await sbRes.json()) as Record<string, unknown>
          sandboxLine = JSON.stringify(sb)
        } else {
          sandboxLine = `${sbRes.status} ${sbRes.statusText}`
        }
      } catch (sbErr) {
        sandboxLine = String(sbErr)
      }

      outputChannel.clear()
      outputChannel.appendLine(`Mira Doctor — ${new Date().toISOString()}`)
      outputChannel.appendLine(`API URL: ${apiUrl}`)
      outputChannel.appendLine(
        `Server: ${String(health.status ?? 'ok')} (version=${String(health.version ?? 'unknown')}, tools=${String(health.tools ?? 0)})`,
      )
      if (health.model) outputChannel.appendLine(`Default model: ${String(health.model)}`)
      outputChannel.appendLine(`Sandbox status: ${sandboxLine}`)
      outputChannel.show(true)
      vscode.window.showInformationMessage(
        `Mira healthy (${String(health.version ?? 'server')} · ${String(health.tools ?? 0)} tools)`,
      )
    } catch (e) {
      vscode.window.showErrorMessage(`Mira doctor failed: ${String(e)}`)
    }
  })

  const approvalsCmd = vscode.commands.registerCommand('mira.evolutionApprovals', async () => {
    try {
      const res = await miraFetch(context, '/evolution/approvals')
      if (!res.ok) {
        throw new Error(formatHttpErrorMessage(res.status, res.statusText, await res.text()))
      }
      const data = (await res.json()) as { pending?: EvolutionApprovalSummary[] }
      const pending = Array.isArray(data.pending) ? data.pending : []
      if (pending.length === 0) {
        vscode.window.showInformationMessage('Mira: no pending evolution approvals')
        return
      }

      const pick = await vscode.window.showQuickPick(
        pending.map((item) => ({
          label: item.title || item.cause || item.id,
          description: buildApprovalQuickPickDescription(item),
          detail: Array.isArray(item.riskReasons) ? item.riskReasons.slice(0, 2).join('; ') : undefined,
          item,
        })),
        { placeHolder: 'Select an evolution proposal to review' },
      )
      if (!pick) return

      const selected = pick.item
      const previewLines = [
        `# Evolution Proposal: ${selected.title || selected.id}`,
        '',
        `- ID: \`${selected.id}\``,
        `- Engine: \`${selected.affectedEngine ?? 'unknown'}\``,
        `- Target file: \`${selected.targetFile ?? 'n/a'}\``,
        `- Artifact hash: \`${selected.artifactHash ?? 'none'}\``,
        `- Risk: \`${selected.risk ?? 'unknown'}\` (score: ${String(selected.riskScore ?? 'n/a')}, L${String(selected.level ?? 'n/a')})`,
        ...(selected.riskReasons?.length
          ? [`- Risk reasons: ${selected.riskReasons.join('; ')}`]
          : []),
        '',
        '## Proposed Change',
        '```diff',
        selected.change ?? '(empty diff)',
        '```',
      ]
      const doc = await vscode.workspace.openTextDocument({
        language: 'markdown',
        content: previewLines.join('\n'),
      })
      await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside })

      const hashLabel = selected.artifactHash ? `hash:${selected.artifactHash.slice(0, 12)}` : 'no-hash'
      const action = await vscode.window.showInformationMessage(
        `Review proposal ${selected.id} (${hashLabel})`,
        { modal: false },
        'Approve',
        'Deny',
        'Copy PR Markdown',
      )
      if (action === 'Copy PR Markdown') {
        let content = ''
        try {
          const mdRes = await miraFetch(
            context,
            `/evolution/proposals/${encodeURIComponent(selected.id)}/github-markdown`,
          )
          if (mdRes.ok) content = await mdRes.text()
        } catch {}
        if (!content) content = previewLines.join('\n')
        await vscode.env.clipboard.writeText(content)
        vscode.window.showInformationMessage(`Mira: copied proposal ${selected.id} markdown to clipboard`)
      } else if (action === 'Approve') {
        const approveRes = await miraFetch(
          context,
          `/evolution/approve/${encodeURIComponent(selected.id)}`,
          {
            method: 'POST',
            body: JSON.stringify(buildApproveRequestBody(selected.artifactHash)),
          },
        )
        if (!approveRes.ok) {
          throw new Error(
            formatHttpErrorMessage(approveRes.status, approveRes.statusText, await approveRes.text()),
          )
        }
        vscode.window.showInformationMessage(`Mira: approved ${selected.id} (${hashLabel})`)
      } else if (action === 'Deny') {
        const reason = await vscode.window.showInputBox({
          prompt: `Reason for denying ${selected.id}`,
          value: 'Denied by operator in VS Code',
        })
        if (reason === undefined) return
        const denyRes = await miraFetch(
          context,
          `/evolution/deny/${encodeURIComponent(selected.id)}`,
          {
            method: 'POST',
            body: JSON.stringify({ reason }),
          },
        )
        if (!denyRes.ok) {
          throw new Error(
            formatHttpErrorMessage(denyRes.status, denyRes.statusText, await denyRes.text()),
          )
        }
        vscode.window.showInformationMessage(`Mira: denied ${selected.id}`)
      }
    } catch (e) {
      vscode.window.showErrorMessage(`Mira approvals failed: ${String(e)}`)
    }
  })

  const l5LeasesCmd = vscode.commands.registerCommand('mira.l5Leases', async () => {
    try {
      const res = await miraFetch(context, '/workspaces/mira-dev?all=1')
      if (!res.ok) {
        throw new Error(formatHttpErrorMessage(res.status, res.statusText, await res.text()))
      }
      const data = (await res.json()) as { leases?: L5LeaseSummary[] }
      const leases = Array.isArray(data.leases) ? data.leases : []
      if (leases.length === 0) {
        vscode.window.showInformationMessage('Mira: no L5 maintainer leases recorded')
        return
      }

      const pick = await vscode.window.showQuickPick(
        leases.map((lease) => ({
          label: `${lease.branch} · ${lease.workspaceId ?? lease.leaseId}`,
          description: buildL5LeaseQuickPickDescription(lease),
          detail: lease.revokeReason ? `Revoke reason: ${lease.revokeReason}` : undefined,
          lease,
        })),
        { placeHolder: 'Select an L5 maintainer lease to inspect or revoke' },
      )
      if (!pick) return

      const selected = pick.lease
      if (selected.revokedAt) {
        vscode.window.showInformationMessage(
          `Mira: L5 lease ${selected.leaseId} on ${selected.branch} is already revoked`,
        )
        return
      }

      const action = await vscode.window.showWarningMessage(
        `Active L5 lease ${selected.workspaceId ?? selected.leaseId} on ${selected.branch} (actor: ${selected.actorId})`,
        { modal: false },
        'Revoke Lease',
      )
      if (action !== 'Revoke Lease') return

      const reason = await vscode.window.showInputBox({
        prompt: `Reason for revoking L5 lease ${selected.workspaceId ?? selected.leaseId}`,
        value: 'Revoked by operator in VS Code',
      })
      if (reason === undefined) return

      const targetId = selected.workspaceId ?? selected.leaseId
      const revokeRes = await miraFetch(
        context,
        `/workspaces/mira-dev/${encodeURIComponent(targetId)}/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        },
      )
      if (!revokeRes.ok) {
        throw new Error(
          formatHttpErrorMessage(revokeRes.status, revokeRes.statusText, await revokeRes.text()),
        )
      }
      vscode.window.showInformationMessage(`Mira: revoked L5 lease ${targetId}`)
    } catch (e) {
      vscode.window.showErrorMessage(`Mira L5 leases failed: ${String(e)}`)
    }
  })

  const impactCmd = vscode.commands.registerCommand('mira.impactAnalysis', async () => {
    try {
      const editor = vscode.window.activeTextEditor
      const folders = vscode.workspace.workspaceFolders
      const rawPath = editor?.document.uri.fsPath
      if (!rawPath) {
        vscode.window.showWarningMessage('Mira: open a source file to analyze its blast radius')
        return
      }
      const rootFolder = folders?.[0]?.uri.fsPath
      const rel = rootFolder && rawPath.startsWith(rootFolder)
        ? rawPath.slice(rootFolder.length + 1).replace(/\\/g, '/')
        : rawPath
      const q = new URLSearchParams({ file: rel })
      if (rootFolder) q.set('cwd', rootFolder)
      const res = await miraFetch(context, `/workspace/impact?${q.toString()}`)
      if (!res.ok) {
        throw new Error(formatHttpErrorMessage(res.status, res.statusText, await res.text()))
      }
      const data = (await res.json()) as {
        file: string
        riskTier: string
        impactedProdFiles: Array<{ file: string; distance: number }>
        impactedTestFiles: Array<{ file: string; distance: number }>
        recommendedTestCommand?: string | null
      }
      outputChannel.clear()
      outputChannel.appendLine(`Mira Blast Radius — ${data.file} (risk: ${data.riskTier})`)
      outputChannel.appendLine(`Production dependents (${data.impactedProdFiles.length}):`)
      for (const f of data.impactedProdFiles) outputChannel.appendLine(`  [d=${f.distance}] ${f.file}`)
      outputChannel.appendLine(`Impacted tests (${data.impactedTestFiles.length}):`)
      for (const f of data.impactedTestFiles) outputChannel.appendLine(`  [d=${f.distance}] ${f.file}`)
      if (data.recommendedTestCommand) {
        outputChannel.appendLine(`\nRecommended test run:\n  ${data.recommendedTestCommand}`)
      }
      outputChannel.show(true)
      vscode.window.showInformationMessage(
        `Mira Impact (${data.riskTier}): ${data.impactedProdFiles.length} prod files, ${data.impactedTestFiles.length} tests`,
      )
    } catch (e) {
      vscode.window.showErrorMessage(`Mira impact analysis failed: ${String(e)}`)
    }
  })

  const replayTraceCmd = vscode.commands.registerCommand('mira.replayTrace', async () => {
    try {
      const listRes = await miraFetch(context, '/telemetry/traces?limit=20')
      if (!listRes.ok) {
        throw new Error(formatHttpErrorMessage(listRes.status, listRes.statusText, await listRes.text()))
      }
      const listData = (await listRes.json()) as {
        traces?: Array<{
          traceId: string
          model: string
          costUSD: number
          durationMs?: number
          hasReplaySnapshot: boolean
        }>
      }
      const replayable = (listData.traces ?? []).filter((t) => t.hasReplaySnapshot)
      if (replayable.length === 0) {
        vscode.window.showInformationMessage('Mira: no replayable telemetry traces recorded yet')
        return
      }
      const pick = await vscode.window.showQuickPick(
        replayable.map((t) => ({
          label: t.traceId,
          description: `${t.model} · $${t.costUSD.toFixed(4)} · ${t.durationMs ?? 0}ms`,
          traceId: t.traceId,
        })),
        { placeHolder: 'Select a trace to deterministically replay' },
      )
      if (!pick) return
      const overrideModel = await vscode.window.showInputBox({
        prompt: 'Optional override model for cost comparison (leave empty for exact replay)',
        value: '',
      })
      if (overrideModel === undefined) return
      const res = await miraFetch(
        context,
        `/telemetry/traces/${encodeURIComponent(pick.traceId)}/replay`,
        {
          method: 'POST',
          body: JSON.stringify(overrideModel.trim() ? { overrideModel: overrideModel.trim() } : {}),
        },
      )
      if (!res.ok) {
        throw new Error(formatHttpErrorMessage(res.status, res.statusText, await res.text()))
      }
      const report = (await res.json()) as {
        traceId: string
        originalModel: string
        replayModel: string
        deterministicMatch: boolean
        totalSteps: number
        originalCostUSD: number
        projectedCostUSD: number
        costDeltaUSD: number
      }
      outputChannel.clear()
      outputChannel.appendLine(JSON.stringify(report, null, 2))
      outputChannel.show(true)
      vscode.window.showInformationMessage(
        `Mira Replay ${report.traceId}: ${report.totalSteps} steps (${report.originalModel} -> ${report.replayModel}, Δ $${report.costDeltaUSD.toFixed(4)})`,
      )
    } catch (e) {
      vscode.window.showErrorMessage(`Mira trace replay failed: ${String(e)}`)
    }
  })

  context.subscriptions.push(
    hello,
    openWeb,
    createSessCmd,
    listSessCmd,
    setTokenCmd,
    termCmd,
    chatCmd,
    doctorCmd,
    approvalsCmd,
    l5LeasesCmd,
    impactCmd,
    replayTraceCmd,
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

  // Status bar with live health probe
  const sb = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  sb.text = '$(hubot) Mira'
  sb.tooltip = `Mira (${getApiUrl()}) — click to run Doctor`
  sb.command = 'mira.checkDoctor'
  sb.show()
  context.subscriptions.push(sb)
  void miraFetch(context, '/health')
    .then(async (res) => {
      if (!res.ok) return
      const h = (await res.json()) as { status?: string; tools?: number; model?: string }
      sb.text = `$(hubot) Mira · ${h.status ?? 'ok'}`
      sb.tooltip = `Mira ${h.status ?? 'ok'} (${h.tools ?? 0} tools${h.model ? ` · ${h.model}` : ''}) — ${getApiUrl()}`
    })
    .catch(() => {
      sb.text = '$(hubot) Mira (offline)'
    })
}

export function deactivate() {}
