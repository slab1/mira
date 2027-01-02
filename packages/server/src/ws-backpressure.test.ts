import { describe, test, expect } from "bun:test"
import { boundSend, WS_SEND_MAX_MESSAGE, WS_SEND_MAX_BUFFERED } from "./ws-backpressure.js"

function fakeSink(overrides: Partial<{
  __active: boolean
  buffered: number
  getBufferedAmount: () => number
  sendThrows: boolean
}> = {}) {
  const sent: string[] = []
  let throwOnSend = overrides.sendThrows ?? false
  const sink = {
    __active: overrides.__active ?? true,
    sent,
    setSendThrows: (v: boolean) => { throwOnSend = v },
    getBufferedAmount: overrides.getBufferedAmount ?? (() => overrides.buffered ?? 0),
    send(data: string) {
      if (throwOnSend) throw new Error("socket closed")
      sent.push(data)
    },
  }
  return sink
}

describe("boundSend (WS fan-out backpressure)", () => {
  test("active socket under threshold sends and returns true", () => {
    const s = fakeSink({ buffered: 0 })
    expect(boundSend(s, "hello")).toBe(true)
    expect(s.sent).toEqual(["hello"])
  })

  test("sends when backlog is at (not above) the capped threshold", () => {
    const s = fakeSink({ buffered: WS_SEND_MAX_BUFFERED })
    expect(boundSend(s, "x".repeat(100))).toBe(true)
    expect(s.sent.length).toBe(1)
  })

  test("inactive socket is refused without sending", () => {
    const s = fakeSink({ __active: false, buffered: 0 })
    expect(boundSend(s, "hello")).toBe(false)
    expect(s.sent.length).toBe(0)
  })

  test("oversized message (>1MB) is refused without sending", () => {
    const s = fakeSink({ buffered: 0 })
    const big = "x".repeat(WS_SEND_MAX_MESSAGE + 1)
    expect(boundSend(s, big)).toBe(false)
    expect(s.sent.length).toBe(0)
  })

  test("socket too far behind (>8MB backlog) is refused without sending", () => {
    const s = fakeSink({ buffered: WS_SEND_MAX_BUFFERED + 1 })
    expect(boundSend(s, "hello")).toBe(false)
    expect(s.sent.length).toBe(0)
  })

  test("socket without getBufferedAmount is never refused on backlog (legacy compat)", () => {
    const s = fakeSink()
    delete (s as { getBufferedAmount?: () => number }).getBufferedAmount
    expect(boundSend(s, "hello")).toBe(true)
    expect(s.sent).toEqual(["hello"])
  })

  test("send() throwing (dead socket) returns false and is treated as eviction signal", () => {
    const s = fakeSink({ buffered: 0 })
    s.setSendThrows(true)
    expect(boundSend(s, "hello")).toBe(false)
  })
})

describe("ReactiveBackpressureController (Gap 13)", () => {
  test("classifies critical, droppable, and normal stream events accurately", async () => {
    const { classifyEventPriority } = await import("./ws-backpressure.js")
    expect(classifyEventPriority("server.error")).toBe("critical")
    expect(classifyEventPriority("permission.asked")).toBe("critical")
    expect(classifyEventPriority("session.completed")).toBe("critical")
    expect(classifyEventPriority("circuit_breaker")).toBe("critical")
    expect(classifyEventPriority("agent.thought.delta")).toBe("droppable")
    expect(classifyEventPriority("part.delta")).toBe("droppable")
    expect(classifyEventPriority("terminal.output")).toBe("droppable")
    expect(classifyEventPriority("ast.update")).toBe("droppable")
    expect(classifyEventPriority("tool.completed")).toBe("normal")
  })

  test("samples droppable chunks under congestion while passing critical events through", async () => {
    const { ReactiveBackpressureController } = await import("./ws-backpressure.js")
    let buffered = 300_000
    const s = fakeSink({ getBufferedAmount: () => buffered })
    const summaries: Array<{ dropped: number; sampled: number }> = []
    const ctrl = new ReactiveBackpressureController(s, {
      highWaterMark: 200_000,
      criticalWaterMark: 1_000_000,
      evictWaterMark: 4_000_000,
      sampleEveryN: 4,
      onBackpressureSummary: (sum) => summaries.push({ dropped: sum.dropped, sampled: sum.sampled }),
    })

    const actions: string[] = []
    for (let i = 0; i < 8; i++) {
      actions.push(ctrl.publish(`chunk-${i}`, { eventType: "part.delta" }).action)
    }
    // 1st and 5th kept, rest sampled out
    expect(actions.filter((a) => a === "sent").length).toBe(2)
    expect(actions.filter((a) => a === "sampled_drop").length).toBe(6)

    // Critical events always bypass sampling under congestion
    const crit = ctrl.publish('{"type":"permission.asked"}', { eventType: "permission.asked" })
    expect(crit.action).toBe("sent")

    // Recovery emits summary when buffer drains back to normal
    buffered = 0
    ctrl.publish("ok", { eventType: "tool.completed" })
    expect(summaries).toEqual([{ dropped: 0, sampled: 6 }])
  })

  test("drops all droppable chunks in critical state and evicts past evictWaterMark", async () => {
    const { ReactiveBackpressureController } = await import("./ws-backpressure.js")
    let buffered = 2_500_000
    const s = fakeSink({ getBufferedAmount: () => buffered })
    const ctrl = new ReactiveBackpressureController(s, {
      highWaterMark: 200_000,
      criticalWaterMark: 2_000_000,
      evictWaterMark: 8_000_000,
    })

    expect(ctrl.publish("thought", { eventType: "agent.thought" }).action).toBe("dropped")
    expect(ctrl.publish("err", { eventType: "server.error" }).action).toBe("sent")

    buffered = 9_000_000
    expect(ctrl.publish("err", { eventType: "server.error" }).action).toBe("evict")
  })

  test("coalesces droppable frames into a single stream.batch envelope on flush", async () => {
    const { ReactiveBackpressureController } = await import("./ws-backpressure.js")
    const s = fakeSink({ buffered: 0 })
    const ctrl = new ReactiveBackpressureController(s)

    expect(ctrl.publish("a", { eventType: "part.delta", allowBatch: true }).action).toBe("batched")
    expect(ctrl.publish("b", { eventType: "part.delta", allowBatch: true }).action).toBe("batched")
    expect(s.sent.length).toBe(0)
    expect(ctrl.flush()).toBe(true)
    expect(s.sent.length).toBe(1)
    const parsed = JSON.parse(s.sent[0]!) as { type: string; count: number; items: string[] }
    expect(parsed.type).toBe("stream.batch")
    expect(parsed.count).toBe(2)
    expect(parsed.items).toEqual(["a", "b"])
  })
})
