/**
 * Tool: bash — Execute shell commands
 * Permission: checked via BashArity (arity-aware: "rm -rf" > "ls")
 * Timeout: default 30s, configurable
 * Sandbox: MIRA_SANDBOX=1 routes execution through ContainerSandbox (docker/podman,
 * read-only rootfs, no network). Fails closed when no runtime is available.
 */
import { isProduction } from '../auth/dev-mode.js'
import { z } from 'zod'
import type { ToolDef } from './registry.js'
import { sanitizeCommand } from '../guardrails/index.js'
import { redactSecretText, redactShellOutput } from '../guardrails/secret-redactor.js'
import { createSandbox, SandboxError, type ContainerSandbox } from '../sandbox/isolation.js'
import { checkCommandSafeForSandbox } from '../sandbox/ephemeral-policy.js'
import { canExecuteShellAtAutonomy } from '../workspace/agent-capabilities.js'
import { verifyL5LeaseActive } from '../workspace/credential-broker.js'
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import { assertShellCommandSafeForCore } from '../workspace/integrity-monitor.js'
import { confineToolPath } from '../workspace/permissions.js'
import { fingerprintWorkspace } from '../workspace-fingerprint.js'
import { classifyBashCommand } from '../verification.js'

const READONLY_REVIEW_BASH_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git show',
  'git rev-parse',
  'ls',
  'pwd',
]

