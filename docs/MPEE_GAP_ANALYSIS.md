# Programmatic execution ("Code Mode") for Mira: gap analysis

Status: analysis; Phase 0 infrastructure implemented, MPEE itself not built.
Original review baseline `aa5564e`; status table below re-checked at `872a398` (CI, Security, Pipeline,
Deployment, CD, Pages all passed on that commit: GitHub results, not a local run or a security audit).
The idea under review: instead of the model deciding each tool call in turn, it writes one
short program that calls several tools and returns a structured result (the proposed
"Mira Programmatic Execution Engine", MPEE).

Caveat: the "1M tokens to ~1,000" figure in the source text is a reported Cloudflare
demonstration, not a measurement of Mira. Nothing below depends on it.

## Implementation status (at `872a398`)

| Item                                  | Status                                                                              | Evidence / what remains                                                                                                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rollback missing-record fails closed  | Done                                                                                | PR #92, `system-rollback.ts`, unit test                                                                                                                                                            |
| Shared authorization boundary         | Done                                                                                | `ToolRegistry.authorizeToolCall`, `authorizeAndExecute`; session loop uses it; tests in `registry.test.ts`                                                                                         |
| Ask handling in non-interactive path  | Done                                                                                | `authorizeAndExecute` verifies and consumes a single-use HMAC-signed `approvalToken` bound to `(sessionID, tool, args)` via `ToolRegistry.verifyAndConsumeApprovalToken`; tested in `registry.test.ts` and `run-workflow.test.ts`. No `allowAsk` boolean bypass exists |
| Nothing else calls `execute` directly | Enforced                                                                            | `packages/server/src/tools/execute-guard.test.ts` scans non-test server source to enforce that only `session/prompt.ts` and `tools/registry.ts` call `registry.execute`, and system callers use `runInternalTool`                                               |
| Container for generated code          | Available                                                                           | `ContainerSandbox` (`isolated-experiment`/`production`, `--network none`); also new OCI warm sessions in `sandbox/session-manager.ts`                                                                                                                      |
| Host bridge                           | Done                                                                                | `workflow/dispatcher.ts` (protocol, allowlist, limits, hash-chained evidence), `runner.ts`, `client-source.ts`; tested against a real bun subprocess                                                                                                       |
| Tool search / deferred schemas        | Done, off by default                                                                | PR #96 (`features.toolSearch` / `MIRA_TOOL_SEARCH=1`); offline retrieval benchmark in `eval/tool-search-retrieval.test.ts`                                                                                                                                  |
| Read-only `run_workflow`              | Implemented & CI-checked, off by default                                            | `tools/run-workflow.ts`, `workflow/container.ts`. `MIRA_WORKFLOWS=1`; agents must list the tool; no mount, `--network none`, no host fallback. `.github/workflows/workflow-container.yml` passed 16/16 checks against Docker; run section 10 check on local host before enabling |
| Workflow evidence, aggregate budgets  | Done                                                                                | Hash-chained evidence with its root in the isolation audit log; calls charged to the shared `MissionBudget` via `admitToolCalls`                                                                   |
| MPEE benchmark vs plain tool calling  | No results                                                                          | Only the schema-size measurement (about 7,300 tokens for 39 tools, lower bound) exists                                                                                                             |

The bridge must not be called complete until every missing item above is implemented and tested.
Autonomous write workflows stay out of scope.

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
2. **(Partly resolved, see status table.) No complete host bridge; the shared authorization boundary now exists.** Permission checks live in
   `session/prompt.ts`, not in `ToolRegistry.execute`. A `run_workflow` tool that calls
   `execute` directly would skip `PermissionManager` for every inner call (a privilege
   bypass). The permission check must first be extracted into a boundary that both the
   session loop and workflow calls pass through.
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

- code runs in the existing `ContainerSandbox` using `isolated-experiment` or `production`
  (the `restricted` profile does NOT require a container, so it is not enough), with
  `--network none` (already set);
- the only host access is a JSON-lines RPC over stdin/stdout into the extracted
  authorization boundary (permission + guardrails + confinement + rate limit + timeout),
  so every inner call is authorized independently;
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

## 7. Research findings (added after review of primary sources)

**Measured on Mira.** 39 built-in tool schemas (name + description + JSON Schema) are about
29,400 characters, roughly 7,300 tokens (chars/4 estimate, not a tokenizer count).
`tools/other.ts` could not be converted to JSON Schema in the script, so this is a lower
bound, and MCP tools add more. Largest: orchestrate, review_coverage, task, browser, edit.
Conclusion: schema size alone does not justify MPEE for Mira today. It matters only if
many MCP servers are attached.

**What the vendors actually report (their own numbers, not independently verified):**

- Cloudflare Code Mode: two tools (`search`, `execute`) of about 1,000 tokens against a
  1.17M-token one-tool-per-endpoint server, measured with tiktoken. That gap comes from an
  API with thousands of endpoints; the page also cites "over 2 million" elsewhere.
- Anthropic, code execution with MCP: 150,000 to 2,000 tokens (98.7%) is one illustrative case.
- Anthropic, advanced tool use: tool search 77K to 8.7K tokens (85%) with accuracy gains on
  large tool libraries; programmatic tool calling 43,588 to 27,297 average tokens (37%) on
  research tasks. The 37% figure is the realistic one for Mira's kind of work.

