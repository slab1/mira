/**
 * Wait-For Graph Deadlock Detector & Resource Preemption (Gap 26)
 *
 * Eliminates circular wait hangs across concurrent multi-agent swarms sharing
 * workspace files, database tables, or external tools:
 *  1. Tracks exclusive resource ownership (`resource -> holder`) and directed
 *     wait edges (`waiter -> blockingHolder`).
 *  2. Runs DFS cycle detection on every lock contention event to detect circular
 *     waits (`Agent A -> Agent B -> Agent A`) instantaneously instead of hanging.
 *  3. Selects the lowest-priority (or youngest tie-broken) participant as victim,
 *     triggers registered rollback/abort callbacks, and throws a structured
 *     `DeadlockPreemptionError` for clean retry/recovery.
 *  4. Also supports bounded starvation timeouts so uncontended long stalls
 *     still preempt deterministically.
 */

export type DeadlockErrorCode = 'DEADLOCK_PREEMPTED' | 'LOCK_STARVATION_TIMEOUT'

export class DeadlockPreemptionError extends Error {
  readonly code: DeadlockErrorCode
  readonly victimId: string
  readonly blockedResource: string
  readonly cycle: string[]

  constructor(
    message: string,
    info: {
      code: DeadlockErrorCode
      victimId: string
      blockedResource: string
      cycle?: string[]
    },
  ) {
    super(message)
    this.name = 'DeadlockPreemptionError'
    this.code = info.code
    this.victimId = info.victimId
    this.blockedResource = info.blockedResource
    this.cycle = info.cycle ?? []
  }
}

export interface AgentLockParticipant {
  agentId: string
  /** Higher values win conflict resolution; lowest priority is preempted first. */
  priority: number
  startedAt: number
  /** Optional rollback hook triggered automatically if this agent is preempted. */
  onPreempt?: () => Promise<void> | void
}

interface PendingWaiter {
  agentId: string
  resource: string
  blockedBy: string
  priority: number
  startedAt: number
  resolve: () => void
  reject: (err: Error) => void
  preempted: boolean
}

export interface LockAcquisitionOptions {
  /** Higher numeric priority resists preemption (default: 0). */
  priority?: number
  /** Max time to wait before preempting with LOCK_STARVATION_TIMEOUT (default: 5000ms). */
  waitTimeoutMs?: number
  /** Optional rollback callback invoked if this agent is preempted as deadlock victim. */
  onPreempt?: () => Promise<void> | void
  signal?: AbortSignal
}

/**
 * Pure DFS directed-graph cycle finder: returns an ordered cycle path
 * `[nodeA, nodeB, nodeA]` if a wait cycle exists, or `null` otherwise.
 */
export function findWaitForCycle(edges: ReadonlyMap<string, ReadonlySet<string>>): string[] | null {
  const state = new Map<string, 'visiting' | 'visited'>()
  const stack: string[] = []

  const dfs = (node: string): string[] | null => {
    state.set(node, 'visiting')
    stack.push(node)

    const neighbors = edges.get(node)
    if (neighbors) {
      for (const next of neighbors) {
        const st = state.get(next)
        if (st === 'visiting') {
          const idx = stack.indexOf(next)
          return [...stack.slice(idx), next]
        }
        if (!st) {
          const found = dfs(next)
          if (found) return found
        }
      }
    }

    stack.pop()
    state.set(node, 'visited')
    return null
  }

  for (const node of edges.keys()) {
    if (!state.has(node)) {
      const cycle = dfs(node)
      if (cycle) return cycle
    }
  }
  return null
}

/**
 * Centralized Wait-For Graph Lock Coordinator preventing multi-agent deadlocks
 * and unbounded resource starvation.
 */
export class DeadlockCoordinator {
  /** resource -> owner agentId */
  private readonly holders = new Map<string, string>()
  /** agentId -> Set<resource> currently held */
  private readonly heldByAgent = new Map<string, Set<string>>()
  /** agentId -> active participant metadata */
  private readonly participants = new Map<string, AgentLockParticipant>()
  /** waiter agentId -> Set<holder agentId> */
  private readonly waitForEdges = new Map<string, Set<string>>()
  /** resource -> FIFO/priority waiters */
  private readonly waiters = new Map<string, PendingWaiter[]>()

