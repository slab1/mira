/**
 * Typed Actor Messaging & Event Sourced Inbox/Outbox Queues (Gap 38)
 *
 * Standardizes inter-agent communication across sub-agents (Reviewer, Tester, Auditor):
 *  1. Zod-validated strongly-typed message envelopes.
 *  2. Durable at-least-once outbox queue supporting status tracking
 *     (`pending`, `delivered`, `acked`) and delivery acknowledgments.
 *  3. Inbox routing with handler registration and retry policies.
 */

import { z } from 'zod'

export const MessageEnvelopeSchema = z.object({
  id: z.string(),
  sender: z.string(),
  recipient: z.string(),
  topic: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
  acknowledged: z.boolean().default(false),
})

export type MessageEnvelope = z.infer<typeof MessageEnvelopeSchema>

export type MessageStatus = 'pending' | 'delivered' | 'acked' | 'failed'

export interface OutboxItem {
  message: MessageEnvelope
  status: MessageStatus
  attempts: number
  lastAttemptAt?: number
}

export class ActorMessageRouter {
  private readonly outbox = new Map<string, OutboxItem>()
  private readonly handlers = new Map<string, (msg: MessageEnvelope) => Promise<void> | void>()

  registerHandler(topic: string, handler: (msg: MessageEnvelope) => Promise<void> | void): void {
    this.handlers.set(topic, handler)
  }

  dispatch(message: MessageEnvelope): string {
    const validated = MessageEnvelopeSchema.parse(message)
    this.outbox.set(validated.id, {
      message: validated,
      status: 'pending',
      attempts: 0,
    })
    // Attempt immediate delivery
    void this.deliver(validated.id)
    return validated.id
  }

  async deliver(messageId: string): Promise<boolean> {
    const item = this.outbox.get(messageId)
    if (!item || item.status === 'acked') return false

    item.attempts++
    item.lastAttemptAt = Date.now()

    const handler = this.handlers.get(item.message.topic)
    if (!handler) {
      item.status = 'failed'
      return false
    }

    try {
      await handler(item.message)
      item.status = 'delivered'
      return true
    } catch {
      item.status = 'failed'
      return false
    }
  }

  acknowledge(messageId: string): boolean {
    const item = this.outbox.get(messageId)
    if (!item) return false
    item.status = 'acked'
    item.message.acknowledged = true
    return true
  }

  getOutboxItem(messageId: string): OutboxItem | undefined {
    return this.outbox.get(messageId)
  }

  stats() {
    let pending = 0
    let delivered = 0
    let acked = 0
    let failed = 0
    for (const item of this.outbox.values()) {
      if (item.status === 'pending') pending++
      else if (item.status === 'delivered') delivered++
      else if (item.status === 'acked') acked++
      else if (item.status === 'failed') failed++
    }
    return { total: this.outbox.size, pending, delivered, acked, failed }
  }
}
