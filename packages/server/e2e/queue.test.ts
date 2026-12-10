// E2E: message queue. Without a provider key the prompt preflight returns 400 NO_API_KEY.
/** E2E: queue-while-streaming — messages queue during a turn, drain as chained turns */
import { describe, test, beforeAll, afterAll, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 4790
const BASE = `http://localhost:${PORT}`
const TOKEN = 'test-queue-token'
const AUTH = { Authorization: `Bearer ${TOKEN}` }
let serverProc: ReturnType<typeof Bun.spawn> | null = null
let queueTempDir = ''

beforeAll(async () => {
  const { resolveBunBinary } = await import('../../shared/src/utils/paths.js')
  const BUN_BIN = resolveBunBinary()
  queueTempDir = mkdtempSync(join(tmpdir(), 'mira-queue-e2e-'))
  const {
    MIRA_TOKEN: _mt,
    MIRA_API_KEYS: _mak,
    NVIDIA_API_KEY: _nv,
    OPENROUTER_API_KEY: _or,
    ANTHROPIC_API_KEY: _an,
    OPENAI_API_KEY: _oa,
    GOOGLE_API_KEY: _gg,
    GEMINI_API_KEY: _gm,
    ...cleanEnv
  } = process.env as Record<string, string | undefined>
  serverProc = Bun.spawn([BUN_BIN, 'src/index.ts'], {
    cwd: import.meta.dir + '/..',
    env: {
      ...cleanEnv,
      HOME: queueTempDir,
      XDG_CONFIG_HOME: queueTempDir,
      MIRA_DIR: join(queueTempDir, '.mira'),
      PORT: String(PORT),
      MIRA_DB: join(queueTempDir, 'mira-e2e-queue.db'),
      MIRA_TOKEN: TOKEN,
      // Isolate from ~/.mira/mira.env so TOKEN is the actual required bearer.
      MIRA_NO_AUTOPROVISION: '1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return
    } catch {}
    await Bun.sleep(250)
  }
  throw new Error('queue e2e server never became healthy')
}, 90_000)

afterAll(async () => {
  try {
    serverProc?.kill()
    if (serverProc) await Promise.race([serverProc.exited, Bun.sleep(2000)])
  } catch {}
  if (queueTempDir) {
    try {
      rmSync(queueTempDir, { recursive: true, force: true })
    } catch {}
  }
})

describe('message queue', () => {
  test('queue → list → clear roundtrip + chained turn drains', async () => {
    const session = await (
      await fetch(`${BASE}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...AUTH },
        body: JSON.stringify({ title: 'queue-test' }),
      })
    ).json()

    // Queue two while idle (valid — they run on next/chain turns)
    const q1 = await (
      await fetch(`${BASE}/session/${session.id}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...AUTH },
        body: JSON.stringify({ prompt: 'first queued' }),
      })
    ).json()
    expect(q1.position).toBe(1)
    await fetch(`${BASE}/session/${session.id}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ prompt: 'second queued' }),
    })
    expect(
      await (await fetch(`${BASE}/session/${session.id}/queue`, { headers: AUTH })).json(),
    ).toEqual(['first queued', 'second queued'])

    // Start a real turn — with real gateway may error if no key, else drains queue
    const promptRes = await fetch(`${BASE}/session/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ prompt: 'kickoff' }),
    })
    const promptBody = await promptRes.text()
    // No key: preflight rejects with 400 NO_API_KEY JSON (or the stream carries an error event).
    const promptHadError =
      (promptRes.status === 400 && promptBody.includes('NO_API_KEY')) ||
      promptBody.includes('event: error')

    // Allow chained turn to start (if gateway succeeded)
    await Bun.sleep(1500)
    const remaining = (await (
      await fetch(`${BASE}/session/${session.id}/queue`, { headers: AUTH })
    ).json()) as string[]
    if (promptHadError) {
      // Real gateway without key: no drain, queue intact
      expect(remaining).toEqual(['first queued', 'second queued'])
    } else {
      expect(remaining).toEqual(['second queued'])
    }

    // Clear rest
    const cleared = await (
      await fetch(`${BASE}/session/${session.id}/queue`, { method: 'DELETE', headers: AUTH })
    ).json()
    expect(cleared.cleared).toBe(promptHadError ? 2 : 1)

    // If drained, chained turn persisted its own user+assistant messages
    if (!promptHadError) {
      const msgs = (await (
        await fetch(`${BASE}/session/${session.id}/message`, { headers: AUTH })
      ).json()) as Array<{
        role?: string
        parts?: Array<{ type?: string; text?: string }>
      }>
      const userTexts = msgs
        .filter((m) => m.role === 'user')
        .flatMap((m) => (m.parts ?? []).filter((p) => p.type === 'text').map((p) => p.text))
      expect(userTexts).toContain('first queued')
    }
  }, 45_000)
})
