import type { PlaybookDef, GateLevel, MissionPreflightRecord } from './types.js'
import type { MiraDB } from '../storage/db.js'
import { saveMissionPreflight } from './store.js'
import { randomUUID } from 'node:crypto'

export interface PreflightFactorStatus {
  dimension: string
  satisfied: boolean
  summary: string
}

export interface PreflightAssessmentResult {
  gateLevel: GateLevel
  factors: PreflightFactorStatus[]
  missingFields: Array<{ key: string; prompt: string; options?: string[]; levelIfMissing: 1 | 2 }>
  stopReason?: string
  stopExplanation?: string
  requiresHitlConfirmation: boolean
  hitlConfirmed: boolean
  approvedPlan: {
    playbookId: string
    playbookVersion: string
    scope: string
    procedure: string[]
    permissions: string
    verificationCriteria: string[]
    budgetCaps?: PlaybookDef['toolbox']['budgetCaps']
  }
}

function promptSignalsField(key: string, userPrompt: string): string | undefined {
  const text = userPrompt.trim()
  if (!text) return undefined
  switch (key) {
    case 'targetScope': {
      const pathMatch = text.match(/(?:packages\/[\w./-]+|src\/[\w./-]+|[\w./-]+\.[a-z]{1,5}\b)/i)
      if (pathMatch) return pathMatch[0]
      if (/\b(entire repo|whole repo|all packages|full codebase|backend|frontend|server|web)\b/i.test(text)) {
        return text
      }
      return undefined
    }
    case 'testSuite': {
      const cmdMatch = text.match(/\b(bun test[^\n;]*|npm test[^\n;]*|pytest[^\n;]*|vitest[^\n;]*|[\w./-]+\.test\.[jt]sx?)\b/i)
      if (cmdMatch) return cmdMatch[0]
      if (/\b(all tests|full suite|unit tests|integration tests)\b/i.test(text)) return text
      return undefined
    }
    case 'symptoms': {
      if (/\b(error|exception|fail(?:ed|ing)?|crash|timeout|500|undefined|cannot read|stack|broken|bug)\b/i.test(text)) {
        return text.slice(0, 200)
      }
      return undefined
    }
    case 'reproSteps': {
      if (/\b(when |after |step |steps:|repro|reproduce|calling |requesting |running )\b/i.test(text)) {
        return text.slice(0, 200)
      }
      return undefined
    }
    case 'securityScope': {
      if (/\b(auth|rbac|permission|token|session|sandbox|isolation|boundary|route|security|secret)\b/i.test(text)) {
        return text.slice(0, 200)
      }
      return undefined
    }
    default:
      return undefined
  }
}

function hasWriteOrDestructiveIntent(userPrompt: string): boolean {
  return /\b(delete|drop table|rm -rf|destroy|overwrite|force push|truncate|wipe|modify production|disable auth)\b/i.test(
    userPrompt,
  )
}

function conflictsWithReadonlyPlaybook(playbook: PlaybookDef, userPrompt: string): boolean {
  if (playbook.toolbox.permissionsCap !== 'readonly') return false
  return /\b(edit file|write file|patch code|refactor and save|fix the code directly|modify files|apply changes to disk)\b/i.test(
    userPrompt,
  )
}

