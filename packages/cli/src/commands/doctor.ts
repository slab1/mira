declare const Bun: {
  which?(cmd: string): string | null
}
declare const process: {
  env: Record<string, string | undefined>
  exit(code: number): never
  cwd(): string
}
declare const require: (m: string) => unknown

export interface DoctorCommandDeps {
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>
  apiUrl: () => string
  hasToken: () => boolean
}

export function collectOfflineSandboxDiagnostics(): Record<string, unknown> {
  const { existsSync, readdirSync } = require('node:fs') as typeof import('node:fs')
  const { homedir } = require('node:os') as typeof import('node:os')
  const { join, resolve } = require('node:path') as typeof import('node:path')

  const docker = Bun.which?.('docker') ?? null
  const podman = Bun.which?.('podman') ?? null
  const containerRuntime = docker ? 'docker' : podman ? 'podman' : null
  const bwrapBinary =
    process.env.MIRA_SANDBOX_BWRAP_BIN?.trim() || (Bun.which?.('bwrap') ?? null)
  const procMounted = existsSync('/proc')
  const bwrapAvailable = Boolean(bwrapBinary && existsSync(bwrapBinary) && procMounted)
  const sidecarSock = process.env.MIRA_SANDBOX_SIDECAR_SOCK?.trim()
  const sidecarUrl = process.env.MIRA_SANDBOX_SIDECAR_URL?.trim()
  const sidecarAvailable = Boolean((sidecarSock && existsSync(sidecarSock)) || sidecarUrl)

  const baseDir = process.env.MIRA_SANDBOX_DIR?.trim()
    ? resolve(process.env.MIRA_SANDBOX_DIR.trim())
    : process.env.MIRA_DIR?.trim()
      ? resolve(process.env.MIRA_DIR.trim(), 'sandbox')
      : join(homedir(), '.mira', 'sandbox')
  const rootfsBase = process.env.MIRA_SANDBOX_ROOTFS_DIR?.trim() || join(baseDir, 'rootfs')
  let rootfsCount = 0
  if (existsSync(rootfsBase)) {
    try {
      rootfsCount = readdirSync(rootfsBase).length
    } catch {}
  }

  return {
    ok: true,
    source: 'offline-probe',
    containerRuntime,
    bwrapAvailable,
    sidecarAvailable,
    procMounted,
    sandboxDir: baseDir,
    embeddedRootfsDirs: rootfsCount,
    compliantForUntrusted: sidecarAvailable || Boolean(containerRuntime) || bwrapAvailable,
    preferredProvider: sidecarAvailable
      ? 'sidecar'
      : containerRuntime
        ? 'container'
        : bwrapAvailable
          ? 'bwrap'
          : 'scoped-host',
  }
}

