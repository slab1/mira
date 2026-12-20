import { describe, test, expect } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GuardrailsManager, isBlockedFetchUrl, sanitizePath } from './index.js'

describe('Security hardening — sensitive file filtering & path validation', () => {
  test('blocks .env variants and private key/cert extensions while keeping template files readable', () => {
    for (const blocked of [
      '.env',
      '.env.production',
      '.env.local',
      'config/.env.staging',
      'certs/server.key',
      'certs/private.pem',
      'auth/bundle.p12',
      'auth/cert.pfx',
    ]) {
      const r = sanitizePath(blocked)
      expect(r.ok).toBe(false)
    }

    for (const allowed of ['.env.example', '.env.sample', '.env.template', 'src/key-utils.ts']) {
      const r = sanitizePath(allowed)
      expect(r.ok).toBe(true)
    }
  })

  test('GuardrailsManager allowedCommands checks every chained/piped segment on command boundaries', async () => {
    const auditLogPath = join(mkdtempSync(join(tmpdir(), 'mira-guard-cmd-')), 'audit.log')
    const g = new GuardrailsManager({
      enforce: true,
      allowedCommands: ['git status', 'ls'],
      auditLogPath,
    })

    const okSingle = await g.check('bash', { command: 'git status -s' }, { sessionID: 's1' })
    expect(okSingle.decision).toBe('allow')

    const okChain = await g.check('bash', { command: 'ls -la && git status' }, { sessionID: 's1' })
    expect(okChain.decision).toBe('allow')

    const denyRm = await g.check('bash', { command: 'git status && rm -rf src/' }, { sessionID: 's2' })
    expect(denyRm.decision).toBe('deny')

    const denyPipe = await g.check('bash', { command: 'ls | env' }, { sessionID: 's3' })
    expect(denyPipe.decision).toBe('deny')

    const denyPrefix = await g.check('bash', { command: 'lsblk' }, { sessionID: 's4' })
    expect(denyPrefix.decision).toBe('deny')
  })

  test('isBlockedFetchUrl blocks IPv6 unspecified/ULA/link-local, mapped IPv4, and numeric IP literals', () => {
    const blockedUrls = [
      'http://[::]/',
      'http://[::1]/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:7f00:1]/',
      'http://[0:0:0:0:0:ffff:10.0.0.1]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://100.64.0.1/',
      'http://user:pass@example.com/',
      'http://service.home.arpa/',
    ]
    for (const url of blockedUrls) {
      expect(isBlockedFetchUrl(url)).not.toBeNull()
    }

    expect(isBlockedFetchUrl('https://example.com/docs')).toBeNull()
    expect(isBlockedFetchUrl('https://[2606:4700:4700::1111]/')).toBeNull()
  })
})
