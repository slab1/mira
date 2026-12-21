/**
 * PITBE — Controlled Unix-Socket Egress Proxy
 *
 * Bridges sandboxed containers (`--network none`) to allowlisted external
 * registries/hosts over a host-side Unix domain socket. Every CONNECT / HTTP
 * request passes through `validateOutboundAccess()` (SSRF + RFC1918 + metadata
 * IP block + host allowlist) and emits an immutable isolation audit event.
 */

import * as net from 'node:net'
import { lookup } from 'node:dns/promises'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { getWorkspaceSocketPath } from '../sandbox/rootfs-manager.js'
import { recordIsolationAudit } from './isolation-audit.js'
import { validateOutboundAccess, type NetworkPolicySpec } from './network-policy.js'
import { isBlockedFetchUrl } from '../guardrails/index.js'

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>

export interface EgressProxyOptions {
  workspaceId: string
  sessionId?: string | null
  policy: NetworkPolicySpec
  socketPath?: string
  lookupFn?: DnsLookupFn
}

export class WorkspaceEgressProxy {
  public readonly workspaceId: string
  public readonly socketPath: string
  public readonly policy: NetworkPolicySpec
  private readonly sessionId?: string | null
  private readonly lookupFn: DnsLookupFn
  private server: net.Server | null = null
  private started = false
  private readonly sockets = new Set<net.Socket>()

  constructor(opts: EgressProxyOptions) {
    this.workspaceId = opts.workspaceId
    this.sessionId = opts.sessionId
    this.policy = opts.policy
    this.socketPath = opts.socketPath ?? getWorkspaceSocketPath(opts.workspaceId)
    this.lookupFn = opts.lookupFn ?? ((hostname) => lookup(hostname, { all: true }))
  }

  get isRunning(): boolean {
    return this.started && this.server !== null
  }

