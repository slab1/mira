import { afterEach, describe, expect, test } from 'bun:test'
import { ModelEngine } from './model.js'

const saved = { ...process.env }
afterEach(() => {
  process.env.MIRA_OFFLINE_FALLBACK = saved.MIRA_OFFLINE_FALLBACK
  if (saved.MIRA_OFFLINE_FALLBACK === undefined) delete process.env.MIRA_OFFLINE_FALLBACK
})

describe('ModelEngine reports serving tiers', () => {
  test('health and benchmark expose primary/fallback tier and offline fallback state', async () => {
    process.env.MIRA_OFFLINE_FALLBACK = '1'
    const e = new ModelEngine({ primary: 'openai', fallback: 'ollama', hasKey: () => true })
    const h = await e.health()
    const d = h.details as { tiers: Record<string, unknown> }
    expect(d.tiers.primary).toBe('cloud')
    expect(d.tiers.fallback).toBe('local')
    expect(d.tiers.offlineFallback).toBe(true)
    expect(h.message).toContain('offlineFallback:on')
    expect(h.message).not.toContain('no local hardware')
    const b = await e.benchmark()
    expect((b.details as { tiers: unknown }).tiers).toEqual(d.tiers)
  })
})
