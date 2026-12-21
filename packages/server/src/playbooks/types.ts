import { z } from 'zod'

export type PlaybookLifecycleState =
  'draft' | 'under_review' | 'approved' | 'deprecated' | 'suspended' | 'rejected'

export type PlaybookPermissionCap = 'readonly' | 'restricted' | 'standard'

export type GateLevel = 0 | 1 | 2

export const PlaybookPreflightRuleSchema = z.object({
  dimensions: z
    .array(z.string())
    .default(['intent', 'scope', 'constraints', 'permissions', 'risk', 'proof']),
  requiredFields: z
    .array(
      z.object({
        key: z.string(),
        prompt: z.string(),
        options: z.array(z.string()).optional(),
        levelIfMissing: z.union([z.literal(1), z.literal(2)]).default(1),
      }),
    )
    .default([]),
  riskTier: z.enum(['low', 'medium', 'high', 'security-sensitive']).default('low'),
  explainStopTemplate: z
    .string()
    .default(
      'Mira paused execution because {reason}. Missing information: {missing}. Required to proceed: {needed}.',
    ),
})

export const PlaybookToolboxSchema = z.object({
  permissionsCap: z.enum(['readonly', 'restricted', 'standard']).default('readonly'),
  leanProfile: z.boolean().default(true),
  allowedTools: z.array(z.string()).default([]),
  deniedTools: z.array(z.string()).default([]),
  bashAllowlist: z.array(z.string()).default([]),
  pathAllowlist: z.array(z.string()).default([]),
  budgetCaps: z
    .object({
      maxToolCalls: z.number().optional(),
      maxWallClockMs: z.number().optional(),
      maxCostUSD: z.number().optional(),
      maxAgents: z.number().optional(),
      maxRetries: z.number().optional(),
    })
    .optional(),
})

export const PlaybookStepSchema = z.object({
  id: z.string(),
  title: z.string(),
  instructions: z.string(),
  requiredTools: z.array(z.string()).optional(),
  expectedOutputSchema: z.record(z.string(), z.any()).optional(),
  requireCitations: z.boolean().optional(),
  stopOnFailure: z.boolean().default(true),
})

export const PlaybookProofCriteriaSchema = z.object({
  requiredChecks: z
    .array(
      z.enum([
        'zero_mutations',
        'citations_verified',
        'confirmed_vs_hypothesis',
        'security_boundaries_checked',
        'review_coverage_complete',
        'approved_commands_only',
        'test_exit_codes',
        'scoped_diff_verified',
        'build_and_test_verified',
        'steps_completed',
      ]),
    )
    .default(['zero_mutations']),
  minVerifiedCitations: z.number().optional(),
  /** Boundary paths (dir or file) that security_boundaries_checked requires evidence of reading. */
  securityTargets: z.array(z.string()).optional(),
  failMissionOnUnverified: z.boolean().default(true),
})

export const PlaybookDefSchema = z.object({
  id: z.string(),
  version: z.string(),
  title: z.string(),
  category: z
    .enum(['audit', 'debug', 'security', 'verification', 'development', 'operations'])
    .default('audit'),
  state: z
    .enum(['draft', 'under_review', 'approved', 'deprecated', 'suspended', 'rejected'])
    .default('approved'),
  preflight: PlaybookPreflightRuleSchema,
  toolbox: PlaybookToolboxSchema,
  steps: z.array(PlaybookStepSchema).default([]),
  proof: PlaybookProofCriteriaSchema,
  metadata: z
    .object({
      owner: z.string().optional(),
      tags: z.array(z.string()).optional(),
      triggers: z.array(z.string()).default([]),
      negativeTriggers: z.array(z.string()).default([]),
      supersedesVersion: z.string().optional(),
    })
    .default({ triggers: [], negativeTriggers: [] }),
  instructions: z.string().default(''),
})

export type PlaybookDef = z.infer<typeof PlaybookDefSchema>

export interface PlaybookRevision {
  id: string
  playbookId: string
  version: string
  state: PlaybookLifecycleState
  yamlContent: string
  artifactHash: string
  parentVersion?: string
  createdBy: string
  evidenceJson?: string
  createdAt: number
  updatedAt: number
}

export interface MissionPreflightRecord {
  id: string
  sessionID: string
  playbookId: string
  playbookVersion: string
  playbookHash: string
  gateLevel: GateLevel
  assessmentJson: string
  missingFieldsJson: string
  stopExplanation?: string
  approvedPlanJson: string
  authDecisionsJson: string
  createdAt: number
}

import { createHash } from 'node:crypto'
import { resolve, relative, isAbsolute } from 'node:path'

export interface MissionProofBundle {
  id: string
  sessionID: string
  jobID?: string
  playbookId: string
  playbookVersion: string
  playbookHash: string
  toolComplianceJson: string
  checksJson: string
  verdict: 'VERIFIED' | 'PARTIALLY_VERIFIED' | 'FAILED_VERIFICATION' | 'UNVERIFIED'
  unresolvedRisksJson: string
  telemetryJson: string
  createdAt: number
}

export interface PlaybookToolboxEnvelope {
  playbookId: string
  playbookVersion: string
  permissionsCap: PlaybookPermissionCap
  leanProfile: boolean
  allowedTools: string[]
  deniedTools: string[]
  bashAllowlist: string[]
  pathAllowlist: string[]
  budgetCaps?: {
    maxToolCalls?: number
    maxWallClockMs?: number
    maxCostUSD?: number
    maxAgents?: number
    maxRetries?: number
  }
  /** Present only for playbooks that require `steps_completed`: step order/stop enforcement. */
  stepGate?: import('./step-state.js').StepGate
}

export function computePlaybookHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * Restricted bash validator for Playbooks:
 * Rejects empty commands, command chaining (`&&`, `||`, `;`, `|`, `\n`),
 * subshells/substitution (`` ` ``, `$(`), and redirection (`>`, `<`).
 * Every command must start with an allowlisted prefix (exact or followed by whitespace).
 */
export function isPlaybookBashAllowed(command: string, allowlist: readonly string[]): boolean {
  const cmd = command.trim()
  if (!cmd || allowlist.length === 0) return false
  if (/(&&|\|\||;|\||`|\$\(|>>?|<|\n|\r)/.test(cmd)) return false
  return allowlist.some(
    (entry) => cmd === entry || cmd.startsWith(`${entry} `) || cmd.startsWith(`${entry}\t`),
  )
}

/**
 * Narrow-only path scope checker when playbook defines a non-empty `pathAllowlist`.
 */
export function isPathInAllowlist(
  targetPath: string,
  allowlist: readonly string[],
  cwd: string = process.cwd(),
): boolean {
  if (!allowlist.length) return true
  const absTarget = isAbsolute(targetPath) ? resolve(targetPath) : resolve(cwd, targetPath)
  const relTarget = relative(resolve(cwd), absTarget).replace(/\\/g, '/')
  if (relTarget.startsWith('..')) return false
  return allowlist.some((prefix) => {
    const clean = prefix.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!clean || clean === '.') return true
    return relTarget === clean || relTarget.startsWith(`${clean}/`)
  })
}
