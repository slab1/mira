import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateLegacyMemoryDir } from './memory_controller.js'

const legacyAt = (root: string) => join(root, 'memory', 'aether')

describe('legacy memory dir migration', () => {
  it('moves existing memory to the new mira dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'mem-'))
    mkdirSync(legacyAt(root), { recursive: true })
    writeFileSync(join(legacyAt(root), 'episodic_memory.jsonl'), 'keep\n')
    const next = join(root, 'memory', 'mira')
    migrateLegacyMemoryDir(next)
    expect(readFileSync(join(next, 'episodic_memory.jsonl'), 'utf8')).toBe('keep\n')
    expect(existsSync(legacyAt(root))).toBe(false)
  })

  it('never overwrites an existing mira dir and ignores a missing legacy dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'mem-'))
    const next = join(root, 'memory', 'mira')
    mkdirSync(next, { recursive: true })
    writeFileSync(join(next, 'a'), 'new')
    mkdirSync(legacyAt(root), { recursive: true })
    writeFileSync(join(legacyAt(root), 'a'), 'old')
    migrateLegacyMemoryDir(next)
    expect(readFileSync(join(next, 'a'), 'utf8')).toBe('new')
    expect(existsSync(legacyAt(root))).toBe(true)
    expect(() =>
      migrateLegacyMemoryDir(join(mkdtempSync(join(tmpdir(), 'x-')), 'memory', 'mira')),
    ).not.toThrow()
  })
})
