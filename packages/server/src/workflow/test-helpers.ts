/** Test-only: runs the container bootstrap as a local subprocess, shaped like a WorkflowStream. */
import type { WorkflowStream } from './container.js'
import { WORKFLOW_BOOTSTRAP } from './client-source.js'

/** Real subprocess running the container-side bootstrap, adapted to SandboxRpcStream. */
export function localStream(): WorkflowStream {
  const proc = Bun.spawn([process.execPath, '-e', WORKFLOW_BOOTSTRAP], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const outH = new Set<(l: string) => void>()
  const errH = new Set<(l: string) => void>()
  const pump = async (rs: ReadableStream<Uint8Array>, hs: Set<(l: string) => void>) => {
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of rs as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        for (const h of hs) h(line)
      }
    }
  }
  void pump(proc.stdout as ReadableStream<Uint8Array>, outH)
  void pump(proc.stderr as ReadableStream<Uint8Array>, errH)
  return {
    writeLine: (l) => {
      proc.stdin.write(l + '\n')
      proc.stdin.flush()
    },
    onLine: (h) => (outH.add(h), () => outH.delete(h)),
    onErrorLine: (h) => (errH.add(h), () => errH.delete(h)),
    close: async () => {
      proc.kill()
      return proc.exited
    },
    exited: proc.exited,
    containerName: 'local-test',
  }
}
