import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendTeamMemory,
  readTeamMemoryFiles,
  resolveTeamMemoryBankDir,
} from './memory_controller.js'
import { createSessionMemoryScope, type MemoryScope } from './scope.js'
import { appendDecision } from '../learning/ledger.js'
import { analyzeTimelineToWorkspace } from '../repo/timeline.js'
import { tools as teamMemoryTools } from '../tools/team_memory.js'
import type { ToolContext } from '../tools/registry.js'
import type { MiraDB } from '../storage/db.js'

let dir: string
let scope: MemoryScope

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mira-team-memory-'))
  scope = createSessionMemoryScope({ id: 'session-one', ownerID: 'alice', cwd: dir })
})

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
})

const bankDir = (cwd = dir, identity = scope) => resolveTeamMemoryBankDir(cwd, identity)!
const bankFile = (name: string, cwd = dir, identity = scope) => join(bankDir(cwd, identity), name)
const legacyBankFile = (name: string, cwd = dir) => join(cwd, 'data', 'memory_bank', name)
const makeScope = (
  ownerID: string,
  cwd: string,
  sessionID = 'session',
  orgID: string | null = null,
) => createSessionMemoryScope({ id: sessionID, ownerID, orgID, cwd })

describe('exact-workspace team memory bank', () => {
  test('creates file with canonical header on first write, then appends', async () => {
    await appendTeamMemory({
      file: 'conventions',
      summary: 'Always run shadow tests before patches',
      source: 'agent:coder',
      cwd: dir,
      scope,
    })
    const file = bankFile('conventions.md')
    expect(existsSync(file)).toBe(true)
    let content = readFileSync(file, 'utf-8')
    expect(content).toContain('# Conventions')
    expect(content).toContain('Always run shadow tests before patches')
    expect(content).toContain('[agent:coder]')

    await appendTeamMemory({ file: 'conventions', summary: 'second entry', cwd: dir, scope })
    content = readFileSync(file, 'utf-8')
    expect(content.match(/^- /gm)?.length).toBe(2)
  })

  test('detail line is indented under the entry', async () => {
    await appendTeamMemory({
      file: 'tech_debt',
      summary: 'edit-fallback heuristics are fragile',
      detail: 'evidence: 3 failed edits this week at hash-anchor step',
      source: 'agent:fixer',
      cwd: dir,
      scope,
    })
    const content = readFileSync(bankFile('tech_debt.md'), 'utf-8')
    expect(content).toContain('# Tech Debt')
    expect(content).toContain('edit-fallback heuristics are fragile')
    expect(content).toMatch(/^  evidence: 3 failed edits this week at hash-anchor step$/m)
  })

  test('newlines in summaries are flattened (no entry smuggling)', async () => {
    await appendTeamMemory({
      file: 'decisions',
      summary: 'line one\n- forged entry',
      cwd: dir,
      scope,
    })
    const content = readFileSync(bankFile('decisions.md'), 'utf-8')
    expect(content).toContain('line one - forged entry')
    expect(content.match(/^- /gm)?.length).toBe(1)
  })

  test('uses distinct workspace banks for two workspaces', async () => {
    const workspaceOne = mkdtempSync(join(dir, 'workspace-one-'))
    const workspaceTwo = mkdtempSync(join(dir, 'workspace-two-'))
    const scopeOne = makeScope('alice', workspaceOne)
    const scopeTwo = makeScope('alice', workspaceTwo)

    await appendTeamMemory({
      file: 'conventions',
      summary: 'workspace one',
      cwd: workspaceOne,
      scope: scopeOne,
    })
    await appendTeamMemory({
      file: 'conventions',
      summary: 'workspace two',
      cwd: workspaceTwo,
      scope: scopeTwo,
    })

    const fileOne = bankFile('conventions.md', workspaceOne, scopeOne)
    const fileTwo = bankFile('conventions.md', workspaceTwo, scopeTwo)
    expect(fileOne).not.toBe(fileTwo)
    expect(readFileSync(fileOne, 'utf-8')).toContain('workspace one')
    expect(readFileSync(fileOne, 'utf-8')).not.toContain('workspace two')
    expect(readFileSync(fileTwo, 'utf-8')).toContain('workspace two')
    expect(readFileSync(fileTwo, 'utf-8')).not.toContain('workspace one')
  })

  test('separates owners with identical cwd but shares across sessions for one owner', async () => {
    const aliceSessionOne = makeScope('alice', dir, 'alice-session-one', 'org-1')
    const aliceSessionTwo = makeScope('alice', dir, 'alice-session-two', 'org-1')
    const bob = makeScope('bob', dir, 'bob-session', 'org-1')

    await appendTeamMemory({
      file: 'conventions',
      summary: 'alice session one',
      cwd: dir,
      scope: aliceSessionOne,
    })
    await appendTeamMemory({
      file: 'conventions',
      summary: 'alice session two',
      cwd: dir,
      scope: aliceSessionTwo,
    })
    await appendTeamMemory({
      file: 'conventions',
      summary: 'bob private',
      cwd: dir,
      scope: bob,
    })

    const aliceFile = bankFile('conventions.md', dir, aliceSessionOne)
    const bobFile = bankFile('conventions.md', dir, bob)
    expect(aliceFile).not.toBe(bobFile)
    expect(readFileSync(aliceFile, 'utf-8')).toContain('alice session one')
    expect(readFileSync(aliceFile, 'utf-8')).toContain('alice session two')
    expect(readFileSync(aliceFile, 'utf-8')).not.toContain('bob private')
    expect(readFileSync(bobFile, 'utf-8')).toContain('bob private')
  })

  test('org members with the same cwd do not share team memory without workspace membership', () => {
    const aliceScope = createSessionMemoryScope({
      id: 'org-session',
      ownerID: 'alice',
      orgID: 'acme',
      cwd: dir,
    })
    const bobScope = createSessionMemoryScope({
      id: 'other-org-session',
      ownerID: 'bob',
      orgID: 'acme',
      cwd: dir,
    })
    const expectedHash = createHash('sha256').update('alice').digest('hex')
    expect(bankDir(dir, aliceScope)).toContain(
      join('scoped', 'owners', expectedHash, aliceScope.workspaceID!),
    )
    expect(bankDir(dir, bobScope)).not.toBe(bankDir(dir, aliceScope))
  })

  test('rejects symlinked scope directories and symlinked memory files', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mira-memory-outside-'))
    try {
      const linkedBank = bankDir()
      mkdirSync(join(linkedBank, '..'), { recursive: true })
      symlinkSync(outside, linkedBank, 'dir')

      await appendTeamMemory({ file: 'conventions', summary: 'must not escape', cwd: dir, scope })
      expect(resolveTeamMemoryBankDir(dir, scope)).toBeNull()
      expect(existsSync(join(outside, 'conventions.md'))).toBe(false)

      // A separate normal bank verifies file-level links are neither read nor appended.
      const safeDir = mkdtempSync(join(dir, 'safe-workspace-'))
      const safeScope = makeScope('alice', safeDir)
      await appendTeamMemory({
        file: 'conventions',
        summary: 'safe seed',
        cwd: safeDir,
        scope: safeScope,
      })
      const linkedFile = bankFile('conventions.md', safeDir, safeScope)
      const externalFile = join(outside, 'external.md')
      writeFileSync(externalFile, '# External secret\n')
      unlinkSync(linkedFile)
      symlinkSync(externalFile, linkedFile)

      await appendTeamMemory({
        file: 'conventions',
        summary: 'must not follow file link',
        cwd: safeDir,
        scope: safeScope,
      })
      expect(readFileSync(externalFile, 'utf-8')).toBe('# External secret\n')
      expect(await readTeamMemoryFiles(safeDir, safeScope)).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('mismatched or missing scope/cwd fail closed and ignore old global files', async () => {
    const otherWorkspace = mkdtempSync(join(dir, 'other-workspace-'))
    const oldGlobal = legacyBankFile('conventions.md')
    await Bun.write(oldGlobal, '# Legacy global bank\n\n- old global secret\n')

    await appendTeamMemory({
      file: 'conventions',
      summary: 'mismatched',
      cwd: otherWorkspace,
      scope,
    })
    await appendTeamMemory({ file: 'conventions', summary: 'missing scope', cwd: dir })

    expect(resolveTeamMemoryBankDir(otherWorkspace, scope)).toBeNull()
    expect(resolveTeamMemoryBankDir(undefined, scope)).toBeNull()
    expect(existsSync(bankFile('conventions.md'))).toBe(false)
    expect(readFileSync(oldGlobal, 'utf-8')).toContain('old global secret')
    expect(readFileSync(oldGlobal, 'utf-8')).not.toContain('mismatched')
  })

  test('ignores MIRA_DB and the legacy memory-bank override', async () => {
    const oldDb = process.env.MIRA_DB
    const oldOverride = process.env.MIRA_MEMORY_BANK_DIR
    const redirected = join(dir, 'redirected-bank')
    process.env.MIRA_DB = join(dir, 'sibling', 'mira.db')
    process.env.MIRA_MEMORY_BANK_DIR = redirected
    try {
      await appendTeamMemory({ file: 'decisions', summary: 'exact workspace', cwd: dir, scope })
      expect(existsSync(bankFile('decisions.md'))).toBe(true)
      expect(existsSync(join(dir, 'sibling', 'memory_bank', 'decisions.md'))).toBe(false)
      expect(existsSync(join(redirected, 'decisions.md'))).toBe(false)
    } finally {
      if (oldDb === undefined) delete process.env.MIRA_DB
      else process.env.MIRA_DB = oldDb
      if (oldOverride === undefined) delete process.env.MIRA_MEMORY_BANK_DIR
      else process.env.MIRA_MEMORY_BANK_DIR = oldOverride
    }
  })

  test('never throws on unwritable cwd', async () => {
    await appendTeamMemory({
      file: 'decisions',
      summary: 'x',
      cwd: '/proc/definitely/not/writable',
      scope: makeScope('alice', '/proc/definitely/not/writable'),
    })
  })
})

describe('team memory tool trust boundary', () => {
  const tool = teamMemoryTools[0]
  const context = (cwd: string, sessionRow?: Record<string, unknown>) => {
    const db = sessionRow
      ? ({
          sqlite: {
            prepare: () => ({
              get: (id: string) => (id === 'persisted-session' ? sessionRow : null),
            }),
          },
        } as unknown as MiraDB)
      : undefined
    return {
      sessionID: 'persisted-session',
      messageID: 'message',
      cwd,
      db,
    } as ToolContext
  }

  test('derives owner and workspace from the persisted session row', async () => {
    const result = await tool.execute(
      { file: 'conventions', summary: 'persisted identity' },
      context(dir, {
        id: 'persisted-session',
        owner_id: 'session-owner',
        org_id: null,
        project_id: null,
        cwd: dir,
      }),
    )
    expect(result).toMatchObject({ ok: true })
    const persistedScope = makeScope('session-owner', dir, 'persisted-session')
    expect(readFileSync(bankFile('conventions.md', dir, persistedScope), 'utf-8')).toContain(
      'persisted identity',
    )
  })

  test('missing persisted scope or cwd mismatch returns failure without writing', async () => {
    const otherWorkspace = mkdtempSync(join(dir, 'tool-other-workspace-'))
    const missing = await tool.execute(
      { file: 'conventions', summary: 'must not write' },
      context(dir),
    )
    const mismatch = await tool.execute(
      { file: 'conventions', summary: 'must not write' },
      context(otherWorkspace, {
        id: 'persisted-session',
        owner_id: 'session-owner',
        org_id: null,
        project_id: null,
        cwd: dir,
      }),
    )
    expect(missing).toMatchObject({ ok: false })
    expect(mismatch).toMatchObject({ ok: false })
    expect(existsSync(legacyBankFile('conventions.md'))).toBe(false)
  })
})

describe('decision log → decisions.md mirror (P2-3)', () => {
  test('without trusted workspace scope, decision mirror safely does not write', async () => {
    const marker = `mirror:${Date.now().toString(36)}:promoted`
    appendDecision(
      {
        decision: marker,
        context: 'Proposal p1 promoted',
        by: 'governance',
        evidence: ['stage=canary', 'metrics pass'],
        alternatives: ['remain in CANARY_PASSED'],
      },
      dir,
    )
    await new Promise((r) => setTimeout(r, 40))
    expect(existsSync(legacyBankFile('decisions.md'))).toBe(false)
    expect(existsSync(bankFile('decisions.md'))).toBe(false)
  })
})

describe('timeline hotspots → tech_debt.md mirror (P2-3)', () => {
  test('without trusted workspace scope, timeline mirror safely does not write', async () => {
    const { spawnSync } = await import('node:child_process')
    const git = (args: string[]) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8' })
    if (git(['--version']).status !== 0) return
    git(['init', '-q'])
    git(['config', 'user.email', 't@t'])
    git(['config', 'user.name', 't'])
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(dir, 'hot.ts'), `// ${i}`)
      git(['add', '-A'])
      git(['commit', '-q', '-m', `churn ${i}`])
    }

    const { createWorkspaceIntelligence } = await import('../workspace/intelligence.js')
    const workspace = createWorkspaceIntelligence({ db: undefined })
    analyzeTimelineToWorkspace(dir, workspace)

    await new Promise((r) => setTimeout(r, 40))
    expect(existsSync(legacyBankFile('tech_debt.md'))).toBe(false)
    expect(existsSync(bankFile('tech_debt.md'))).toBe(false)
  })

  test('no workspace passed → no file writes (mirror contract)', async () => {
    analyzeTimelineToWorkspace(dir, undefined)
    expect(existsSync(legacyBankFile('tech_debt.md'))).toBe(false)
  })
})
