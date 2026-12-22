import type {
  AutopilotWorkspaceSummary,
  CanaryMetricsSnapshot,
  CanarySummary,
} from '../api/client'

export function filterWritableAgentWorkspaces(
  list: AutopilotWorkspaceSummary[],
): AutopilotWorkspaceSummary[] {
  return list.filter(
    (w) =>
      w.rolePolicy !== 'readonly' &&
      w.rolePolicy !== 'review-snapshot' &&
      w.autonomyLevel !== 'L0' &&
      !(w.expiresAt && Date.now() > w.expiresAt) &&
      (w.status === 'allocated' || w.status === 'active' || w.status === 'paused'),
  )
}

export function formatLeaseCountdown(expiresAt?: number | null, now = Date.now()): string {
  if (!expiresAt || !Number.isFinite(expiresAt)) return '—'
  const diff = expiresAt - now
  if (diff <= 0) return 'Expired'
  const totalSec = Math.floor(diff / 1000)
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h left`
  if (hours > 0) return `${hours}h ${mins}m left`
  if (mins > 0) return `${mins}m left`
  return `${Math.max(1, totalSec)}s left`
}

export function formatCycleDuration(durationMs?: number | null): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  const sec = durationMs / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const mins = Math.floor(sec / 60)
  const remSec = Math.floor(sec % 60)
  return `${mins}m ${String(remSec).padStart(2, '0')}s`
}

export function formatCanaryDelta(
  baseline?: CanaryMetricsSnapshot | null,
  latest?: CanaryMetricsSnapshot | null,
): {
  successPp: string
  latencyPct: string
  regressionPp: string
  errorDelta: string
} {
  if (!baseline || !latest) {
    return {
      successPp: '—',
      latencyPct: '—',
      regressionPp: '—',
      errorDelta: '—',
    }
  }
  const baseSucc = baseline.success ?? baseline.successRate ?? 0
  const curSucc = latest.success ?? latest.successRate ?? 0
  const baseReg = baseline.regression ?? baseline.regressionRate ?? 0
  const curReg = latest.regression ?? latest.regressionRate ?? 0
  const baseLat = Math.max(1, baseline.latency ?? baseline.p95LatencyMs ?? baseline.avgLatencyMs ?? 1)
  const curLat = latest.latency ?? latest.p95LatencyMs ?? latest.avgLatencyMs ?? 0

  const dSuccess = (curSucc - baseSucc) * 100
  const dReg = (curReg - baseReg) * 100
  const dLatPct = ((curLat - baseLat) / baseLat) * 100
  const signed = (v: number, unit: string, digits = 1) =>
    `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${unit}`

  const errorDelta =
    latest.errors !== undefined || baseline.errors !== undefined
      ? `${(latest.errors ?? 0) - (baseline.errors ?? 0) >= 0 ? '+' : ''}${(latest.errors ?? 0) - (baseline.errors ?? 0)}`
      : signed(((latest.errorRate ?? 0) - (baseline.errorRate ?? 0)) * 100, 'pp')

  return {
    successPp: signed(dSuccess, 'pp'),
    latencyPct: signed(dLatPct, '%', 0),
    regressionPp: signed(dReg, 'pp'),
    errorDelta,
  }
}

export function formatCanaryAttribution(
  attr?: CanarySummary['attribution'] | null,
): string | null {
  if (!attr) return null
  const c = attr.recorded?.canary ?? attr.routed?.canary ?? attr.canarySamples ?? 0
  const d = attr.recorded?.default ?? attr.routed?.default ?? attr.defaultSamples ?? 0
  return `samples canary:${c}/default:${d}`
}

export function deriveCanaryGateState(canary: CanarySummary): {
  label: string
  tone: 'ok' | 'warn' | 'danger' | 'muted'
  autoRollbackTriggered: boolean
} {
  const verdict = canary.evaluation?.decision ?? canary.evaluation?.recommendation
  const autoRollbackTriggered =
    canary.status === 'rolledback' &&
    (canary.health === 'failed' ||
      String(canary.evaluation?.reason ?? '').toLowerCase().includes('rollback') ||
      verdict === 'rollback')

  if (canary.status === 'promoted') {
    return { label: 'PROMOTED', tone: 'ok', autoRollbackTriggered: false }
  }
  if (canary.status === 'rolledback') {
    return {
      label: autoRollbackTriggered ? 'AUTO-ROLLED BACK' : 'ROLLED BACK',
      tone: 'danger',
      autoRollbackTriggered,
    }
  }
  if (canary.status === 'expired') {
    return { label: 'EXPIRED', tone: 'muted', autoRollbackTriggered: false }
  }
  if (canary.health === 'failed' || verdict === 'rollback') {
    return { label: 'GATE BREACHED', tone: 'danger', autoRollbackTriggered: false }
  }
  if (canary.health === 'degraded' || verdict === 'hold') {
    return { label: 'HOLD / DEGRADED', tone: 'warn', autoRollbackTriggered: false }
  }
  return { label: 'HEALTHY', tone: 'ok', autoRollbackTriggered: false }
}

export function formatProposalFallbackMarkdown(p: {
  painPointId: string
  targetFile?: string | null
  expectedHash?: string | null
  reason: string
  change: string
}): string {
  const changeText = p.change ?? ''
  const runs = changeText.match(/`+/g) ?? []
  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)))
  return `# Proposal: ${p.painPointId}\nTarget: ${p.targetFile ?? 'none'}\nHash: ${p.expectedHash ?? 'n/a'}\n\n${p.reason}\n\n${fence}diff\n${changeText}\n${fence}`
}
