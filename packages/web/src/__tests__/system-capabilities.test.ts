import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('System page capability wiring', () => {
  test('surfaces /gateway/capabilities slots and distinguishes rule-based fallback from LLMs', () => {
    const src = readFileSync(join(import.meta.dir, '../pages/System.tsx'), 'utf8')
    expect(src).toContain('api.getGatewayCapabilities()')
    expect(src).toContain('api.getOfflineCatalog()')
    expect(src).toContain('api.startOfflineDownload(')
    expect(src).toContain('api.assignCapabilitySlot(')
    expect(src).toContain('api.deleteOfflineModel(')
    expect(src).toContain('Model Capabilities & Routing')
    expect(src).toContain('Offline Model Library')
    expect(src).toContain('Rule-based fallback')
    expect(src).toContain('Extractive fallback')
    expect(src).toContain('Keyword fallback')
    expect(src).toContain('isRuleBasedFallback')
  })
})