export function assessPreflight(
  playbook: PlaybookDef,
  userPrompt: string,
  providedAnswers: Record<string, string> = {},
  opts?: { hitlConfirmed?: boolean },
): PreflightAssessmentResult {
  const missing: Array<{ key: string; prompt: string; options?: string[]; levelIfMissing: 1 | 2 }> = []
  const resolvedValues: Record<string, string> = { ...providedAnswers }
  let maxLevel: GateLevel = 0
  const stopReasons: string[] = []

  for (const rf of playbook.preflight.requiredFields) {
    const explicit = resolvedValues[rf.key]?.trim()
    const inferred = !explicit ? promptSignalsField(rf.key, userPrompt) : undefined
    if (inferred) {
      resolvedValues[rf.key] = inferred
    }
    const finalVal = resolvedValues[rf.key]?.trim()
    if (!finalVal) {
      missing.push(rf)
      if (rf.levelIfMissing > maxLevel) {
        maxLevel = rf.levelIfMissing
      }
    }
  }

  if (missing.length >= 2 && maxLevel < 2) {
    maxLevel = 2
  }
  if (missing.length > 0) {
    stopReasons.push(`missing required pre-flight clarification for "${playbook.title}"`)
  }

  const destructiveIntent = hasWriteOrDestructiveIntent(userPrompt)
  const readonlyConflict = conflictsWithReadonlyPlaybook(playbook, userPrompt)
  if (destructiveIntent) {
    maxLevel = 2
    stopReasons.push('request includes write or destructive operation keywords')
  }
  if (readonlyConflict) {
    maxLevel = 2
    stopReasons.push(`request asks to mutate files while bound to readonly playbook "${playbook.id}"`)
  }

  const requiresHighRiskConfirm =
    playbook.preflight.riskTier === 'high' || playbook.preflight.riskTier === 'security-sensitive'
  if (requiresHighRiskConfirm) {
    if (maxLevel < 2) maxLevel = 2
    stopReasons.push(`playbook risk tier is "${playbook.preflight.riskTier}" and requires explicit authorization`)
  }

  const hitlConfirmed = Boolean(opts?.hitlConfirmed)
  if (hitlConfirmed && missing.length === 0 && !destructiveIntent && !readonlyConflict) {
    maxLevel = 0
  }

  const stopReason = stopReasons.length > 0 ? stopReasons.join('; ') : undefined
  let stopExplanation: string | undefined
  if (maxLevel > 0) {
    const missingKeys =
      missing.length > 0
        ? missing.map((m) => m.key).join(', ')
        : destructiveIntent || readonlyConflict
          ? 'scope & write authorization'
          : 'security/high-risk HITL confirmation'
    const requiredNeeded =
      missing.length > 0
        ? missing.map((m) => m.prompt).join('; ')
        : destructiveIntent || readonlyConflict
          ? 'Confirm read-only scope or switch away from a non-mutating playbook.'
          : 'Confirm scope, permissionsCap, and proof criteria to authorize execution.'
    stopExplanation = playbook.preflight.explainStopTemplate
      .replace('{reason}', stopReason ?? `pre-flight gate level ${maxLevel}`)
      .replace('{missing}', missingKeys)
      .replace('{needed}', requiredNeeded)
  }

  const dimensions = playbook.preflight.dimensions.length
    ? playbook.preflight.dimensions
    : ['intent', 'scope', 'constraints', 'permissions', 'risk', 'proof']

  const scopeValue =
    resolvedValues.targetScope ??
    resolvedValues.securityScope ??
    resolvedValues.testSuite ??
    resolvedValues.symptoms ??
    (userPrompt.trim().slice(0, 120) || playbook.title)

  const factors: PreflightFactorStatus[] = dimensions.map((dim) => {
    switch (dim) {
      case 'intent':
        return {
          dimension: 'intent',
          satisfied: userPrompt.trim().length > 0 && !readonlyConflict,
          summary: readonlyConflict
            ? 'Intent requests mutations under a readonly playbook'
            : `Intent aligned with ${playbook.title}`,
        }
      case 'scope':
        return {
          dimension: 'scope',
          satisfied: !missing.some((m) => m.key === 'targetScope' || m.key === 'securityScope' || m.key === 'testSuite'),
          summary: scopeValue,
        }
      case 'constraints':
        return {
          dimension: 'constraints',
          satisfied: !destructiveIntent && !readonlyConflict,
          summary: `permissionsCap=${playbook.toolbox.permissionsCap}${playbook.toolbox.pathAllowlist.length ? ` paths=${playbook.toolbox.pathAllowlist.join(',')}` : ''}`,
        }
      case 'permissions':
        return {
          dimension: 'permissions',
          satisfied: !readonlyConflict && (!requiresHighRiskConfirm || hitlConfirmed || missing.length === 0),
          summary: `Allowed: ${playbook.toolbox.allowedTools.join(', ') || 'all'}; Denied: ${playbook.toolbox.deniedTools.join(', ') || 'none'}`,
        }
      case 'risk':
        return {
          dimension: 'risk',
          satisfied: !destructiveIntent && (!requiresHighRiskConfirm || hitlConfirmed),
          summary: `tier=${playbook.preflight.riskTier}, gate=L${maxLevel}`,
        }
      case 'proof':
        return {
          dimension: 'proof',
          satisfied: playbook.proof.requiredChecks.length > 0,
          summary: playbook.proof.requiredChecks.join(', '),
        }
      default:
        return { dimension: dim, satisfied: true, summary: 'Evaluated' }
    }
  })

  const approvedPlan = {
    playbookId: playbook.id,
    playbookVersion: playbook.version,
    scope: scopeValue,
    procedure: playbook.steps.map((s) => s.title),
    permissions: playbook.toolbox.permissionsCap,
    verificationCriteria: playbook.proof.requiredChecks,
    budgetCaps: playbook.toolbox.budgetCaps,
  }

  return {
    gateLevel: maxLevel,
    factors,
    missingFields: missing,
    stopReason,
    stopExplanation,
    requiresHitlConfirmation: maxLevel === 2,
    hitlConfirmed,
    approvedPlan,
  }
}

export function recordAndPersistPreflight(
  db: MiraDB,
  sessionID: string,
  playbook: PlaybookDef,
  playbookHash: string,
  assessment: PreflightAssessmentResult,
  authDecisions: Record<string, unknown> = {},
): MissionPreflightRecord {
  const record: MissionPreflightRecord = {
    id: `pref-${randomUUID()}`,
    sessionID,
    playbookId: playbook.id,
    playbookVersion: playbook.version,
    playbookHash,
    gateLevel: assessment.gateLevel,
    assessmentJson: JSON.stringify(assessment),
    missingFieldsJson: JSON.stringify(assessment.missingFields),
    stopExplanation: assessment.stopExplanation,
    approvedPlanJson: JSON.stringify(assessment.approvedPlan),
    authDecisionsJson: JSON.stringify(authDecisions),
    createdAt: Date.now(),
  }
  saveMissionPreflight(db, record)
  return record
}
