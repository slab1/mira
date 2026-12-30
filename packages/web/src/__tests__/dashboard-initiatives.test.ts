import { describe, it, expect } from 'bun:test'

describe('Dashboard Flagship Initiatives & Engine Registry Health', () => {
  const flagshipInitiatives = [
    { id: 'evolution', name: 'Evolution Engine' },
    { id: 'shadow', name: 'Shadow Mira' },
    { id: 'registry', name: 'Engine Registry' },
    { id: 'ledger', name: 'Improvement Ledger' },
    { id: 'research', name: 'Research Lab' },
    { id: 'patch', name: 'Autonomous Patch Engine' },
    { id: 'self-healing', name: 'Self-Healing Engine' },
  ]

  it('defines all 7 flagship initiatives with exact pillar identifiers', () => {
    expect(flagshipInitiatives.length).toBe(7)
    const ids = flagshipInitiatives.map((i) => i.id)
    expect(ids).toEqual([
      'evolution',
      'shadow',
      'registry',
      'ledger',
      'research',
      'patch',
      'self-healing',
    ])
  })

  it('evaluates Engine Registry as healthy when governed engines are operational', () => {
    const engines = Array.from({ length: 15 }, (_, i) => ({ id: `engine-${i}` }))
    const engineHealth: Record<
      string,
      { id: string; status: string; latencyMs?: number; message?: string }
    > = {}
    for (const e of engines) {
      engineHealth[e.id] = { id: e.id, status: 'healthy' }
    }

    const resolveHealth = (id: string) => {
      const direct = engineHealth[id]
      if (direct) return direct
      if (id === 'registry') {
        const total = engines.length || Object.keys(engineHealth).filter((k) => k !== 'registry').length
        if (total > 0) {
          const healthVals = Object.values(engineHealth).filter((h) => h.id !== 'registry')
          const hasUnhealthy = healthVals.some((h) => h.status === 'unhealthy')
          return {
            id: 'registry',
            status: hasUnhealthy ? 'degraded' : 'healthy',
            latencyMs: 0,
            message: `${total} engines governed`,
          }
        }
      }
      return undefined
    }

    const registryHealth = resolveHealth('registry')
    expect(registryHealth).toBeDefined()
    expect(registryHealth!.status).toBe('healthy')
    expect(registryHealth!.message).toBe('15 engines governed')
  })

  it('evaluates Engine Registry as degraded if any governed engine reports unhealthy', () => {
    const engines = Array.from({ length: 15 }, (_, i) => ({ id: `engine-${i}` }))
    const engineHealth: Record<string, { id: string; status: string }> = {}
    for (const e of engines) {
      engineHealth[e.id] = { id: e.id, status: 'healthy' }
    }
    engineHealth['engine-2'] = { id: 'engine-2', status: 'unhealthy' }

    const resolveHealth = (id: string) => {
      const direct = engineHealth[id]
      if (direct) return direct
      if (id === 'registry') {
        const total = engines.length || Object.keys(engineHealth).filter((k) => k !== 'registry').length
        if (total > 0) {
          const healthVals = Object.values(engineHealth).filter((h) => h.id !== 'registry')
          const hasUnhealthy = healthVals.some((h) => h.status === 'unhealthy')
          return {
            id: 'registry',
            status: hasUnhealthy ? 'degraded' : 'healthy',
            latencyMs: 0,
            message: `${total} engines governed`,
          }
        }
      }
      return undefined
    }

    const registryHealth = resolveHealth('registry')
    expect(registryHealth).toBeDefined()
    expect(registryHealth!.status).toBe('degraded')
  })

  it('calculates active engine metrics without duplicating registry key in denominator', () => {
    const engines = Array.from({ length: 15 }, (_, i) => ({ id: `engine-${i}` }))
    const engineHealth: Record<string, { id: string; status: string }> = {}
    for (const e of engines) {
      engineHealth[e.id] = { id: e.id, status: 'healthy' }
    }
    // Registry meta-entry present
    engineHealth['registry'] = { id: 'registry', status: 'healthy' }

    const healthEntries = Object.values(engineHealth).filter((h) => h.id !== 'registry')
    const engTotal = engines.length || healthEntries.length
    const healthyEngs = healthEntries.filter((h) => h.status === 'healthy').length

    expect(engTotal).toBe(15)
    expect(healthyEngs).toBe(15)
    expect(`${healthyEngs}/${engTotal}`).toBe('15/15')
  })
})
