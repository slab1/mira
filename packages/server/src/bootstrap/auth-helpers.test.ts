import { describe, test, expect } from 'bun:test'
import { hashKey, tokenEquals } from './auth-helpers.js'

describe('auth-helpers', () => {
  test('tokenEquals compares by value and tolerates different lengths', () => {
    expect(tokenEquals('secret', 'secret')).toBe(true)
    expect(tokenEquals('secret', 'secreT')).toBe(false)
    expect(tokenEquals('a', 'a-much-longer-token')).toBe(false)
    expect(tokenEquals('', '')).toBe(true)
  })

  test('hashKey is a stable 64-char hex sha256', () => {
    expect(hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(hashKey('x')).toHaveLength(64)
  })
})
