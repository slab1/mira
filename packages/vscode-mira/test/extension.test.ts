import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

type CommandHandler = (...args: unknown[]) => unknown

const registeredCommands = new Map<string, CommandHandler>()
const infoMessages: string[] = []
const warnMessages: string[] = []
const errorMessages: string[] = []
const outputLines: string[] = []
const openedExternalUrls: string[] = []
const openedDocs: Array<{ language?: string; content?: string }> = []
const executedCommands: Array<{ command: string; args: unknown[] }> = []
let createdTerminalOptions: { name?: string; pty?: any } | null = null
let nextQuickPickResult: unknown = undefined
let nextInputBoxResult: string | undefined = undefined
let nextWarningAction: string | undefined = undefined
let nextInfoAction: string | undefined = undefined
let clipboardText = ''
const configStore: Record<string, unknown> = {
  apiUrl: 'http://127.0.0.1:4096',
  webUrl: '',
  model: '',
  autocomplete: true,
}

class MockEventEmitter<T> {
  private listeners: Array<(e: T) => void> = []
  event = (listener: (e: T) => void) => {
    this.listeners.push(listener)
    return { dispose: () => {} }
  }
  fire = (data: T) => {
    for (const l of this.listeners) l(data)
  }
  dispose = () => {
    this.listeners = []
  }
}

mock.module('vscode', () => ({
  EventEmitter: MockEventEmitter,
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, Beside: -2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 },
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
  Range: class {
    constructor(
      public start: unknown,
      public end: unknown,
    ) {}
  },
  InlineCompletionItem: class {
    constructor(
      public insertText: string,
      public range?: unknown,
    ) {}
  },
  Uri: {
    parse: (raw: string) => ({
      toString: () => raw,
      fsPath: raw,
    }),
  },
  env: {
    openExternal: async (uri: { toString(): string }) => {
      openedExternalUrls.push(uri.toString())
      return true
    },
    clipboard: {
      writeText: async (text: string) => {
        clipboardText = text
      },
      readText: async () => clipboardText,
    },
  },
  commands: {
    registerCommand: (id: string, fn: CommandHandler) => {
      registeredCommands.set(id, fn)
      return { dispose: () => registeredCommands.delete(id) }
    },
    executeCommand: async (command: string, ...args: unknown[]) => {
      executedCommands.push({ command, args })
    },
  },
  languages: {
    registerInlineCompletionItemProvider: () => ({ dispose: () => {} }),
  },
  workspace: {
    getConfiguration: () => ({
      get: <T>(key: string) => configStore[key] as T | undefined,
      inspect: <T>(key: string) => ({
        globalValue: configStore[key] as T | undefined,
        defaultValue: key === 'apiUrl' ? ('http://127.0.0.1:4096' as T) : undefined,
      }),
      update: async (key: string, value: unknown) => {
        configStore[key] = value
      },
    }),
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
    openTextDocument: async (opts: { language?: string; content?: string }) => {
      openedDocs.push(opts)
      return opts
    },
  },
  window: {
    createOutputChannel: () => ({
      clear: () => {
        outputLines.length = 0
      },
      appendLine: (line: string) => {
        outputLines.push(line)
      },
      show: () => {},
      dispose: () => {},
    }),
    createStatusBarItem: () => ({
      text: '',
      tooltip: '',
      command: '',
      show: () => {},
      dispose: () => {},
    }),
    showInformationMessage: async (msg: string, ...rest: unknown[]) => {
      infoMessages.push(msg)
      if (rest.length > 0 && nextInfoAction !== undefined) {
        const res = nextInfoAction
        nextInfoAction = undefined
        return res
      }
      return undefined
    },
    showWarningMessage: async (msg: string, ...rest: unknown[]) => {
      warnMessages.push(msg)
      if (rest.length > 0 && nextWarningAction !== undefined) {
        const res = nextWarningAction
        nextWarningAction = undefined
        return res
      }
      return undefined
    },
    showErrorMessage: async (msg: string) => {
      errorMessages.push(msg)
      return undefined
    },
    showQuickPick: async (items: unknown[]) => {
      if (typeof nextQuickPickResult === 'function') {
        const fn = nextQuickPickResult as (list: unknown[]) => unknown
        nextQuickPickResult = undefined
        return fn(items)
      }
      const res = nextQuickPickResult
      nextQuickPickResult = undefined
      return res
    },
    showInputBox: async () => {
      const res = nextInputBoxResult
      nextInputBoxResult = undefined
      return res
    },
    showTextDocument: async () => ({}),
    createTerminal: (opts: { name?: string; pty?: any }) => {
      createdTerminalOptions = opts
      return {
        show: () => {},
        dispose: () => {},
      }
    },
  },
}))

