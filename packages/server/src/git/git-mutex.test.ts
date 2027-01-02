import { describe, expect, test } from 'bun:test'
import { GitMutexQueue } from './git-mutex.js'

describe('Transactional Git Mutex Queue (Gap 45)', () => {
  test('serializes concurrent git tasks to prevent index lock contention', async () => {
    const mutex = new GitMutexQueue()
    const order: number[] = []

    const task1 = mutex.runSerialized(async () => {
      await new Promise((r) => setTimeout(r, 40))
      order.push(1)
    })

    const task2 = mutex.runSerialized(async () => {
      order.push(2)
    })

    await Promise.all([task1, task2])
    expect(order).toEqual([1, 2])
  })
})
