import { describe, expect, test } from 'bun:test'
import { normalizeToolOutput } from './output-normalizer.js'

describe('Output Normalization & Ephemeral Variable Masking (Gap 37)', () => {
  test('strips timestamps, PIDs, durations, local ports, and absolute workspace paths', () => {
    const raw = [
      'Started at 2027-01-02T04:12:34.567Z with pid 48192',
      'Running tests at http://localhost:3000/api in 142ms',
      'Error in /app/applet/packages/server/src/index.ts:12',
    ].join('\n')

    const normalized = normalizeToolOutput(raw, { workspaceRoot: '/app/applet' })

    expect(normalized).not.toContain('2027-01-02T04:12:34.567Z')
    expect(normalized).not.toContain('48192')
    expect(normalized).not.toContain('142ms')
    expect(normalized).not.toContain('/app/applet')
    expect(normalized).toContain('[TIMESTAMP]')
    expect(normalized).toContain('pid [PID]')
    expect(normalized).toContain('[DURATION]')
    expect(normalized).toContain('http://localhost:[PORT]/api')
    expect(normalized).toContain('[WORKSPACE_ROOT]/packages/server/src/index.ts:12')
  })
})
