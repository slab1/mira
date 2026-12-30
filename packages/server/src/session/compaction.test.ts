import { describe, test, expect } from "bun:test"
import type { Gateway } from "../gateway/index.js"
import { DEFAULT_LOOP_LIMITS } from "../config/defaults.js"
import { estimateTokens, needsCompaction, compactMessages } from "./compaction.js"
import {
  OLD_TOOL_TRACE_MAX_CHARS,
  pruneReasoning,
  summarizeToolTraces,
  truncateToolOutput,
} from "./helpers.js"

// Minimal gateway whose summarize echoes a marker (verifies wiring)
const fakeGateway: Gateway = {
  stream: async () => { throw new Error("not used") },
  complete: async () => ({ text: "" }),
  summarize: async (messages) => `SUMMARY_OF_${messages.length}`,
  listModels: async () => [],
  stats: () => ({ requests: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, avgLatencyMs: 0, byModel: {} }),
}

describe("estimateTokens", () => {
  test("scales with content length", () => {
    const small = estimateTokens([{ role: "user", content: "hi" }])
    const big = estimateTokens([{ role: "user", content: "x".repeat(800) }])
    expect(big).toBeGreaterThan(small * 5)
  })
})

describe("needsCompaction", () => {
  test("flags when over threshold", async () => {
    const msgs = [{ role: "user", content: "x".repeat(800_000) }]
    const r = await needsCompaction(msgs, 100_000, 0.8)
    expect(r.needed).toBe(true)
    expect(r.ratio).toBeGreaterThan(0.8)
  })

  test("clear when tiny", async () => {
    const r = await needsCompaction([{ role: "user", content: "hi" }], 128_000, 0.8)
    expect(r.needed).toBe(false)
  })
})

describe("compactMessages", () => {
  test("keeps system messages + tail, replaces head with summary block", async () => {
    const messages = [
      { role: "system", content: "sys prompt" },
      ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `msg ${i}` })),
    ]
    const result = await compactMessages(fakeGateway, messages, { keepTailRatio: 0.25 })
    const roles = result.messages.map(m => m.role)
    expect(roles[0]).toBe("system")
    const summaryBlock = result.messages.find(m => m.__meta?.compacted === true)
    expect(summaryBlock).toBeDefined()
    expect(summaryBlock?.content).toContain("SUMMARY_OF_")
    expect(result.originalCount).toBe(11)
    expect(result.compactedCount).toBeLessThan(11)
  })

  test("no-op for very short conversations", async () => {
    const messages = [{ role: "user", content: "hello" }]
    const result = await compactMessages(fakeGateway, messages)
    expect(result.summary).toBe("")
    expect(result.messages).toEqual(messages)
  })

  test("preserves toolResults in tail after compaction", async () => {
    const messages = [
      { role: "system", content: "sys" },
      ...Array.from({ length: 8 }, (_, i) => ({ role: "user" as const, content: `msg ${i}` })),
      { role: "assistant", content: "tool call", toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }] },
      { role: "tool", content: JSON.stringify({ ok: true }), toolResults: [{ toolCallID: "c1", name: "read", result: "file content", isError: false }], toolCallID: "c1" },
    ]
    const result = await compactMessages(fakeGateway, messages, { keepTailRatio: 0.25 })
    // Tail (25% of 10 conv = 3) should include the tool messages
    const hasToolCall = result.messages.some(m => m.toolCalls?.some(tc => tc.id === "c1"))
    const hasToolResult = result.messages.some(m => m.toolResults?.some(tr => tr.toolCallID === "c1"))
    expect(hasToolCall).toBe(true)
    expect(hasToolResult).toBe(true)
  })

  test("threshold logic: 80% triggers, 79% does not", async () => {
    // 100 tokens limit, 80 threshold → 81 tokens should trigger
    const mk = (n: number) => Array.from({ length: n }, () => ({ role: "user" as const, content: "x".repeat(40) })) // ~10 tokens each +10 overhead = ~20
    const justUnder = mk(3) // ~60 tokens, ratio 0.6
    const justOver = mk(10) // ~200 tokens, ratio 2.0
    expect((await needsCompaction(justUnder, 100, 0.8)).needed).toBe(false)
    expect((await needsCompaction(justOver, 100, 0.8)).needed).toBe(true)
    // Custom threshold 0.5 should trigger earlier
    expect((await needsCompaction(justUnder, 100, 0.5)).needed).toBe(true)
  })

  test("compact preserves last toolResults even when tail would orphan them", async () => {
    const messages = [
      { role: "system", content: "sys" },
      ...Array.from({ length: 6 }, (_, i) => ({ role: "user" as const, content: `msg ${i}` })),
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }] },
      { role: "tool", content: "result1", toolResults: [{ toolCallID: "c1", name: "read", result: "content1", isError: false }], toolCallID: "c1" },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "write", args: { path: "b.txt" } }] },
      { role: "tool", content: "result2", toolResults: [{ toolCallID: "c2", name: "write", result: "content2", isError: false }], toolCallID: "c2" },
    ]
    // 10 conv messages, keepTailRatio 0.1 => keep 1, tail would be just last tool result orphaned
    const result = await compactMessages(fakeGateway, messages, { keepTailRatio: 0.1 })
    const hasC2Call = result.messages.some(m => m.toolCalls?.some(tc => tc.id === "c2"))
    const hasC2Result = result.messages.some(m => m.toolResults?.some(tr => tr.toolCallID === "c2"))
    expect(hasC2Call).toBe(true)
    expect(hasC2Result).toBe(true)
    const lastToolResults = result.messages.filter(m => m.toolResults?.length).pop()
    expect(lastToolResults?.toolResults?.[0].toolCallID).toBe("c2")
  })
})

