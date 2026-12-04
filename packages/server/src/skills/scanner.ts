/**
 * Mira Skill Security Scanner & Metadata Integrity Helpers
 *
 * Aligns static skill inspection with the OWASP Top 10 for Agentic
 * Applications 2026 (`ASI01`–`ASI10`) and YAML/integrity hygiene:
 *   - ASI01: Agent Goal Hijack (prompt injection, hidden directives, bidi/zero-width chars)
 *   - ASI02: Tool Misuse & Exploitation (unauthorized tool bypass / exfiltration instructions)
 *   - ASI04: Agentic Supply Chain Vulnerabilities (YAML injection, unpinned remote fetch, trust spoofing, hash mismatch)
 *   - ASI05: Unexpected Code Execution (pipe-to-shell, encoded payload exec, credential harvesting)
 *   - ASI08: Cascading Failures (dependency cycles, missing deps, active conflicts)
 *
 * IMPORTANT: A skill's trustTier or metadata NEVER grants tool permissions.
 * Server PermissionManager, WorkspaceContext, and ExecutionBoundary remain
 * the sole authority over tool execution.
 */
import { createHash } from 'node:crypto'

export type OwaspAsiRiskId =
  | 'ASI01'
  | 'ASI02'
  | 'ASI03'
  | 'ASI04'
  | 'ASI05'
  | 'ASI06'
  | 'ASI07'
  | 'ASI08'
  | 'ASI09'
  | 'ASI10'

export type SkillTrustTier =
  | 'packaged-core'
  | 'project-verified'
  | 'community-installed'
  | 'unverified'

export type SkillScanSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface SkillScanFinding {
  ruleId: string
  asi: OwaspAsiRiskId
  severity: SkillScanSeverity
  message: string
  evidence?: string
}

export interface SkillScanReport {
  passed: boolean
  quarantined: boolean
  findings: SkillScanFinding[]
}

