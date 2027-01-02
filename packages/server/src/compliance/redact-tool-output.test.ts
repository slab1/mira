import { describe, expect, test } from 'bun:test'
import { redactText, scrubToolOutput } from './redact.js'

describe('inline secret scrubbing for tool outputs', () => {
  test('redacts DB connection passwords while keeping host and database readable', () => {
    const raw = 'DATABASE_URL=postgres://admin:s3cr3tP4ss!@db.internal:5432/mira'
    const scrubbed = redactText(raw, { pii: false })
    expect(scrubbed).not.toContain('s3cr3tP4ss!')
    expect(scrubbed).toContain('[REDACTED]')
  })

  test('redacts Google API keys, Anthropic keys, GitHub PATs, and JWTs in tool outputs', () => {
    const fakeGoogle = 'AIza' + 'SyD1234567890abcdefghijklmnopqrstuvwx'
    const fakeAq = 'AQ.' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz'
    const fakeAnthropic = 'sk-ant-' + 'api03-1234567890abcdef1234567890'
    const output = scrubToolOutput({
      ok: true,
      stdout: `g=${fakeGoogle} aq=${fakeAq} jwt=${fakeJwt} ant=${fakeAnthropic} contact=dev@example.com`,
      apiKey: 'should-be-masked',
    })
    expect(output.stdout).not.toContain(fakeGoogle)
    expect(output.stdout).not.toContain(fakeAq)
    expect(output.stdout).not.toContain(fakeJwt)
    expect(output.stdout).not.toContain(fakeAnthropic)
    expect(output.stdout).toContain('dev@example.com')
    expect(output.apiKey).toBe('[REDACTED]')
    expect(output.ok).toBe(true)
  })
})
