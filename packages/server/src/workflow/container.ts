/**
 * Dedicated, mount-less container launcher for run_workflow.
 *
 * Why not the warm session pool: warm sessions always bind-mount a workspace. A
 * workflow container must see NO host files, so this builds its own argv. The argv is
 * a pure function so tests can assert the isolation flags without a container runtime.
 * Fail closed: no usable runtime, an unpinned image under strict mode, or a failed
 * start means the workflow does not run. There is deliberately no host fallback.
 */
import { randomUUID } from 'node:crypto'
import { isProduction } from '../auth/dev-mode.js'
import {
  defaultRuntimeProbe,
  EXECUTION_PROFILES,
  validateContainerImage,
} from '../sandbox/isolation.js'
import type { SandboxRpcStream } from '../sandbox/provider.js'
import { whichLive } from '../util/which.js'
import { WORKFLOW_COMMAND } from './client-source.js'

export const WORKFLOW_DEFAULT_IMAGE = 'oven/bun:1.4.0-alpine'

/**
 * Manual install guidance only. Mira never installs a container runtime itself: doing so
 * needs root and changes the host's security posture, so the user must do it deliberately.
 */
export function containerInstallHint(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case 'darwin':
      return 'Install Docker Desktop (https://docs.docker.com/desktop/setup/install/mac-install/) or `brew install podman && podman machine init && podman machine start`, then retry.'
    case 'win32':
      return 'Install Docker Desktop with the WSL2 backend (https://docs.docker.com/desktop/setup/install/windows-install/), then retry.'
    case 'linux':
      return 'Install Docker Engine (https://docs.docker.com/engine/install/) or Podman (`sudo apt install podman` / `sudo dnf install podman`), make sure the daemon is running, then retry.'
    default:
      return 'Install Docker or Podman for your platform and make sure it is running, then retry.'
  }
}

export class WorkflowContainerError extends Error {
  constructor(
    readonly code: 'RUNTIME_UNAVAILABLE' | 'IMAGE_REJECTED' | 'START_FAILED',
    message: string,
  ) {
    super(message)
    this.name = 'WorkflowContainerError'
  }
}

export function buildWorkflowContainerArgv(o: {
  runtime: 'docker' | 'podman'
  name: string
  image: string
}): string[] {
  const limits = EXECUTION_PROFILES['isolated-experiment'].limits
  return [
    o.runtime,
    'run',
    '-i',
    '--rm',
    '--init',
    '--name',
    o.name,
    '--label',
    'mira.workflow=1',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--ipc=none',
    '--network',
    'none',
    '--user',
    '65534:65534',
    '--memory',
    limits.memory ?? '4g',
    '--cpus',
    limits.cpus ?? '2',
    '--pids-limit',
    String(limits.pids ?? 512),
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '-e',
    'HOME=/tmp',
    '-w',
    '/tmp',
    o.image,
    ...WORKFLOW_COMMAND,
  ]
}

export function resolveWorkflowRuntime(
  probe: (runtime: string) => { ok: boolean; reason?: string } = defaultRuntimeProbe,
): 'docker' | 'podman' {
  const found = (['docker', 'podman'] as const).find((r) => whichLive(r))
  if (!found) {
    throw new WorkflowContainerError(
      'RUNTIME_UNAVAILABLE',
      'no docker or podman runtime found; workflows never run on the host',
    )
  }
  const res = probe(found)
  if (!res.ok) {
    throw new WorkflowContainerError('RUNTIME_UNAVAILABLE', res.reason ?? `${found} is not healthy`)
  }
  return found
}

export function resolveWorkflowImage(env: NodeJS.ProcessEnv = process.env): string {
  const image = (env.MIRA_WORKFLOW_IMAGE ?? WORKFLOW_DEFAULT_IMAGE).trim()
  const strict =
    isProduction(env) || env.MIRA_SANDBOX_STRICT === '1' || env.MIRA_SANDBOX_REQUIRE_DIGEST === '1'
  try {
    validateContainerImage(image, strict, 'isolated-experiment')
  } catch (err) {
    throw new WorkflowContainerError(
      'IMAGE_REJECTED',
      err instanceof Error ? err.message : String(err),
    )
  }
  return image
}

export type WorkflowStream = SandboxRpcStream & { exited: Promise<number>; containerName: string }

/** Start the container and expose its stdio as a line stream. Throws WorkflowContainerError. */
export function openWorkflowContainerStream(opts?: {
  runtime?: 'docker' | 'podman'
  image?: string
}): WorkflowStream {
  const runtime = opts?.runtime ?? resolveWorkflowRuntime()
  const image = opts?.image ?? resolveWorkflowImage()
  const name = `mira-wf-${randomUUID().slice(0, 12)}`
  const argv = buildWorkflowContainerArgv({ runtime, name, image })
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(argv, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { PATH: process.env.PATH ?? '' },
    })
  } catch (err) {
    throw new WorkflowContainerError(
      'START_FAILED',
      err instanceof Error ? err.message : String(err),
    )
  }
  const outH = new Set<(l: string) => void>()
  const errH = new Set<(l: string) => void>()
  const pump = async (
    rs: ReadableStream<Uint8Array> | number | undefined,
    hs: Set<(l: string) => void>,
  ) => {
    if (!rs || typeof rs === 'number') return
    const dec = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of rs as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true })
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          for (const h of hs) h(line)
        }
      }
      if (buf) for (const h of hs) h(buf)
    } catch {
      /* stream torn down */
    }
  }
  void pump(proc.stdout, outH)
  void pump(proc.stderr, errH)
  return {
    containerName: name,
    exited: proc.exited,
    writeLine(line: string) {
      const stdin = proc.stdin as { write(d: string): unknown; flush?: () => unknown } | undefined
      stdin?.write(line.endsWith('\n') ? line : `${line}\n`)
      stdin?.flush?.()
    },
    onLine: (h) => (outH.add(h), () => outH.delete(h)),
    onErrorLine: (h) => (errH.add(h), () => errH.delete(h)),
    async close() {
      try {
        ;(proc.stdin as { end?: () => unknown } | undefined)?.end?.()
      } catch {}
      try {
        proc.kill(15)
      } catch {}
      // Killing the CLI client does not always stop the container; remove it explicitly.
      try {
        Bun.spawnSync([runtime, 'rm', '-f', name], {
          stdout: 'ignore',
          stderr: 'ignore',
          timeout: 10_000,
          env: { PATH: process.env.PATH ?? '' },
        })
      } catch {}
      return await proc.exited
    },
  }
}