const { activate } = await import('../src/extension')

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  url: string
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close(code = 1000, reason = '') {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  emitOpen() {
    this.readyState = 1
    this.onopen?.()
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent)
  }

  emitClose(code: number, reason = '') {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

const originalFetch = globalThis.fetch
const originalWebSocket = globalThis.WebSocket

function makeContext(token = 'vscode-secret-token') {
  const secretMap = new Map<string, string>([['mira.token', token]])
  return {
    subscriptions: [] as Array<{ dispose(): void }>,
    secrets: {
      get: async (k: string) => secretMap.get(k),
      store: async (k: string, v: string) => {
        secretMap.set(k, v)
      },
      delete: async (k: string) => {
        secretMap.delete(k)
      },
    },
  }
}

beforeEach(() => {
  registeredCommands.clear()
  infoMessages.length = 0
  warnMessages.length = 0
  errorMessages.length = 0
  outputLines.length = 0
  openedExternalUrls.length = 0
  openedDocs.length = 0
  executedCommands.length = 0
  createdTerminalOptions = null
  nextQuickPickResult = undefined
  nextInputBoxResult = undefined
  nextWarningAction = undefined
  nextInfoAction = undefined
  clipboardText = ''
  configStore.apiUrl = 'http://127.0.0.1:4096'
  configStore.webUrl = ''
  FakeWebSocket.instances = []
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.WebSocket = originalWebSocket
})

describe('vscode-mira extension commands', () => {
  test('mira.openWeb resolves default 4096->5173 and honors webUrl override', async () => {
    const ctx = makeContext()
    activate(ctx as any)
    await registeredCommands.get('mira.openWeb')!()
    configStore.webUrl = 'https://mira.internal.example/'
    await registeredCommands.get('mira.openWeb')!()

    expect(openedExternalUrls).toEqual(['http://127.0.0.1:5173', 'https://mira.internal.example'])
  })

  test('mira.checkDoctor fetches /health and /sandbox/status with bearer auth', async () => {
    const requests: Array<{ url: string; auth: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      requests.push({ url: String(input), auth: headers.get('Authorization') })
      if (String(input).endsWith('/health')) {
        return Response.json({ status: 'ok', version: '0.1.0', tools: 21, model: 'test/model' })
      }
      if (String(input).endsWith('/sandbox/status')) {
        return Response.json({ ok: true, preferredProvider: 'bwrap' })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    activate(makeContext() as any)
    // Wait for the activation status-bar /health probe to finish before measuring checkDoctor
    await new Promise((r) => setTimeout(r, 0))
    requests.length = 0
    await registeredCommands.get('mira.checkDoctor')!()

    expect(requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:4096/health',
      'http://127.0.0.1:4096/sandbox/status',
    ])
    expect(requests.every((r) => r.auth === 'Bearer vscode-secret-token')).toBe(true)
    expect(outputLines.some((l) => l.includes('21'))).toBe(true)
    expect(infoMessages.at(-1)).toContain('Mira healthy')
  })

  test('mira.evolutionApprovals binds expectedHash on approve and sends reason on deny', async () => {
    const posts: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/evolution/approvals')) {
        return Response.json({
          pending: [
            {
              id: 'prop-99',
              title: 'Tighten sandbox check',
              affectedEngine: 'sandbox',
              targetFile: 'packages/server/src/sandbox/index.ts',
              artifactHash: 'hash99abcdef012345',
              risk: 'high',
              riskScore: 80,
              level: 4,
              change: '+ enforce()',
            },
          ],
        })
      }
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body ?? '{}')) })
        return Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    activate(makeContext() as any)

    // Approve path
    nextQuickPickResult = (items: Array<{ item: unknown }>) => items[0]
    nextInfoAction = 'Approve'
    await registeredCommands.get('mira.evolutionApprovals')!()
    expect(openedDocs[0]?.content).toContain('hash99abcdef012345')
    expect(posts[0]).toEqual({
      url: 'http://127.0.0.1:4096/evolution/approve/prop-99',
      body: { expectedHash: 'hash99abcdef012345' },
    })

    // Deny path
    nextQuickPickResult = (items: Array<{ item: unknown }>) => items[0]
    nextInfoAction = 'Deny'
    nextInputBoxResult = 'unsafe change'
    await registeredCommands.get('mira.evolutionApprovals')!()
    expect(posts[1]).toEqual({
      url: 'http://127.0.0.1:4096/evolution/deny/prop-99',
      body: { reason: 'unsafe change' },
    })

    // Copy PR Markdown path
    nextQuickPickResult = (items: Array<{ item: unknown }>) => items[0]
    nextInfoAction = 'Copy PR Markdown'
    await registeredCommands.get('mira.evolutionApprovals')!()
    expect(clipboardText).toContain('Tighten sandbox check')
    expect(infoMessages.at(-1)).toContain('copied proposal prop-99 markdown to clipboard')
  })

  test('mira.l5Leases lists active leases and revokes selected lease', async () => {
    const posts: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/workspaces/mira-dev?all=1')) {
        return Response.json({
          ok: true,
          leases: [
            {
              leaseId: 'lease-1',
              workspaceId: 'ws-l5-9',
              branch: 'mira/evolve-9',
              actorId: 'maintainer-1',
              issuedAt: 1_700_000_000_000,
              expiresAt: 1_900_000_000_000,
              revokedAt: null,
              expired: false,
            },
          ],
        })
      }
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body ?? '{}')) })
        return Response.json({ ok: true, revoked: true })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    activate(makeContext() as any)
    nextQuickPickResult = (items: unknown[]) => items[0]
    nextWarningAction = 'Revoke Lease'
    nextInputBoxResult = 'finished maintenance'
    await registeredCommands.get('mira.l5Leases')!()

    expect(posts).toEqual([
      {
        url: 'http://127.0.0.1:4096/workspaces/mira-dev/ws-l5-9/revoke',
        body: { reason: 'finished maintenance' },
      },
    ])
    expect(infoMessages.at(-1)).toContain('revoked L5 lease ws-l5-9')
  })

  test('mira.openTerminal buffers pre-auth input, resizes after connect, and handles 1008 close', async () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    activate(makeContext('pty-token') as any)

    await registeredCommands.get('mira.openTerminal')!()
    const pty = createdTerminalOptions?.pty
    expect(pty).toBeDefined()

    const output: string[] = []
    pty.onDidWrite((s: string) => output.push(s))

    pty.open({ columns: 80, rows: 24 })
    await Promise.resolve()
    await Promise.resolve()

    const ws = FakeWebSocket.instances[0]!
    expect(ws.url).toBe('ws://127.0.0.1:4096/terminal')

    // Pre-connect / pre-auth input is buffered until terminal.connected
    pty.handleInput('echo hi\r')
    ws.emitOpen()
    expect(JSON.parse(ws.sent[0]!)).toEqual({ type: 'auth', token: 'pty-token' })
    expect(ws.sent).toHaveLength(1)

    ws.emitMessage({ type: 'terminal.connected', payload: {} })
    expect(JSON.parse(ws.sent[1]!)).toEqual({ type: 'terminal.resize', cols: 80, rows: 24 })
    expect(JSON.parse(ws.sent[2]!)).toEqual({ type: 'terminal.input', data: 'echo hi\r' })

    pty.setDimensions({ columns: 120, rows: 40 })
    expect(JSON.parse(ws.sent[3]!)).toEqual({ type: 'terminal.resize', cols: 120, rows: 40 })

    // Server closes with 1008 unauthorized -> offers Set API Token and executes it when clicked
    nextWarningAction = 'Set API Token'
    ws.emitClose(1008, 'expired')
    await Promise.resolve()
    await Promise.resolve()

    expect(output.join('')).toContain('Authentication rejected (1008: expired)')
    expect(executedCommands).toEqual([{ command: 'mira.setToken', args: [] }])
  })
})
