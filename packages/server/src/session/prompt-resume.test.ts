import { describe, test, expect, afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createDatabase, migrate } from "../storage/db.js"
import { SessionPrompt } from "./prompt.js"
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
  return { prompt: new SessionPrompt({ db, bus, gateway, tools, permissions }), db }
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

  test("recoverInterruptedStreams recovers running streams on restart", async () => {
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
  })
})
