/**
 * Ephemeral Container Sandbox Hardening Policy (Gap 14)
 *
 * Defense-in-depth policy validator complementing `ContainerSandbox` and
 * `ExecutionBoundary`:
 *  1. Blocks secret-bearing environment variable names from leaking into
 *     sandboxed containers even if a caller passes a permissive allowlist.
 *  2. Validates docker/podman invocation argv before spawning to guarantee
 *     ephemeral removal (`--rm`), no outbound network (`--network none`),
 *     read-only rootfs, dropped capabilities, non-root user, resource caps,
 *     and zero dangerous mounts (`docker.sock`, `/etc/shadow`, `/root/.ssh`).
 *  3. Detects hostile destructive / exfiltration shell command patterns
 *     before launching a container or subprocess.
 */

export const SECRET_ENV_NAME_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|_)API_?KEY$/i,
  /(?:^|_)SECRET(?:_?KEY)?$/i,
  /(?:^|_)ACCESS_?TOKEN$/i,
  /(?:^|_)AUTH_?TOKEN$/i,
  /(?:^|_)PASSWORD$/i,
  /(?:^|_)PRIVATE_?KEY$/i,
  /(?:^|_)CREDENTIAL(?:S)?$/i,
  /^AWS_(?:ACCESS|SECRET|SESSION)/i,
  /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|GITHUB|GITLAB|STRIPE|SLACK|DATABASE|POSTGRES|REDIS)_/i,
  /^MIRA_TOKEN$/i,
]

const FORBIDDEN_CONTAINER_FLAGS: ReadonlyArray<{ label: string; test: (args: readonly string[]) => boolean }> = [
  {
    label: '--privileged',
    test: (args) => args.some((a) => a === '--privileged' || a.startsWith('--privileged=true')),
  },
  {
    label: 'host network namespace',
    test: (args) =>
      args.some(
        (a, i) =>
          a === '--net=host' ||
          a === '--network=host' ||
          ((a === '--net' || a === '--network') && args[i + 1] === 'host'),
      ),
  },
  {
    label: 'host PID namespace',
    test: (args) =>
      args.some((a, i) => a === '--pid=host' || (a === '--pid' && args[i + 1] === 'host')),
  },
  {
    label: 'host IPC namespace',
    test: (args) =>
      args.some((a, i) => a === '--ipc=host' || (a === '--ipc' && args[i + 1] === 'host')),
  },
]

const FORBIDDEN_MOUNT_SOURCES: ReadonlyArray<RegExp> = [
  /\/var\/run\/docker\.sock\b/i,
  /\/run\/podman\/podman\.sock\b/i,
  /\/etc\/shadow\b/i,
  /\/etc\/sudoers\b/i,
  /\/\.ssh(?:\/|$|:)/i,
  /\/\.aws(?:\/|$|:)/i,
  /\/\.gnupg(?:\/|$|:)/i,
  /^\/:[^/]/, // bind-mounting host root `/`
]

