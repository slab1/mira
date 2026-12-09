// @ts-nocheck
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { parseUrl, updateUrl, isValidWorkspace, buildUrl } from '../routing/deepLinks'

const originalWindow = globalThis.window

beforeEach(() => {
  globalThis.window = {
    location: { pathname: '/missions/mission-123' },
    history: {
      pushState: (_data: unknown, _unused: string, path: string) => {
        ;(globalThis.window.location as { pathname: string }).pathname = path
      },
    },
  } as unknown as Window
})

afterEach(() => {
  globalThis.window = originalWindow
})

describe('Mira Web deep links', () => {
  test('parses workspace and resource from a deep link', () => {
    expect(parseUrl()).toEqual({
      workspace: 'missions',
      resourceId: 'mission-123',
    })
  })

  test('builds and updates workspace URLs', () => {
    expect(buildUrl('evolution', 'proposal-42')).toBe('/evolution/proposal-42')
    updateUrl('system')
    expect(globalThis.window.location.pathname).toBe('/system')
  })

  test('validates workspace identifiers', () => {
    expect(isValidWorkspace('work')).toBe(true)
    expect(isValidWorkspace('unknown')).toBe(false)
  })
})
