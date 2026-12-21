import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isHostInAllowlist,
  resolveNetworkPolicy,
  validateOutboundAccess,
  wrapCommandWithProxyBridge,
} from './network-policy.js'
import { WorkspaceEgressProxy } from './egress-proxy.js'
import { checkOutboundUrlForCtx } from '../tools/browser.js'
import type { WorkspaceContext } from './context.js'

let tempDir = ''
let savedEnvHosts: string | undefined

describe('NET-1: Unified local-proxy allowlist, DNS pinning, bridge & browser parity', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mira-egress-policy-'))
    savedEnvHosts = process.env.MIRA_ALLOWED_EGRESS_HOSTS
    delete process.env.MIRA_ALLOWED_EGRESS_HOSTS
  })

  afterEach(() => {
    if (savedEnvHosts === undefined) delete process.env.MIRA_ALLOWED_EGRESS_HOSTS
    else process.env.MIRA_ALLOWED_EGRESS_HOSTS = savedEnvHosts
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  })

  test('NET1-01 & NET1-02: enforces allowedHosts consistently in local-proxy mode with strict subdomain/dot normalization', () => {
    const policy = resolveNetworkPolicy({
      mode: 'local-proxy',
      allowedHosts: ['registry.npmjs.org.', '*.github.com'],
    })

    expect(validateOutboundAccess('https://registry.npmjs.org/zod', policy).allowed).toBe(true)
    expect(validateOutboundAccess('https://registry.npmjs.org./zod', policy).allowed).toBe(true)
    expect(validateOutboundAccess('https://api.github.com/repos', policy).allowed).toBe(true)

    expect(validateOutboundAccess('https://evil.example/', policy).allowed).toBe(false)
    expect(validateOutboundAccess('https://evilnpmjs.org/', policy).allowed).toBe(false)
    expect(validateOutboundAccess('https://evilgithub.com/', policy).allowed).toBe(false)
    expect(isHostInAllowlist('github.com', ['*.github.com'])).toBe(false)
  })

  test('NET1-03: blocks loopback, private, metadata, numeric, IPv6 zone ID, and credential URLs', () => {
    const policy = { mode: 'local-proxy' as const, allowedHosts: [] }
    const blocked = [
      'http://127.0.0.1:8080/',
      'http://localhost/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://192.168.1.1/',
      'http://0x7f000001/',
      'http://2130706433/',
      'http://[fe80::1%25eth0]/',
      'https://user:pass@example.com/',
    ]
    for (const url of blocked) {
      expect(validateOutboundAccess(url, policy).allowed).toBe(false)
    }
  })

  test('NET1-04 & NET1-05: proxy rejects allowlisted host resolving to private/metadata IP and pins DNS to single lookup', async () => {
    const sockPath = join(tempDir, 'dns-proxy.sock')
    let lookupCalls = 0
    const proxy = new WorkspaceEgressProxy({
      workspaceId: 'ws_dns_test',
      policy: { mode: 'local-proxy', allowedHosts: ['allowed.example'] },
      socketPath: sockPath,
      lookupFn: async () => {
        lookupCalls++
        // Return mixed public + private address on first call (must fail closed)
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ]
      },
    })
    await proxy.start()

    const sendRaw = (payload: string) =>
      new Promise<string>((resolve, reject) => {
        const client = net.createConnection({ path: sockPath }, () => client.write(payload))
        let data = ''
        client.on('data', (chunk) => {
          data += chunk.toString('utf-8')
        })
        client.on('end', () => resolve(data))
        client.on('error', reject)
      })

    try {
      const deniedUnlisted = await sendRaw(
        'CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n',
      )
      expect(deniedUnlisted).toContain('403 Forbidden')

      const deniedRebind = await sendRaw(
        'CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n',
      )
      expect(deniedRebind).toContain('403 Forbidden')
      expect(lookupCalls).toBe(1)
    } finally {
      await proxy.stop()
    }
  })

  test('NET1-08: wrapCommandWithProxyBridge fails closed when requireBridge=true and never falls back to direct network', () => {
    const wrappedStrict = wrapCommandWithProxyBridge('echo ok', true, { requireBridge: true })
    expect(wrappedStrict).toContain('socat TCP-LISTEN:3128,bind=127.0.0.1')
    expect(wrappedStrict).toContain('exit 125')

    const wrappedPlain = wrapCommandWithProxyBridge('echo ok', false)
    expect(wrappedPlain).toBe('echo ok')
  })

  test('NET1-10: browser checkOutboundUrlForCtx enforces workspace allowedHosts consistently with proxy', () => {
    const ws = {
      workspaceId: 'ws_browser_net',
      projectId: 'proj_1',
      projectName: 'Demo',
      repositoryPath: '/tmp/demo',
      workingDirectory: '/tmp/demo',
      isolationMode: 'copy',
      rolePolicy: 'writable',
      status: 'active',
      autonomyLevel: 'L2',
      trustClass: 'trusted-local',
      executionProfile: 'trusted-local',
      isMiraCoreDev: false,
      metadata: { allowedHosts: ['docs.example.com'] },
    } as unknown as WorkspaceContext

    expect(checkOutboundUrlForCtx('https://docs.example.com/guide', { workspaceContext: ws }).ok).toBe(true)
    expect(checkOutboundUrlForCtx('https://evil.example.com/steal', { workspaceContext: ws }).ok).toBe(false)
    expect(
      checkOutboundUrlForCtx('http://169.254.169.254/latest/meta-data/', { workspaceContext: ws }).ok,
    ).toBe(false)
  })

  test('NET1-11: DNS rebinding across sequential requests fails closed without bypassing IP validation', async () => {
    const sockPath = join(tempDir, 'rebind-proxy.sock')
    let call = 0
    const proxy = new WorkspaceEgressProxy({
      workspaceId: 'ws_rebind',
      policy: { mode: 'local-proxy', allowedHosts: ['rebind.example'] },
      socketPath: sockPath,
      lookupFn: async () => {
        call++
        // First call returns unreachable private IP; second call flips to metadata IP
        return call === 1
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }]
      },
    })
    await proxy.start()
    const sendRaw = (payload: string) =>
      new Promise<string>((resolve, reject) => {
        const client = net.createConnection({ path: sockPath }, () => client.write(payload))
        let data = ''
        client.on('data', (chunk) => (data += chunk.toString('utf-8')))
        client.on('end', () => resolve(data))
        client.on('error', reject)
      })
    try {
      const r1 = await sendRaw('CONNECT rebind.example:443 HTTP/1.1\r\nHost: rebind.example:443\r\n\r\n')
      const r2 = await sendRaw('CONNECT rebind.example:443 HTTP/1.1\r\nHost: rebind.example:443\r\n\r\n')
      expect(r1).toContain('403 Forbidden')
      expect(r2).toContain('403 Forbidden')
      expect(call).toBe(2)
    } finally {
      await proxy.stop()
    }
  })

  test('NET1-12: redirect hop validation blocks private/metadata targets even from an allowed origin', () => {
    const policy = resolveNetworkPolicy({
      mode: 'local-proxy',
      allowedHosts: ['docs.example.com'],
    })
    const initial = new URL('https://docs.example.com/start')
    expect(validateOutboundAccess(initial.toString(), policy).allowed).toBe(true)
    const redirectTargets = [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://127.0.0.1:4096/auth/token',
      'http://[::ffff:127.0.0.1]:4096/health',
      'https://evil.example.net/exfil',
    ]
    for (const loc of redirectTargets) {
      const resolved = new URL(loc, initial).toString()
      expect(validateOutboundAccess(resolved, policy).allowed).toBe(false)
    }
  })
})
