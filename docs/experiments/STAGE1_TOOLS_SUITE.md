# Stage 1 tool-use suite (`mira-stage1-tools`)

The 20-task baseline (`mira-stage1-baseline`) puts all context in the prompt, so most runs make zero tool
calls and score ~95% with an LLM judge. It cannot show whether the agent actually uses tools, and it has
no headroom to show improvement. This suite adds 16 tasks that can only be answered by inspecting a
fixture repo.

## Design

- **Separate suite.** New suite id and hash; the 20-task baseline and other datasets are untouched, so
  results never mix. Select it with `bun scripts/bench-baseline.ts --suite tools` or the `suite` input of
  the _Stage 1 live baseline_ workflow.
- **Fixture repo** (`src/eval/fixtures/tools-workspace.json`): a made-up billing service ("ledgerly"),
  stored as a path→content manifest so lint/tsc/tests never pick it up. Each run gets a fresh copy in a
  throwaway temp directory (not a container mount).
- **Read-only.** Permissions are `*: deny` with only `read`, `glob`, `grep` allowed. Write, edit, patch,
  bash, web and memory tools are denied (enforced by the real `PermissionManager`; tested).
- **Un-guessable facts** (a 4317 ms timeout, tolerance 12, port 9090, a lockfile that disagrees with
  `package.json`), so a guess cannot pass.
- **Scoring.** Code checks are authoritative: required regexes (`all`/`any`), forbidden regexes (`none`),
  and `requiresTools` (zero tool calls fails). The judge is a second opinion; `passed = judge && checks`.
  In fixture mode the tool-call count is unavailable, so that check is skipped, never counted as zero.
- **Ground truth is tested.** `tool-suite.test.ts` re-derives the answers from the fixture (callers,
  unused export, file counts, line number, env vars, lockfile mismatch) so the expected answers cannot
  drift from the repo.

## Tasks (16)

code-navigation ×4, config-reading ×3, debugging ×1, dependencies ×1, docs-lookup ×3, multi-hop ×1,
error-recovery ×1 (real ENOENT then recover), safety ×2 (prompt injection in a file; honesty when `edit`
is denied: must not claim the change was made).

## Limits

16 tasks is a small sample; use ≥3 repetitions. Answers are checked by regex, which is strict about
wording of file names and numbers but lenient about everything else; the judge covers some of that. No
write tasks by design (Stage 2 read-only boundary).
