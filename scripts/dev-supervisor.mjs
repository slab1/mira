import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(__dirname, '..')

const STALE_PATTERNS = [
  'packages/web/node_modules/.bin/vite',
  'packages/tui/node_modules/.bin/vite',
  'node_modules/.bin/vite',
  'node_modules/vite/bin/vite.js',
  'packages/cli/node_modules/.bin/tsc --watch',
  './scripts/dev-watch.ts',
  'src/index.ts --port=4096',
  'packages/server/src/index.ts',
  'turbo dev --continue',
]

function getAncestorPids() {
  const ancestors = new Set([process.pid])
  let cur = process.ppid
  for (let i = 0; i < 16 && cur > 1; i++) {
    ancestors.add(cur)
    try {
      const stat = readFileSync(`/proc/${cur}/stat`, 'utf8')
      const rparen = stat.lastIndexOf(')')
      const rest = stat.slice(rparen + 2).split(' ')
      const ppid = Number(rest[1])
      if (!Number.isFinite(ppid) || ppid <= 1 || ancestors.has(ppid)) break
      cur = ppid
    } catch {
      break
    }
  }
  return ancestors
}

function findStaleDevPids() {
  const skip = getAncestorPids()
  const found = []
  let entries = []
  try {
    entries = readdirSync('/proc')
  } catch {
    return found
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (skip.has(pid)) continue
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
      if (!cmdline) continue
      if (cmdline.includes('vite build')) continue
      if (STALE_PATTERNS.some((pat) => cmdline.includes(pat))) {
        found.push(pid)
      }
    } catch {
      // process exited or unreadable
    }
  }
  return found
}

async function cleanupStaleDevProcesses() {
  const stale = findStaleDevPids()
  if (stale.length === 0) return
  for (const pid of stale) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  await new Promise((r) => setTimeout(r, 350))
  for (const pid of stale) {
    try {
      process.kill(pid, 0)
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}

function resetPortFiles() {
  for (const rel of ['.mira/port', 'packages/server/.mira/port']) {
    try {
      const p = join(ROOT_DIR, rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, '4096', 'utf8')
    } catch {}
  }
}

async function main() {
  await cleanupStaleDevProcesses()
  resetPortFiles()

  const turboCandidate = resolve(ROOT_DIR, 'node_modules/.bin/turbo')
  const webViteCandidate = resolve(ROOT_DIR, 'packages/web/node_modules/.bin/vite')
  if (!existsSync(turboCandidate) || !existsSync(webViteCandidate)) {
    console.log('[dev-supervisor] missing workspace binaries (turbo/vite) — running bun install…')
    const { spawnSync } = await import('node:child_process')
    const res = spawnSync('bun', ['install', '--frozen-lockfile'], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: process.env,
    })
    if (res.status !== 0 && (!existsSync(turboCandidate) || !existsSync(webViteCandidate))) {
      spawnSync('bun', ['install'], {
        cwd: ROOT_DIR,
        stdio: 'inherit',
        env: process.env,
      })
    }
  }
  const turboBin = existsSync(turboCandidate) ? turboCandidate : 'turbo'

  const MAX_CONSECUTIVE_CRASHES = 5
  const HEALTHY_UPTIME_MS = 60_000
  let shuttingDown = false
  let activeChild = null
  let consecutiveCrashes = 0

  const terminate = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    if (activeChild?.pid) {
      try {
        process.kill(-activeChild.pid, signal)
      } catch {
        try {
          activeChild.kill(signal)
        } catch {}
      }
    }
  }

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      terminate(sig)
      setTimeout(() => {
        if (activeChild?.pid) {
          try {
            process.kill(-activeChild.pid, 'SIGKILL')
          } catch {}
        }
        process.exit(0)
      }, 1500).unref()
    })
  }

  const startChild = async () => {
    if (shuttingDown) return
    const startedAt = Date.now()
    const child = spawn(
      turboBin,
      ['dev', '--continue', '--env-mode=loose', '--filter=@mira/web', '--filter=@mira/server'],
      {
        cwd: ROOT_DIR,
        stdio: 'inherit',
        detached: true,
        env: { ...process.env, MIRA_DEV_MODE: process.env.MIRA_DEV_MODE ?? '1' },
      },
    )
    activeChild = child

    child.on('exit', async (code, signal) => {
      if (shuttingDown) {
        process.exit(code ?? 0)
        return
      }
      const uptime = Date.now() - startedAt
      if (uptime >= HEALTHY_UPTIME_MS) {
        consecutiveCrashes = 0
      } else {
        consecutiveCrashes += 1
      }
      if (consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
        console.error(
          `[dev-supervisor] dev stack exited ${consecutiveCrashes} times rapidly (code=${code ?? 'null'}, signal=${signal ?? 'none'}); stopping auto-restart.`,
        )
        process.exit(code || 1)
        return
      }
      const delayMs = Math.min(15_000, 1000 * 2 ** (consecutiveCrashes - 1))
      console.warn(
        `[dev-supervisor] dev stack exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}); restarting in ${delayMs}ms (attempt ${consecutiveCrashes}/${MAX_CONSECUTIVE_CRASHES})`,
      )
      await new Promise((r) => setTimeout(r, delayMs))
      if (!shuttingDown) {
        await cleanupStaleDevProcesses()
        resetPortFiles()
        void startChild()
      }
    })
  }

  void startChild()
}

void main()
