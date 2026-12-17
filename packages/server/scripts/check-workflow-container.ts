/**
 * Manual check for docs/MPEE_GAP_ANALYSIS.md section 10. Needs a healthy Docker or Podman.
 * Uses the REAL container launcher and client, with a fake in-memory `read` tool, so no host
 * files are involved. Read-only on the host: it starts one short-lived container.
 *
 *   cd packages/server && bun scripts/check-workflow-container.ts
 *   MIRA_WORKFLOW_IMAGE=oven/bun:1.4.0-alpine bun scripts/check-workflow-container.ts
 */
import { WorkflowDispatcher, type DispatchExecute } from '../src/workflow/dispatcher'
import { runWorkflow } from '../src/workflow/runner'
import {
  openWorkflowContainerStream,
  resolveWorkflowImage,
  resolveWorkflowRuntime,
  WorkflowContainerError,
} from '../src/workflow/container'

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []
const add = (name: string, ok: boolean, detail = '') => {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const exec: DispatchExecute = async (tool, args) => {
  if (tool === 'read') return { content: `fake contents of ${(args as { path: string }).path}` }
  throw new Error(`unexpected tool ${tool}`)
}

// `--expect-runtime-unhealthy`: step 4 of the docs check. Run it after stopping the daemon; it
// passes only if the launcher refuses to start anything.
if (process.argv.includes('--expect-runtime-unhealthy')) {
  try {
    const rt = resolveWorkflowRuntime()
    openWorkflowContainerStream({
      runtime: rt,
      image: resolveWorkflowImage({ NODE_ENV: 'development' }),
    })
    add('stopped daemon fails closed', false, 'a container stream was opened')
  } catch (e) {
    add(
      'stopped daemon fails closed (WORKFLOW_CONTAINER_UNAVAILABLE path)',
      e instanceof WorkflowContainerError && e.code === 'RUNTIME_UNAVAILABLE',
      e instanceof Error ? e.message.slice(0, 160) : String(e),
    )
  }
  process.exit(checks.every((c) => c.ok) ? 0 : 1)
}

const runtime = resolveWorkflowRuntime()
const image = process.env.MIRA_WORKFLOW_IMAGE
  ? resolveWorkflowImage()
  : resolveWorkflowImage({ NODE_ENV: 'development' })
console.log(`runtime=${runtime} image=${image}\n`)

// 1+3. trivial workflow returns; the container runs `bun -e` on a read-only root with noexec /tmp.
// The script also probes isolation from inside and stays alive ~4s so we can inspect it.
const script = `
  const probe = {}
  try { await fetch('http://1.1.1.1', { signal: AbortSignal.timeout(2000) }); probe.network = 'REACHABLE' }
  catch { probe.network = 'blocked' }
  try { await Bun.write('/etc/mira-probe', 'x'); probe.rootWrite = 'WRITABLE' } catch { probe.rootWrite = 'read-only' }
  try { probe.mounts = (await Bun.file('/proc/self/mountinfo').text()).split('\\n').filter(l => /\\s(\\/workspace|\\/home|\\/Users|\\/host)/.test(l)).length } catch { probe.mounts = 'unknown' }
  const r = await tools.read({ path: 'a.txt' })
  await new Promise((res) => setTimeout(res, 8000))
  return { probe, read: r.content, uid: process.getuid?.() }`

const stream = openWorkflowContainerStream({ runtime, image })
const dispatcher = new WorkflowDispatcher({ execute: exec })
const running = runWorkflow({ stream, dispatcher, script, totalTimeoutMs: 60_000 })

// 2. inspect the live container while the script sleeps
// docker run can take a few seconds to create the container (first start on a cold runner), so
// poll until it exists rather than guessing a delay.
let inspect = Bun.spawnSync([runtime, 'inspect', stream.containerName])
for (let i = 0; i < 40 && inspect.exitCode !== 0; i++) {
  await Bun.sleep(250)
  inspect = Bun.spawnSync([runtime, 'inspect', stream.containerName])
}
if (inspect.exitCode !== 0) {
  add('docker inspect running container', false, inspect.stderr.toString().trim().slice(0, 200))
} else {
  const c = JSON.parse(inspect.stdout.toString())[0]
  const hc = c.HostConfig
  const mounts = (c.Mounts ?? []) as unknown[]
  add('no bind/volume mounts', mounts.length === 0, `Mounts=${JSON.stringify(mounts)}`)
  add('network none', hc.NetworkMode === 'none', `NetworkMode=${hc.NetworkMode}`)
  add('read-only root filesystem', hc.ReadonlyRootfs === true)
  add(
    'all capabilities dropped',
    (hc.CapDrop ?? []).map(String).some((x: string) => x.toUpperCase() === 'ALL'),
    `CapDrop=${JSON.stringify(hc.CapDrop)}`,
  )
  add(
    'no-new-privileges',
    (hc.SecurityOpt ?? []).some((x: string) => x.startsWith('no-new-privileges')),
    `SecurityOpt=${JSON.stringify(hc.SecurityOpt)}`,
  )
  add('unprivileged user', String(c.Config?.User) === '65534:65534', `User=${c.Config?.User}`)
  add('not privileged', hc.Privileged !== true)
  add(
    '/tmp is tmpfs noexec',
    JSON.stringify(hc.Tmpfs ?? {}).includes('noexec'),
    JSON.stringify(hc.Tmpfs),
  )
}

const res = await running
if (!res.ok) {
  add(
    'workflow returns (bun -e works on read-only root)',
    false,
    `${res.code}: ${res.message}\nstderr: ${res.stderr.slice(0, 500)}`,
  )
} else {
  add('workflow returns (bun -e works on read-only root)', true)
  const v = res.result as { probe: Record<string, unknown>; read: string; uid: number }
  add('tools proxy works (fake read)', v.read === 'fake contents of a.txt')
  add('container cannot reach the network', v.probe.network === 'blocked', String(v.probe.network))
  add(
    'container root is not writable',
    v.probe.rootWrite === 'read-only',
    String(v.probe.rootWrite),
  )
  add('no host paths mounted (mountinfo)', v.probe.mounts === 0, String(v.probe.mounts))
  add('runs as uid 65534', v.uid === 65534, String(v.uid))
  add('audit evidence recorded', res.evidence.length === 1 && res.evidence[0].tool === 'read')
}

// 4. runtime unavailable fails closed (simulated by an empty PATH; to test a stopped daemon,
//    run `docker stop`/quit Docker Desktop and call a workflow from Mira instead).
const savedPath = process.env.PATH
process.env.PATH = '/nonexistent'
try {
  openWorkflowContainerStream({ image })
  add('missing runtime fails closed', false, 'opened a stream without a runtime')
} catch (e) {
  add(
    'missing runtime fails closed',
    e instanceof WorkflowContainerError,
    e instanceof Error ? e.message : String(e),
  )
} finally {
  process.env.PATH = savedPath
}

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length) {
  console.log(
    'Do NOT enable MIRA_WORKFLOWS=1. Failing checks:\n' +
      failed.map((f) => `- ${f.name}: ${f.detail}`).join('\n'),
  )
  process.exit(1)
}
console.log(
  'Container isolation checks passed. Step 4 for a stopped daemon is still manual (see docs section 10).',
)