  registerParticipant(participant: AgentLockParticipant): void {
    this.participants.set(participant.agentId, participant)
  }

  private addWaitEdge(waiterId: string, holderId: string): void {
    if (waiterId === holderId) return
    let set = this.waitForEdges.get(waiterId)
    if (!set) {
      set = new Set<string>()
      this.waitForEdges.set(waiterId, set)
    }
    set.add(holderId)
  }

  private removeWaitEdgesFor(waiterId: string): void {
    this.waitForEdges.delete(waiterId)
    for (const set of this.waitForEdges.values()) {
      set.delete(waiterId)
    }
  }

  private assignResource(agentId: string, resource: string): void {
    this.holders.set(resource, agentId)
    let held = this.heldByAgent.get(agentId)
    if (!held) {
      held = new Set<string>()
      this.heldByAgent.set(agentId, held)
    }
    held.add(resource)
  }

  /** Choose lowest-priority (and newest tie-broken) agent from a detected cycle. */
  private selectVictim(cycle: readonly string[], fallbackAgentId: string): string {
    const unique = [...new Set(cycle)]
    if (unique.length === 0) return fallbackAgentId
    unique.sort((a, b) => {
      const pa = this.participants.get(a)?.priority ?? 0
      const pb = this.participants.get(b)?.priority ?? 0
      if (pa !== pb) return pa - pb // Lowest numeric priority is victim
      const sa = this.participants.get(a)?.startedAt ?? 0
      const sb = this.participants.get(b)?.startedAt ?? 0
      if (sa !== sb) return sb - sa // Youngest participant preempted first
      return b.localeCompare(a)
    })
    return unique[0]!
  }

  private async preemptWaiter(waiter: PendingWaiter, err: DeadlockPreemptionError): Promise<void> {
    if (waiter.preempted) return
    waiter.preempted = true
    const p = this.participants.get(waiter.agentId)
    this.removeWaitEdgesFor(waiter.agentId)
    const q = this.waiters.get(waiter.resource)
    if (q) {
      const idx = q.indexOf(waiter)
      if (idx !== -1) q.splice(idx, 1)
    }
    // Release any resources already held by the preempted victim so peers unblock cleanly
    this.releaseAll(waiter.agentId)
    try {
      await p?.onPreempt?.()
    } catch {
      // Rollback error must not prevent preemption propagation
    }
    waiter.reject(err)
  }

