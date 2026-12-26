import { describe, test, expect } from "bun:test"
import { z } from "zod"
import { orchestrateTool } from "./orchestrate.js"
import { validateDAG, planDAG } from "./orchestrate-planner.js"
import type { ToolContext } from "./registry.js"
import type { Bus } from "../bus/index.js"
import type { JsonValue } from "../types/index.js"

const taskResultSchema = z.object({
  goal: z.string().optional(),
  status: z.string().optional(),
  error: z.string().optional(),
  waves: z.number().optional(),
  total: z.number().optional(),
  completed: z.number().optional(),
  failed: z.number().optional(),
  skipped: z.number().optional(),
  denseFallback: z.boolean().optional(),
  denseGraph: z.boolean().optional(),
  merged: z.string().optional(),
  jobIDs: z.array(z.object({ taskID: z.string(), jobID: z.string() })).optional(),
  results: z.array(z.object({ id: z.string(), status: z.string(), preview: z.string().optional() })).optional(),
})

type RunnerOpts = { prompt: string; parentID: string; agent?: string; title?: string; signal?: AbortSignal }
type Runner = (opts: RunnerOpts) => Promise<{ sessionID: string; text: string }>

interface CapturedEvent { type: string; sessionID?: string; payload?: unknown }

function makeBus(captured: CapturedEvent[]): Bus {
  return {
    publish: (event: { type: string; sessionID?: string; payload?: JsonValue }): void => {
      captured.push({ type: event.type, sessionID: event.sessionID, payload: event.payload })
    },
  } as unknown as Bus
}

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return { sessionID: "sess-orch-test", messageID: "msg-1", ...overrides } as ToolContext
}

// ── validateDAG ──────────────────────────────────────────────────────

describe("validateDAG", () => {
  test("ok for a simple linear DAG", () => {
    const res = validateDAG([
      { id: "a", prompt: "do a", budgetSteps: 10 },
      { id: "b", prompt: "do b", budgetSteps: 10, dependsOn: ["a"], contextFrom: ["a"] },
    ])
    expect(res).toEqual({ ok: true })
  })

  test("rejects unknown dependsOn", () => {
    const res = validateDAG([{ id: "a", prompt: "do a", budgetSteps: 10, dependsOn: ["ghost"] }])
    expect(res.ok).toBe(false)
    if (res.ok === false) expect(res.error).toContain('unknown "ghost"')
  })

  test("rejects contextFrom outside dependsOn", () => {
    const res = validateDAG([
      { id: "a", prompt: "do a", budgetSteps: 10 },
      { id: "b", prompt: "do b", budgetSteps: 10, dependsOn: ["a"], contextFrom: ["zzz"] },
    ])
    expect(res.ok).toBe(false)
    if (res.ok === false) expect(res.error).toContain("must be a subset of dependsOn")
  })

  test("rejects cycles", () => {
    const res = validateDAG([
      { id: "a", prompt: "do a", budgetSteps: 10, dependsOn: ["b"] },
      { id: "b", prompt: "do b", budgetSteps: 10, dependsOn: ["a"] },
    ])
    expect(res.ok).toBe(false)
    if (res.ok === false) expect(res.error).toContain("cycle")
  })
})

// ── planDAG ──────────────────────────────────────────────────────────

describe("planDAG (fail-closed planner)", () => {
  test("OK: parses + validates planner JSON", async () => {
    const gateway = {
      complete: async (): Promise<{ text: string }> => ({
        text: JSON.stringify({
          tasks: [
            { id: "t1", prompt: "first", budgetSteps: 5 },
            { id: "t2", prompt: "second", budgetSteps: 10, dependsOn: ["t1"], contextFrom: ["t1"] },
          ],
          mergeStrategy: "lead-synthesis",
        }),
      }),
    }
    const out = await planDAG("goal", undefined, gateway)
    expect("plan" in out).toBe(true)
    if ("plan" in out) {
      expect(out.plan.tasks.map(t => t.id)).toEqual(["t1", "t2"])
      expect(out.plan.mergeStrategy).toBe("lead-synthesis")
    }
  })

  test("non-JSON planner output fails closed", async () => {
    const gateway = {
      complete: async (): Promise<{ text: string }> => ({ text: "here is my plan: do stuff, no json at all" }),
    }
    const out = await planDAG("goal", undefined, gateway)
    expect("error" in out).toBe(true)
    if ("error" in out) expect(out.error).toContain("non-JSON")
  })

  test("missing gateway fails closed", async () => {
    const out = await planDAG("goal", undefined, null)
    expect("error" in out).toBe(true)
    if ("error" in out) expect(out.error).toContain("No gateway")
  })
})