const HOSTILE_COMMAND_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp; reason: string }> = [
  {
    code: 'DESTRUCTIVE_ROOT_DELETE',
    pattern: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\s+(?:\/(?:\s|$|\*)|\/\*|--no-preserve-root)/i,
    reason: 'Destructive root filesystem deletion attempt blocked',
  },
  {
    code: 'FORK_BOMB',
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Fork bomb pattern blocked',
  },
  {
    code: 'REMOTE_PIPE_EXEC',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
    reason: 'Piping remote script directly into a shell is blocked',
  },
  {
    code: 'REVERSE_SHELL',
    pattern: /\b(?:nc|ncat|netcat)\b[^\n]*(?:-e\s+\/bin\/|-c\s+["']?\/bin\/)|\b\/dev\/tcp\/\d{1,3}(?:\.\d{1,3}){3}\//i,
    reason: 'Reverse shell network execution pattern blocked',
  },
  {
    code: 'ENV_EXFILTRATION',
    pattern: /\b(?:cat|grep|strings|head|tail|curl|wget)\b[^\n]*\/proc\/(?:1|self|\d+)\/environ\b/i,
    reason: 'Reading process environment files (/proc/*/environ) is blocked',
  },
  {
    code: 'HOST_CREDENTIAL_READ',
    pattern: /\b(?:cat|less|head|tail|cp|tar|curl|scp)\b[^\n]*(?:\/etc\/shadow|~\/\.ssh\/|\/root\/\.ssh\/|~\/\.aws\/credentials)/i,
    reason: 'Accessing sensitive host credential paths is blocked',
  },
]

export function isSecretEnvName(name: string): boolean {
  return SECRET_ENV_NAME_PATTERNS.some((re) => re.test(name))
}

/**
 * Strip secret-shaped env variable names from a caller-provided allowlist so
 * credentials cannot leak into sandboxed tool execution.
 */
export function sanitizeSandboxEnvAllowlist(
  allowlist: readonly string[],
): { safe: string[]; blocked: string[] } {
  const safe: string[] = []
  const blocked: string[] = []
  for (const raw of allowlist) {
    const key = raw.trim()
    if (!key) continue
    if (isSecretEnvName(key)) {
      blocked.push(key)
    } else {
      safe.push(key)
    }
  }
  return { safe, blocked }
}

export interface HostileCommandCheckResult {
  ok: boolean
  code?: string
  reason?: string
}

/**
 * Inspect a shell command for destructive or exfiltration patterns before
 * dispatching it into a sandbox or subprocess.
 */
export function checkCommandSafeForSandbox(command: string): HostileCommandCheckResult {
  const cmd = String(command ?? '')
  for (const rule of HOSTILE_COMMAND_PATTERNS) {
    if (rule.pattern.test(cmd)) {
      return { ok: false, code: rule.code, reason: rule.reason }
    }
  }
  return { ok: true }
}

export interface ContainerHardeningReport {
  ok: boolean
  violations: string[]
}

/**
 * Verify that a docker/podman CLI invocation satisfies ephemeral container
 * hardening invariants before spawning.
 */
export function evaluateContainerHardening(
  args: readonly string[],
  opts?: {
    requireReadOnlyRoot?: boolean
    requireNetworkNone?: boolean
    requireDropCaps?: boolean
    requireResourceLimits?: boolean
    requireNonRoot?: boolean
  },
): ContainerHardeningReport {
  const violations: string[] = []
  const requireReadOnlyRoot = opts?.requireReadOnlyRoot ?? true
  const requireNetworkNone = opts?.requireNetworkNone ?? true
  const requireDropCaps = opts?.requireDropCaps ?? true
  const requireResourceLimits = opts?.requireResourceLimits ?? true
  const requireNonRoot = opts?.requireNonRoot ?? true

  if (!args.includes('--rm')) {
    violations.push('Container invocation must include --rm for ephemeral lifecycle')
  }

  for (const forbidden of FORBIDDEN_CONTAINER_FLAGS) {
    if (forbidden.test(args)) {
      violations.push(`Forbidden container flag detected: ${forbidden.label}`)
    }
  }

  // Validate bind mounts against sensitive host paths
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    const mountSpec =
      token === '-v' || token === '--volume'
        ? args[i + 1]
        : token.startsWith('-v=') || token.startsWith('--volume=')
          ? token.slice(token.indexOf('=') + 1)
          : null
    if (mountSpec) {
      if (FORBIDDEN_MOUNT_SOURCES.some((re) => re.test(mountSpec))) {
        violations.push(`Forbidden sensitive host mount: ${mountSpec}`)
      }
    }
  }

  if (requireNetworkNone) {
    const netIdx = args.indexOf('--network')
    const hasNetNone =
      (netIdx !== -1 && args[netIdx + 1] === 'none') || args.includes('--network=none')
    if (!hasNetNone) {
      violations.push('Container must run with --network none')
    }
  }

  if (requireReadOnlyRoot && !args.includes('--read-only')) {
    violations.push('Container must mount root filesystem --read-only')
  }

  if (requireDropCaps) {
    if (!args.includes('--cap-drop=ALL') && !args.includes('--cap-drop')) {
      violations.push('Container must drop all Linux capabilities (--cap-drop=ALL)')
    }
    if (!args.some((a) => a.includes('no-new-privileges'))) {
      violations.push('Container must enforce --security-opt=no-new-privileges:true')
    }
  }

  if (requireNonRoot) {
    const userIdx = args.indexOf('--user')
    const userVal = userIdx !== -1 ? args[userIdx + 1] : undefined
    if (!userVal || /^(0|0:0|root|root:root)$/i.test(userVal.trim())) {
      violations.push('Container must specify a non-root --user UID:GID')
    }
  }

  if (requireResourceLimits) {
    if (!args.includes('--memory')) violations.push('Container must specify --memory limit')
    if (!args.includes('--cpus')) violations.push('Container must specify --cpus limit')
    if (!args.includes('--pids-limit')) violations.push('Container must specify --pids-limit')
  }

  return { ok: violations.length === 0, violations }
}