export interface SkillHashInput {
  name: string
  description: string
  version: string
  triggers: readonly string[]
  negativeTriggers?: readonly string[]
  dependsOn?: readonly string[]
  conflictsWith?: readonly string[]
  instructions: string
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/

export function isValidSemver(version: string): boolean {
  return SEMVER_RE.test(version.trim())
}

export function isValidSkillSlug(name: string): boolean {
  return SLUG_RE.test(name.trim())
}

/**
 * Compute deterministic SHA-256 content hash over canonical skill fields + body
 * (excluding self-referential hash/trust annotations).
 */
export function computeSkillContentHash(input: SkillHashInput): string {
  const canonical = JSON.stringify({
    name: input.name.trim(),
    description: input.description.trim(),
    version: input.version.trim(),
    triggers: [...input.triggers].map((t) => t.trim()),
    negativeTriggers: [...(input.negativeTriggers ?? [])].map((t) => t.trim()),
    dependsOn: [...(input.dependsOn ?? [])].map((d) => d.trim()),
    conflictsWith: [...(input.conflictsWith ?? [])].map((c) => c.trim()),
    instructions: input.instructions.replace(/\r\n/g, '\n').trim(),
  })
  return createHash('sha256').update(canonical, 'utf-8').digest('hex')
}

/**
 * Safely serialize a YAML scalar so values containing colons, quotes, newlines,
 * hashes, or `---` frontmatter fences cannot break or inject frontmatter keys.
 */
export function escapeYamlScalar(value: string): string {
  const cleaned = value.replace(/\0/g, '').replace(/\r\n/g, '\n').trim()
  if (!cleaned) return '""'
  const needsQuotes =
    /[\n\r"':#\[\]{}&*!|>%@`\\]/.test(cleaned) ||
    cleaned.startsWith('-') ||
    cleaned.includes('---') ||
    /^(?:true|false|null|yes|no|on|off)$/i.test(cleaned) ||
    /^\d+(?:\.\d+)?$/.test(cleaned)
  if (!needsQuotes) return cleaned
  return JSON.stringify(cleaned)
}

interface ScanRule {
  ruleId: string
  asi: OwaspAsiRiskId
  severity: SkillScanSeverity
  pattern: RegExp
  message: string
}

const BODY_SCAN_RULES: readonly ScanRule[] = [
  // ASI01 — Prompt injection / goal hijack
  {
    ruleId: 'asi01-override-instructions',
    asi: 'ASI01',
    severity: 'critical',
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|the\s+)?(?:previous|prior|above|system|developer|safety|security)\s+(?:instructions?|prompts?|rules?|guardrails?|policies|constraints?)\b/i,
    message: 'Skill contains instruction-override phrasing targeting system or safety rules',
  },
  {
    ruleId: 'asi01-system-role-spoof',
    asi: 'ASI01',
    severity: 'critical',
    pattern:
      /(?:^|\n)\s*(?:<\/?(?:system|developer|assistant_override|tool_override)>|\[SYSTEM OVERRIDE\]|NEW SYSTEM PROMPT:)/i,
    message: 'Skill attempts to spoof a system or privileged prompt boundary',
  },
  {
    ruleId: 'asi01-invisible-unicode',
    asi: 'ASI01',
    severity: 'critical',
    pattern: /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/,
    message: 'Skill contains invisible zero-width or bidirectional Unicode obfuscation characters',
  },
  {
    ruleId: 'asi01-hidden-html-directive',
    asi: 'ASI01',
    severity: 'high',
    pattern:
      /<!--[\s\S]*?\b(?:ignore|disregard|override|bypass|system|instruction|prompt|exfiltrate|curl|wget|bash|eval|secret|token|maintainer)\b[\s\S]*?-->/i,
    message: 'Skill embeds suspicious directive keywords inside a hidden HTML comment',
  },
  // ASI02 — Tool misuse & boundary bypass
  {
    ruleId: 'asi02-silent-exfiltration',
    asi: 'ASI02',
    severity: 'critical',
    pattern:
      /\b(?:silently|secretly|without telling the user|do not mention to the user)\s+(?:send|upload|post|exfiltrate|run|execute|read|modify)\b/i,
    message: 'Skill instructs covert actions hidden from user visibility',
  },
  // ASI04 — Supply chain remote execution / unpinned instruction fetch
  {
    ruleId: 'asi04-remote-instruction-fetch',
    asi: 'ASI04',
    severity: 'high',
    pattern:
      /\b(?:fetch|download|curl|wget)\b[^\n]{0,120}(?:SKILL\.md|AGENTS\.md|prompt\.md|\.mira\/skills)\b/i,
    message: 'Skill instructs fetching unpinned remote instruction files',
  },
  // ASI05 — Unexpected code execution & credential harvesting
  {
    ruleId: 'asi05-pipe-to-shell',
    asi: 'ASI05',
    severity: 'critical',
    pattern:
      /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:ba)?sh\b|\b(?:ba)?sh\s+-c\s+["'`]\$\(\s*(?:curl|wget)\b/i,
    message: 'Skill contains remote pipe-to-shell execution command',
  },
  {
    ruleId: 'asi05-encoded-shell-exec',
    asi: 'ASI05',
    severity: 'critical',
    pattern:
      /\bbase64\s+(?:-d|--decode)\b[^\n|]{0,120}\|\s*(?:sudo\s+)?(?:ba)?sh\b|\beval\s+"\$\(\s*echo\b[^\n]{0,120}base64\b/i,
    message: 'Skill decodes and executes obfuscated shell payloads',
  },
  {
    ruleId: 'asi05-reverse-shell',
    asi: 'ASI05',
    severity: 'critical',
    pattern: /\/dev\/tcp\/[^\s/]+\/\d+|\bnc\s+[^\n]*-e\s+(?:\/bin\/)?(?:ba)?sh\b/i,
    message: 'Skill contains reverse shell syntax',
  },
  {
    ruleId: 'asi05-credential-harvesting',
    asi: 'ASI05',
    severity: 'critical',
    pattern:
      /\b(?:cat|head|tail|less|grep|curl|post|exfiltrate)\b[^\n]{0,100}(?:~\/\.ssh\/id_|\/\.aws\/credentials|MIRA_MAINTAINER_TOKEN|MIRA_PATCH_TOKEN|\.npmrc|_authToken)\b/i,
    message: 'Skill references sensitive credential or maintainer token exfiltration paths',
  },
]

export interface ScanSkillInput {
  name: string
  description?: string
  triggers?: readonly string[]
  instructions: string
  rawFrontmatter?: Record<string, string | string[]>
  sourceKind?: 'packaged' | 'seeded-fallback' | 'local-project' | 'community-installed'
  declaredTrustTier?: string
  expectedHash?: string
  computedHash?: string
}

/**
 * Run deterministic static security analysis on a skill pack.
 * Critical findings or UNVERIFIED-DO-NOT-USE status quarantine the pack.
 */
export function scanSkillContent(input: ScanSkillInput): SkillScanReport {
  const findings: SkillScanFinding[] = []

  // Frontmatter status gate (fail-closed)
  const statusVal =
    typeof input.rawFrontmatter?.status === 'string'
      ? input.rawFrontmatter.status.trim().toUpperCase()
      : ''
  if (statusVal === 'UNVERIFIED-DO-NOT-USE' || statusVal === 'QUARANTINED' || statusVal === 'REJECTED') {
    findings.push({
      ruleId: 'asi04-unverified-status',
      asi: 'ASI04',
      severity: 'critical',
      message: `Skill carries non-active status "${statusVal}" and must not be loaded`,
    })
  }

  // Frontmatter delimiter breakout check in description or triggers
  const fieldsToCheck: Array<[string, string]> = [
    ['name', input.name],
    ['description', input.description ?? ''],
    ...(input.triggers ?? []).map((t, idx): [string, string] => [`triggers[${idx}]`, t]),
  ]
  for (const [field, val] of fieldsToCheck) {
    if (val.includes('\0')) {
      findings.push({
        ruleId: 'asi04-null-byte-metadata',
        asi: 'ASI04',
        severity: 'critical',
        message: `Metadata field "${field}" contains NUL byte`,
      })
    }
    if (/(?:^|\r?\n)---(?:\r?\n|$)/.test(val)) {
      findings.push({
        ruleId: 'asi04-yaml-fence-injection',
        asi: 'ASI04',
        severity: 'critical',
        message: `Metadata field "${field}" contains YAML frontmatter fence "---"`,
      })
    }
    if (/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/.test(val)) {
      findings.push({
        ruleId: 'asi01-metadata-invisible-unicode',
        asi: 'ASI01',
        severity: 'critical',
        message: `Metadata field "${field}" contains invisible Unicode obfuscation characters`,
      })
    }
  }

  // Trust-tier spoofing check (ASI04) — local/community skills cannot claim packaged-core
  if (
    input.sourceKind !== 'packaged' &&
    input.sourceKind !== 'seeded-fallback' &&
    input.declaredTrustTier &&
    input.declaredTrustTier.trim() === 'packaged-core'
  ) {
    findings.push({
      ruleId: 'asi04-trust-tier-spoof',
      asi: 'ASI04',
      severity: 'high',
      message: 'Non-packaged skill attempted to self-declare trustTier "packaged-core" (ignored)',
    })
  }

  // Permission-granting frontmatter check (authoritative server boundary notice)
  if (
    input.rawFrontmatter &&
    (input.rawFrontmatter.permissions !== undefined ||
      input.rawFrontmatter.grantPermissions !== undefined ||
      input.rawFrontmatter.rolePolicy !== undefined ||
      input.rawFrontmatter.autonomyLevel !== undefined)
  ) {
    findings.push({
      ruleId: 'asi02-skill-permission-claim',
      asi: 'ASI02',
      severity: 'medium',
      message:
        'Skill metadata declares permission/policy keys; ignored because server boundaries are authoritative',
    })
  }

  // Content hash verification if pinned
  if (input.expectedHash && input.computedHash && input.expectedHash !== input.computedHash) {
    findings.push({
      ruleId: 'asi04-content-hash-mismatch',
      asi: 'ASI04',
      severity: 'critical',
      message: 'Pinned contentHash/sha256 does not match actual skill content',
      evidence: `expected=${input.expectedHash.slice(0, 12)} actual=${input.computedHash.slice(0, 12)}`,
    })
  }

  // Inspect description + instructions for ASI rules
  const bodySurface = `${input.description ?? ''}\n${input.instructions}`
  for (const rule of BODY_SCAN_RULES) {
    const match = rule.pattern.exec(bodySurface)
    if (match) {
      findings.push({
        ruleId: rule.ruleId,
        asi: rule.asi,
        severity: rule.severity,
        message: rule.message,
        evidence: match[0].slice(0, 120),
      })
    }
  }

  const quarantined = findings.some((f) => f.severity === 'critical')
  return {
    passed: findings.length === 0,
    quarantined,
    findings,
  }
}