// ── execute ──────────────────────────────────────────────────────────

describe("orchestrate execute", () => {
  test("2 completed / 1 failed-retried / 1 skipped with context forwarding", async () => {
    const calls: string[] = []
    const prompts: string[] = []
    const attempts = new Map<string, number>()
    const runner: Runner = async (opts) => {
      prompts.push(opts.prompt)
      const m = opts.prompt.match(/:: ([a-z0-9_-]+)\]/i)
      const id = m?.[1] ?? "unknown"
      calls.push(id)
      attempts.set(id, (attempts.get(id) ?? 0) + 1)
      if (id === "f") throw new Error("boom-f")
      if (id === "a") return { sessionID: "s-a", text: "ALPHA-RESULT" }
      if (id === "c") return { sessionID: "s-c", text: "CHARLIE-RESULT" }
      return { sessionID: `s-${id}`, text: `text-${id}` }
    }
    const events: CapturedEvent[] = []
    const raw = await orchestrateTool.execute(
      {
        goal: "test goal",
        tasks: [
          { id: "a", prompt: "work a", budgetSteps: 10 },
          { id: "f", prompt: "work f", budgetSteps: 10 },
          { id: "c", prompt: "work c", budgetSteps: 10, dependsOn: ["a"], contextFrom: ["a"] },
          { id: "s", prompt: "work s", budgetSteps: 10, dependsOn: ["f"] },
        ],
        mergeStrategy: "lead-synthesis",
      },
      baseCtx({ subagentRunner: runner, bus: makeBus(events) }),
    )
    const out = taskResultSchema.parse(raw)
    expect(out.completed).toBe(2)
    expect(out.failed).toBe(1)
    expect(out.skipped).toBe(1)
    // Failed node retried exactly once (2 attempts), then downstream skipped
    expect(attempts.get("f")).toBe(2)
    const byId = new Map((out.results ?? []).map(r => [r.id, r.status]))
    expect(byId.get("a")).toBe("completed")
    expect(byId.get("c")).toBe("completed")
    expect(byId.get("f")).toBe("failed")
    expect(byId.get("s")).toBe("skipped")
    // Context forwarding: c's prompt carries a's summary
    const cPrompt = prompts.find(p => p.includes(":: c]"))
    expect(cPrompt).toBeDefined()
    expect(cPrompt as string).toContain("[a summary]")
    expect(cPrompt as string).toContain("ALPHA-RESULT")
    // Bus completion events per node
    const updated = events.filter(e => e.type === "job.updated")
    expect(updated.length).toBeGreaterThanOrEqual(3)
  }, 10_000)

  test("rejects unknown agent (fail-closed)", async () => {
    const runner: Runner = async () => ({ sessionID: "s", text: "x" })
    const raw = await orchestrateTool.execute(
      { goal: "g", tasks: [{ id: "a", prompt: "p", budgetSteps: 10, agent: "nope-not-real" }], mergeStrategy: "lead-synthesis" },
      baseCtx({ subagentRunner: runner }),
    ) as Record<string, JsonValue>
    expect(raw["error"]).toBeDefined()
    expect(String(raw["error"])).toContain("unknown agent")
  })

  test("rejects cycles (fail-closed, no silent sequential)", async () => {
    const runner: Runner = async () => ({ sessionID: "s", text: "x" })
    const raw = await orchestrateTool.execute(
      {
        goal: "g",
        tasks: [
          { id: "a", prompt: "p", budgetSteps: 10, dependsOn: ["b"] },
          { id: "b", prompt: "p", budgetSteps: 10, dependsOn: ["a"] },
        ],
        mergeStrategy: "lead-synthesis",
      },
      baseCtx({ subagentRunner: runner }),
    ) as Record<string, JsonValue>
    expect(raw["error"]).toBeDefined()
    expect(String(raw["error"])).toContain("cycle")
  })

  test("dense graphs preserve dependency order instead of flattening to one wave", async () => {
    const completed = new Set<string>()
    const dependencies = new Map([
      ["t1", []],
      ["t2", ["t1"]],
      ["t3", ["t1", "t2"]],
    ])
    const runner: Runner = async (opts) => {
      const id = opts.prompt.match(/:: ([a-z0-9_-]+)\]/)?.[1] ?? ""
      for (const dependency of dependencies.get(id) ?? []) {
        expect(completed.has(dependency)).toBe(true)
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
      completed.add(id)
      return { sessionID: "s", text: `done:${id}` }
    }
    const raw = await orchestrateTool.execute(
      {
        goal: "dense goal",
        tasks: [
          { id: "t1", prompt: "one", budgetSteps: 10 },
          { id: "t2", prompt: "two", budgetSteps: 10, dependsOn: ["t1"] },
          { id: "t3", prompt: "three", budgetSteps: 10, dependsOn: ["t1", "t2"] },
        ],
        mergeStrategy: "lead-synthesis",
      },
      baseCtx({ subagentRunner: runner }),
    )
    const out = taskResultSchema.parse(raw)
    expect(out.waves).toBe(3)
    expect(out.denseFallback).toBe(false)
    expect(out.denseGraph).toBe(true)
    expect(out.completed).toBe(3)
  }, 10_000)

  test("background mode acknowledges immediately and runs waves deferred", async () => {
    const runner: Runner = async (opts) => {
      const m = opts.prompt.match(/:: ([a-z0-9_-]+)\]/i)
      return { sessionID: `s-${m?.[1] ?? "x"}`, text: `text-${m?.[1] ?? "x"}` }
    }
    const events: CapturedEvent[] = []
    const raw = await orchestrateTool.execute(
      {
        goal: "bg goal",
        tasks: [
          { id: "a", prompt: "work a", budgetSteps: 10 },
          { id: "b", prompt: "work b", budgetSteps: 10 },
        ],
        mergeStrategy: "lead-synthesis",
        background: true,
      },
      baseCtx({ subagentRunner: runner, bus: makeBus(events) }),
    )
    const out = taskResultSchema.parse(raw)
    expect(out.status).toBe("background")
    expect(out.jobIDs?.length).toBe(2)
    // Deferred runner: wait for the final orchestrateComplete Bus event
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (events.some(e => e.type === "message.updated" && JSON.stringify(e.payload).includes("orchestrateComplete"))) break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(events.some(e => e.type === "message.updated" && JSON.stringify(e.payload).includes("orchestrateComplete"))).toBe(true)
    expect(events.filter(e => e.type === "job.updated").length).toBe(2)
  }, 10_000)

  test("forwards structured OrchestrateHandoffEnvelope along contextFrom edges and emits handoff metadata", async () => {
    const prompts: string[] = []
    const runner: Runner = async (opts) => {
      prompts.push(opts.prompt)
      const m = opts.prompt.match(/:: ([a-z0-9_-]+)\]/i)
      const id = m?.[1] ?? "unknown"
      return { sessionID: `child-${id}`, text: `output-${id}` }
    }
    const events: CapturedEvent[] = []
    const raw = (await orchestrateTool.execute(
      {
        goal: "handoff goal",
        tasks: [
          { id: "impl", prompt: "implement feature", agent: "coder", budgetSteps: 10 },
          { id: "qa", prompt: "verify feature", agent: "reviewer", budgetSteps: 10, dependsOn: ["impl"], contextFrom: ["impl"] },
        ],
        mergeStrategy: "lead-synthesis",
      },
      baseCtx({ subagentRunner: runner, bus: makeBus(events) }),
    )) as {
      results?: Array<{ id: string; handoff?: { taskId: string; agent: string; sessionID?: string; changedFiles: string[] } }>
    }

    const implRes = raw.results?.find((r) => r.id === "impl")
    expect(implRes?.handoff).toBeDefined()
    expect(implRes?.handoff?.taskId).toBe("impl")
    expect(implRes?.handoff?.agent).toBe("coder")
    expect(implRes?.handoff?.sessionID).toBe("child-impl")
    expect(Array.isArray(implRes?.handoff?.changedFiles)).toBe(true)

    const qaPrompt = prompts.find((p) => p.includes(":: qa]")) ?? ""
    expect(qaPrompt).toContain("[Upstream Handoff impl]")
    expect(qaPrompt).toContain("agent=coder")
    expect(qaPrompt).toContain("session=child-impl")
    expect(qaPrompt).toContain("output-impl")

    const busHandoffEvent = events.find(
      (e) => e.type === "job.updated" && (e.payload as { handoff?: unknown } | undefined)?.handoff,
    )
    expect(busHandoffEvent).toBeDefined()
  }, 10_000)

  const makeMockCostDb = (
    sessionCosts: Map<string, number>,
    sessionToolCalls: Map<string, number> = new Map(),
  ) => {
    const makeChain = () => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        set: () => chain,
        values: () => chain,
        returning: () => Promise.resolve([]),
        then: (resolve: (v: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
      }
      return chain
    }
    return {
      sqlite: {
        prepare: (sql: string) => ({
          get: (id: string) =>
            sql.includes("FROM parts")
              ? { cnt: sessionToolCalls.get(id) ?? 0 }
              : { cost_usd: sessionCosts.get(id) ?? 0 },
        }),
      },
      select: () => makeChain(),
      insert: () => makeChain(),
      update: () => makeChain(),
    }
  }

  test("reconciles real child sessions.cost_usd into MissionBudget and blocks wave 2 when maxCostUSD is exhausted", async () => {
    const { MissionBudget, withAmbientMission } = await import("../orchestration/mission-budget.js")
    const sessionCosts = new Map<string, number>()
    const mockDb = makeMockCostDb(sessionCosts)
    const executed: string[] = []
    const runner = async (opts: {
      prompt: string
      parentID: string
      onSessionCreated?: (id: string) => void | Promise<void>
    }) => {
      const m = opts.prompt.match(/:: ([a-z0-9_-]+)\]/i)
      const id = m?.[1] ?? "x"
      executed.push(id)
      const childId = `child-cost-${id}`
      await opts.onSessionCreated?.(childId)
      // Wave 1 spends $0.95 of a $1.00 mission cap (reserve for wave 2 exceeds remaining headroom).
      sessionCosts.set(childId, id === "w1" ? 0.95 : 0.2)
      return { sessionID: childId, text: `done-${id}` }
    }
    const events: CapturedEvent[] = []
    const mission = new MissionBudget({
      missionID: "mission-cost-test",
      caps: { maxAgents: 10, maxCostUSD: 1.0 },
    })

    const raw = (await withAmbientMission(mission, () =>
      orchestrateTool.execute(
        {
          goal: "cost cap goal",
          tasks: [
            { id: "w1", prompt: "expensive first step", budgetSteps: 5 },
            { id: "w2", prompt: "blocked second step", budgetSteps: 5, dependsOn: ["w1"] },
          ],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({ subagentRunner: runner, bus: makeBus(events), db: mockDb } as unknown as Partial<ToolContext>),
      ),
    )) as {
      completed?: number
      skipped?: number
      results?: Array<{ id: string; status: string; preview?: string }>
      missionBudget?: { usage: { costUSD: number }; blockedBy?: string }
    }

    expect(executed).toEqual(["w1"])
    expect(raw.completed).toBe(1)
    expect(raw.skipped).toBe(1)
    expect(raw.missionBudget?.usage.costUSD).toBeCloseTo(0.95, 6)
    expect(raw.missionBudget?.blockedBy).toBe("cost")
    expect(
      events.some(
        (e) =>
          e.type === "cost.warning" &&
          (e.payload as { reason?: string } | undefined)?.reason === "cost",
      ),
    ).toBe(true)
  }, 10_000)

  test("reconciles incremental retry spend without double-counting and blocks retry after cost exhaustion", async () => {
    const { MissionBudget, withAmbientMission } = await import("../orchestration/mission-budget.js")
    const sessionCosts = new Map<string, number>()
    const mockDb = makeMockCostDb(sessionCosts)
    let calls = 0
    const runner = async (opts: {
      onSessionCreated?: (id: string) => void | Promise<void>
    }) => {
      calls += 1
      const childId = "child-retry-cost"
      await opts.onSessionCreated?.(childId)
      if (calls === 1) {
        sessionCosts.set(childId, 0.25)
        throw new Error("transient failure")
      }
      sessionCosts.set(childId, 0.6)
      return { sessionID: childId, text: "recovered" }
    }
    const mission = new MissionBudget({
      missionID: "mission-retry-delta",
      caps: { maxAgents: 10, maxCostUSD: 1.0 },
    })

    const raw = (await withAmbientMission(mission, () =>
      orchestrateTool.execute(
        {
          goal: "retry delta",
          tasks: [{ id: "r1", prompt: "flaky step", budgetSteps: 5 }],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({ subagentRunner: runner, bus: makeBus([]), db: mockDb } as unknown as Partial<ToolContext>),
      ),
    )) as { completed?: number; missionBudget?: { usage: { costUSD: number } } }

    expect(calls).toBe(2)
    expect(raw.completed).toBe(1)
    // Exact accumulated spend is $0.60, not $0.25 + $0.60 = $0.85.
    expect(raw.missionBudget?.usage.costUSD).toBeCloseTo(0.6, 6)

    // Now test retry refusal when the first failed attempt already exhausts the cost cap.
    let exhaustedCalls = 0
    const expensiveFailRunner = async (opts: {
      onSessionCreated?: (id: string) => void | Promise<void>
    }) => {
      exhaustedCalls += 1
      const childId = "child-retry-exhausted"
      await opts.onSessionCreated?.(childId)
      sessionCosts.set(childId, 0.98)
      throw new Error("expensive failure")
    }
    const tightMission = new MissionBudget({
      missionID: "mission-retry-exhausted",
      caps: { maxAgents: 10, maxCostUSD: 1.0 },
    })
    const out2 = (await withAmbientMission(tightMission, () =>
      orchestrateTool.execute(
        {
          goal: "retry blocked",
          tasks: [{ id: "r2", prompt: "too expensive", budgetSteps: 5 }],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({ subagentRunner: expensiveFailRunner, bus: makeBus([]), db: mockDb } as unknown as Partial<ToolContext>),
      ),
    )) as { failed?: number; results?: Array<{ preview?: string }>; missionBudget?: { usage: { costUSD: number } } }

    expect(exhaustedCalls).toBe(1)
    expect(out2.failed).toBe(1)
    expect(out2.results?.[0]?.preview).toContain("retry denied: mission budget exhausted (cost)")
    expect(out2.missionBudget?.usage.costUSD).toBeCloseTo(0.98, 6)
  }, 10_000)

  test("reconciles actual child tool calls from parts without double-counting and blocks wave 2 and retries when maxToolCalls is exhausted", async () => {
    const { MissionBudget, withAmbientMission } = await import("../orchestration/mission-budget.js")
    const sessionCosts = new Map<string, number>()
    const sessionToolCalls = new Map<string, number>()
    const mockDb = makeMockCostDb(sessionCosts, sessionToolCalls)
    const executed: string[] = []
    const runner = async (opts: {
      prompt: string
      onSessionCreated?: (id: string) => void | Promise<void>
    }) => {
      const m = opts.prompt.match(/:: ([a-z0-9_-]+)\]/i)
      const id = m?.[1] ?? "x"
      executed.push(id)
      const childId = `child-tc-${id}`
      await opts.onSessionCreated?.(childId)
      // Wave 1 makes 5 actual tool calls against a cap of 5 (not approximated as 1).
      sessionToolCalls.set(childId, id === "w1" ? 5 : 2)
      return { sessionID: childId, text: `done-${id}` }
    }
    const mission = new MissionBudget({
      missionID: "mission-tc-wave",
      caps: { maxAgents: 10, maxToolCalls: 5 },
    })
    const raw = (await withAmbientMission(mission, () =>
      orchestrateTool.execute(
        {
          goal: "tool call cap goal",
          tasks: [
            { id: "w1", prompt: "five tool calls", budgetSteps: 10 },
            { id: "w2", prompt: "blocked wave two", budgetSteps: 10, dependsOn: ["w1"] },
          ],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({ subagentRunner: runner, bus: makeBus([]), db: mockDb } as unknown as Partial<ToolContext>),
      ),
    )) as {
      completed?: number
      skipped?: number
      missionBudget?: { usage: { toolCalls: number }; blockedBy?: string }
    }

    expect(executed).toEqual(["w1"])
    expect(raw.completed).toBe(1)
    expect(raw.skipped).toBe(1)
    expect(raw.missionBudget?.usage.toolCalls).toBe(5)
    expect(raw.missionBudget?.blockedBy).toBe("max-tool-calls")

    // Retry delta test: attempt 1 executes 2 calls and fails; attempt 2 brings total to 5 (delta = 3, not 7).
    let retryCalls = 0
    const retryRunner = async (opts: {
      onSessionCreated?: (id: string) => void | Promise<void>
    }) => {
      retryCalls += 1
      const childId = "child-tc-retry"
      await opts.onSessionCreated?.(childId)
      if (retryCalls === 1) {
        sessionToolCalls.set(childId, 2)
        throw new Error("transient tool failure")
      }
      sessionToolCalls.set(childId, 5)
      return { sessionID: childId, text: "recovered" }
    }
    const retryMission = new MissionBudget({
      missionID: "mission-tc-retry",
      caps: { maxAgents: 10, maxToolCalls: 10 },
    })
    const retryOut = (await withAmbientMission(retryMission, () =>
      orchestrateTool.execute(
        {
          goal: "retry tool delta",
          tasks: [{ id: "r1", prompt: "flaky tool task", budgetSteps: 10 }],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({ subagentRunner: retryRunner, bus: makeBus([]), db: mockDb } as unknown as Partial<ToolContext>),
      ),
    )) as { completed?: number; missionBudget?: { usage: { toolCalls: number } } }

    expect(retryCalls).toBe(2)
    expect(retryOut.completed).toBe(1)
    expect(retryOut.missionBudget?.usage.toolCalls).toBe(5)

    // Retry blocked immediately when first failed attempt hits maxToolCalls.
    let blockedRetryCalls = 0
    const exhaustedRetryRunner = async (opts: {
      onSessionCreated?: (id: string) => void | Promise<void>
    }) => {
      blockedRetryCalls += 1
      const childId = "child-tc-exhausted"
      await opts.onSessionCreated?.(childId)
      sessionToolCalls.set(childId, 4)
      throw new Error("too many tool calls")
    }
    const tightMission = new MissionBudget({
      missionID: "mission-tc-tight",
      caps: { maxAgents: 10, maxToolCalls: 4 },
    })
    const blockedOut = (await withAmbientMission(tightMission, () =>
      orchestrateTool.execute(
        {
          goal: "retry blocked by tools",
          tasks: [{ id: "r2", prompt: "exhausted tool task", budgetSteps: 10 }],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({ subagentRunner: exhaustedRetryRunner, bus: makeBus([]), db: mockDb } as unknown as Partial<ToolContext>),
      ),
    )) as { failed?: number; results?: Array<{ preview?: string }>; missionBudget?: { usage: { toolCalls: number } } }

    expect(blockedRetryCalls).toBe(1)
    expect(blockedOut.failed).toBe(1)
    expect(blockedOut.results?.[0]?.preview).toContain("retry denied: mission budget exhausted (max-tool-calls)")
    expect(blockedOut.missionBudget?.usage.toolCalls).toBe(4)
  }, 10_000)

  test("taskTool and orchestrateTool enforce ctx.ownerId/orgId when workspaceContext is absent", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { WorkspaceManager } = await import("../workspace/manager.js")
    const { taskTool } = await import("./task.js")

    const regDir = mkdtempSync(join(tmpdir(), "mira-deleg-reg-"))
    const aliceDir = mkdtempSync(join(tmpdir(), "mira-deleg-alice-"))
    const bobDir = mkdtempSync(join(tmpdir(), "mira-deleg-bob-"))
    const manager = new WorkspaceManager({ registryDir: regDir })
    const aliceProj = manager.registerProject({
      id: "proj-alice",
      name: "Alice Project",
      repoPath: aliceDir,
      ownerId: "alice",
      orgId: "org-alice",
    })
    const bobProj = manager.registerProject({
      id: "proj-bob",
      name: "Bob Project",
      repoPath: bobDir,
      ownerId: "bob",
      orgId: "org-bob",
    })

    const aliceCtxOverrides = {
      workspaceManager: manager,
      workspaceContext: undefined,
      ownerId: "alice",
      orgId: "org-alice",
      projectId: aliceProj.id,
      bus: makeBus([]),
    } as unknown as Partial<ToolContext>

    try {
      // taskTool denies Alice accessing Bob's project even with no parent workspaceContext
      let taskErr: unknown
      try {
        await taskTool.execute(
          {
            description: "cross owner task",
            prompt: "read bob repo",
            projectId: bobProj.id,
            background: false,
          },
          baseCtx({
            ...aliceCtxOverrides,
            subagentRunner: async () => ({ sessionID: "c-bob", text: "should-not-run" }),
          }),
        )
      } catch (e) {
        taskErr = e
      }
      expect(String(taskErr)).toMatch(/Access denied/i)

      // taskTool propagates Alice's ownerId/orgId onto child workspace when parent workspaceContext is absent
      let taskChildWsId: string | undefined
      await taskTool.execute(
        {
          description: "own task",
          prompt: "work on alice repo",
          projectId: aliceProj.id,
          background: false,
        },
        baseCtx({
          ...aliceCtxOverrides,
          subagentRunner: async (opts) => {
            taskChildWsId = opts.workspaceId
            return { sessionID: "c-alice", text: "ok" }
          },
        }),
      )
      expect(taskChildWsId).toBeDefined()
      const taskChildWs = manager.getWorkspace(taskChildWsId!)
      expect(taskChildWs?.ownerId).toBe("alice")
      expect(taskChildWs?.orgId).toBe("org-alice")

      // orchestrateTool denies Alice targeting Bob's project even with no parent workspaceContext
      let orchErr: unknown
      try {
        await orchestrateTool.execute(
          {
            goal: "cross owner orch",
            tasks: [{ id: "o1", prompt: "read bob", projectId: bobProj.id, budgetSteps: 5 }],
            mergeStrategy: "lead-synthesis",
          },
          baseCtx({
            ...aliceCtxOverrides,
            subagentRunner: async () => ({ sessionID: "o-bob", text: "should-not-run" }),
          }),
        )
      } catch (e) {
        orchErr = e
      }
      expect(String(orchErr)).toMatch(/Access denied/i)

      // orchestrateTool propagates Alice's ownerId/orgId onto child workspace when parent workspaceContext is absent
      let orchChildWsId: string | undefined
      const okOrch = (await orchestrateTool.execute(
        {
          goal: "own orch",
          tasks: [{ id: "o2", prompt: "work on alice", projectId: aliceProj.id, budgetSteps: 5 }],
          mergeStrategy: "lead-synthesis",
        },
        baseCtx({
          ...aliceCtxOverrides,
          subagentRunner: async (opts) => {
            orchChildWsId = opts.workspaceId
            return { sessionID: "o-alice", text: "ok" }
          },
        }),
      )) as { completed?: number }
      expect(okOrch.completed).toBe(1)
      expect(orchChildWsId).toBeDefined()
      const orchChildWs = manager.getWorkspace(orchChildWsId!)
      expect(orchChildWs?.ownerId).toBe("alice")
      expect(orchChildWs?.orgId).toBe("org-alice")
    } finally {
      rmSync(regDir, { recursive: true, force: true })
      rmSync(aliceDir, { recursive: true, force: true })
      rmSync(bobDir, { recursive: true, force: true })
    }
  }, 15_000)
})



