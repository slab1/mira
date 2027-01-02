import { describe, expect, test } from 'bun:test'
import { ProcessReaperDaemon } from './process-reaper.js'

describe('Process Reaper Daemon (Gap 40)', () => {
  test('reaps orphaned worker and process resources when heartbeats expire', async () => {
    const reaper = new ProcessReaperDaemon()
    let terminated = false

    reaper.register({
      id: 'res_1',
      sessionId: 'sess-zombie',
      kind: 'subprocess',
      lastHeartbeatAt: Date.now() - 60_000, // Stale!
      terminate: async () => {
        terminated = true
      },
    })

    const reaped = await reaper.reapStale(10_000)
    expect(reaped).toEqual(['res_1'])
    expect(terminated).toBe(true)
    expect(reaper.size()).toBe(0)
  })
})
