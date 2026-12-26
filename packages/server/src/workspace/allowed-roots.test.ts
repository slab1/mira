import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resetConfigCache } from '../config/store.js'
import { resolveEffectiveAllowedRoots, resolveWorkspaceCwd } from './permissions.js'

const KEYS = [
  'NODE_ENV',
  'MIRA_DEV_MODE',
  'MIRA_WORKSPACE_ROOTS',
  'MIRA_WORKSPACE',
  'MIRA_GUARDRAILS_ENFORCE',
  'HOST',
  'MIRA_STRICT_AUTH',
] as const
let saved: Record<string, string | undefined>

beforeEach(() => {
  saved = {}
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('resolveEffectiveAllowedRoots', () => {
  test('requested cwd cannot widen roots via its own config', () => {
    process.env.NODE_ENV = 'production'
    const evil = mkdtempSync(join(tmpdir(), 'evil-'))
    mkdirSync(join(evil, '.mira'), { recursive: true })
    for (const f of ['mira.json', '.mira/config.json', 'mira.config.json']) {
      try {
        writeFileSync(join(evil, f), JSON.stringify({ guardrails: { allowedRoots: ['/'] } }))
      } catch {}
    }
    resetConfigCache()
    expect(resolveEffectiveAllowedRoots(evil)).toEqual([resolve(evil)])
  })

  test('pinned env roots reject dirs outside them', () => {
    process.env.NODE_ENV = 'production'
    const pinned = mkdtempSync(join(tmpdir(), 'pin-'))
    const other = mkdtempSync(join(tmpdir(), 'other-'))
    process.env.MIRA_WORKSPACE_ROOTS = pinned
    expect(resolveWorkspaceCwd(other).ok).toBe(false)
  })

  test('env roots win', () => {
    process.env.NODE_ENV = 'production'
    const dir = mkdtempSync(join(tmpdir(), 'root-'))
    process.env.MIRA_WORKSPACE_ROOTS = dir
    expect(resolveEffectiveAllowedRoots('/anything')).toEqual([dir])
    expect(resolveWorkspaceCwd(dir).ok).toBe(true)
  })

  test('dev mode stays open', () => {
    process.env.MIRA_DEV_MODE = '1'
    expect(resolveEffectiveAllowedRoots('/x')).toEqual([])
  })
})

describe('resolveWorkspaceCwd project ownership', () => {
  test('enforces owner/org visibility for projectId, canonicalPath, subdirectories, and conflicts', () => {
    process.env.MIRA_DEV_MODE = '1'
    const baseDir = mkdtempSync(join(tmpdir(), 'mira-own-'))
    const projADir = join(baseDir, 'proj-a')
    const projBDir = join(baseDir, 'proj-b')
    const projBSubDir = join(projBDir, 'nested', 'dir')
    const projBSiblingDir = join(baseDir, 'proj-b-other')
    mkdirSync(projADir, { recursive: true })
    mkdirSync(projBSubDir, { recursive: true })
    mkdirSync(projBSiblingDir, { recursive: true })

    const projects = [
      { id: 'proj-a', canonicalPath: projADir, ownerId: 'alice', orgId: 'org-a' },
      { id: 'proj-b', canonicalPath: projBDir, ownerId: 'bob', orgId: 'org-b' },
    ]
    const workspaceManager = {
      getProject: (idOrPath: string) =>
        projects.find((p) => p.id === idOrPath || p.canonicalPath === idOrPath),
      listProjects: () => projects,
    }
    const alice = { ownerId: 'alice', orgId: 'org-a', role: 'operator', ownershipEnabled: true }
    const bob = { ownerId: 'bob', orgId: 'org-b', role: 'operator', ownershipEnabled: true }
    const carolSameOrg = { ownerId: 'carol', orgId: 'org-b', role: 'operator', ownershipEnabled: true }

    // Cross-owner denied via projectId, canonicalPath, and subdirectory
    for (const args of [
      [undefined, 'proj-b'] as const,
      [projBDir, undefined] as const,
      [projBSubDir, undefined] as const,
      [projADir, 'proj-b'] as const,
    ]) {
      const res = resolveWorkspaceCwd(args[0], args[1], { workspaceManager, actor: alice })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.status).toBe(403)
    }

    // Sibling path sharing string prefix does not collide with Bob's project
    const siblingRes = resolveWorkspaceCwd(projBSiblingDir, undefined, {
      workspaceManager,
      actor: alice,
    })
    expect(siblingRes.ok).toBe(true)

    // Owner and same-org collaborator are permitted
    const bobRes = resolveWorkspaceCwd(undefined, 'proj-b', { workspaceManager, actor: bob })
    expect(bobRes.ok).toBe(true)
    const carolRes = resolveWorkspaceCwd(projBSubDir, undefined, {
      workspaceManager,
      actor: carolSameOrg,
    })
    expect(carolRes.ok).toBe(true)
    if (carolRes.ok) expect(carolRes.projectId).toBe('proj-b')
  })
})

