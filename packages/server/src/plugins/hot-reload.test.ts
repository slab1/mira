import { describe, expect, test } from 'bun:test'
import { HotReloadProxy } from './hot-reload.js'

describe('Hot Reload Proxy (Gap 50)', () => {
  test('drains active execution references before atomically swapping module instances', async () => {
    const proxy = new HotReloadProxy<{ greet: () => string }>({ greet: () => 'v1' })

    const toolInstance = proxy.get()
    expect(toolInstance.greet()).toBe('v1')
    expect(proxy.getActiveReferences()).toBe(1)

    // Trigger swap in background
    let swapped = false
    const swapPromise = proxy.swap({ greet: () => 'v2' }).then(() => {
      swapped = true
    })

    // Swap should wait for active reference to be released
    await new Promise((r) => setTimeout(r, 30))
    expect(swapped).toBe(false)

    proxy.release()
    await swapPromise

    expect(swapped).toBe(true)
    expect(proxy.getVersion()).toBe(2)
    const newTool = proxy.get()
    expect(newTool.greet()).toBe('v2')
    proxy.release()
  })
})
