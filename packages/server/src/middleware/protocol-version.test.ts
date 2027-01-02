import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import {
  adaptLegacyToolPayload,
  createProtocolVersionMiddleware,
  CURRENT_PROTOCOL_VERSION,
  evaluateProtocolCompatibility,
  MIN_PROTOCOL_VERSION_HEADER,
  PROTOCOL_VERSION_HEADER,
  SCHEMA_ADAPTER_HEADER,
  tagProtocolEvent,
} from './protocol-version.js'

describe('protocol-version (Gap 18)', () => {
  test('evaluates current, adaptable v1, missing header, and unsupported major versions', () => {
    expect(evaluateProtocolCompatibility('2.0.0').status).toBe('current')
    expect(evaluateProtocolCompatibility('1.4.2').status).toBe('adapted')
    expect(evaluateProtocolCompatibility(undefined).status).toBe('adapted')
    expect(evaluateProtocolCompatibility('0.9.0').status).toBe('unsupported')
    expect(evaluateProtocolCompatibility('99.0.0').status).toBe('unsupported')
    expect(evaluateProtocolCompatibility('invalid').status).toBe('unsupported')
  })

  test('adapts legacy renamed tool fields without clobbering canonical fields', () => {
    const editRes = adaptLegacyToolPayload('edit', {
      file_path: 'src/app.ts',
      old_string: 'foo',
      new_string: 'bar',
      replace_all: true,
    })
    expect(editRes.adapted).toBe(true)
    expect(editRes.args).toEqual({
      path: 'src/app.ts',
      oldString: 'foo',
      newString: 'bar',
      replaceAll: true,
    })

    const bashRes = adaptLegacyToolPayload('bash', { cmd: 'ls -la', command: 'echo canonical' })
    expect((bashRes.args as Record<string, unknown>).command).toBe('echo canonical')
    expect((bashRes.args as Record<string, unknown>).cmd).toBeUndefined()
  })

  test('tags event envelopes with canonical protocolVersion', () => {
    const evt = tagProtocolEvent('tool_result', { tool: 'read', ok: true })
    expect(evt.event).toBe('tool_result')
    expect(evt.protocolVersion).toBe(CURRENT_PROTOCOL_VERSION)
    expect(evt.ok).toBe(true)
  })

  test('middleware stamps headers for adapted v1 clients and returns 426 for unsupported majors', async () => {
    const app = new Hono()
    app.use('*', createProtocolVersionMiddleware())
    app.get('/ping', (c) => c.json({ ok: true }))

    const v1 = await app.request('/ping', {
      headers: { [PROTOCOL_VERSION_HEADER]: '1.2.0' },
    })
    expect(v1.status).toBe(200)
    expect(v1.headers.get(PROTOCOL_VERSION_HEADER)).toBe(CURRENT_PROTOCOL_VERSION)
    expect(v1.headers.get(MIN_PROTOCOL_VERSION_HEADER)).toBe('1.0.0')
    expect(v1.headers.get(SCHEMA_ADAPTER_HEADER)).toBe('v1_to_v2')

    const bad = await app.request('/ping', {
      headers: { [PROTOCOL_VERSION_HEADER]: '9.0.0' },
    })
    expect(bad.status).toBe(426)
    const body = (await bad.json()) as { code: string }
    expect(body.code).toBe('PROTOCOL_VERSION_UNSUPPORTED')
  })
})