  async start(): Promise<string> {
    if (this.started && this.server) return this.socketPath

    mkdirSync(dirname(this.socketPath), { recursive: true })
    if (existsSync(this.socketPath)) {
      try {
        rmSync(this.socketPath, { force: true })
      } catch {}
    }

    const srv = net.createServer((clientSocket) => {
      this.sockets.add(clientSocket)
      clientSocket.once('close', () => this.sockets.delete(clientSocket))
      this.handleConnection(clientSocket)
    })

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(this.socketPath, () => {
        srv.removeListener('error', reject)
        resolve()
      })
    })

    this.server = srv
    this.started = true
    return this.socketPath
  }

  private handleConnection(client: net.Socket): void {
    let buffer = Buffer.alloc(0)
    let established = false

    const onData = (chunk: Buffer) => {
      if (established) return
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 16_384) {
        client.destroy()
        return
      }
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return

      established = true
      client.removeListener('data', onData)
      const head = buffer.subarray(0, headerEnd).toString('utf-8')
      const remainder = buffer.subarray(headerEnd + 4)
      void this.dispatchRequest(client, head, remainder).catch(() => {
        if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      })
    }

    client.on('data', onData)
    client.on('error', () => client.destroy())
  }

  private async dispatchRequest(client: net.Socket, head: string, remainder: Buffer): Promise<void> {
    const lines = head.split('\r\n')
    const requestLine = lines[0] ?? ''
    const parts = requestLine.trim().split(/\s+/)
    const method = (parts[0] ?? '').toUpperCase()
    const target = parts[1] ?? ''

    if (!method || !target) {
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    let checkUrl = target
    let connectHost = ''
    let connectPort = 80

    if (method === 'CONNECT') {
      const idx = target.lastIndexOf(':')
      if (idx <= 0) {
        client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
      connectHost = target.slice(0, idx).replace(/^\[|\]$/g, '')
      connectPort = Number.parseInt(target.slice(idx + 1), 10)
      if (!connectHost || !Number.isFinite(connectPort) || connectPort <= 0 || connectPort > 65535) {
        client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
      checkUrl = `${connectPort === 443 ? 'https' : 'http'}://${connectHost}:${connectPort}/`
    } else {
      try {
        const parsed = new URL(target)
        connectHost = parsed.hostname
        connectPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
        checkUrl = parsed.toString()
      } catch {
        client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
    }

    const decision = validateOutboundAccess(checkUrl, this.policy)
    recordIsolationAudit({
      category: 'network-policy',
      action: decision.allowed ? 'egress_proxy_allow' : 'egress_proxy_deny',
      allowed: decision.allowed,
      workspaceId: this.workspaceId,
      sessionId: this.sessionId ?? null,
      reason: decision.reason ?? null,
      metadata: { method, host: connectHost, port: connectPort, mode: this.policy.mode },
    })

    if (!decision.allowed) {
      client.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${decision.reason ?? 'Blocked by Mira network policy'}`,
      )
      return
    }

    // DNS-rebinding defense: resolve hostname before connecting, reject if any returned IP is
    // loopback/private/metadata, and connect directly to the verified IP.
    let targetIp = connectHost
    if (net.isIP(connectHost) === 0) {
      let resolved: Array<{ address: string; family: number }>
      try {
        resolved = await this.lookupFn(connectHost)
      } catch {
        if (!client.destroyed) {
          client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        }
        return
      }
      if (resolved.length === 0) {
        if (!client.destroyed) {
          client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        }
        return
      }
      for (const entry of resolved) {
        const ipUrl = entry.address.includes(':')
          ? `http://[${entry.address}]/`
          : `http://${entry.address}/`
        const ipBlock = isBlockedFetchUrl(ipUrl)
        if (ipBlock) {
          recordIsolationAudit({
            category: 'network-policy',
            action: 'egress_proxy_deny',
            allowed: false,
            workspaceId: this.workspaceId,
            sessionId: this.sessionId ?? null,
            reason: `DNS resolved to blocked address: ${ipBlock}`,
            metadata: { method, host: connectHost, resolvedIp: entry.address, port: connectPort },
          })
          if (!client.destroyed) {
            client.end(
              `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${ipBlock}`,
            )
          }
          return
        }
      }
      targetIp = resolved[0]!.address
    }

    const upstream = net.createConnection({ host: targetIp, port: connectPort }, () => {
      this.sockets.add(upstream)
      upstream.once('close', () => this.sockets.delete(upstream))

      if (method === 'CONNECT') {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (remainder.length > 0) upstream.write(remainder)
      } else {
        upstream.write(`${head}\r\n\r\n`)
        if (remainder.length > 0) upstream.write(remainder)
      }
      client.pipe(upstream)
      upstream.pipe(client)
    })

    upstream.setTimeout(30_000, () => upstream.destroy())
    upstream.on('error', () => {
      if (!client.destroyed) {
        client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      }
    })
    client.on('error', () => upstream.destroy())
  }

  async stop(): Promise<void> {
    this.started = false
    for (const sock of this.sockets) {
      try {
        sock.destroy()
      } catch {}
    }
    this.sockets.clear()

    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
    try {
      rmSync(this.socketPath, { force: true })
    } catch {}
  }
}

export class EgressProxyRegistry {
  private readonly proxies = new Map<string, WorkspaceEgressProxy>()

  async acquire(opts: EgressProxyOptions): Promise<string | undefined> {
    if (opts.policy.mode === 'none') return undefined
    const existing = this.proxies.get(opts.workspaceId)
    if (existing && existing.isRunning) {
      const sameMode = existing.policy.mode === opts.policy.mode
      const sameHosts =
        existing.policy.allowedHosts.join(',') === opts.policy.allowedHosts.join(',')
      if (sameMode && sameHosts) {
        return existing.socketPath
      }
      await existing.stop()
      this.proxies.delete(opts.workspaceId)
    }

    const proxy = new WorkspaceEgressProxy(opts)
    const socketPath = await proxy.start()
    this.proxies.set(opts.workspaceId, proxy)
    return socketPath
  }

  async disposeWorkspace(workspaceId: string): Promise<void> {
    const existing = this.proxies.get(workspaceId)
    if (!existing) return
    this.proxies.delete(workspaceId)
    await existing.stop()
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.proxies.entries()]
    this.proxies.clear()
    await Promise.all(entries.map(([, proxy]) => proxy.stop().catch(() => {})))
  }

  listActive(): Array<{ workspaceId: string; socketPath: string; mode: string }> {
    return [...this.proxies.values()]
      .filter((p) => p.isRunning)
      .map((p) => ({
        workspaceId: p.workspaceId,
        socketPath: p.socketPath,
        mode: p.policy.mode,
      }))
  }
}

export const defaultEgressProxyRegistry = new EgressProxyRegistry()