function isReadonlyReviewCommand(cmd: string): boolean {
  const trimmed = cmd.trim()
  if (/[><;`$|&]/.test(trimmed)) return false
  return READONLY_REVIEW_BASH_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
  )
}

const bashSchema = z.object({
  command: z.string().min(1).describe('Shell command to execute'),
  timeout: z.number().optional().describe('Timeout in ms (default 30000)'),
  workdir: z.string().optional().describe('Working directory (default: project cwd)'),
  description: z.string().optional().describe('Human-readable description for TUI'),
})

// Module-level sandbox singleton — preserved for __setSandbox test hook compatibility
let sandbox: ContainerSandbox = createSandbox()
let sandboxOverridden = false

/** True when this sandbox demands a container rather than host execution. */
const requiresContainer = (): boolean => sandbox.status().requiresContainer

/** Test hook: swap the sandbox instance (e.g. for a mock). Pass null to reset. */
export function __setSandbox(s: ContainerSandbox | null): void {
  sandboxOverridden = s !== null
  sandbox = s ?? createSandbox()
}

export const bashTool = {
  name: 'bash',
  description:
    'Execute a bash command. Use for building, testing, git, file ops, installing packages (bun add, npm i), running tools/scripts. Prefer read/grep/glob for file inspection. Timeout 30s default.',
  category: 'execution',
  needsPermission: true,
  metadata: {
    riskLevel: 'high',
    sideEffect: 'write',
    isReadOnly: false,
    isIdempotent: false,
    timeoutMs: 120_000,
  },
  schema: bashSchema,
  async execute({ command, timeout = 30_000, workdir }, ctx) {
    // Sanitize command at the tool layer — defense in depth beyond guardrails
    const sanitized = sanitizeCommand(command)
    if (!sanitized.ok) {
      return {
        stdout: '',
        stderr: `Command rejected: ${sanitized.reason}`,
        exitCode: 1,
        command,
        status: 'BLOCKED',
        runtime: 'not-started',
        durationMs: 0,
        candidateHash: null,
        baseHash: null,
      }
    }
    const sandboxSafety = checkCommandSafeForSandbox(command)
    if (!sandboxSafety.ok) {
      return {
        stdout: '',
        stderr: `Command blocked (${sandboxSafety.code}): ${sandboxSafety.reason}`,
        exitCode: 1,
        command,
        status: 'BLOCKED',
        runtime: 'not-started',
        durationMs: 0,
        candidateHash: null,
        baseHash: null,
      }
    }

    const ws = ctx.workspaceContext
    if (ws) {
      if (ws.isMiraCoreDev || ws.autonomyLevel === 'L5') {
        try {
          verifyL5LeaseActive(ws.l5LeaseId, {
            branch: ws.branch,
            sessionId: ctx.sessionID,
          })
        } catch (err) {
          return {
            stdout: '',
            stderr: err instanceof Error ? err.message : String(err),
            exitCode: 1,
            command,
          }
        }
      }
      if (ws.rolePolicy === 'readonly') {
        return {
          stdout: '',
          stderr: `Workspace ${ws.workspaceId} is readonly; bash execution is blocked`,
          exitCode: 1,
          command,
        }
      }
      if (ws.rolePolicy === 'review-snapshot') {
        if (!isReadonlyReviewCommand(command)) {
          return {
            stdout: '',
            stderr: `Workspace ${ws.workspaceId} is a review-snapshot; mutating bash command rejected`,
            exitCode: 1,
            command,
          }
        }
      } else if (ws.autonomyLevel && !canExecuteShellAtAutonomy(ws.autonomyLevel)) {
        return {
          stdout: '',
          stderr: `Workspace ${ws.workspaceId} autonomy level "${ws.autonomyLevel}" forbids shell execution`,
          exitCode: 1,
          command,
        }
      }
    }

    const cwd = ws
      ? confineToolPath(ws, workdir ?? '.', 'read', ctx.cwd).resolvedPath
      : (workdir ?? ctx.cwd ?? process.cwd())

    // Clamp caller-provided timeout: never allow more than 2 minutes
    const BASH_TIMEOUT_MAX_MS = 120_000
    const effectiveTimeout = Math.min(timeout, BASH_TIMEOUT_MAX_MS)
    const fingerprint = classifyBashCommand(command) ? await fingerprintWorkspace(cwd) : undefined
    const commandStartedAt = Date.now()

    // Pre-check Mira Core & host escape guards even when a mock sandbox is active
    try {
      assertShellCommandSafeForCore(command, ws)
    } catch (err) {
      return {
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
        command,
        status: 'BLOCKED',
        runtime: 'not-started',
        durationMs: Date.now() - commandStartedAt,
        candidateHash: fingerprint?.candidateHash ?? null,
        baseHash: fingerprint?.baseHash ?? null,
      }
    }

    // Preserve explicit __setSandbox() test hooks or ContainerSandbox-required profiles
    const effectiveSandbox =
      isProduction() && !requiresContainer()
        ? createSandbox({ profile: 'production' })
        : ws &&
            (ws.executionProfile === 'isolated-experiment' || ws.executionProfile === 'production')
          ? createSandbox({ profile: ws.executionProfile })
          : sandbox

    if (
      sandboxOverridden &&
      (effectiveSandbox.status().enabled || effectiveSandbox.status().requiresContainer)
    ) {
      try {
        const result = await effectiveSandbox.run(['bash', '-c', command], { cwd })
        const scrubbed = redactShellOutput({ stdout: result.out, stderr: '' })
        return {
          stdout: scrubbed.stdout,
          stderr: scrubbed.stderr,
          exitCode: result.code,
          command,
          isolated: result.isolated,
          ...(scrubbed.redacted ? { secretsRedacted: scrubbed.redactionCount } : {}),
          runtime: result.runtime ?? 'sandbox',
          durationMs: Date.now() - commandStartedAt,
          candidateHash: fingerprint?.candidateHash ?? null,
          baseHash: fingerprint?.baseHash ?? null,
        }
      } catch (e) {
        const msg =
          e instanceof SandboxError
            ? e.message
            : `Sandbox execution failed: ${e instanceof Error ? e.message : String(e)}`
        return {
          stdout: '',
          stderr: msg,
          exitCode: 1,
          command,
          status: 'BLOCKED',
          runtime: 'sandbox',
          durationMs: Date.now() - commandStartedAt,
          candidateHash: fingerprint?.candidateHash ?? null,
          baseHash: fingerprint?.baseHash ?? null,
        }
      }
    }

    // Route through PITBE ExecutionBoundary (container -> bwrap -> fail-closed unless explicit test hook without workspace)
    try {
      const allowMockHostBypass =
        sandboxOverridden &&
        !effectiveSandbox.status().enabled &&
        !effectiveSandbox.status().requiresContainer
      const outcome = await ExecutionBoundary.runShell({
        command,
        cwd,
        timeoutMs: effectiveTimeout,
        signal: ctx.signal,
        workspaceContext: ws,
        allowHostBypassForMockSandboxTest: allowMockHostBypass,
      })
      const MAX = 30_000
      const scrubbed = redactShellOutput({ stdout: outcome.stdout, stderr: outcome.stderr })
      const out =
        scrubbed.stdout.length > MAX
          ? scrubbed.stdout.slice(0, MAX) +
            `\n…truncated (${scrubbed.stdout.length - MAX} more chars)`
          : scrubbed.stdout
      const err =
        scrubbed.stderr.length > MAX
          ? scrubbed.stderr.slice(0, MAX) + `\n…truncated`
          : scrubbed.stderr
      return {
        stdout: out,
        stderr: err,
        exitCode: outcome.exitCode,
        command,
        isolated: outcome.isolated,
        provider: outcome.provider,
        ...(scrubbed.redacted ? { secretsRedacted: scrubbed.redactionCount } : {}),
        runtime: outcome.runtime ?? `host:bun-${Bun.version}+bash`,
        ...(outcome.sessionId ? { sandboxSessionId: outcome.sessionId } : {}),
        ...(outcome.reusedSession !== undefined ? { reusedSession: outcome.reusedSession } : {}),
        ...(outcome.preset ? { preset: outcome.preset } : {}),
        durationMs: Date.now() - commandStartedAt,
        candidateHash: fingerprint?.candidateHash ?? null,
        baseHash: fingerprint?.baseHash ?? null,
      }
    } catch (e) {
      const rawMsg = redactSecretText(e instanceof Error ? e.message : String(e)).text
      const isIsolationErr =
        (e instanceof Error && e.name === 'SandboxIsolationError') ||
        /container|bwrap|isolation boundary/i.test(rawMsg)
      const msg = isIsolationErr
        ? `${rawMsg} Use read, write, edit, glob, grep, or diagnose tools directly instead of bash.`
        : rawMsg
      return {
        stdout: '',
        stderr: msg,
        exitCode: 1,
        command,
        status: 'BLOCKED',
        runtime: 'not-started',
        durationMs: Date.now() - commandStartedAt,
        candidateHash: fingerprint?.candidateHash ?? null,
        baseHash: fingerprint?.baseHash ?? null,
      }
    }
  },
} satisfies ToolDef<typeof bashSchema>

export default bashTool
// Also export as array for registry loader compatibility
export const tools = [bashTool]
export const tool = bashTool
