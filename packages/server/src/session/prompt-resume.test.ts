import { describe, test, expect, afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createDatabase, migrate } from "../storage/db.js"
import { SessionPrompt, IdempotencyConflictError } from "./prompt.js"
import { Bus } from "../bus/index.js"
import { PermissionManager } from "../permission/index.js"
import { ToolRegistry } from "../tools/registry.js"
import type { Gateway } from "../gateway/index.js"

const dir = mkdtempSync(join(tmpdir(), "mira-resume-"))
const dbFile = join(dir, "r.db")

function createMockGateway(): Gateway {
  return {
    stream: async () => {
      return (async function* () {
        yield { type: 'text-delta' as const, text: 'Hello' }
        yield { type: 'text-delta' as const, text: ' World' }
        yield { type: 'finish' as const, finishReason: 'stop' as const, usage: { promptTokens: 10, completionTokens: 5 } }
      })()
    },
    complete: async () => ({ text: "done" }),
    summarize: async () => "summary",
    listModels: async () => [],
    stats: () => ({ requests: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, avgLatencyMs: 0, byModel: {} }),
  }
}

async function boot(gateway = createMockGateway()) {
  const db = createDatabase(dbFile)
  await migrate(db)
  const bus = new Bus()
  const permissions = new PermissionManager({})
  const tools = new ToolRegistry({ db, bus, permissions, gateway })
  return { prompt: new SessionPrompt({ db, bus, gateway, tools, permissions }), db, bus }
}

