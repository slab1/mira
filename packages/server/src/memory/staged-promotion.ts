/**
 * Staged Memory Promotion & Human-in-the-Loop Review Pipelines (Gap 39)
 *
 * Prevents cross-session vector poisoning from prompt injections or hallucinated feedback:
 *  1. Quarantines all newly synthesized semantic memories into a staging queue.
 *  2. Requires explicit validation, multi-turn consistency checks, or human approval
 *     before memories graduate from local session scratchpads to shared global workspace knowledge.
 */

export interface QuarantinedMemory {
  id: string
  sessionId: string
  title: string
  content: string
  confidence: number
  status: 'quarantined' | 'promoted' | 'rejected'
  createdAt: number
  reviewedAt?: number
}

export class StagedMemoryPromotionPipeline {
  private readonly queue = new Map<string, QuarantinedMemory>()

  stageMemory(input: {
    sessionId: string
    title: string
    content: string
    confidence?: number
  }): QuarantinedMemory {
    const id = `mem_q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    const record: QuarantinedMemory = {
      id,
      sessionId: input.sessionId,
      title: input.title,
      content: input.content,
      confidence: input.confidence ?? 0.6,
      status: 'quarantined',
      createdAt: Date.now(),
    }
    this.queue.set(id, record)
    return record
  }

  promote(id: string): boolean {
    const mem = this.queue.get(id)
    if (!mem || mem.status !== 'quarantined') return false
    mem.status = 'promoted'
    mem.reviewedAt = Date.now()
    return true
  }

  reject(id: string): boolean {
    const mem = this.queue.get(id)
    if (!mem || mem.status !== 'quarantined') return false
    mem.status = 'rejected'
    mem.reviewedAt = Date.now()
    return true
  }

  listQuarantined(): QuarantinedMemory[] {
    return [...this.queue.values()].filter((m) => m.status === 'quarantined')
  }

  get(id: string): QuarantinedMemory | undefined {
    return this.queue.get(id)
  }
}
