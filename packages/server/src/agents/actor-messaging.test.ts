import { describe, expect, test } from 'bun:test'
import { ActorMessageRouter, type MessageEnvelope } from './actor-messaging.js'

describe('Typed Actor Messaging & Event Sourced Outbox Queues (Gap 38)', () => {
  test('dispatches typed messages through outbox, routes to inbox handlers, and tracks acknowledgments', async () => {
    const router = new ActorMessageRouter()
    let receivedPayload: unknown = null

    router.registerHandler('code_review', async (msg) => {
      receivedPayload = msg.payload
    })

    const msgId = router.dispatch({
      id: 'msg_101',
      sender: 'coder-agent',
      recipient: 'reviewer-agent',
      topic: 'code_review',
      payload: { pr: 42, files: ['src/index.ts'] },
      createdAt: Date.now(),
      acknowledged: false,
    })

    await router.deliver(msgId)

    const item = router.getOutboxItem(msgId)
    expect(item?.status).toBe('delivered')
    expect(receivedPayload).toEqual({ pr: 42, files: ['src/index.ts'] })

    const acked = router.acknowledge(msgId)
    expect(acked).toBe(true)
    expect(router.getOutboxItem(msgId)?.status).toBe('acked')
    expect(router.stats().acked).toBe(1)
  })
})
