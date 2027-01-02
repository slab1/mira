/**
 * Heartbeat-Driven Resource Lifecycles & Graceful Process Reaper Daemons (Gap 40)
 *
 * Prevents WebSocket connection leakage and zombie background process swarms:
 *  1. Tracks client ping/pong heartbeat monitors across active sessions.
 *  2. Automatically reaps and terminates associated child processes and worker handles
 *     when a client disconnects or misses heartbeat thresholds.
 */

export interface ManagedResource {
  id: string
  sessionId: string
  kind: 'worker' | 'subprocess' | 'session_lease'
  lastHeartbeatAt: number
  terminate: () => Promise<void> | void
}

export class ProcessReaperDaemon {
  private readonly resources = new Map<string, ManagedResource>()
  private checkInterval: ReturnType<typeof setInterval> | null = null

  register(resource: ManagedResource): void {
    this.resources.set(resource.id, resource)
  }

  ping(sessionId: string): number {
    let updated = 0
    const now = Date.now()
    for (const res of this.resources.values()) {
      if (res.sessionId === sessionId) {
        res.lastHeartbeatAt = now
        updated++
      }
    }
    return updated
  }

  async reapStale(staleThresholdMs = 30_000): Promise<string[]> {
    const now = Date.now()
    const reaped: string[] = []

    for (const [id, res] of this.resources.entries()) {
      if (now - res.lastHeartbeatAt >= staleThresholdMs) {
        try {
          await res.terminate()
        } catch {}
        this.resources.delete(id)
        reaped.push(id)
      }
    }
    return reaped
  }

  startDaemon(intervalMs = 5_000, staleThresholdMs = 30_000): void {
    if (this.checkInterval) return
    this.checkInterval = setInterval(() => {
      void this.reapStale(staleThresholdMs)
    }, intervalMs)
    this.checkInterval.unref?.()
  }

  stopDaemon(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval)
      this.checkInterval = null
    }
  }

  size(): number {
    return this.resources.size
  }
}