describe("compaction bug fixes", () => {
  test("estimateTokens does not double-count live tool messages with both content and toolResults", () => {
    const payload = JSON.stringify({ output: "a".repeat(4000) })
    const contentOnly = estimateTokens([{ role: "tool", toolCallID: "c1", content: payload }])
    const withToolResults = estimateTokens([
      {
        role: "tool",
        toolCallID: "c1",
        content: payload,
        toolResults: [{ toolCallID: "c1", name: "read", result: { output: "a".repeat(4000) }, isError: false }],
      },
    ])
    expect(withToolResults).toBe(contentOnly)
  })

  test("default compaction threshold is 0.6", async () => {
    expect(DEFAULT_LOOP_LIMITS.compactionThreshold).toBe(0.6)
    // 100 token limit: 4 messages * (~10 + 10) = ~80 tokens (0.8 ratio) -> triggers at default 0.6
    const msgs = Array.from({ length: 4 }, () => ({ role: "user" as const, content: "x".repeat(40) }))
    expect((await needsCompaction(msgs, 100)).needed).toBe(true)
    const small = Array.from({ length: 2 }, () => ({ role: "user" as const, content: "x".repeat(40) }))
    expect((await needsCompaction(small, 100)).needed).toBe(false)
  })

  test("pruneReasoning preserves multi-line assistant answers and strips explicit, unclosed, prefilled, and tool-turn think tags", () => {
    const multiLine = "First paragraph.\n\nSecond paragraph.\n- bullet 1\n- bullet 2"
    const withTags = "<think>internal scratchpad\nstep 2</think>\nFinal line 1.\nFinal line 2."
    const out = pruneReasoning([
      { role: "assistant", content: multiLine },
      { role: "assistant", content: withTags },
      { role: "assistant", content: "<reasoning>secret</reasoning>Visible answer." },
      {
        role: "assistant",
        content: "<think>deciding which file to read</think>\nChecking package.json.",
        toolCalls: [{ id: "tc-1", name: "read", args: { path: "package.json" } }],
      },
      { role: "assistant", content: "Answer.\n<think>unclosed reasoning tail" },
      { role: "assistant", content: "template prefill thoughts\n</think>\nClean answer." },
    ])
    expect(out[0].content).toBe(multiLine)
    expect(out[1].content).toBe("Final line 1.\nFinal line 2.")
    expect(out[2].content).toBe("Visible answer.")
    expect(out[3].content).toBe("Checking package.json.")
    expect(out[3].toolCalls).toHaveLength(1)
    expect(out[4].content).toBe("Answer.")
    expect(out[5].content).toBe("Clean answer.")
  })

  test("truncateToolOutput keeps head and tail with a truncation marker", () => {
    const text = `HEAD_MARKER_${"x".repeat(2000)}_TAIL_MARKER`
    const capped = truncateToolOutput(text, 500)
    expect(capped.length).toBeLessThanOrEqual(500)
    expect(capped).toContain("HEAD_MARKER_")
    expect(capped).toContain("_TAIL_MARKER")
    expect(capped).toContain("[truncated ")
  })

  test("summarizeToolTraces summarizes reloaded content-only tool messages and caps old traces to 500 chars", () => {
    const huge = `START_${"z".repeat(3000)}_END`
    const messages = [
      { role: "user" as const, content: "inspect codebase" },
      { role: "assistant" as const, content: "", toolCalls: [{ id: "tc1", name: "read", args: { path: "big.ts" } }] },
      // Reloaded from SQLite: no toolResults property, only content + toolCallID
      { role: "tool" as const, toolCallID: "tc1", content: huge },
      // Recent tail (>= 8 messages) kept verbatim
      ...Array.from({ length: 8 }, (_, i) => ({
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `tail ${i}`,
      })),
    ]
    const summarized = summarizeToolTraces(messages, 5)
    const summaryMsg = summarized.find(
      m => typeof m.content === "string" && m.content.includes("[Earlier Tool Execution Summary:"),
    )
    expect(summaryMsg).toBeDefined()
    const summaryText = String(summaryMsg?.content)
    expect(summaryText).toContain("read:")
    expect(summaryText).toContain("START_")
    expect(summaryText).toContain("_END")
    expect(summaryText.length).toBeLessThan(OLD_TOOL_TRACE_MAX_CHARS + 120)
    expect(summarized.some(m => m.content === "tail 7")).toBe(true)
  })
})

