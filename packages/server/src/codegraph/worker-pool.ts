/**
 * Off-Thread Worker Pool & Non-Blocking Task Queue (Gap 29)
 *
 * Keeps the main Bun event loop responsive for WebSocket streaming and HTTP
 * heartbeats by offloading CPU-heavy tasks (AST parsing, syntax validation,
 * batch vector embedding computation) to a bounded pool of background
 * `Worker` threads with:
 *  - FIFO task queuing with explicit concurrency cap (`maxWorkers`)
 *  - Per-task execution timeout & automatic crashed-worker replacement
 *  - Transferable `ArrayBuffer` zero-copy returns for Float32 embeddings
 *  - Direct compatibility with `streaming-indexer.ts` (`ChunkParseWorker`)
 */

import type { ParsedFile } from './parser.js'
import type { ChunkParseWorker } from './streaming-indexer.js'
import type { WorkerTaskRequest, WorkerTaskResponse } from './ast-worker.js'

export interface WorkerPoolOptions {
  /** Number of background workers (default: 2, clamped 1..8). */
  size?: number
  /** Per-task timeout in ms before failing and recycling the worker (default: 15_000). */
  taskTimeoutMs?: number
  /** Optional custom worker URL (defaults to `./ast-worker.ts`). */
  workerUrl?: URL | string
}

interface PendingTask {
  request: WorkerTaskRequest
  resolve: (resp: WorkerTaskResponse) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

interface WorkerSlot {
  index: number
  worker: Worker
  busy: PendingTask | null
  dead: boolean
}

export interface WorkerPoolStats {
  size: number
  busyWorkers: number
  queuedTasks: number
  completedTasks: number
  failedTasks: number
  restarts: number
  terminated: boolean
}

/**
 * Bounded off-thread Worker Pool executing AST parsing, syntax checking, and
 * batch vector embeddings without starving the main event loop.
 */
export class OffThreadWorkerPool implements ChunkParseWorker {
  readonly size: number
  private readonly taskTimeoutMs: number
  private readonly workerUrl: URL | string
  private readonly slots: WorkerSlot[] = []
  private readonly queue: PendingTask[] = []
  private nextId = 1
  private completedTasks = 0
  private failedTasks = 0
  private restarts = 0
  private terminated = false

  constructor(opts: WorkerPoolOptions = {}) {
    this.size = Math.max(1, Math.min(8, Math.floor(opts.size ?? 2)))
    this.taskTimeoutMs = Math.max(100, Math.floor(opts.taskTimeoutMs ?? 15_000))
    this.workerUrl = opts.workerUrl ?? new URL('./ast-worker.ts', import.meta.url).href

    for (let i = 0; i < this.size; i++) {
      this.slots.push(this.spawnSlot(i))
    }
  }

  private spawnSlot(index: number): WorkerSlot {
    const worker = new Worker(this.workerUrl)
    const slot: WorkerSlot = { index, worker, busy: null, dead: false }

    worker.onmessage = (event: MessageEvent<WorkerTaskResponse>) => {
      const task = slot.busy
      if (!task) return
      slot.busy = null
      if (task.timer) clearTimeout(task.timer)
      const resp = event.data
      if (resp.ok) {
        this.completedTasks++
        task.resolve(resp)
      } else {
        this.failedTasks++
        task.reject(new Error(resp.error))
      }
      this.drain()
    }

    worker.onerror = (event: ErrorEvent) => {
      const err = new Error(`Worker ${index} error: ${event.message || 'unknown error'}`)
      this.failAndRecycle(slot, err)
    }

    return slot
  }

  private failAndRecycle(slot: WorkerSlot, err: Error): void {
    const active = slot.busy
    slot.busy = null
    if (active) {
      if (active.timer) clearTimeout(active.timer)
      this.failedTasks++
      active.reject(err)
    }
    if (this.terminated) {
      slot.dead = true
      return
    }
    try {
      slot.worker.terminate()
    } catch {}
    this.restarts++
    this.slots[slot.index] = this.spawnSlot(slot.index)
    this.drain()
  }

  private enqueue(
    makeReq: (id: number) => WorkerTaskRequest,
  ): Promise<WorkerTaskResponse> {
    if (this.terminated) {
      return Promise.reject(new Error('OffThreadWorkerPool is terminated'))
    }
    const id = this.nextId++
    const request = makeReq(id)
    return new Promise<WorkerTaskResponse>((resolve, reject) => {
      this.queue.push({ request, resolve, reject, timer: null })
      this.drain()
    })
  }

  private drain(): void {
    if (this.terminated) return
    while (this.queue.length > 0) {
      const idle = this.slots.find((s) => !s.dead && s.busy === null)
      if (!idle) break
      const next = this.queue.shift()!
      idle.busy = next
      next.timer = setTimeout(() => {
        this.failAndRecycle(
          idle,
          new Error(`Worker task ${next.request.id} (${next.request.kind}) timed out after ${this.taskTimeoutMs}ms`),
        )
      }, this.taskTimeoutMs)
      next.timer.unref?.()
      idle.worker.postMessage(next.request)
    }
  }

  /** `ChunkParseWorker` implementation for `streamChunkedAstIndex`. */
  async parseChunk(files: Array<{ rel: string; text: string }>): Promise<ParsedFile[]> {
    if (files.length === 0) return []
    const resp = await this.enqueue((id) => ({ id, kind: 'parse_chunk', files }))
    if (resp.ok && resp.kind === 'parse_chunk') return resp.result
    throw new Error('Unexpected worker response for parse_chunk')
  }

  /** Validate TypeScript/JavaScript/JSON syntax off the main event loop. */
  async validateSyntax(
    file: string,
    text: string,
  ): Promise<{ valid: boolean; errors: Array<{ line: number; col: number; message: string | number }> }> {
    const resp = await this.enqueue((id) => ({ id, kind: 'validate_syntax', file, text }))
    if (resp.ok && resp.kind === 'validate_syntax') return resp.result
    throw new Error('Unexpected worker response for validate_syntax')
  }

  /** Compute deterministic unit-normalized batch embeddings off-thread. */
  async batchEmbed(
    texts: string[],
    dims = 64,
  ): Promise<{ embeddings: Float32Array; dims: number; count: number }> {
    if (texts.length === 0) return { embeddings: new Float32Array(0), dims, count: 0 }
    const resp = await this.enqueue((id) => ({ id, kind: 'batch_embed', texts, dims }))
    if (resp.ok && resp.kind === 'batch_embed') {
      return { embeddings: resp.result, dims: resp.dims, count: resp.count }
    }
    throw new Error('Unexpected worker response for batch_embed')
  }

  stats(): WorkerPoolStats {
    return {
      size: this.size,
      busyWorkers: this.slots.filter((s) => s.busy !== null).length,
      queuedTasks: this.queue.length,
      completedTasks: this.completedTasks,
      failedTasks: this.failedTasks,
      restarts: this.restarts,
      terminated: this.terminated,
    }
  }

  terminate(): void {
    this.terminated = true
    while (this.queue.length > 0) {
      const pending = this.queue.shift()!
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(new Error('OffThreadWorkerPool terminated'))
    }
    for (const slot of this.slots) {
      if (slot.busy?.timer) clearTimeout(slot.busy.timer)
      slot.busy?.reject(new Error('OffThreadWorkerPool terminated'))
      slot.busy = null
      slot.dead = true
      try {
        slot.worker.terminate()
      } catch {}
    }
  }
}
