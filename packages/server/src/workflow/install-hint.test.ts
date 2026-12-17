import { describe, expect, test } from 'bun:test'
import { containerInstallHint } from './container.js'

describe('containerInstallHint', () => {
  test('gives platform-specific manual guidance and never claims to auto-install', () => {
    expect(containerInstallHint('darwin')).toContain('brew install podman')
    expect(containerInstallHint('win32')).toContain('WSL2')
    expect(containerInstallHint('linux')).toContain('Docker Engine')
    expect(containerInstallHint('freebsd' as NodeJS.Platform)).toContain('Docker or Podman')
    for (const p of ['darwin', 'win32', 'linux'] as const)
      expect(containerInstallHint(p)).not.toMatch(/auto/i)
  })
})
