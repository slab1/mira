import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  appendActiveWork,
  ensureMemoryBank,
  MemoryController,
  resolveTeamMemoryBankDir,
} from './memory_controller.js'
import { createSessionMemoryScope, type MemoryScope } from './scope.js'

describe('scoped active_work.md and bank initialization', () => {
  let tmpDir: string
  let scope: MemoryScope

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'mira-active-work-'))
    scope = createSessionMemoryScope({ id: 'active-work-session', ownerID: 'owner', cwd: tmpDir })
  })

  afterEach(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  const bankDir = (cwd = tmpDir, memoryScope = scope) => resolveTeamMemoryBankDir(cwd, memoryScope)!
  const activeFile = (cwd = tmpDir, memoryScope = scope) =>
    join(bankDir(cwd, memoryScope), 'active_work.md')
  const legacyFile = () => join(tmpDir, 'data', 'memory_bank', 'active_work.md')

  test('write → active_work.md contains entry in its scoped bank', async () => {
    await appendActiveWork({
      tool: 'write',
      path: 'notes.md',
      summary: 'hello world content for active work',
      cwd: tmpDir,
      scope,
    })
    const content = readFileSync(activeFile(), 'utf-8')
    expect(content).toContain('[write]')
    expect(content).toContain('notes.md')
    expect(content).toContain('hello world')
    expect(existsSync(legacyFile())).toBe(false)
  })

  test('edit → active_work.md contains entry', async () => {
    await appendActiveWork({
      tool: 'edit',
      path: 'edit-target.txt',
      summary: 'updated content for active work test',
      cwd: tmpDir,
      scope,
    })
    const content = readFileSync(activeFile(), 'utf-8')
    expect(content).toContain('[edit]')
    expect(content).toContain('edit-target.txt')
    expect(content).toContain('updated content')
  })

  test('finding_write → active_work.md contains entry', async () => {
    await appendActiveWork({
      tool: 'finding_write',
      path: 'Test finding',
      summary: 'Test finding — evidence details here',
      cwd: tmpDir,
      scope,
    })
    const content = readFileSync(activeFile(), 'utf-8')
    expect(content).toContain('[finding_write]')
    expect(content).toContain('Test finding')
    expect(content).toContain('evidence details')
  })

  test('missing scope, missing cwd, and cwd mismatch make no writes', async () => {
    const otherCwd = mkdtempSync(join(tmpdir(), 'different-workspace-'))
    await appendActiveWork({ tool: 'write', summary: 'missing scope', cwd: tmpDir })
    await appendActiveWork({ tool: 'write', summary: 'cwd mismatch', cwd: otherCwd, scope })
    await appendActiveWork({ tool: 'write', summary: 'missing cwd', scope })
    expect(existsSync(activeFile())).toBe(false)
    expect(existsSync(legacyFile())).toBe(false)
  })

  test('ensureMemoryBank creates scoped templates only with matching scope', async () => {
    await ensureMemoryBank(tmpDir, scope)
    expect(existsSync(activeFile())).toBe(true)
    expect(readFileSync(activeFile(), 'utf-8')).toContain('# Active Work')
    expect(existsSync(join(bankDir(), 'decisions.md'))).toBe(true)
    expect(existsSync(legacyFile())).toBe(false)
  })

  test('ensureMemoryBank without scope or with mismatched cwd creates nothing', async () => {
    const otherCwd = mkdtempSync(join(tmpdir(), 'ensure-other-'))
    await ensureMemoryBank(tmpDir)
    await ensureMemoryBank(otherCwd, scope)
    expect(existsSync(activeFile())).toBe(false)
    expect(existsSync(join(tmpDir, 'data'))).toBe(false)
    expect(existsSync(join(otherCwd, 'data'))).toBe(false)
  })

  test('legacy global active-work files are not read or modified', async () => {
    const old = legacyFile()
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(tmpDir, 'data', 'memory_bank'), { recursive: true })
    writeFileSync(old, '# Legacy Active Work\n\n- old global entry\n')
    await appendActiveWork({ tool: 'write', summary: 'scoped entry', cwd: tmpDir, scope })
    expect(readFileSync(old, 'utf-8')).toContain('old global entry')
    expect(readFileSync(old, 'utf-8')).not.toContain('scoped entry')
    expect(readFileSync(activeFile(), 'utf-8')).toContain('scoped entry')
  })

  test('MemoryController construction does not initialize an unscoped bank', () => {
    new MemoryController({ memoryDir: join(tmpDir, 'controller-memory') })
    expect(existsSync(legacyFile())).toBe(false)
  })

  test('prompt hook is expected to provide persisted scope and guard on errors', async () => {
    const promptPath = join(import.meta.dir, '..', 'session', 'prompt.ts')
    const content = readFileSync(promptPath, 'utf-8')
    expect(content).toContain('appendActiveWork')
    expect(content).toContain("tc.name === 'write'")
    expect(content).toContain("tc.name === 'edit'")
    expect(content).toContain("tc.name === 'finding_write'")
    expect(content).toContain('!isError')
    expect(content).toContain('ensureMemoryBank')
  })
})