describe("CHT-02: Resumable chat streams & durable sequence replay", () => {
  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })

  test("streamResponse emits sequenced SSE events with durable identity", async () => {
    const { prompt } = await boot()
    const session = await prompt.createSession({ title: "stream-id-test" })
    const resp = await prompt.streamResponse(session.id, "Hi")

    expect(resp.headers.get("Content-Type")).toBe("text/event-stream")
    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value)
    }

    expect(text).toContain("id:")
    expect(text).toContain("conversation_id")
    expect(text).toContain("stream_id")
    expect(text).toContain("event_sequence")
    expect(text).toContain("event: text_delta")
    expect(text).toContain("event: stream_status")
    expect(text).toContain('"status":"completed"')
  })

  test("resumeStreamResponse replays missed events from lastEventId", async () => {
    const { prompt } = await boot()
    const session = await prompt.createSession({ title: "resume-test" })
    const resp = await prompt.streamResponse(session.id, "Test replay")
    await resp.text()

    // Resume from sequence 1 (should replay events after seq 1)
    const resumed = await prompt.resumeStreamResponse(session.id, "1")
    expect(resumed).not.toBeNull()
    const text = await resumed!.text()
    expect(text).toContain("id:")
    expect(text).toContain("stream_status")
  })

  test("recoverInterruptedStreams recovers running streams on restart and exposes durable resync (REG-05)", async () => {
    const { prompt, db } = await boot()
    const session = await prompt.createSession({ title: "restart-recovery" })
    const msgId = crypto.randomUUID()
    const streamId = crypto.randomUUID()
    const now = Date.now()

    // Simulate an in-flight stream that was left running when server died
    await db.insert(db.schema.messages).values({
      id: msgId,
      sessionID: session.id,
      role: 'assistant',
      createdAt: now,
    })
    await db.insert(db.schema.parts).values({
      id: crypto.randomUUID(),
      messageID: msgId,
      sessionID: session.id,
      type: 'text',
      text: 'Partial text before crash',
      createdAt: now,
    })
    db.sqlite.prepare(
      "INSERT INTO chat_streams (id, session_id, message_id, status, last_sequence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(streamId, session.id, msgId, "running", 3, now, now)

    // Run recovery
    await prompt.recoverInterruptedStreams()

    // Verify DB status transitioned to interrupted
    const row = db.sqlite.prepare("SELECT status FROM chat_streams WHERE id = ?").get(streamId) as { status: string }
    expect(row.status).toBe("interrupted")

    // Verify message has recovery notice appended
    const part = await db.query.parts.findFirst({
      where: (p, { eq }) => eq(p.messageID, msgId),
    })
    expect(part?.text).toContain("Generation interrupted due to server restart")

    // Verify resume after restart emits stream_resync_required with server_restarted and interrupted status
    const resumed = await prompt.resumeStreamResponse(session.id, `${streamId}:1`)
    expect(resumed).not.toBeNull()
    const replayText = await resumed!.text()
    expect(replayText).toContain("event: stream_resync_required")
    expect(replayText).toContain('"reason":"server_restarted"')
    expect(replayText).toContain('"status":"interrupted"')
  })

  test("HTTP disconnect does not cancel active runLoop and resumeStreamResponse recovers output", async () => {
    const gateway: Gateway = {
      ...createMockGateway(),
      stream: async (req) => {
        return (async function* () {
          yield { type: "text-delta" as const, text: "Before drop" }
          await new Promise((r) => setTimeout(r, 40))
          if (req.signal?.aborted) {
            throw Object.assign(new Error("aborted"), { name: "AbortError" })
          }
          yield { type: "text-delta" as const, text: " — Recovered after disconnect" }
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 5, completionTokens: 6 },
          }
        })()
      },
    }

    const { prompt } = await boot(gateway)
    const session = await prompt.createSession({ title: "disconnect-resume-test" })
    const httpAC = new AbortController()
    const resp = await prompt.streamResponse(session.id, "Keep running", undefined, {
      signal: httpAC.signal,
    })

    // Simulate HTTP/proxy disconnect right after the initial sequenced SSE frame arrives
    const reader = resp.body!.getReader()
    const firstChunk = await reader.read()
    const firstText = new TextDecoder().decode(firstChunk.value)
    expect(firstText).toContain("event: stream_status")
    expect(firstText).toContain('"status":"running"')
    httpAC.abort()

    // Wait for background generation to complete within the 60s grace period
    await new Promise((r) => setTimeout(r, 90))

    const resumed = await prompt.resumeStreamResponse(session.id, "1")
    expect(resumed).not.toBeNull()
    const replayText = await resumed!.text()
    expect(replayText).toContain("Recovered after disconnect")
    expect(replayText).toContain('"status":"completed"')
  })

  test("abortSession stops active generation cleanly without error notices", async () => {
    const busEvents: Array<{ type: string; payload: unknown }> = []
    const gateway: Gateway = {
      ...createMockGateway(),
      stream: async (req) => {
        return (async function* () {
          yield { type: "text-delta" as const, text: "Partial answer" }
          await new Promise<void>((resolve, reject) => {
            if (req.signal?.aborted) {
              reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
              return
            }
            req.signal?.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
              { once: true },
            )
            setTimeout(resolve, 2_000)
          })
          yield { type: "finish" as const, finishReason: "stop" as const }
        })()
      },
    }

    const { prompt, db, bus } = await boot(gateway)
    bus.subscribeAll((e) => busEvents.push({ type: e.type, payload: e.payload }))
    const session = await prompt.createSession({ title: "clean-abort-test" })
    const resp = await prompt.streamResponse(session.id, "Stop mid-stream")

    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let sseText = ""
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      sseText += decoder.decode(value)
      if (sseText.includes("Partial answer")) break
    }

    const abortedCount = prompt.abortSession(session.id)
    expect(abortedCount).toBe(1)

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      sseText += decoder.decode(value)
    }

    await new Promise((r) => setTimeout(r, 40))

    expect(sseText).toContain("event: aborted")
    expect(sseText).not.toContain("event: error")

    const msgs = await prompt.getMessages(session.id)
    const assistantMsg = [...msgs].reverse().find((m) => m.role === "assistant")
    const assistantText = (assistantMsg?.parts ?? [])
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join("")
    expect(assistantText).toBe("Partial answer")
    expect(assistantText).not.toContain("⚠️")
    expect(busEvents.some((e) => e.type === "server.error")).toBe(false)

    const streamRow = db.sqlite
      .prepare("SELECT status FROM chat_streams WHERE session_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(session.id) as { status: string } | undefined
    expect(streamRow?.status).toBe("cancelled")
  })

  test("REG-01 & REG-02: subscriber delivers all events under queue limit and emits observable stream_overflow above limit", async () => {
    const gateway: Gateway = {
      ...createMockGateway(),
      stream: async () => {
        return (async function* () {
          for (let i = 1; i <= 15; i++) {
            yield { type: "text-delta" as const, text: `[${i}]` }
          }
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 2, completionTokens: 15 },
          }
        })()
      },
    }

    const { prompt } = await boot(gateway)

    // REG-01: Adequate queue cap delivers all 15 chunks cleanly
    const s1 = await prompt.createSession({ title: "reg01-ok" })
    const respOk = await prompt.streamResponse(s1.id, "All 15 chunks", undefined, {
      maxSubscriberQueueSize: 50,
    })
    const okText = await respOk.text()
    expect(okText).not.toContain("event: stream_overflow")
    for (let i = 1; i <= 15; i++) {
      expect(okText).toContain(`[${i}]`)
    }

    // REG-02: Tight queue cap (maxSubscriberQueueSize = 3) before consumer drains triggers observable overflow + clean replay
    const s2 = await prompt.createSession({ title: "reg02-overflow" })
    const respOverflow = await prompt.streamResponse(s2.id, "Overflow test", undefined, {
      maxSubscriberQueueSize: 3,
    })
    // Pause before draining so producer overflows subscriber queue
    await new Promise((r) => setTimeout(r, 80))
    const partialText = await respOverflow.text()
    expect(partialText).toContain("event: stream_overflow")
    expect(partialText).toContain('"code":"SUBSCRIBER_QUEUE_OVERFLOW"')

    // Reconnect from sequence 1 recovers all remaining events without gaps
    const status = prompt.getStreamStatus(s2.id)
    expect(status?.status).toBe("completed")
    const replayResp = await prompt.resumeStreamResponse(s2.id, `${status!.streamId}:1`)
    expect(replayResp).not.toBeNull()
    const replayText = await replayResp!.text()
    for (let i = 1; i <= 15; i++) {
      expect(replayText).toContain(`[${i}]`)
    }
    expect(replayText).toContain('"status":"completed"')
  })

  test("REG-03 & REG-09: Idempotency-Key deduplicates concurrent/sequential submits and rejects mismatched payloads", async () => {
    let gatewayCalls = 0
    const gateway: Gateway = {
      ...createMockGateway(),
      stream: async () => {
        gatewayCalls++
        return (async function* () {
          await new Promise((r) => setTimeout(r, 40))
          yield { type: "text-delta" as const, text: "Single execution output" }
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 4, completionTokens: 4 },
          }
        })()
      },
    }

    const { prompt } = await boot(gateway)
    const session = await prompt.createSession({ title: "idempotency-test" })
    const idemKey = `idem-${crypto.randomUUID()}`

    // Fire two concurrent submissions with the exact same Idempotency-Key + prompt
    const [r1, r2] = await Promise.all([
      prompt.streamResponse(session.id, "Build once", undefined, { idempotencyKey: idemKey }),
      prompt.streamResponse(session.id, "Build once", undefined, { idempotencyKey: idemKey }),
    ])
    const [t1, t2] = await Promise.all([r1.text(), r2.text()])

    expect(gatewayCalls).toBe(1)
    expect(t1).toContain("Single execution output")
    expect(t2).toContain("Single execution output")

    // Reusing the same Idempotency-Key sequentially with identical payload replays/attaches without re-running LLM
    const r3 = await prompt.streamResponse(session.id, "Build once", undefined, {
      idempotencyKey: idemKey,
    })
    const t3 = await r3.text()
    expect(gatewayCalls).toBe(1)
    expect(t3).toContain("Single execution output")

    // Reusing the same Idempotency-Key with a different prompt payload throws IdempotencyConflictError (409)
    await expect(
      prompt.streamResponse(session.id, "Different prompt", undefined, { idempotencyKey: idemKey }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError)

    // Lookup via getStreamStatus({ idempotencyKey }) returns matching stream
    const discovered = prompt.getStreamStatus(session.id, { idempotencyKey: idemKey })
    expect(discovered).not.toBeNull()
    expect(discovered?.idempotencyKey).toBe(idemKey)
  })

  test("REG-04 & REG-07: getStreamStatus discovers active streams and resume rejects mismatched stream cursors with 409", async () => {
    const gateway: Gateway = {
      ...createMockGateway(),
      stream: async (req) => {
        return (async function* () {
          yield { type: "text-delta" as const, text: "Working..." }
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 150)
            req.signal?.addEventListener("abort", () => {
              clearTimeout(t)
              resolve()
            }, { once: true })
          })
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 2, completionTokens: 2 },
          }
        })()
      },
    }

    const { prompt } = await boot(gateway)
    const session = await prompt.createSession({ title: "status-cursor-test" })
    const resp = await prompt.streamResponse(session.id, "Long run")
    const reader = resp.body!.getReader()
    await reader.read()

    // Active stream discovery while running
    const active = prompt.getStreamStatus(session.id)
    expect(active).not.toBeNull()
    expect(active?.status).toBe("running")
    expect(active?.streamId).toBeTruthy()

    // Mismatched stream cursor prefix returns 409 STREAM_CURSOR_MISMATCH
    const mismatchResp = await prompt.resumeStreamResponse(session.id, "other-stream-id:1")
    expect(mismatchResp).not.toBeNull()
    expect(mismatchResp!.status).toBe(409)
    const errJson = (await mismatchResp!.json()) as { code: string }
    expect(errJson.code).toBe("STREAM_CURSOR_MISMATCH")

    prompt.abortSession(session.id)
    await new Promise((r) => setTimeout(r, 30))
  })

  test("REG-06: >1,000 events prunes replay window and emits replay_window_expired notice before tail replay", async () => {
    const gateway: Gateway = {
      ...createMockGateway(),
      stream: async () => {
        return (async function* () {
          for (let i = 1; i <= 1020; i++) {
            yield { type: "text-delta" as const, text: `${i} ` }
            if (i % 100 === 0) {
              await new Promise((r) => setTimeout(r, 0))
            }
          }
          yield {
            type: "finish" as const,
            finishReason: "stop" as const,
            usage: { promptTokens: 2, completionTokens: 1020 },
          }
        })()
      },
    }

    const { prompt } = await boot(gateway)
    const session = await prompt.createSession({ title: "window-eviction-test" })
    const resp = await prompt.streamResponse(session.id, "Generate 1020 deltas")
    await resp.text()

    const status = prompt.getStreamStatus(session.id)
    expect(status).not.toBeNull()
    expect(status!.currentSequence).toBeGreaterThan(1000)
    expect(status!.earliestRetainedSequence).toBeGreaterThan(1)

    // Resuming from evicted sequence 1 emits stream_resync_required with replay_window_expired
    const resumed = await prompt.resumeStreamResponse(session.id, `${status!.streamId}:1`)
    expect(resumed).not.toBeNull()
    const replayText = await resumed!.text()
    expect(replayText).toContain("event: stream_resync_required")
    expect(replayText).toContain('"reason":"replay_window_expired"')
    expect(replayText).toContain('"status":"completed"')
  })
})


