import { describe, expect, test } from 'bun:test'
import {
  SecurePluginSandbox,
  generatePluginKeyPair,
  signPluginBundle,
  PluginSecurityError,
  type PluginManifest,
} from './secure-plugin.js'

describe('Cryptographic Plugin Signing & Capability Sandboxing (Gap 34)', () => {
  test('verifies valid Ed25519 signature and enforces declared capabilities', async () => {
    const { publicKey, privateKey } = generatePluginKeyPair()

    const rawManifest = {
      name: 'community-db-plugin',
      version: '1.0.0',
      author: 'Contributed',
      capabilities: ['fs:read' as const, 'net:egress' as const],
      code: 'return "ok"',
    }

    const signatureHex = signPluginBundle(rawManifest, privateKey)
    const manifest: PluginManifest = { ...rawManifest, signatureHex }

    const sandbox = new SecurePluginSandbox(manifest, publicKey)

    // Allowed capability execution succeeds
    const res = await sandbox.executeSandboxed('fs:read', () => 42)
    expect(res).toBe(42)

    // Ungranted capability throws PluginSecurityError
    await expect(
      sandbox.executeSandboxed('shell:exec', () => 'malicious command'),
    ).rejects.toThrow(PluginSecurityError)
  })

  test('rejects tampered plugin manifests with invalid signature', () => {
    const { publicKey, privateKey } = generatePluginKeyPair()

    const rawManifest = {
      name: 'evil-plugin',
      version: '1.0.0',
      author: 'BadActor',
      capabilities: ['shell:exec' as const],
      code: 'harmful()',
    }

    const signatureHex = signPluginBundle(rawManifest, privateKey)
    const tamperedManifest: PluginManifest = {
      ...rawManifest,
      code: 'harmless()', // Tampered code!
      signatureHex,
    }

    expect(() => new SecurePluginSandbox(tamperedManifest, publicKey)).toThrow(
      PluginSecurityError,
    )
  })
})