export async function cmdDoctor(
  opts: Record<string, string | boolean>,
  deps: DoctorCommandDeps,
): Promise<void> {
  const { existsSync, readFileSync, statfsSync } = require('node:fs') as typeof import('node:fs')
  const { homedir, platform, arch, totalmem, release } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process')

  const jsonMode = Boolean(opts.json)
  const strict = Boolean(opts.strict)
  const offline = Boolean(opts.offline)

  const plat = platform()
  const isTermux = Boolean(process.env.TERMUX_VERSION || process.env.PREFIX?.includes('com.termux'))
  const isWsl = plat === 'linux' && /microsoft|wsl/i.test(release())
  const platformLabel = isTermux
    ? 'android-termux'
    : isWsl
      ? 'windows-wsl'
      : plat === 'win32'
        ? 'windows'
        : plat === 'darwin'
          ? 'macos'
          : 'linux'

  const ver = (bin: string, args: string[] = ['--version']): string | null => {
    try {
      const out = execFileSync(bin, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2500,
      }).trim()
      return out.split(/\r?\n/)[0] || 'ok'
    } catch {
      return null
    }
  }

  let freeDiskGb: number | null = null
  try {
    if (typeof statfsSync === 'function') {
      const st = statfsSync(process.cwd())
      freeDiskGb = Number(((BigInt(st.bavail) * BigInt(st.bsize)) / (1024n * 1024n * 1024n)).toString())
    }
  } catch {}

  const bunVer = ver('bun')
  const gitVer = ver('git')
  const rgVer = ver('rg')
  const dockerVer = ver('docker', ['info', '--format', '{{.ServerVersion}}'])
  const podmanVer = ver('podman')
  const sandbox = collectOfflineSandboxDiagnostics()
  const hasToken = deps.hasToken()

  // Probe local model endpoints quickly without failing (skipped when --offline)
  const localModels: string[] = []
  if (!offline) {
    const localEndpoints = [
      { id: 'ollama', url: 'http://127.0.0.1:11434/api/tags' },
      { id: 'lmstudio', url: 'http://127.0.0.1:1234/v1/models' },
      { id: 'vllm', url: 'http://127.0.0.1:8000/v1/models' },
      { id: 'colibri', url: 'http://127.0.0.1:8088/v1/models' },
    ]
    await Promise.all(
      localEndpoints.map(async (ep) => {
        const ctrl = new AbortController()
        const t = setTimeout(() => ctrl.abort(), 400)
        try {
          const res = await fetch(ep.url, { signal: ctrl.signal })
          if (res.ok) localModels.push(ep.id)
        } catch {
        } finally {
          clearTimeout(t)
        }
      }),
    )
    localModels.sort()
  }

  // Check Playwright Chromium cache
  const home = homedir()
  const pwCandidates = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(home, '.cache', 'ms-playwright'),
    join(home, 'Library', 'Caches', 'ms-playwright'),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
  ].filter(Boolean) as string[]
  let chromiumFound = false
  for (const dir of pwCandidates) {
    try {
      const { readdirSync } = require('node:fs') as typeof import('node:fs')
      if (existsSync(dir) && readdirSync(dir).some((e) => e.startsWith('chromium'))) {
        chromiumFound = true
        break
      }
    } catch {}
  }

  // Check server health unless --offline
  type DoctorGatewayCapabilities = {
    fallbackOrder?: string[]
    slots?: Record<
      string,
      {
        tier?: string
        model?: string | null
        mode?: string
        available?: boolean
        isRuleBasedFallback?: boolean
      }
    >
    offlineModels?: {
      installedRuntimes?: Array<{ id: string; installed: boolean }>
      onDiskModels?: Array<{ name: string; format?: string; source?: string }>
    }
  }
  let serverReachable = false
  let serverDetail = 'skipped (--offline)'
  let gatewayCapabilities: DoctorGatewayCapabilities | null = null
  if (!offline) {
    try {
      const res = await deps.apiFetch('/healthz')
      serverReachable = res.ok
      serverDetail = res.ok ? `reachable (${deps.apiUrl()})` : `status ${res.status}`
      if (serverReachable) {
        try {
          const capRes = await deps.apiFetch('/gateway/capabilities')
          if (capRes.ok) {
            gatewayCapabilities = (await capRes.json()) as DoctorGatewayCapabilities
          }
        } catch {}
      }
    } catch {
      serverDetail = 'not reachable (run: mira serve)'
    }
  }

  // Check .env presence (never print secrets); ignore placeholder if env var overrides it
  const envFileExists = existsSync(join(process.cwd(), '.env'))
  let placeholderToken = false
  if (envFileExists && !process.env.MIRA_TOKEN?.trim()) {
    try {
      placeholderToken = readFileSync(join(process.cwd(), '.env'), 'utf-8')
        .split(/\r?\n/)
        .some((line) =>
          /^\s*MIRA_TOKEN\s*=\s*['"]?change-me-to-a-long-random-secret['"]?\s*$/.test(line),
        )
    } catch {}
  }

  const totalRamGb = Math.round((totalmem() / (1024 * 1024 * 1024)) * 10) / 10
  const hasContainer = Boolean(dockerVer || podmanVer)
  const profile =
    hasContainer && chromiumFound && Boolean(rgVer) && Boolean(gitVer) && totalRamGb >= 14
      ? 'full'
      : isTermux || totalRamGb < 8 || (!chromiumFound && !hasContainer)
        ? 'lite'
        : 'standard'

  const caps = gatewayCapabilities as DoctorGatewayCapabilities | null
  const chatSlot = caps?.slots?.chat
  const embedSlot = caps?.slots?.embed
  const installedOfflineBins =
    caps?.offlineModels?.installedRuntimes
      ?.filter((r) => r.installed)
      .map((r) => r.id) ?? []
  const onDiskModelCount = caps?.offlineModels?.onDiskModels?.length ?? 0
  const capabilityDetail = caps
    ? [
        chatSlot
          ? `chat=${chatSlot.tier ?? 'unknown'}:${chatSlot.model ?? 'none'} (${chatSlot.mode ?? (chatSlot.isRuleBasedFallback ? 'rule-based' : 'llm')})`
          : null,
        embedSlot
          ? `embed=${embedSlot.available ? (embedSlot.model ?? embedSlot.tier ?? 'ready') : (embedSlot.mode ?? 'unavailable')}`
          : null,
        installedOfflineBins.length > 0 ? `offline-bins=${installedOfflineBins.join(',')}` : null,
        onDiskModelCount > 0 ? `on-disk-models=${onDiskModelCount}` : null,
      ]
        .filter(Boolean)
        .join('; ') || 'reported'
    : offline
      ? 'skipped (--offline)'
      : serverReachable
        ? 'unavailable (auth required or unsupported)'
        : 'server not reachable'

  const checks = [
    { name: 'bun', level: 'required', ok: Boolean(bunVer), detail: bunVer ?? 'not found' },
    { name: 'git', level: 'required', ok: Boolean(gitVer), detail: gitVer ?? 'not found' },
    {
      name: 'disk',
      level: 'required',
      ok: freeDiskGb === null ? true : freeDiskGb >= 2,
      detail: freeDiskGb === null ? 'unknown' : `${freeDiskGb} GB free`,
    },
    { name: 'ripgrep (rg)', level: 'recommended', ok: Boolean(rgVer), detail: rgVer ?? 'not found' },
    {
      name: 'playwright-chromium',
      level: 'recommended',
      ok: chromiumFound,
      detail: chromiumFound ? 'installed' : 'not found (fetch fallback)',
    },
    {
      name: 'auth token',
      level: 'recommended',
      ok: hasToken && !placeholderToken,
      detail:
        hasToken && !placeholderToken
          ? 'configured'
          : placeholderToken
            ? 'placeholder value in .env'
            : 'unset (run: mira login --token ...)',
    },
    {
      name: 'container runtime',
      level: 'optional',
      ok: hasContainer,
      detail: dockerVer ? `docker ${dockerVer}` : podmanVer ? podmanVer : 'none',
    },
    {
      name: 'local models',
      level: 'optional',
      ok: localModels.length > 0,
      detail: localModels.length > 0 ? localModels.join(', ') : 'none active',
    },
    {
      name: 'mira server',
      level: 'optional',
      ok: serverReachable,
      detail: serverDetail,
    },
    {
      name: 'gateway capabilities',
      level: 'optional',
      ok: Boolean(gatewayCapabilities && chatSlot && !chatSlot.isRuleBasedFallback),
      detail: capabilityDetail,
    },
  ]

  const requiredIssues = checks.filter((c) => c.level === 'required' && !c.ok).length
  const recommendedMissing = checks.filter((c) => c.level === 'recommended' && !c.ok).length
  const report = {
    ok: requiredIssues === 0 && (!strict || recommendedMissing === 0),
    platform: platformLabel,
    arch: arch(),
    totalRamGb,
    freeDiskGb,
    profile,
    sandbox,
    localModels,
    gatewayCapabilities,
    checks,
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`Mira Doctor — ${platformLabel} (${arch()}), ${totalRamGb} GB RAM`)
    console.log(`Adaptive profile: ${profile.toUpperCase()} (sandbox=${String(sandbox.preferredProvider)})\n`)
    for (const c of checks) {
      const icon = c.ok ? '✓' : c.level === 'required' ? '✗' : '○'
      console.log(`  [${icon}] ${c.name}: ${c.detail}`)
    }
    console.log(
      `\nSummary: ${requiredIssues} required issue(s), ${recommendedMissing} recommended missing.`,
    )
  }

  if (!report.ok) process.exit(1)
}