**Security.** Cloudflare itself says V8 isolates are harder to harden than VMs and layers
extra defences. Anthropic lists sandboxing, resource limits and monitoring as real
operational cost. For Mira this supports the container-based, no-network, read-only-first
design in section 4 rather than an in-process JS sandbox.

**Revised recommendation.** Reorder the phases: (a) tool search / deferred schema loading
first (cheap, no code execution, directly attacks schema cost when MCP grows);
(b) programmatic calls only for read-only multi-step tasks, expecting tens of percent
savings and fewer model turns, not 99%; (c) measure on real Mira sessions before building.

## 8. Corrections after cross-review

A second review (another assistant, reading `main`) raised points I re-checked in code:

- **Confirmed, and it corrects section 1:** `PermissionManager.check` runs only in
  `session/prompt.ts` before `tools.execute`. My earlier table said permissions were part
  of the single chokepoint; they are not. Extracting that boundary is now Phase 0.
- **Confirmed:** `restricted` has `requiresContainer: false`; use a container profile.
- **Confirmed, existing bug, independent of MPEE:** `SystemRollbackManager.executeRollback`
  returns `success: true` (with `recorded: false`) when the proposal has no rollback
  record (`evolution/system-rollback.ts:461`). `patching/governance/index.ts:686` then
  calls `markRolledBack`, so an unrecorded rollback is reported as done.
  `evolution/rollback.ts:429` only checks `success` too. Fix: treat `recorded: false`
  as a failure (or an explicit indeterminate state) in both callers.
- **Not verified:** the other review's CI results and its claim about every workflow
  passing; I did not re-check those.
- **Where the reviews differ:** it proposes building a V8-isolate TypeScript runtime early.
  Cloudflare's own post says isolate sandboxes are harder to harden than VMs, and Mira
  already has a fail-closed container sandbox, so I would keep the container and treat a
  V8 isolate as an optional later option.

Revised order: (0) extract the shared authorization boundary and fix the rollback bug;
(1) tool search; (2) measure; (3) read-only programmatic spike in the container.

**Implementation update:**

- `SystemRollbackManager.executeRollback()` returns `success: false` when `recorded === false`, and `GovernanceGate.rollback()` now preserves the pre-rollback proposal state (`recoveryRequired: true`) rather than marking `'ROLLED_BACK'` when rollback execution fails.
- Shared permission + lane + workspace-escalation enforcement is extracted into `ToolRegistry.authorizeToolCall()` / `ToolRegistry.authorizeAndExecute()` (used by `SessionPrompt`), and `OciWarmSandboxSession.openRpcStream()` provides the JSON-lines stdin/stdout bridge for future sandboxed workflow execution.

## 9. Phase status

Phase 0 (authorization boundary, signed `approvalToken` proof, `execute-guard.test.ts`, rollback fix): done. Phase 1 (tool search + offline retrieval eval) and Phase 2 (read-only `run_workflow` + container isolation CI check): implemented behind feature flags (`MIRA_TOOL_SEARCH=1`, `MIRA_WORKFLOWS=1`), pending live end-to-end model benchmark.

## 10. run_workflow: manual container check (required before enabling)

The unit tests assert the container argv (no mounts, network none, read-only root, caps
dropped, unprivileged user) and run the real container-side client as a local process.
They do not start Docker or Podman. On a host with a healthy runtime, before setting
`MIRA_WORKFLOWS=1`:

**Scripted version of steps 1-4:** `cd packages/server && bun scripts/check-workflow-container.ts`
starts one container through the real launcher and client with a fake in-memory `read` tool (no host
files), inspects it while it runs (mounts, network, read-only root, caps, user, tmpfs noexec),
probes isolation from inside (no network, root not writable, no host mounts, uid 65534), and
checks that a missing runtime fails closed. It exits non-zero if anything fails. A stopped
daemon (step 4) is checked too (`--expect-runtime-unhealthy`, after stopping Docker).

**CI:** `.github/workflows/workflow-container.yml` runs both on a real Docker daemon (GitHub-hosted
Ubuntu) for changes to the workflow code. First run (2026-12-17, image `oven/bun:1.4.0-alpine`): 16/16
checks passed and the stopped-daemon check failed closed. This does not cover Podman, other images, or
your own host's Docker (Desktop, rootless, user namespaces); run the script there once before enabling
`MIRA_WORKFLOWS=1` in that environment.

1. Run a trivial workflow from an agent that lists `run_workflow` and confirm it returns.
2. `docker inspect` a running `mira-wf-*` container: `Mounts` must be empty (only the
   tmpfs), `NetworkMode` must be `none`, `ReadonlyRootfs` true, `CapDrop` ALL.
3. Confirm the image can run `bun -e` with a read-only root (the tmpfs at `/tmp` is
   `noexec`; if the image needs exec there, fix the image rather than loosening flags).
4. Stop the runtime daemon and confirm the call fails with `WORKFLOW_CONTAINER_UNAVAILABLE`
   and nothing runs on the host.
