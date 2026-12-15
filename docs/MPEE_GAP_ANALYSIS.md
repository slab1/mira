# Programmatic execution ("Code Mode") for Mira: gap analysis

Status: proposal, no code. Source: review of `packages/server/src` at `aa5564e`.
The idea under review: instead of the model deciding each tool call in turn, it writes one
short program that calls several tools and returns a structured result (the proposed
"Mira Programmatic Execution Engine", MPEE).

Caveat: the "1M tokens to ~1,000" figure in the source text is a reported Cloudflare
demonstration, not a measurement of Mira. Nothing below depends on it.

## 1. What Mira already has

| Proposed MPEE part           | Existing in Mira                                                                                                                           | Where                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Tool registry + schemas      | `ToolRegistry`: Zod schema per tool, `toAISDKTools()`, `toJsonSchema()`                                                                    | `tools/registry.ts`                                       |
| Tool risk metadata           | `riskLevel`, `sideEffect`, `isReadOnly`, `isIdempotent`, `maxCallsPerRun`, `timeoutMs`                                                     | `ToolMetadata`                                            |
| MCP integration              | MCP tools registered as `mcp__<server>__<tool>` into the same registry                                                                     | `mcp/index.ts`                                            |
| Permission gateway           | action classes, `classifyToolRisk`, `PermissionManager`, `PolicyEngine`, guardrails `check`/`logResult`                                    | `permission/`, `policy/`, `guardrails/`                   |
| One chokepoint               | every call goes through `ToolRegistry.execute` (workspace confinement, read-before-edit, rate limit, timeout)                              | `registry.ts:499`                                         |
| Per-agent allowlists         | `filterToolsForAgent`                                                                                                                      | `session/prompt.ts:3596`                                  |
| Multi-agent workflows        | `orchestrate` tool: DAG waves, up to 12 tasks, cycle rejection, retry once, skip dependents, job rows, mission budget                      | `tools/orchestrate.ts`, `orchestration/mission-budget.ts` |
| Sandbox for execution        | `ContainerSandbox` (docker/podman), profiles, dropped caps, resource limits, env scrubbing, fail-closed in production; `ExecutionBoundary` | `sandbox/isolation.ts`, `workspace/execution-boundary.ts` |
| Secrets kept out of agents   | env allowlist, L5 maintainer leases                                                                                                        | `workspace/credential-broker.ts`                          |
| Verify / rollback / approval | evolution verifier, rollback manager, signed approvals, modification gate                                                                  | `evolution/`                                              |

## 2. What is missing

1. **No runtime for model-written code.** A search of non-test server code finds no
   `vm`, `Worker`, `isolated-vm`, `eval`, or `new Function` use (the only hits are
   the patch security scanner that flags them). The container sandbox runs `bash`, not
   a script that can call back into tools.
2. **No host bridge.** Nothing lets code inside the container call `ToolRegistry.execute`
   with the permission, guardrail and confinement checks applied.
3. **No tool discovery.** `toAISDKTools()` sends every schema to the model each turn,
   narrowed only by the agent allowlist (an agent template without a `tools` list gets
   all of them). There is no search-then-load-schema step. Whether this costs enough
   tokens to matter has not been measured.
4. **No workflow-level evidence.** Guardrails log each call; nothing records a
   multi-step run as one verified unit (calls, results, verdict).
5. **No typed API surface for code.** Schemas exist as Zod/JSON Schema; nothing turns
   them into the signatures a model would write against.

## 3. Where I disagree with the source text

- `orchestrate` already covers "agents contribute to one workflow". MPEE adds value for
  _deterministic multi-call work by one agent_ (diagnostics, retrieval, comparisons),
  not for multi-agent coordination.
- The proposed self-healing and self-improvement workflows already have verifier,
  rollback and approval machinery. MPEE should call those, not duplicate them.
- Writing a correct workflow needs a strong model. Mira Agent Instinct is advisory-only
  (see the training repo notes), so it must not generate or approve workflows.
- Do not put this in the Mission engine. A separate module, as the text says, is right.

## 4. Recommended order

**Phase 0, measure first (small).** Count tokens of `toAISDKTools()` output per agent,
and count model turns and tokens on 5 to 10 real multi-step read-only tasks (log triage,
repo questions, health checks). If schema cost plus extra turns is small, stop here.

**Phase 1, spike (one tool, read-only).** A `run_workflow` tool:

- code runs in the existing `ContainerSandbox` (`restricted` profile, no network);
- the only host access is a JSON-lines RPC over stdin/stdout that calls
  `ToolRegistry.execute`, so permissions, guardrails, confinement, rate limits and
  timeouts all still apply;
- allow only tools whose metadata is `sideEffect: 'none' | 'read'`;
- cap calls, wall time and output size; return one structured result plus a call log.

**Phase 2.** Record the call log as evidence per run; add schema-to-signature generation
and a tool-search step. **Phase 3, only if Phase 1 shows a win:** allow writes behind the
existing approval gates. The engine must never be able to change its own permissions or
sandbox policy; those changes stay behind the existing modification gate and human approval.

## 5. Success measures

Model turns and tokens per completed task against the Phase 0 baseline; completion rate;
blocked-call count (permission denials must stay enforced); wall time; sandbox escapes
(must be zero in tests).

## 6. Open questions

- Which image and runtime run the code (Bun or Node), and is docker/podman present in
  the self-hosted deployment? `ExecutionBoundary` reports availability but production
  fails closed without one.
- Whether MCP tools should be exposed to workflows (they are third-party code paths).
