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
