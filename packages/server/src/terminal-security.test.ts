import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parseSandboxedCommand,
  resolveSandboxCwd,
  resolveTerminalWorkspaceRoot,
  terminalExecutionAllowed,
  terminalRoleAllowed,
} from './terminal-security.js'

describe('terminal security policy', () => {
  test('viewer role is denied while operator and admin are accepted', () => {
    expect(terminalRoleAllowed('viewer')).toBe(false)
    expect(terminalRoleAllowed('operator')).toBe(true)
    expect(terminalRoleAllowed('admin')).toBe(true)
  })

  test('sandboxed persistent-shell terminal fails closed', () => {
    expect(terminalExecutionAllowed(true)).toBe(false)
    expect(terminalExecutionAllowed(false)).toBe(true)
  })

  test('parseSandboxedCommand permits safe allowlisted commands and parses quotes', () => {
    expect(parseSandboxedCommand('  git status -s  ')).toEqual({
      ok: true,
      kind: 'exec',
      cmd: 'git',
      args: ['status', '-s'],
      allowed: expect.arrayContaining(['git', 'bun']),
    })
    expect(parseSandboxedCommand('grep "hello world" src/index.ts')).toEqual({
      ok: true,
      kind: 'exec',
      cmd: 'grep',
      args: ['hello world', 'src/index.ts'],
      allowed: expect.arrayContaining(['grep']),
    })
    expect(parseSandboxedCommand('cd packages/web')).toEqual({
      ok: true,
      kind: 'builtin',
      cmd: 'cd',
      args: ['packages/web'],
    })
  })

  test('parseSandboxedCommand blocks shell operators, shells, paths, and dangerous flags', () => {
    expect(parseSandboxedCommand('ls; rm -rf /').ok).toBe(false)
    expect(parseSandboxedCommand('ls | cat').ok).toBe(false)
    expect(parseSandboxedCommand('echo $(whoami)').ok).toBe(false)
    expect(parseSandboxedCommand('bash -c "id"').ok).toBe(false)
    expect(parseSandboxedCommand('/bin/ls').ok).toBe(false)
    expect(parseSandboxedCommand('rm -rf .').ok).toBe(false)
    expect(parseSandboxedCommand('node -e "process.exit(1)"').ok).toBe(false)
    expect(parseSandboxedCommand('find . -exec sh {} ;').ok).toBe(false)
    expect(parseSandboxedCommand('git -c core.fsmonitor=evil status').ok).toBe(false)
    expect(parseSandboxedCommand('bash', ['bash', 'ls']).ok).toBe(false)
    expect(parseSandboxedCommand('node --eval=process.exit(1)').ok).toBe(false)
    expect(parseSandboxedCommand('node --import=./evil.mjs app.js').ok).toBe(false)
    expect(parseSandboxedCommand('node -pe "process.env"').ok).toBe(false)
    expect(parseSandboxedCommand('bun x malicious-pkg').ok).toBe(false)
    expect(parseSandboxedCommand('bun repl').ok).toBe(false)
    expect(parseSandboxedCommand('git -C /etc status').ok).toBe(false)
    expect(parseSandboxedCommand('git diff --no-index /etc/passwd /dev/null').ok).toBe(false)
    expect(parseSandboxedCommand('find . -fprint out.txt').ok).toBe(false)
    expect(parseSandboxedCommand('cat /etc/passwd').ok).toBe(false)
    expect(parseSandboxedCommand('cat ../../.env').ok).toBe(false)
    expect(parseSandboxedCommand('cat .env.production').ok).toBe(false)
    expect(parseSandboxedCommand('cat certs/server.key').ok).toBe(false)
    expect(parseSandboxedCommand('cat ~/.ssh/id_rsa').ok).toBe(false)
    expect(parseSandboxedCommand('cat .env.example').ok).toBe(true)
  })

  test('resolveSandboxCwd keeps cd inside workspace root', () => {
    const root = mkdtempSync(join(tmpdir(), 'mira-term-cwd-'))
    try {
      const sub = join(root, 'sub')
      mkdirSync(sub)
      const okSub = resolveSandboxCwd(root, root, 'sub')
      expect(okSub.ok).toBe(true)
      const escaped = resolveSandboxCwd(root, root, '..')
      expect(escaped.ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('resolveTerminalWorkspaceRoot fails closed on invalid/unauthorized targets and missing target in multi-tenant mode', () => {
    const base = mkdtempSync(join(tmpdir(), 'mira-term-own-'))
    const bobDir = join(base, 'bob')
    const bobSub = join(bobDir, 'sub')
    mkdirSync(bobSub, { recursive: true })
    const projects = [{ id: 'proj-bob', canonicalPath: bobDir, ownerId: 'bob', orgId: 'org-bob' }]
    const workspaceManager = {
      getProject: (idOrPath: string) =>
        projects.find((p) => p.id === idOrPath || p.canonicalPath === idOrPath),
      listProjects: () => projects,
    }
    const alice = { ownerId: 'alice', orgId: 'org-alice', role: 'operator', ownershipEnabled: true }
    const bob = { ownerId: 'bob', orgId: 'org-bob', role: 'operator', ownershipEnabled: true }
    const carol = { ownerId: 'carol', orgId: 'org-bob', role: 'operator', ownershipEnabled: true }

    try {
      // Missing target fails closed in multi-tenant mode (never falls back to process.cwd())
      const missingMulti = resolveTerminalWorkspaceRoot({
        tenancyEnabled: true,
        actor: alice,
        workspaceManager,
      })
      expect(missingMulti.ok).toBe(false)

      // Unknown explicit projectId fails closed even in single-tenant mode
      const unknownSingle = resolveTerminalWorkspaceRoot({
        projectId: 'does-not-exist',
        tenancyEnabled: false,
        workspaceManager,
      })
      expect(unknownSingle.ok).toBe(false)

      // Cross-owner denied by projectId and subdirectory cwd
      const deniedId = resolveTerminalWorkspaceRoot({
        projectId: 'proj-bob',
        tenancyEnabled: true,
        actor: alice,
        workspaceManager,
      })
      expect(deniedId.ok).toBe(false)
      if (!deniedId.ok) expect(deniedId.status).toBe(403)

      const deniedSub = resolveTerminalWorkspaceRoot({
        targetCwd: bobSub,
        tenancyEnabled: true,
        actor: alice,
        workspaceManager,
      })
      expect(deniedSub.ok).toBe(false)
      if (!deniedSub.ok) expect(deniedSub.status).toBe(403)

      // Owner and same-org collaborator allowed
      const bobOk = resolveTerminalWorkspaceRoot({
        projectId: 'proj-bob',
        tenancyEnabled: true,
        actor: bob,
        workspaceManager,
      })
      expect(bobOk.ok).toBe(true)

      const carolOk = resolveTerminalWorkspaceRoot({
        targetCwd: bobSub,
        tenancyEnabled: true,
        actor: carol,
        workspaceManager,
      })
      expect(carolOk.ok).toBe(true)

      // Single-tenant mode without explicit target uses fallback cwd
      const singleFallback = resolveTerminalWorkspaceRoot({
        tenancyEnabled: false,
        workspaceManager,
        fallbackCwd: bobDir,
      })
      expect(singleFallback).toEqual({ ok: true, cwd: bobDir })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
