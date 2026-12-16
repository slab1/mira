import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OciWarmSandboxSession } from './session-manager'
import type { SandboxSessionSpec } from './provider'

function fakeRuntime(body: string): { runtime: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-exited-'))
  const runtime = join(dir, 'fake-runtime')
  writeFileSync(runtime, `#!/bin/sh\n${body}\n`)
  chmodSync(runtime, 0o755)
  return { runtime, cwd: dir }
}

function session(runtime: string, cwd: string): OciWarmSandboxSession {
  const spec = {
    workspaceId: 'w',
    image: 'img',
    workingDirectory: cwd,
    allowedHosts: [],
  } as unknown as SandboxSessionSpec
  return new OciWarmSandboxSession(spec, runtime, 'sess-1')
}

describe('SandboxRpcStream.exited', () => {
  test('resolves with the exit code when the process ends on its own', async () => {
    const { runtime, cwd } = fakeRuntime('exit 7')
    const stream = session(runtime, cwd).openRpcStream({ command: ['x'] })
    expect(stream.exited).toBeDefined()
    expect(await stream.exited).toBe(7)
  })

  test('resolves after close() ends a long-lived process', async () => {
    const { runtime, cwd } = fakeRuntime('cat >/dev/null')
    const stream = session(runtime, cwd).openRpcStream({ command: ['x'] })
    await stream.close()
    expect(typeof (await stream.exited)).toBe('number')
  })
})
