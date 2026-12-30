import { describe, expect, test } from 'bun:test'
import {
  engineAvailability,
  mergeSingleEngineReport,
  normalizeEngineHealthReports,
  summarizeEngineHealth,
} from './engineHealthHelpers'

describe('Web engineHealthHelpers', () => {
  test('normalizeEngineHealthReports sorts unhealthy and degraded before healthy and extracts registry', () => {
    const { reports, registry } = normalizeEngineHealthReports(
      {
        registry: {
          id: 'registry',
          version: '1.0.0',
          status: 'degraded',
          latencyMs: 0,
          message: '3 engines governed',
          timestamp: 100,
        },
        tool: {
          id: 'tool',
          version: '0.1.0',
          status: 'healthy',
          latencyMs: 2,
          message: 'tools=22',
          timestamp: 100,
        },
        agent: {
          id: 'agent',
          version: '0.1.0',
          status: 'degraded',
          latencyMs: 4,
          message: 'readonly check failed',
          timestamp: 100,
          failingChecks: [
            { name: 'readonly_safety', detail: 'bad bash', remediation: 'Fix allowlist' },
          ],
          remediation: ['Fix allowlist'],
        },
        model: {
          id: 'model',
          version: '0.1.0',
          status: 'unhealthy',
          latencyMs: 5,
          message: 'missing primary key',
          timestamp: 100,
          failingChecks: [
            {
              name: 'primary_credential',
              detail: 'none',
              remediation: 'Configure a provider API key',
            },
          ],
        },
      },
      [
        { id: 'tool', version: '0.1.0', capabilities: [] },
        { id: 'agent', version: '0.1.0', capabilities: [] },
        { id: 'model', version: '0.1.0', capabilities: [] },
        { id: 'shadow', version: '0.1.0', capabilities: [] },
      ],
    )

    expect(registry?.id).toBe('registry')
    // model (unhealthy) -> agent (degraded) -> shadow (synthesized degraded) -> tool (healthy)
    expect(reports.map((r) => r.id)).toEqual(['model', 'agent', 'shadow', 'tool'])
    expect(reports.find((r) => r.id === 'shadow')?.failingChecks?.[0]?.name).toBe('health_probe')

    const summary = summarizeEngineHealth(reports)
    expect(summary).toEqual({
      total: 4,
      healthy: 1,
      degraded: 2,
      unhealthy: 1,
      failingChecksCount: 3,
    })
  })

  test('mergeSingleEngineReport updates target engine report without dropping siblings', () => {
    const updated = mergeSingleEngineReport(
      {
        tool: {
          id: 'tool',
          version: '0.1.0',
          status: 'healthy',
          latencyMs: 1,
          message: 'ok',
          timestamp: 10,
        },
      },
      {
        id: 'agent',
        version: '0.1.0',
        status: 'healthy',
        latencyMs: 3,
        message: 'recovered',
        timestamp: 20,
      },
    )
    expect(Object.keys(updated).sort()).toEqual(['agent', 'tool'])
    expect(updated.agent?.checks).toEqual([])
    expect(updated.agent?.failingChecks).toEqual([])
  })
})

describe('engineAvailability', () => {
  test('derives rollback availability from priorVersion even when canRollback is omitted', () => {
    expect(engineAvailability(undefined)).toEqual({
      version: null,
      priorVersion: null,
      canRollback: false,
    })
    expect(
      engineAvailability({
        id: 'agent',
        version: '0.1.1',
        capabilities: [],
        priorVersion: '0.1.0',
        canRollback: true,
      }),
    ).toEqual({ version: '0.1.1', priorVersion: '0.1.0', canRollback: true })
    expect(
      engineAvailability({ id: 'agent', version: '0.1.1', capabilities: [], priorVersion: '0.1.0' })
        .canRollback,
    ).toBe(true)
    expect(
      engineAvailability({
        id: 'agent',
        version: '0.1.0',
        capabilities: [],
        priorVersion: null,
        canRollback: false,
      }).canRollback,
    ).toBe(false)
  })
})