  /**
   * Acquire an exclusive lock on `resource` for `agentId`, detecting wait-for
   * cycles immediately and preempting the lowest-priority participant if deadlocked.
   */
  async acquireLock(
    agentId: string,
    resource: string,
    opts: LockAcquisitionOptions = {},
  ): Promise<void> {
    const priority = opts.priority ?? this.participants.get(agentId)?.priority ?? 0
    const startedAt = this.participants.get(agentId)?.startedAt ?? Date.now()
    this.participants.set(agentId, {
      agentId,
      priority,
      startedAt,
      onPreempt: opts.onPreempt ?? this.participants.get(agentId)?.onPreempt,
    })

    if (opts.signal?.aborted) {
      throw new Error(`Lock acquire aborted for ${agentId} on ${resource}`)
    }

    const currentHolder = this.holders.get(resource)
    if (!currentHolder || currentHolder === agentId) {
      this.assignResource(agentId, resource)
      return
    }

    // Record tentative wait-for edge and check for circular deadlock immediately
    this.addWaitEdge(agentId, currentHolder)
    const cycle = findWaitForCycle(this.waitForEdges)
    if (cycle) {
      const victimId = this.selectVictim(cycle, agentId)
      const err = new DeadlockPreemptionError(
        `Deadlock cycle detected (${cycle.join(' -> ')}); preempted victim "${victimId}" on resource "${resource}"`,
        {
          code: 'DEADLOCK_PREEMPTED',
          victimId,
          blockedResource: resource,
          cycle,
        },
      )

      if (victimId === agentId) {
        this.removeWaitEdgesFor(agentId)
        this.releaseAll(agentId)
        try {
          await this.participants.get(agentId)?.onPreempt?.()
        } catch {}
        throw err
      }

      // Find pending waiter for victimId and preempt it immediately
      for (const q of this.waiters.values()) {
        const victimWaiter = q.find((w) => w.agentId === victimId && !w.preempted)
        if (victimWaiter) {
          await this.preemptWaiter(victimWaiter, err)
          // After preempting victim and releasing its held locks, check if our resource is now free!
          const nowHolder = this.holders.get(resource)
          if (!nowHolder || nowHolder === agentId) {
            this.removeWaitEdgesFor(agentId)
            this.assignResource(agentId, resource)
            return
          }
          break
        }
      }
    }

    // Wait until holder releases or starvation timeout / abort triggers
    const waitTimeoutMs = Math.max(10, opts.waitTimeoutMs ?? 5_000)
    return new Promise<void>((resolve, reject) => {
      const waiter: PendingWaiter = {
        agentId,
        resource,
        blockedBy: this.holders.get(resource) ?? currentHolder,
        priority,
        startedAt,
        resolve: () => {
          clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          this.removeWaitEdgesFor(agentId)
          resolve()
        },
        reject: (e) => {
          clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          reject(e)
        },
        preempted: false,
      }

      const timer = setTimeout(() => {
        const err = new DeadlockPreemptionError(
          `Lock wait timed out after ${waitTimeoutMs}ms for agent "${agentId}" on "${resource}" (held by "${this.holders.get(resource) ?? 'unknown'}")`,
          {
            code: 'LOCK_STARVATION_TIMEOUT',
            victimId: agentId,
            blockedResource: resource,
            cycle: [agentId, this.holders.get(resource) ?? 'unknown'],
          },
        )
        void this.preemptWaiter(waiter, err)
      }, waitTimeoutMs)
      timer.unref?.()

      const onAbort = () => {
        const err = new DeadlockPreemptionError(
          `Lock acquire aborted for agent "${agentId}" on "${resource}"`,
          {
            code: 'LOCK_STARVATION_TIMEOUT',
            victimId: agentId,
            blockedResource: resource,
          },
        )
        void this.preemptWaiter(waiter, err)
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      const q = this.waiters.get(resource) ?? []
      q.push(waiter)
      q.sort((a, b) => b.priority - a.priority || a.startedAt - b.startedAt)
      this.waiters.set(resource, q)
    })
  }

  /** Release a single resource held by `agentId` and wake the highest-priority waiter. */
  releaseLock(agentId: string, resource: string): boolean {
    const holder = this.holders.get(resource)
    if (holder !== agentId) return false

    this.holders.delete(resource)
    this.heldByAgent.get(agentId)?.delete(resource)

    const q = this.waiters.get(resource)
    if (q && q.length > 0) {
      while (q.length > 0) {
        const next = q.shift()!
        if (next.preempted) continue
        this.assignResource(next.agentId, resource)
        next.resolve()
        break
      }
    }
    return true
  }

  /** Release all locks held by `agentId` (e.g., on preemption or transaction rollback). */
  releaseAll(agentId: string): number {
    const held = this.heldByAgent.get(agentId)
    if (!held || held.size === 0) return 0
    const paths = [...held]
    let count = 0
    for (const p of paths) {
      if (this.releaseLock(agentId, p)) count++
    }
    this.heldByAgent.delete(agentId)
    return count
  }

  /** Inspect current wait-for graph edges and active lock count. */
  inspectGraph(): {
    activeLocks: Array<{ resource: string; holder: string }>
    waitEdges: Array<{ waiter: string; blockedBy: string[] }>
    cycle: string[] | null
  } {
    const activeLocks = [...this.holders.entries()].map(([resource, holder]) => ({
      resource,
      holder,
    }))
    const waitEdges = [...this.waitForEdges.entries()].map(([waiter, blocked]) => ({
      waiter,
      blockedBy: [...blocked],
    }))
    return {
      activeLocks,
      waitEdges,
      cycle: findWaitForCycle(this.waitForEdges),
    }
  }
}
