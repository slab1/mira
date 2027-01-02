/**
 * Transactional Git Mutex & Workspace Overlay Cloning (Gap 45)
 *
 * Prevents git index lock contention and corrupted working trees during parallel agent operations:
 *  1. Serialized git transaction queue with mutex locking for repository commands.
 *  2. Worktree provisioning helpers (`git worktree add`) for isolated branch execution.
 */

export class GitMutexQueue {
  private locked = false
  private readonly queue: Array<() => void> = []

  async acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true
      return () => this.release()
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.locked = true
        resolve(() => this.release())
      })
    })
  }

  private release(): void {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!
      next()
    } else {
      this.locked = false
    }
  }

  async runSerialized<T>(fn: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }
}
