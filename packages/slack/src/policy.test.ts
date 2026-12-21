import { describe, test, expect } from 'bun:test'
import { isSlackChannelAllowed, parseAllowedChannels, resolveSlackRelayToken } from './policy.js'

describe('Slack relay policy', () => {
  test('prefers dedicated MIRA_SLACK_RELAY_TOKEN over MIRA_API_KEY and MIRA_TOKEN', () => {
    const res = resolveSlackRelayToken({
      MIRA_SLACK_RELAY_TOKEN: 'relay-tok',
      MIRA_API_KEY: 'api-tok',
      MIRA_TOKEN: 'master-tok',
    })
    expect(res.source).toBe('relay')
    expect(res.token).toBe('relay-tok')
    expect(res.error).toBeUndefined()
  })

  test('accepts scoped MIRA_API_KEY when relay token is unset', () => {
    const res = resolveSlackRelayToken({
      MIRA_API_KEY: 'api-tok',
      MIRA_TOKEN: 'master-tok',
    })
    expect(res.source).toBe('api-key')
    expect(res.token).toBe('api-tok')
  })

  test('refuses silent fallback to master MIRA_TOKEN by default', () => {
    const res = resolveSlackRelayToken({ MIRA_TOKEN: 'master-tok' })
    expect(res.token).toBe('')
    expect(res.source).toBe('none')
    expect(res.error).toMatch(/MIRA_SLACK_RELAY_TOKEN/i)
  })

  test('allows master MIRA_TOKEN only with explicit opt-in', () => {
    const res = resolveSlackRelayToken({
      MIRA_TOKEN: 'master-tok',
      MIRA_SLACK_ALLOW_MASTER_TOKEN: '1',
    })
    expect(res.source).toBe('master-opt-in')
    expect(res.token).toBe('master-tok')
  })

  test('enforces optional MIRA_SLACK_ALLOWED_CHANNELS allowlist', () => {
    expect(isSlackChannelAllowed('C123', parseAllowedChannels(''))).toBe(true)
    const allow = parseAllowedChannels('C111, C222 ')
    expect(isSlackChannelAllowed('C111', allow)).toBe(true)
    expect(isSlackChannelAllowed('C222', allow)).toBe(true)
    expect(isSlackChannelAllowed('C999', allow)).toBe(false)
    expect(isSlackChannelAllowed(undefined, allow)).toBe(false)
  })
})
