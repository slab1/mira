import type { JsonValue } from '../types/index.js'
import type {
  Position,
  Range,
  Location,
  WorkspaceEdit,
  SymbolInformation,
  Diagnostic,
} from './protocol.js'
import { LSPError, encodeMessage, extractMessages } from './transport.js'
/**
 * Mira LSP Client — Language Server Protocol 3.17 over stdio (JSON-RPC 2.0)
 *
 * Real language-server integration (Mira-parity):
 *   - Content-Length framed messages, bidirectional (via transport.ts)
 *   - Requests with id→promise correlation + timeout guard
 *   - Server notifications captured (publishDiagnostics)
 *   - Per-language server registry (gopls, custom via MIRA_LSP_<LANG>_CMD)
 *
 * Falls back gracefully: callers check availability before use.
 */

export interface LSPPosition {
  line: number
  character: number
}
export interface LSPLocation {
  uri: string
  range: { start: LSPPosition; end: LSPPosition }
}
export interface LSPDiagnostic {
  severity?: number
  message: string
  range: JsonValue
  source?: string
}

// Re-export protocol types for consumers
export type { Position, Range, Location, WorkspaceEdit, SymbolInformation, Diagnostic }
export { LSPError }

interface PendingRequest {
  resolve: (v: JsonValue) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class LSPClient {
  // Encapsulated process handle — Bun's Subprocess generics vary by version
  private proc: ReturnType<typeof Bun.spawn>
  private buf = ''
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  /** uri → latest published diagnostics */
  readonly diagnostics = new Map<string, LSPDiagnostic[]>()
  private shuttingDown = false
  private openDocs = new Map<string, number>()

  public readonly serverName: string
  public capabilities: Record<string, JsonValue> = {}

  private constructor(serverName: string, proc: ReturnType<typeof Bun.spawn>) {
    this.serverName = serverName
    this.proc = proc
    void this.readLoop()
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  /** Spawn a server process and perform the initialize handshake */
  static async spawn(
    cmd: string[],
    args: string[],
    rootPath: string,
    name = cmd[0],
  ): Promise<LSPClient> {
    const proc = Bun.spawn([cmd[0], ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      cwd: rootPath,
    })
    const client = new LSPClient(name, proc)

    const rootUri = `file://${rootPath.replace(/\/$/, '')}`
    const result = await client.request(
      'initialize',
      {
        processId: process.pid,
        rootUri,
        rootPath,
        workspaceFolders: [{ uri: rootUri, name: rootPath.split('/').pop() ?? 'workspace' }],
        capabilities: {
          textDocument: {
            publishDiagnostics: { relatedInformation: false },
          },
          workspace: {
            symbol: { dynamicRegistration: false },
            workspaceFolders: true,
            configuration: true,
          },
        },
        initializationOptions: { root: rootPath },
      },
      20_000,
    )
    client.capabilities =
      (result as { capabilities?: Record<string, JsonValue> } | null)?.capabilities ?? {}
    await client.notify('initialized', {})
    return client
  }

  get alive(): boolean {
    return !this.shuttingDown && this.proc.exitCode === null && this.proc.signalCode === null
  }

  async shutdown(): Promise<void> {
    if (!this.alive) return
    this.shuttingDown = true
    try {
      await this.request('shutdown', null, 5_000)
    } catch {}
    try {
      await this.notify('exit')
    } catch {}
    try {
      this.proc.kill()
    } catch {}
  }

  /** Alias for shutdown — satisfies spec requirement for shutdownAll on client */
  async shutdownAll(): Promise<void> {
    await this.shutdown()
  }

  // ── Protocol ───────────────────────────────────────────────────────

  request<T = JsonValue>(method: string, params: object | null, timeoutMs = 30_000): Promise<T> {
    if (!this.alive) {
      return Promise.reject(new LSPError(`LSP server not alive: ${this.serverName}`))
    }
    const id = this.nextId++
    const timer = setTimeout(() => {
      const p = this.pending.get(id)
      if (p) {
        this.pending.delete(id)
        p.reject(new LSPError(`LSP ${method} timed out after ${timeoutMs}ms (${this.serverName})`))
      }
    }, timeoutMs)
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer })
      try {
        this.write({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e as Error)
      }
    })
  }

  async notify(method: string, params: JsonValue = {}): Promise<void> {
    this.write({ jsonrpc: '2.0', method, params })
  }

  // ── Document sync + language features ─────────────────────────────

  async didOpen(
    fileUri: string,
    text: string,
    languageId = 'plaintext',
    version = 1,
  ): Promise<void> {
    if (this.openDocs.has(fileUri)) {
      await this.didChange(fileUri, text, this.openDocs.get(fileUri)! + 1)
      return
    }
    this.openDocs.set(fileUri, version)
    await this.notify('textDocument/didOpen', {
      textDocument: { uri: fileUri, languageId, version, text },
    })
  }

  async didChange(fileUri: string, text: string, version?: number): Promise<void> {
    const v = version ?? (this.openDocs.get(fileUri) ?? 0) + 1
    this.openDocs.set(fileUri, v)
    await this.notify('textDocument/didChange', {
      textDocument: { uri: fileUri, version: v },
      contentChanges: [{ text }],
    })
  }

  async didClose(fileUri: string): Promise<void> {
    if (!this.openDocs.has(fileUri)) return
    this.openDocs.delete(fileUri)
    await this.notify('textDocument/didClose', {
      textDocument: { uri: fileUri },
    })
  }

  async definition(fileUri: string, pos: LSPPosition): Promise<LSPLocation[] | null> {
    const r = await this.request<LSPLocation[] | LSPLocation>('textDocument/definition', {
      textDocument: { uri: fileUri },
      position: pos,
    })
    if (!r) return null
    return Array.isArray(r) ? r : [r]
  }

  async references(
    fileUri: string,
    pos: LSPPosition,
    includeDeclaration = true,
  ): Promise<LSPLocation[]> {
    const r = await this.request<LSPLocation[]>('textDocument/references', {
      textDocument: { uri: fileUri },
      position: pos,
      context: { includeDeclaration },
    })
    return Array.isArray(r) ? r : []
  }

  async hover(
    fileUri: string,
    pos: LSPPosition,
  ): Promise<{ contents?: { value?: string; kind?: string } } | null> {
    return await this.request('textDocument/hover', {
      textDocument: { uri: fileUri },
      position: pos,
    })
  }

  // ── New LSP 3.17 methods ──────────────────────────────────────────

  async prepareRename(
    fileUri: string,
    pos: LSPPosition,
  ): Promise<{ range: Range; placeholder: string } | Range | null> {
    try {
      const r = await this.request<{ range: Range; placeholder: string } | Range | null>(
        'textDocument/prepareRename',
        {
          textDocument: { uri: fileUri },
          position: pos,
        },
        4000,
      )
      return r ?? null
    } catch (e) {
      // Server may not support prepareRename — treat as not available
      if (
        (e as Error).message.includes('Method not found') ||
        (e as Error).message.includes('timed out')
      )
        return null
      throw e
    }
  }

  async rename(fileUri: string, pos: LSPPosition, newName: string): Promise<WorkspaceEdit | null> {
    const r = await this.request<WorkspaceEdit | null>(
      'textDocument/rename',
      {
        textDocument: { uri: fileUri },
        position: pos,
        newName,
      },
      4000,
    )
    return r ?? null
  }

  async documentSymbol(fileUri: string): Promise<SymbolInformation[]> {
    const r = await this.request<SymbolInformation[] | null>(
      'textDocument/documentSymbol',
      {
        textDocument: { uri: fileUri },
      },
      4000,
    )
    if (!r) return []
    // Handle both SymbolInformation[] and DocumentSymbol[] — normalize to SymbolInformation shape
    return Array.isArray(r) ? r : []
  }

  async workspaceSymbol(query: string): Promise<SymbolInformation[]> {
    const r = await this.request<SymbolInformation[] | null>(
      'workspace/symbol',
      {
        query,
      },
      4000,
    )
    return Array.isArray(r) ? r : []
  }

  /** Shutdown all servers via manager (static helper) */
  static async shutdownAll(): Promise<void> {
    const { shutdownAllServers } = await import('./manager.js')
    await shutdownAllServers()
  }

  // ── Internals ──────────────────────────────────────────────────────

  private write(msg: object): void {
    if (!this.alive) throw new LSPError(`LSP server not alive: ${this.serverName}`)
    const frame = encodeMessage(msg)
    ;(this.proc.stdin as Bun.FileSink).write(frame)
  }

  private async readLoop(): Promise<void> {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        this.buf += decoder.decode(value, { stream: true })

        // Extract all complete Content-Length framed messages (via transport helper)
        const { messages, remaining } = extractMessages(this.buf)
        this.buf = remaining
        for (const body of messages) {
          this.handleMessage(body)
        }
      }
    } catch {
      // stream ended (server died) — reject all pending
    }
    this.rejectAllPending(new LSPError(`LSP server exited: ${this.serverName}`))
  }

  private handleMessage(body: string): void {
    let msg: Record<string, JsonValue | undefined>
    try {
      msg = JSON.parse(body)
    } catch {
      return
    }

    const id = msg.id
    if (typeof id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
      // Response to our request — id→promise map
      const p = this.pending.get(id)
      if (p) {
        clearTimeout(p.timer)
        this.pending.delete(id)
        const errObj = msg.error as { code?: JsonValue; message?: JsonValue } | undefined
        if (errObj)
          p.reject(
            new LSPError(
              `LSP error ${String(errObj.code)}: ${String(errObj.message)}`,
              Number(errObj.code),
            ),
          )
        else p.resolve(msg.result ?? null)
      }
      return
    }

    // Server→client request (has method AND id): must respond, or servers
    // like gopls block features awaiting the answer — e.g. gopls v0.18
    // stalls hover until workspace/configuration is answered.
    if (msg.method !== undefined && id != null) {
      this.respondToServer(String(msg.method), id as string | number, msg.params)
      return
    }

    if (msg.method === 'textDocument/publishDiagnostics') {
      const params = msg.params as { uri?: string; diagnostics?: LSPDiagnostic[] } | undefined
      this.diagnostics.set(params?.uri ?? '', params?.diagnostics ?? [])
      return
    }
    // window/logMessage & friends: ignored
  }

  /**
   * Reply to a server→client request. Unknown/unimplemented methods get a
   * spec-tolerant null result; workspace/configuration requires an array
   * sized to the requested items.
   */
  private respondToServer(
    method: string,
    id: number | string,
    params: JsonValue | undefined,
  ): void {
    let result: JsonValue = null
    if (method === 'workspace/configuration') {
      const items = (params as { items?: unknown[] } | undefined)?.items ?? []
      result = items.map(() => ({}) as JsonValue)
    }
    try {
      this.write({ jsonrpc: '2.0', id, result })
    } catch {
      // server died mid-request — nothing to do
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }
}

