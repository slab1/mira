import type { EngineHealthReport, EngineInfo } from '../api/client'

const STATUS_PRIORITY: Record<string, number> = {
  unhealthy: 0,
  degraded: 1,
  unknown: 2,
  healthy: 3,
}

export function normalizeEngineHealthReports(
  healthMap: Record<string, EngineHealthReport | undefined> | null | undefined,
  engines?: EngineInfo[],
): {
  reports: EngineHealthReport[]
  registry: EngineHealthReport | null
} {
  const raw = healthMap && typeof healthMap === 'object' ? healthMap : {}
  const registry = raw.registry ?? null
  const seen = new Set<string>()
  const reports: EngineHealthReport[] = []

  const pushReport = (id: string, rep?: EngineHealthReport) => {
    if (!id || id === 'registry' || seen.has(id)) return
    seen.add(id)
    if (rep) {
      reports.push({
        ...rep,
        id: rep.id || id,
        checks: Array.isArray(rep.checks) ? rep.checks : [],
        failingChecks: Array.isArray(rep.failingChecks) ? rep.failingChecks : [],
        remediation: Array.isArray(rep.remediation) ? rep.remediation : [],
      })
    } else {
      reports.push({
        id,
        version: '0.0.0',
        status: 'degraded',
        latencyMs: 0,
        message: 'Health report unavailable',
        timestamp: Date.now(),
        checks: [],
        failingChecks: [
          {
            name: 'health_probe',
            detail: 'No health response reported for engine',
            remediation: `Inspect engine ${id} initialization and run GET /engines/${id}/health.`,
          },
        ],
        remediation: [`Inspect engine ${id} initialization and run GET /engines/${id}/health.`],
      })
    }
  }

  for (const eng of engines ?? []) {
    pushReport(eng.id, raw[eng.id])
  }
  for (const [id, rep] of Object.entries(raw)) {
    pushReport(id, rep)
  }

  reports.sort((a, b) => {
    const pa = STATUS_PRIORITY[a.status] ?? 2
    const pb = STATUS_PRIORITY[b.status] ?? 2
    if (pa !== pb) return pa - pb
    return a.id.localeCompare(b.id)
  })

  return { reports, registry }
}

export function summarizeEngineHealth(reports: EngineHealthReport[]): {
  total: number
  healthy: number
  degraded: number
  unhealthy: number
  failingChecksCount: number
} {
  let healthy = 0
  let degraded = 0
  let unhealthy = 0
  let failingChecksCount = 0

  for (const r of reports) {
    if (r.status === 'healthy') healthy++
    else if (r.status === 'unhealthy') unhealthy++
    else degraded++
    failingChecksCount += Array.isArray(r.failingChecks) ? r.failingChecks.length : 0
  }

  return {
    total: reports.length,
    healthy,
    degraded,
    unhealthy,
    failingChecksCount,
  }
}

export function engineAvailability(info: EngineInfo | undefined): {
  version: string | null
  priorVersion: string | null
  canRollback: boolean
} {
  const priorVersion = info?.priorVersion ?? null
  return {
    version: info?.version ?? null,
    priorVersion,
    canRollback: typeof info?.canRollback === 'boolean' ? info.canRollback : priorVersion !== null,
  }
}

export function mergeSingleEngineReport(
  current: Record<string, EngineHealthReport>,
  report: EngineHealthReport,
): Record<string, EngineHealthReport> {
  if (!report?.id) return current
  return {
    ...current,
    [report.id]: {
      ...report,
      checks: Array.isArray(report.checks) ? report.checks : [],
      failingChecks: Array.isArray(report.failingChecks) ? report.failingChecks : [],
      remediation: Array.isArray(report.remediation) ? report.remediation : [],
    },
  }
}
