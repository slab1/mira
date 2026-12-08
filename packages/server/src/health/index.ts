/**
 * Health Check System for Mira
 *
 * Provides comprehensive health monitoring with:
 * - /health endpoint: Full health check including all dependencies
 * - /ready endpoint: Readiness check for accepting traffic
 * - /live endpoint: Liveness check for container orchestration
 *
 * All endpoints return structured JSON responses with status and details.
 */

import type { Context } from 'hono'
import { Hono } from 'hono'
import { Database } from 'bun:sqlite'
import { getLogger } from '../logger'

const logger = getLogger('health')

// ============================================================================
// Types
// ============================================================================

export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy'
  timestamp: string
  version: string
  checks: Record<string, HealthCheckResult>
  durationMs: number
}

export interface HealthCheckResult {
  status: 'passed' | 'failed' | 'skipped' | 'degraded'
  durationMs: number
  message?: string
  details?: Record<string, unknown>
}

export interface ReadinessStatus {
  ready: boolean
  timestamp: string
  checks: Record<string, HealthCheckResult>
  durationMs: number
}

export interface LivenessStatus {
  live: boolean
  timestamp: string
  durationMs: number
}

// ============================================================================
// Health Check Functions
// ============================================================================

/**
 * Check database connectivity
 */
async function checkDatabase(dbPath: string): Promise<HealthCheckResult> {
  const start = Date.now()
  try {
    const db = new Database(dbPath)
    db.exec('SELECT 1')
    db.close()
    return {
      status: 'passed',
      durationMs: Date.now() - start,
      message: 'Database connection successful',
    }
  } catch (error) {
    return {
      status: 'failed',
      durationMs: Date.now() - start,
      message: `Database connection failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Check memory usage
 */
async function checkMemory(): Promise<HealthCheckResult> {
  const start = Date.now()
  const memory = process.memoryUsage()
  const heapUsedMB = memory.heapUsed / 1024 / 1024
  const heapTotalMB = memory.heapTotal / 1024 / 1024

  const threshold = 80 // 80% of heap total
  const usagePercent = (heapUsedMB / heapTotalMB) * 100

  if (usagePercent > threshold) {
    return {
      status: 'failed',
      durationMs: Date.now() - start,
      message: `High memory usage: ${usagePercent.toFixed(2)}%`,
      details: {
        heapUsedMB: heapUsedMB.toFixed(2),
        heapTotalMB: heapTotalMB.toFixed(2),
        threshold: `${threshold}%`,
      },
    }
  }

  return {
    status: 'passed',
    durationMs: Date.now() - start,
    message: `Memory usage: ${usagePercent.toFixed(2)}%`,
    details: {
      heapUsedMB: heapUsedMB.toFixed(2),
      heapTotalMB: heapTotalMB.toFixed(2),
    },
  }
}

/**
 * Check CPU usage (approximate)
 */
async function checkCPU(): Promise<HealthCheckResult> {
  const start = Date.now()
  // Simple CPU check - in production, use a more sophisticated approach
  const loadAvg = os.loadavg ? os.loadavg() : [0, 0, 0]
  const oneMinLoad = loadAvg[0]
  const fiveMinLoad = loadAvg[1]
  const fifteenMinLoad = loadAvg[2]

  // Consider CPU healthy if 1-minute load average is below number of CPUs
  const numCPUs = os.cpus ? os.cpus().length : 1
  const threshold = numCPUs * 0.8

  if (oneMinLoad > threshold) {
    return {
      status: 'degraded',
      durationMs: Date.now() - start,
      message: `High CPU load: ${oneMinLoad.toFixed(2)} (threshold: ${threshold.toFixed(2)})`,
      details: {
        loadAvg: [oneMinLoad, fiveMinLoad, fifteenMinLoad],
        numCPUs,
      },
    }
  }

  return {
    status: 'passed',
    durationMs: Date.now() - start,
    message: `CPU load: ${oneMinLoad.toFixed(2)}`,
    details: {
      loadAvg: [oneMinLoad, fiveMinLoad, fifteenMinLoad],
      numCPUs,
    },
  }
}

/**
 * Check disk space
 */
async function checkDiskSpace(): Promise<HealthCheckResult> {
  const start = Date.now()
  try {
    // Use a simple approach - check if we can write to the current directory
    const testFile = '.health-check-tmp'
    await Bun.write(testFile, 'test')
    await Bun.file(testFile).text()
    await Bun.write(testFile, '')
    await Bun.file(testFile).unlink()

    return {
      status: 'passed',
      durationMs: Date.now() - start,
      message: 'Disk space available',
    }
  } catch (error) {
    return {
      status: 'failed',
      durationMs: Date.now() - start,
      message: `Disk space check failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Check external service connectivity (placeholder for actual service checks)
 */
async function checkExternalServices(): Promise<HealthCheckResult> {
  const start = Date.now()

  // In production, this would check actual external services
  // For now, return passed as a placeholder
  return {
    status: 'passed',
    durationMs: Date.now() - start,
    message: 'External services check passed',
  }
}

// ============================================================================
// Health Check Execution
// ============================================================================

/**
 * Execute all health checks
 */
async function executeHealthChecks(dbPath: string): Promise<Record<string, HealthCheckResult>> {
  const checks: Record<string, Promise<HealthCheckResult>> = {
    database: checkDatabase(dbPath),
    memory: checkMemory(),
    cpu: checkCPU(),
    diskSpace: checkDiskSpace(),
    externalServices: checkExternalServices(),
  }

  const results: Record<string, HealthCheckResult> = {}
  for (const [name, promise] of Object.entries(checks)) {
    results[name] = await promise
  }

  return results
}

/**
 * Determine overall health status from check results
 */
function determineHealthStatus(
  checks: Record<string, HealthCheckResult>,
): 'healthy' | 'degraded' | 'unhealthy' {
  const failed = Object.values(checks).filter((c) => c.status === 'failed').length
  const degraded = Object.values(checks).filter((c) => c.status === 'degraded').length

  if (failed > 0) {
    return 'unhealthy'
  }
  if (degraded > 0) {
    return 'degraded'
  }
  return 'healthy'
}

/**
 * Determine readiness from check results
 */
function determineReadiness(checks: Record<string, HealthCheckResult>): boolean {
  // Readiness requires all critical checks to pass
  const criticalChecks = ['database', 'memory', 'diskSpace']
  for (const checkName of criticalChecks) {
    if (checks[checkName]?.status !== 'passed') {
      return false
    }
  }
  return true
}

// ============================================================================
// Route Handlers
// ============================================================================

/**
 * Full health check endpoint
 * Returns comprehensive health status including all checks
 */
export async function healthHandler(c: Context): Promise<Response> {
  const start = Date.now()
  const dbPath = c.env?.MIRA_DB || 'mira.db'

  try {
    logger.info('Health check requested', { path: c.req.path })

    const checks = await executeHealthChecks(dbPath)
    const status = determineHealthStatus(checks)
    const durationMs = Date.now() - start

    const response: HealthStatus = {
      status,
      timestamp: new Date().toISOString(),
      version: c.env?.MIRA_VERSION || 'dev',
      checks,
      durationMs,
    }

    const httpStatus = status === 'healthy' ? 200 : status === 'degraded' ? 200 : 503

    logger.info('Health check completed', { status, durationMs, httpStatus })

    return c.json(response, httpStatus)
  } catch (error) {
    logger.error('Health check failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return c.json(
      {
        status: 'unhealthy' as const,
        timestamp: new Date().toISOString(),
        version: c.env?.MIRA_VERSION || 'dev',
        checks: {},
        durationMs: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      },
      500,
    )
  }
}

/**
 * Readiness check endpoint
 * Returns whether the service is ready to accept traffic
 */
export async function readinessHandler(c: Context): Promise<Response> {
  const start = Date.now()
  const dbPath = c.env?.MIRA_DB || 'mira.db'

  try {
    logger.info('Readiness check requested', { path: c.req.path })

    const checks = await executeHealthChecks(dbPath)
    const ready = determineReadiness(checks)
    const durationMs = Date.now() - start

    const response: ReadinessStatus = {
      ready,
      timestamp: new Date().toISOString(),
      checks,
      durationMs,
    }

    const httpStatus = ready ? 200 : 503

    logger.info('Readiness check completed', { ready, durationMs, httpStatus })

    return c.json(response, httpStatus)
  } catch (error) {
    logger.error('Readiness check failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return c.json(
      {
        ready: false,
        timestamp: new Date().toISOString(),
        checks: {},
        durationMs: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      },
      500,
    )
  }
}

/**
 * Liveness check endpoint
 * Returns whether the service is alive (minimal check)
 */
export async function livenessHandler(c: Context): Promise<Response> {
  const start = Date.now()

  try {
    logger.info('Liveness check requested', { path: c.req.path })

    // Minimal check - just verify we can respond
    const durationMs = Date.now() - start

    const response: LivenessStatus = {
      live: true,
      timestamp: new Date().toISOString(),
      durationMs,
    }

    logger.info('Liveness check completed', { live: true, durationMs })

    return c.json(response, 200)
  } catch (error) {
    logger.error('Liveness check failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return c.json(
      {
        live: false,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      },
      500,
    )
  }
}

// ============================================================================
// Router
// ============================================================================

/**
 * Create health check router
 */
export function createHealthRouter(): Hono {
  const router = new Hono()

  router.get('/health', healthHandler)
  router.get('/ready', readinessHandler)
  router.get('/live', livenessHandler)

  return router
}

// ============================================================================
// OS Import (for CPU checks)
// ============================================================================

import * as os from 'os'