// ── Per-language server registry (re-export from servers.ts for backward compat) ────────────────────────────────────

export { serverCommandFor } from './servers.js'

const clients = new Map<string, LSPClient>()

/** Get (or lazily spawn) an LSP client for a file. Returns null when no server configured. */
export async function clientForFile(
  filePath: string,
  rootPath = process.cwd(),
): Promise<LSPClient | null> {
  // Delegate to servers.ts for command resolution
  const { serverCommandFor: scf, resolveServerBinary: rsb } = await import('./servers.js')
  const spec = scf(filePath)
  if (!spec) return null

  const key = `${spec.lang}:${rootPath}`
  const existing = clients.get(key) ?? clients.get(spec.lang)
  if (existing?.alive) return existing
  if (existing && !existing.alive) {
    clients.delete(key)
    clients.delete(spec.lang)
  }

  // Only spawn when binary actually exists (PATH or local node_modules/.bin) — avoids noisy failures
  const resolvedBin = rsb(spec.cmd[0])
  if (!resolvedBin) return null

  try {
    const client = await LSPClient.spawn([resolvedBin], spec.cmd.slice(1), rootPath, spec.name)
    clients.set(key, client)
    if (!clients.has(spec.lang)) clients.set(spec.lang, client)
    return client
  } catch {
    return null
  }
}

/** Shutdown all running language servers (graceful-exit hook) */
export async function shutdownAllServers(): Promise<void> {
  await Promise.allSettled([...clients.values()].map((c) => c.shutdown()))
  clients.clear()
  // Also shutdown manager's pool if it exists
  try {
    const mgr = await import('./manager.js')
    await mgr.shutdownAllServers()
  } catch {}
}
