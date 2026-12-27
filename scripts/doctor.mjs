#!/usr/bin/env node
/**
 * scripts/doctor.mjs — Cross-platform environment check & adaptive profile guide for Mira.
 *
 * Works on Windows (PowerShell/CMD), WSL, macOS, Linux, and Android/Termux.
 * Never prints secret values — only reports whether required keys are configured.
 *
 * Usage:
 *   bun run doctor           # human-readable report
 *   node scripts/doctor.mjs --json    # machine-readable JSON output
 *   node scripts/doctor.mjs --strict  # exit 1 if any recommended item is missing
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const JSON_MODE = process.argv.includes('--json')
const STRICT = process.argv.includes('--strict')

const EXPECTED_BUN_PREFIX = '1.4.'
const MIN_FREE_GB = 2
const LOCAL_MODEL_ENDPOINTS = [
  { id: 'ollama', url: 'http://127.0.0.1:11434/api/tags' },
  { id: 'lmstudio', url: 'http://127.0.0.1:1234/v1/models' },
  { id: 'vllm', url: 'http://127.0.0.1:8000/v1/models' },
]

function detectPlatformInfo() {
  const plat = process.platform
  const env = process.env
  const isTermux = Boolean(env.TERMUX_VERSION || env.PREFIX?.includes('com.termux'))
  let isWsl = false
  if (plat === 'linux') {
    try {
      const release = os.release().toLowerCase()
      isWsl = release.includes('microsoft') || release.includes('wsl')
    } catch {}
  }
  const label = isTermux
    ? 'android-termux'
    : isWsl
      ? 'windows-wsl'
      : plat === 'win32'
        ? 'windows'
        : plat === 'darwin'
          ? 'macos'
          : 'linux'
  return { plat, isTermux, isWsl, label, arch: process.arch }
}

function quoteWinArg(a) {
  // Keep cmd.exe-safe: only quote when the arg has characters the shell would
  // otherwise interpret. Used solely for the Windows shell fallback below.
  return /^[A-Za-z0-9_./:=@+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '')}"`
}

function commandVersion(bin, args = ['--version']) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }
  try {
    const out = execFileSync(bin, args, opts).trim()
    return out.split(/\r?\n/)[0] || 'ok'
  } catch {
    // Windows: tools installed through npm (e.g. `bun`) are .cmd/.ps1 shims that
    // execFileSync cannot launch directly (ENOENT, and .cmd raises EINVAL). Fall
    // back to the shell, which resolves the shim from PATH. Passing a single
    // command string (no args array) avoids Node's args+shell deprecation warning.
    if (process.platform === 'win32') {
      try {
        const cmd = [bin, ...args].map(quoteWinArg).join(' ')
        const out = execFileSync(cmd, { ...opts, shell: true }).trim()
        return out.split(/\r?\n/)[0] || 'ok'
      } catch {
        return null
      }
    }
    return null
  }
}

function checkFreeDiskGb(targetDir) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(targetDir)
      return Number(((BigInt(st.bavail) * BigInt(st.bsize)) / (1024n * 1024n * 1024n)).toString())
    }
  } catch {}
  return null
}

function findPlaywrightChromium() {
  const home = os.homedir()
  const candidates = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, '.cache', 'ms-playwright'),
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
  ].filter(Boolean)

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) continue
      const entries = fs.readdirSync(dir)
      if (entries.some((e) => e.startsWith('chromium'))) {
        return dir
      }
    } catch {}
  }
  return null
}

function parseEnvText(text, keys) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=')
    if (idx === -1) continue
    const k = trimmed.slice(0, idx).trim()
    const v = trimmed
      .slice(idx + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '')
    // First writer wins — callers load higher-precedence sources first.
    if (k && !keys.has(k)) keys.set(k, v)
  }
}

function readEnvStatus() {
  const keys = new Map()
  const envPath = path.join(ROOT, '.env')
  const exists = fs.existsSync(envPath)
  if (exists) {
    try {
      parseEnvText(fs.readFileSync(envPath, 'utf8'), keys)
    } catch {}
  }
  // The server reads its config from ~/.mira/mira.env (or MIRA_DIR /
  // XDG_CONFIG_HOME), not the repo .env. Check those too so token/provider
  // detection reflects what a running Mira instance actually uses.
  const miraEnvPaths = [
    process.env.MIRA_DIR?.trim() ? path.join(process.env.MIRA_DIR.trim(), 'mira.env') : null,
    process.env.XDG_CONFIG_HOME?.trim()
      ? path.join(process.env.XDG_CONFIG_HOME.trim(), 'mira', 'mira.env')
      : null,
    path.join(os.homedir(), '.mira', 'mira.env'),
  ].filter(Boolean)
  let miraEnvExists = false
  for (const p of miraEnvPaths) {
    try {
      if (fs.existsSync(p)) {
        miraEnvExists = true
        parseEnvText(fs.readFileSync(p, 'utf8'), keys)
      }
    } catch {}
  }
  const get = (k) => (process.env[k] ?? keys.get(k) ?? '').trim()
  const miraToken = get('MIRA_TOKEN')
  const hasRealMiraToken = Boolean(miraToken && miraToken !== 'change-me-to-a-long-random-secret')
  const providerKeys = [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'GROQ_API_KEY',
    'DEEPSEEK_API_KEY',
    'NVIDIA_API_KEY',
  ].filter((k) => Boolean(get(k)))
  return {
    envFileExists: exists,
    miraEnvExists,
    hasRealMiraToken,
    placeholderToken: miraToken === 'change-me-to-a-long-random-secret',
    configuredProviderKeys: providerKeys,
    sandboxEnabled: get('MIRA_SANDBOX') === '1',
    hasSlackTokens: Boolean(get('SLACK_BOT_TOKEN') && get('SLACK_APP_TOKEN')),
    hasSlackRelayToken: Boolean(get('MIRA_SLACK_RELAY_TOKEN') || get('MIRA_API_KEY')),
  }
}

async function probeLocalModels() {
  const found = []
  await Promise.all(
    LOCAL_MODEL_ENDPOINTS.map(async ({ id, url }) => {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 500)
      try {
        const res = await fetch(url, { signal: ctrl.signal })
        if (res.ok) found.push(id)
      } catch {
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  return found.sort()
}

function installHint(platformLabel, item) {
  const hints = {
    'android-termux': {
      bun: 'curl -fsSL https://bun.sh/install | bash',
      git: 'pkg install -y git',
      rg: 'pkg install -y ripgrep',
      python3: 'pkg install -y python',
      gh: 'pkg install -y gh',
      playwright: 'Optional on Termux — skip with: ./scripts/install.sh --skip-browsers',
      docker: 'Not needed on Termux — use cloud sandbox or lite profile',
    },
    windows: {
      bun: 'powershell -c "irm bun.sh/install.ps1 | iex"',
      git: 'winget install --id Git.Git -e',
      rg: 'winget install --id BurntSushi.ripgrep.MSVC -e',
      python3: 'winget install --id Python.Python.3.12 -e',
      gh: 'winget install --id GitHub.cli -e',
      playwright: 'bunx playwright install chromium',
      docker: 'winget install --id Docker.DockerDesktop -e',
    },
    macos: {
      bun: 'curl -fsSL https://bun.sh/install | bash',
      git: 'xcode-select --install',
      rg: 'brew install ripgrep',
      python3: 'brew install python',
      gh: 'brew install gh',
      playwright: 'bunx playwright install chromium',
      docker: 'brew install --cask docker (or colima / podman)',
    },
    linux: {
      bun: 'curl -fsSL https://bun.sh/install | bash',
      git: 'sudo apt-get install -y git (or run ./scripts/install.sh --with-system)',
      rg: 'sudo apt-get install -y ripgrep (or run ./scripts/install.sh --with-system)',
      python3: 'sudo apt-get install -y python3',
      gh: 'sudo apt-get install -y gh',
      playwright: 'bunx playwright install --with-deps chromium',
      docker: 'Install Docker Engine or Podman (optional for local dev)',
    },
  }
  const bucket =
    platformLabel === 'windows-wsl' ? hints.linux : (hints[platformLabel] ?? hints.linux)
  return bucket[item] ?? ''
}

async function main() {
  const platform = detectPlatformInfo()
  const totalRamGb = Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10
  const freeDiskGb = checkFreeDiskGb(ROOT)

  const bun = commandVersion('bun', ['--version'])
  const node = process.version
  const git = commandVersion('git', ['--version'])
  const rg = commandVersion('rg', ['--version'])
  const docker = commandVersion('docker', ['info', '--format', '{{.ServerVersion}}'])
  const podman = commandVersion('podman', ['--version'])
  const bwrap = platform.plat === 'linux' ? commandVersion('bwrap', ['--version']) : null
  const python3 =
    commandVersion('python3', ['--version']) ?? commandVersion('python', ['--version'])
  const gh = commandVersion('gh', ['--version'])
  const chromiumDir = findPlaywrightChromium()
  const envStatus = readEnvStatus()
  const localModels = await probeLocalModels()

  const hasContainerRuntime = Boolean(docker || podman)
  const checks = [
    {
      name: 'bun',
      level: 'required',
      ok: Boolean(bun),
      warn: Boolean(bun && !bun.startsWith(EXPECTED_BUN_PREFIX)),
      detail: bun
        ? bun.startsWith(EXPECTED_BUN_PREFIX)
          ? bun
          : `${bun} (repo pins 1.4.x)`
        : 'not found',
      hint: bun ? '' : installHint(platform.label, 'bun'),
    },
    {
      name: 'node',
      level: 'required',
      ok: true,
      detail: node,
      hint: '',
    },
    {
      name: 'git',
      level: 'required',
      ok: Boolean(git),
      detail: git ?? 'not found (worktree isolation & diffs require git)',
      hint: git ? '' : installHint(platform.label, 'git'),
    },
    {
      name: 'disk',
      level: 'required',
      ok: freeDiskGb === null ? true : freeDiskGb >= MIN_FREE_GB,
      detail:
        freeDiskGb === null ? 'unable to query' : `${freeDiskGb} GB free (min ${MIN_FREE_GB} GB)`,
      hint:
        freeDiskGb !== null && freeDiskGb < MIN_FREE_GB
          ? 'Free disk space before running install.sh'
          : '',
    },
    {
      name: 'ripgrep (rg)',
      level: 'recommended',
      ok: Boolean(rg),
      detail: rg ?? 'not found (falls back to slower grep)',
      hint: rg ? '' : installHint(platform.label, 'rg'),
    },
    {
      name: 'playwright-chromium',
      level: 'recommended',
      ok: Boolean(chromiumDir),
      detail: chromiumDir
        ? `installed (${chromiumDir})`
        : 'not installed (browser uses fetch fallback)',
      hint: chromiumDir ? '' : installHint(platform.label, 'playwright'),
    },
    {
      name: 'docker/podman',
      level: 'optional',
      ok: hasContainerRuntime,
      detail: docker
        ? `docker ${docker}`
        : podman
          ? podman
          : 'not running (required only for MIRA_SANDBOX=1 & run_workflow)',
      hint: hasContainerRuntime ? '' : installHint(platform.label, 'docker'),
    },
    ...(platform.plat === 'linux'
      ? [
          {
            name: 'bubblewrap (bwrap)',
            level: 'optional',
            ok: Boolean(bwrap),
            detail: bwrap ?? 'not found (optional Linux sandbox backend)',
            hint: '',
          },
        ]
      : []),
    {
      name: 'gh (GitHub CLI)',
      level: 'optional',
      ok: Boolean(gh),
      detail: gh ?? 'not found (optional PR/branch automation)',
      hint: gh ? '' : installHint(platform.label, 'gh'),
    },
    {
      name: 'python3',
      level: 'optional',
      ok: Boolean(python3),
      detail: python3 ?? 'not found (optional helper scripts)',
      hint: python3 ? '' : installHint(platform.label, 'python3'),
    },
    {
      name: 'MIRA_TOKEN',
      level: 'recommended',
      ok: envStatus.hasRealMiraToken,
      detail: envStatus.hasRealMiraToken
        ? 'configured'
        : envStatus.placeholderToken
          ? 'placeholder value still set — run ./scripts/gen-mira-token.sh'
          : envStatus.envFileExists || envStatus.miraEnvExists
            ? 'MIRA_TOKEN unset in .env / ~/.mira/mira.env (ok only for local dev)'
            : 'no token yet — start Mira once (auto-creates ~/.mira/mira.env) or copy .env.example to .env',
      hint: envStatus.hasRealMiraToken
        ? ''
        : 'Start Mira once to auto-generate ~/.mira/mira.env, or run ./scripts/gen-mira-token.sh --append ~/.mira/mira.env',
    },
    {
      name: 'AI provider',
      level: 'recommended',
      ok: envStatus.configuredProviderKeys.length > 0 || localModels.length > 0,
      detail:
        envStatus.configuredProviderKeys.length > 0 || localModels.length > 0
          ? [
              envStatus.configuredProviderKeys.length
                ? `cloud keys: ${envStatus.configuredProviderKeys.length} set`
                : null,
              localModels.length ? `local: ${localModels.join(', ')}` : null,
            ]
              .filter(Boolean)
              .join(' | ')
          : 'no cloud API key or local model server detected',
      hint: 'Set a provider API key (in ~/.mira/mira.env or .env) OR start Ollama/LM Studio/vLLM locally',
    },
    ...(envStatus.hasSlackTokens && !envStatus.hasSlackRelayToken
      ? [
          {
            name: 'slack relay token',
            level: 'recommended',
            ok: false,
            detail: 'SLACK tokens set without MIRA_SLACK_RELAY_TOKEN or MIRA_API_KEY',
            hint: 'Set MIRA_SLACK_RELAY_TOKEN (preferred) to avoid reusing master MIRA_TOKEN',
          },
        ]
      : []),
  ]

  let profile = 'standard'
  let profileNotes = 'Balanced local setup — SQLite built-in, ready for cloud or local models.'
  if (hasContainerRuntime && chromiumDir && rg && git && totalRamGb >= 14) {
    profile = 'full'
    profileNotes =
      'Full workstation — container sandbox (MIRA_SANDBOX=1), Chromium, and fast search available.'
  } else if (platform.isTermux || totalRamGb < 8 || (!chromiumDir && !hasContainerRuntime)) {
    profile = 'lite'
    profileNotes =
      'Lite/adaptive mode — use SQLite, fetch fallback (or --skip-browsers), MIRA_BUN_BACKEND=symlink on Termux, and cloud API models.'
  }

  const requiredFailed = checks.filter((c) => c.level === 'required' && !c.ok)
  const recommendedFailed = checks.filter((c) => c.level === 'recommended' && !c.ok)

  if (JSON_MODE) {
    console.log(
      JSON.stringify(
        {
          platform: platform.label,
          arch: platform.arch,
          totalRamGb,
          freeDiskGb,
          profile,
          profileNotes,
          localModels,
          checks,
          ready: requiredFailed.length === 0,
        },
        null,
        2,
      ),
    )
  } else {
    console.log(`Mira Doctor — ${platform.label} (${platform.arch}), ${totalRamGb} GB RAM`)
    console.log(`Profile: ${profile.toUpperCase()} — ${profileNotes}\n`)
    for (const c of checks) {
      const icon = c.ok ? (c.warn ? '!' : '✓') : c.level === 'required' ? '✗' : '○'
      const tag = c.level === 'required' ? 'req' : c.level === 'recommended' ? 'rec' : 'opt'
      console.log(`  [${icon}] (${tag}) ${c.name}: ${c.detail}`)
      if (!c.ok && c.hint) {
        console.log(`         → ${c.hint}`)
      }
    }
    console.log(
      `\nSummary: ${requiredFailed.length} required issue(s), ${recommendedFailed.length} recommended item(s) missing.`,
    )
  }

  if (requiredFailed.length > 0) process.exit(1)
  if (STRICT && recommendedFailed.length > 0) process.exit(1)
}

main().catch((err) => {
  console.error('doctor failed:', err?.message ?? err)
  process.exit(1)
})
