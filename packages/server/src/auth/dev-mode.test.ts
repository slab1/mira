import { describe, expect, test } from 'bun:test'
import { isDevLike, isProduction } from './dev-mode'

describe('isDevLike', () => {
  test('unset NODE_ENV is not dev-like', () => expect(isDevLike({})).toBe(false))
  test('production and staging are not dev-like', () => {
    expect(isDevLike({ NODE_ENV: 'production' })).toBe(false)
    expect(isDevLike({ NODE_ENV: 'staging' })).toBe(false)
  })
  test('development and test are dev-like', () => {
    expect(isDevLike({ NODE_ENV: 'development' })).toBe(true)
    expect(isDevLike({ NODE_ENV: 'test' })).toBe(true)
  })
  test('MIRA_DEV_MODE=1 opts in', () => expect(isDevLike({ MIRA_DEV_MODE: '1' })).toBe(true))
})

describe('isProduction', () => {
  test('is the exact inverse of isDevLike (secure by default)', () => {
    for (const env of [
      {},
      { NODE_ENV: 'production' },
      { NODE_ENV: 'staging' },
      { NODE_ENV: 'prod' },
    ]) {
      expect(isProduction(env)).toBe(true)
    }
    for (const env of [{ NODE_ENV: 'development' }, { NODE_ENV: 'test' }, { MIRA_DEV_MODE: '1' }]) {
      expect(isProduction(env)).toBe(false)
    }
  })
})
