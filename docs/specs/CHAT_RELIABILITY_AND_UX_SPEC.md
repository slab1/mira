# Mira Engineering Specification: Chat Reliability, Stream Recovery, & Cross-Client UX

**Status:** CHAT-01 to CHAT-06 implemented and tested on main; remaining items listed in the Implementation Status table below (verified 2026-12-16)  
**Verification Taxonomy:** `Implemented` | `Tested` (unit/mock) | `Integration-tested` | `Production-verified` | `Not implemented`  
**Related Specs:** `docs/specs/CORE_PROTECTION_AND_ISOLATION_SPEC.md`, `docs/specs/INBUILT_CONTAINER_SPEC.md`, `docs/MIRA_WEB_REVIEW_AND_FINDINGS.md`  
**Scope:** `packages/server/src/session/`, `packages/server/src/routes/session-extras.ts`, `packages/web/src/stores/app.ts`, `packages/web/src/api/client.ts`, `packages/web/src/components/ChatView.tsx`, `packages/tui/src/rpc/client.ts`, `packages/vscode-mira/src/extension.ts`, and `@mira/shared` stream schemas.

---

## 0. Implementation Status (verified 2026-12-16)

The sections below describe the original defects and the contract; most are now fixed. Naming in code: overflow code `SUBSCRIBER_QUEUE_OVERFLOW` (event `stream_overflow`), retention field `earliestRetainedSequence`.

| Item                                                                    | State                                             | Evidence                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CHAT-01 observable overflow, heartbeat skip                             | Tested                                            | `prompt.ts` `detachAndAbort`; `prompt-resume.test.ts` REG-01/02                                                                                                                                                                                                                                  |
| CHAT-02 stream discovery + reattach on reload                           | Tested                                            | `GET /session/:id/stream/status`; web `chat-reliability.test.ts` REG-04                                                                                                                                                                                                                          |
| CHAT-03 resync frame, durable milestones                                | Tested                                            | `chat_stream_events`; REG-05/06 server tests; `restart-reconcile.test.ts` (web)                                                                                                                                                                                                                  |
| CHAT-04 strict cursor + retention checks                                | Tested                                            | `STREAM_CURSOR_MISMATCH`, `replay_window_expired`, `cursor_ahead_of_stream`; REG-07                                                                                                                                                                                                              |
| CHAT-05 no false completion                                             | Tested (web, TUI, VS Code)                        | `STREAM_RECOVERY_EXHAUSTED`; VS Code `runChatResumeLoop` REG-08 tests                                                                                                                                                                                                                            |
| CHAT-06 idempotent submit                                               | Tested (server); implemented in all three clients | `prompt-resume.test.ts` REG-03/09                                                                                                                                                                                                                                                                |
| Stable live state (no remount flash)                                    | Tested (state level)                              | `clientKey` + debounced stage frame; `stream-stability.test.ts`                                                                                                                                                                                                                                  |
| Stopped-by-user note, continue from partial                             | Tested (store); UI not browser-verified           | `stoppedByUser`                                                                                                                                                                                                                                                                                  |
| Long transcripts                                                        | Partial                                           | pagination ("Load earlier messages") and a 50-turn render window exist; no row virtualization                                                                                                                                                                                                    |
| Shared SSE contract                                                     | Tested                                            | `packages/shared/src/utils/sse.ts` holds the canonical id grammar, terminal rule and 14 conformance vectors; web, TUI and VS Code each run them against their own consumer (clients do not import `@mira/shared` at runtime, so a single shared parser would need new build wiring in all three) |
| Keyboard handling of the HITL question dialog, extra ARIA announcements | Not verified                                      | permission-card focus restoration exists                                                                                                                                                                                                                                                         |

## 1. Current Baseline & Verification Status

Mira's chat subsystem already goes well beyond a basic chat UI, and includes a first-generation sequenced SSE mechanism and persistent `chat_streams` metadata table:

| Capability Area                     | Current Repository Baseline                                                                                                                                                                                                                                                                                                            | Status                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Web Conversation & Composer**     | Session creation/selection/deletion/history, multiline composer, attachments, pasted files, `@` file mentions, per-message model override, message queue, cancel/retry/rewind, workspace context/branches/checkpoints, parent/child session navigation, ARIA live status, scroll pinning (`packages/web/src/components/ChatView.tsx`). | **Implemented & Tested** (unit/UI); reload/long-session/a11y gaps remain.                                  |
| **Human-in-the-Loop Approvals**     | Inline `PermissionGateCard` and HITL question prompts inside `ChatView.tsx` backed by `/session/:id/permissions` + event stream.                                                                                                                                                                                                       | **Implemented & Tested**; keyboard focus restoration/trapping & reload reattachment require specification. |
| **Sequenced SSE & Stream Registry** | Server assigns `streamId:sequence` event IDs, records stream metadata in SQLite `chat_streams` (`id, session_id, message_id, status, last_sequence, created_at, updated_at, closed_at`), and buffers up to 1,000 `SequencedStreamEvent`s in `activeStreams` (`packages/server/src/session/prompt.ts`).                                 | **Partially implemented & Tested** (`prompt-resume.test.ts`); bounded only to in-memory live process.      |
| **Resume Endpoints & Heartbeats**   | `GET /session/:id/stream`, `GET /session/:id/prompt/resume`, and `POST /session/:id/prompt` with `Last-Event-ID`; 8s `: ping` SSE keepalive heartbeats (`session-extras.ts`, `prompt.ts`).                                                                                                                                             | **Partially implemented**; cursor validation, overflow signaling, and status discovery are incomplete.     |
| **Multi-Client Recovery Loops**     | Web (`client.ts`), TUI (`tui/src/rpc/client.ts`), and VS Code (`vscode-mira/src/extension.ts`) each attempt up to 3 `resumeStream` retries after mid-stream disconnect.                                                                                                                                                                | **Partially implemented**; all three share `CHAT-05` silent exit & `CHAT-06` missing idempotency key.      |

**Key Audit Clarification:** Mira does _not_ lack sequenced streams or `Last-Event-ID` endpoints. The engineering problem is **end-to-end recovery reliability**: ensuring zero silent event drops, reload/restart continuity, strict cursor/retention verification, explicit terminal accounting, and idempotent prompt submission across all three clients.

---

## 2. Reliability Gap Remediation & Acceptance Criteria (`CHAT-01` – `CHAT-06`)

### CHAT-01 — Eliminate Silent SSE Event Loss (`P1`)

- **Current Defect (`packages/server/src/session/prompt.ts:382–410`):**
  - `createSubscriber()` sets `MAX_QUEUE_SIZE = 250`. When `pendingWrites >= MAX_QUEUE_SIZE`, `send()` returns `Promise.resolve()` and silently drops the serialized frame while the connection remains open.
  - `writer.ready.catch(() => {})` swallows backpressure readiness failures, and `writer.write(chunk).catch(() => { closed = true })` closes lazily without triggering observable recovery or cleaning the subscriber until the next send/heartbeat tick.
- **Required Design:**
  1. **Observable Overflow Detachment:** Never drop a sequenced frame silently. When `pendingWrites >= MAX_QUEUE_SIZE`:
     - Immediately mark the subscriber overflowed (`overflowed = true`, `closed = true`) and remove it from `activeStream.subscribers`.
     - Best-effort attempt a terminal non-sequenced control frame (`event: stream_overflow` or `event: error` with `{ code: 'SUBSCRIBER_QUEUE_OVERFLOW', lastSafeSequence }`) before closing the underlying writer (`writer.abort(...)` / `writer.close()`), so the client immediately reconnects via `Last-Event-ID` instead of lingering on a degraded pipe.
     - Trigger `handleSubscriberDisconnect(activeStream)` if no healthy subscribers remain so the orphan disconnect timer engages normally.
  2. **Explicit Write/Ready Failure Handling:** If `writer.ready` or `writer.write(chunk)` rejects, set `closed = true`, immediately delete the subscriber from `activeStream.subscribers`, invoke `handleSubscriberDisconnect(activeStream)`, and close the writer cleanly without masking the failure as a clean send.
  3. **Queue Accounting:** Increment/decrement `pendingWrites` strictly around queued writes and avoid queuing new heartbeats (`: ping`) ahead of live events when `pendingWrites > 0` (skip heartbeats if a subscriber already has queued outbound frames—real frames already keep the socket active).
- **Acceptance Criteria:**
  - `AC-01.1`: A subscriber whose `pendingWrites` hits `MAX_QUEUE_SIZE` never silently ignores frames and stays connected; its stream is terminated cleanly with backpressure diagnostics and removed from `activeStream.subscribers`.
  - `AC-01.2`: Upon reconnection with the client's last acknowledged `Last-Event-ID`, all events emitted during the overflow/disconnect window are replayed in strict sequence order with zero missing deltas or tool transitions.
  - `AC-01.3`: `: ping` heartbeats never consume queue slots when outbound sequenced frames are already queued.

---

### CHAT-02 — Restore Active Streams Across Browser Refresh & Session Switch (`P1`)

- **Current Defect (`packages/web/src/stores/app.ts:871–899`):**
  - `selectSession()` checks only the in-memory `streams` `Map<string, ...>` (`streams.get(id)`). After a hard reload (`F5`) or opening the same session in another tab/client, `streams` is empty.
  - `selectSession()` fetches `getMessages()`, `loadTodos()`, `loadPendingPermissions()`, and `getSession()`, but never asks the server whether an active generation stream is currently running for that session or automatically reattaches to `GET /session/:id/stream`.
- **Required Design:**
  1. **Server Active-Stream Discovery Endpoint:** Add `GET /session/:id/stream/status` (or include `activeStream: { streamId, messageId, status, currentSequence, earliestRetainedSequence, updatedAt } | null` in `GET /session/:id`):
     - Must resolve authorization identically to `/session/:id` (`deps.authorizedSession`).
     - Must return both in-memory active `ActiveStreamRecord` status and recent SQLite `chat_streams` metadata (reporting `status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'`, `streamId`, `messageId`, `lastSequence`, and whether in-memory replay is available).
  2. **Client Reattachment on `selectSession()` & App Bootstrap:**
     - During `selectSession(id)` (and on initial app load when `currentId` is restored from `localStorage`), query active stream status alongside messages/todos/permissions.
     - Wait until the session snapshot (`getMessages`) is loaded so the baseline message ID and sequence boundary are known, then if `activeStream?.status === 'running'`, automatically attach via `resumeStream(id, cursor, ...)` using either:
       - the persisted/known `lastEventId` for `(sessionId, streamId)` if stored in `sessionStorage`, or
       - `streamId:0` (or tailing after snapshot sync) while deduplicating against parts already present on `assistantMessageID`.
     - Also fetch pending HITL questions (`/session/:id/questions` or included in session status) alongside `loadPendingPermissions(id)` so an in-flight approval/question blocking the loop is immediately interactive after refresh.
  3. **Multi-Session Switch Safety:** Switching away (`session A -> session B -> session A`) must preserve background streams in `streams` or cleanly reattach via `selectSeq` guards without leaking events from session A into session B's UI state.
- **Acceptance Criteria:**
  - `AC-02.1`: Refreshing the browser while an assistant turn is actively generating restores the live streaming indicator, stop button, live tool execution state, pending permission/question prompts, and incoming `text_delta` / `tool_*` updates within one reconnect cycle.
  - `AC-02.2`: Refreshing after the stream finished during reload shows the final persisted assistant message cleanly without leaving a stuck `streaming: true` spinner.
  - `AC-02.3`: Selecting another session while a previous session streams in the background does not cross-contaminate `messages`, `liveStreamEvents`, or `pendingPermissions`.

---

### CHAT-03 — Durable Replay vs. Explicit Transcript Resync on Restart or Eviction (`P1`)

- **Current Defect (`packages/server/src/session/prompt.ts:1800–1819, 1928–1938`):**
  - `activeStream.events` is held purely in memory and hard-capped at `1000` entries (`if (activeStream.events.length > 1000) activeStream.events.shift()`).
  - SQLite `chat_streams` persists stream metadata (`status`, `last_sequence`) but zero event records. On server restart, `recoverInterruptedStreams()` updates `'running'` rows to `'interrupted'` and appends a text notice to the message, destroying event-level replay.
- **Required Design (Hybrid Durable Metadata + Explicit Resync Protocol):**
  1. **Bounded Durable Milestone Persistence (`chat_stream_events`):**
     - Persist structural/stateful events (`stream_status`, `step_start`, `step_finish`, `tool_call`, `tool_execute`, `tool_result`, `permission_ask`, `permission_timeout`, `doom_loop`, `verification_state`, `completion_report`, `aborted`, `error`, `finish`)—and optional periodic compacted `text_snapshot` checkpoints or bounded tail window—into SQLite (`chat_stream_events(stream_id, sequence, event, payload_json, created_at)` indexed on `(stream_id, sequence)`), pruned alongside `chat_streams` retention (e.g. 24h or max N recent streams).
     - High-frequency token deltas (`text_delta`, `reasoning_delta`) remain in the 1,000-event memory ring buffer (`earliestRetainedSequence` tracked explicitly on `ActiveStreamRecord`) because full text/reasoning is already progressively persisted on the assistant `parts` row in SQLite.
  2. **Explicit Transcript-Resync Frame (`stream_resync_required`):**
     - Whenever exact delta replay from `fromSeq` is impossible—because (a) the server restarted and `activeStreams` memory was lost, (b) `fromSeq < earliestRetainedSequence` due to the 1,000-event eviction window, or (c) the stream reached a terminal state before the client reconnected—the server **must not** pretend replay succeeded silently.
     - Instead, `resumeStreamResponse()` emits an explicit sequenced/control event:
       - `event: stream_resync_required` with `{ stream_id, conversation_id, message_id, reason: 'server_restarted' | 'replay_window_expired' | 'stream_terminal', current_status, last_sequence, earliest_retained_sequence }`, followed by any durable tail events or terminal `stream_status`.
     - Clients receiving `stream_resync_required` immediately fetch authoritative `getMessages(sessionId)`, `getPendingPermissions(sessionId)`, and `getPendingQuestions(sessionId)` to reconcile the transcript deterministically, while preserving stream connection if `current_status === 'running'`.
- **Acceptance Criteria:**
  - `AC-03.1`: After a server restart mid-stream, reconnecting clients receive an authoritative `interrupted` status / `stream_resync_required` signal (`reason: 'server_restarted'`), reconcile persisted DB messages/parts (including the interruption notice), and never hang or report silent completion.
  - `AC-03.2`: If an in-memory active stream exceeds 1,000 events and a client reconnects with an evicted sequence (`fromSeq < earliestRetainedSequence`), the server signals `replay_window_expired` so the client resynchronizes the persisted transcript before resuming the live tail.

---

### CHAT-04 — Strict Replay Cursor & Retention-Window Validation (`P1`)

- **Current Defect (`packages/server/src/session/prompt.ts:1993–2044`):**
  - `resumeStreamResponse()` parses only the trailing integer (`parts[parts.length - 1]`) of `Last-Event-ID`.
  - It never verifies whether the `streamId` prefix inside `<streamId>:<seq>` matches the resolved `stream.streamId`, nor whether `fromSeq` is earlier than the oldest retained event in `stream.events` (`earliestRetainedSequence`), nor whether `fromSeq > stream.currentSequence`.
- **Required Design:**
  1. **Canonical Cursor Grammar:** Require `<streamId>:<seq>` (non-negative integer `seq >= 0`). Reject malformed cursors cleanly with HTTP `400` (`INVALID_STREAM_CURSOR`). Allow raw integer cursor only when `streamId` query param is explicitly passed and matches the resolved stream, or treat bare `0` / empty cursor as "start from beginning of stream".
  2. **Stream Ownership Validation:**
     - Verify `cursorStreamId === stream.streamId` and `stream.sessionID === sessionID`.
     - If the cursor references a different stream (e.g., an older turn's `streamId` in the same session, or a different session's `streamId`), **do not** replay events from the wrong stream or silently skip events. Return HTTP `409 Conflict` (`{ error, code: 'STREAM_CURSOR_MISMATCH', expectedStreamId, requestedStreamId }`)—or when `streamId` was explicitly requested and no longer exists in memory, resolve from `chat_streams` DB to return its terminal status (`410` / `stream_resync_required` with `reason: 'stream_superseded'`).
  3. **Retention Window & Bounds Validation:**
     - Maintain `earliestRetainedSeq` on `ActiveStreamRecord` (`1` while buffer has not rolled; `stream.events[0].sequence` once `shift()` occurs, or `currentSequence + 1` if empty after start).
     - If `fromSeq > 0 && fromSeq < earliestRetainedSeq - 1` (gap between client cursor and earliest buffered event): emit `stream_resync_required` (`reason: 'replay_window_expired', earliest_retained_sequence: earliestRetainedSeq, requested_sequence: fromSeq`) before replaying buffered events.
     - If `fromSeq > stream.currentSequence`: return `409` / `stream_resync_required` (`reason: 'cursor_ahead_of_stream'`) rather than silently waiting forever on an impossible tail.
- **Acceptance Criteria:**
  - `AC-04.1`: Submitting `Last-Event-ID: <wrongStreamId>:5` against `/session/:id/stream` never replays events from the active stream; server returns `STREAM_CURSOR_MISMATCH` (`409`) or resolves historical stream terminal metadata.
  - `AC-04.2`: Submitting `Last-Event-ID: <streamId>:2` when the buffer only retains sequences `105..1105` emits `stream_resync_required` (`reason: 'replay_window_expired'`) prior to tail replay.
  - `AC-04.3`: Submitting a valid in-window cursor replays strictly `ev.sequence > fromSeq` in monotonic order with no duplicates.

---

### CHAT-05 — Prevent False Completion When Recovery Exits Without a Terminal Event (`P2`)

- **Current Defect (`packages/web/src/api/client.ts:2437–2457`, `packages/tui/src/rpc/client.ts:1162`, `packages/vscode-mira/src/extension.ts:363`):**
  - All three clients catch stream drops when `progress.lastEventId` exists, retry up to 3 times, clear `initialErr = null` on a successful `resumeStream` call, and `break` immediately if `resumeStream` returns `404` (`resumed.notFound`).
  - If the 3 retries end without `progress.sawTerminal === true`—or if `404` occurs because the stream expired/restarted—the function returns normally (`Promise<void>` settles as resolved). `packages/web/src/stores/app.ts` then clears `streaming` and treats the turn as finished cleanly, hiding failed/interrupted generations.
- **Required Design:**
  1. **Terminal Accounting Invariant:** A `streamPrompt` / `resumeStream` call may only resolve as cleanly completed when **either**:
     - `progress.sawTerminal === true` (received `stream_status` with `completed | failed | cancelled | interrupted`, or canonical `finish` / `aborted` / terminal `error`), **OR**
     - the client explicitly falls back to authoritative stream verification (`GET /session/:id/stream/status` + `GET /session/:id/messages`) and observes a verified terminal stream record.
  2. **Explicit Handling for `404`, `409`, `410`, and Exhausted Retries:**
     - On `404` (stream missing from memory) or retry exhaustion while `!progress.sawTerminal`:
       1. Query `GET /session/:id/stream/status?streamId=...` (and `chat_streams` DB row) + `GET /session/:id/messages`.
       2. If DB reports `completed` / `cancelled` / `interrupted` / `failed`: emit a synthetic or reconciled terminal event (`stream_status` with authoritative DB status) and sync the transcript into client state so the UI reflects the true outcome (`interrupted` notice, `failed` banner, or complete final answer).
       3. If stream status itself is unreachable or still `running` after max retries: throw / emit an explicit `StreamRecoveryError` (`code: 'STREAM_RECOVERY_EXHAUSTED'`) with a one-click **"Reconnect / Refresh Transcript"** action—never silently resolving as success.
  3. **Client Parity:** Apply this exact state machine in Web (`client.ts` + `stores/app.ts`), TUI (`packages/tui/src/rpc/client.ts`), and VS Code (`packages/vscode-mira/src/extension.ts`).
- **Acceptance Criteria:**
  - `AC-05.1`: When `GET /session/:id/stream` returns `404` mid-turn without a prior terminal event, Web, TUI, and VS Code verify persisted status/messages and surface either the recovered terminal state (`completed`/`interrupted`/`failed`) or an explicit recoverable disconnection error.
  - `AC-05.2`: Exhausting all 3 resume retries without `sawTerminal === true` (even if the last `resumeStream` returned HTTP 200 and closed prematurely) never transitions the UI into a quiet "completed" state.

---

### CHAT-06 — Idempotent Prompt Submission & Retry Coordination (`P2`)

- **Current Defect (`packages/web/src/api/client.ts:2387–2435`, `packages/server/src/routes/session-extras.ts:128–234`, `packages/tui/src/rpc/client.ts:1114`, `packages/vscode-mira/src/extension.ts:317`):**
  - `POST /session/:id/prompt` accepts no client-supplied idempotency key. If the HTTP/SSE connection drops before the first `stream_status` frame (`!progress.lastEventId`), `client.ts:2433` throws immediately even though the server may already have created the user message, assistant message, and active `runLoop()`.
  - Clicking **Retry** in `ChatView.tsx` or re-running the RPC submits a brand-new `POST /session/:id/prompt`, duplicating user and assistant turns.
- **Required Design:**
  1. **Schema & Transport (`Idempotency-Key`):**
     - Clients generate a UUIDv4 `idempotencyKey` per logical prompt submission attempt and send it via header `Idempotency-Key: <uuid>` (and optional `idempotencyKey` JSON body field for non-header transports).
     - Add nullable unique/indexed column `idempotency_key TEXT` to `chat_streams` (scoped by `(session_id, idempotency_key)` with a 15-minute / active-session dedup window).
  2. **Server Deduplication Semantics (`POST /session/:id/prompt`):**
     - Before inserting a new user/assistant turn or launching `runLoop()`:
       - Look up `(session_id, idempotency_key)` in active memory + `chat_streams` SQLite table.
       - **If stream is currently `running`:** Attach/replay the existing stream via `resumeStreamResponse(id, lastEventId ?? '0', { streamId: existing.streamId })` (no second user message, no duplicate `runLoop()`).
       - **If stream already reached a terminal state within the dedup window:** Replay/return a clean `stream_resync_required` (`reason: 'idempotent_replay'`, `stream_id`, `message_id`, `status`) + terminal `stream_status` (and buffered events if still retained), so the client renders the existing result without duplicating turns.
       - **If payload diverges significantly for the same `idempotency_key`:** Reject with HTTP `409` (`IDEMPOTENCY_KEY_CONFLICT`).
  3. **Client Drop Before First Event (`!progress.lastEventId`) & UI Retry Coordination:**
     - If `POST /session/:id/prompt` drops over network _before_ receiving the first `id:` frame (`!progress.lastEventId`), the client should perform one idempotency-safe recovery check (`GET /session/:id/stream/status?idempotencyKey=...` or retry `POST` with the _same_ `idempotencyKey`) before surfacing failure.
     - In `ChatView.tsx`, **"Retry"** on a failed/ambiguous turn must first inspect stream status for that `idempotencyKey` / `lastSubmittedPrompt` and attach/resume if the turn actually started, only minting a fresh `idempotencyKey` when the user explicitly initiates a _new_ retry after a verified pre-execution failure or model/prompt edit.
- **Acceptance Criteria:**
  - `AC-06.1`: Re-sending `POST /session/:id/prompt` with the same `(session_id, Idempotency-Key)` while the first turn is running attaches to the existing stream and leaves exactly 1 user message and 1 assistant message in DB.
  - `AC-06.2`: Dropping the network connection after server receipt of `POST /session/:id/prompt` but prior to the client receiving `stream_status` (`event_sequence: 1`) resolves cleanly to the running or completed turn without duplicate turns on automatic or manual retry.

---

## 3. Unified Cross-Client Chat Event Contract (`@mira/shared`)

All clients (Web, TUI, VS Code) consume the same SSE wire format and payload contract defined by `@mira/shared` (eliminating drift between `client.ts`, `tui/src/rpc/client.ts`, and `vscode-mira/src/extension.ts`).

### 3.1 SSE Wire Format & Mandatory Envelope

Every sequenced server event (`event !== 'stream_overflow'`) MUST include SSE `id:` and a JSON object containing canonical correlation fields (`prompt.ts:1915–1925`):

```text
id: <stream_id>:<event_sequence>
event: <EventName>
data: {"conversation_id":"...","message_id":"...","stream_id":"...","event_id":"<stream_id>:<seq>","event_sequence":<int>,"created_at":<epochMs>, ...}

```

- **Keepalive Comments:** `: ping\n\n` emitted every `8_000ms` only when `pendingWrites === 0`. Keepalive frames have no `id:` and do not advance `event_sequence`.
- **Sequence Monotonicity:** `event_sequence` starts at `1` (`stream_status: running`) and increments strictly by `1` for every emitted event on that `stream_id` through terminal `stream_status`.

### 3.2 Canonical Event Catalog

| Event Name                                 | Category         | Required Payload Fields                                                                                                                                                                                                  | Client State Transition                                                                                                                               |
| ------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream_status`                            | Lifecycle        | `status: 'running' \| 'completed' \| 'failed' \| 'cancelled' \| 'interrupted'`, optional `reason`                                                                                                                        | On `'running'`: record active `stream_id` & `message_id`. On any terminal status: set `sawTerminal = true`, finalize live turn, clear active spinner. |
| `stream_resync_required`                   | Recovery _(New)_ | `reason: 'server_restarted' \| 'replay_window_expired' \| 'stream_terminal' \| 'stream_superseded' \| 'idempotent_replay' \| 'cursor_ahead_of_stream'`, `current_status`, `last_sequence`, `earliest_retained_sequence?` | Trigger immediate `getMessages` + `getPendingPermissions` + `getPendingQuestions` reconciliation; keep SSE open if `current_status === 'running'`.    |
| `step_start`                               | Turn Step        | `step`, `provider?`, `model?`                                                                                                                                                                                            | Update live stage/step telemetry (`step N`).                                                                                                          |
| `text_delta`                               | Content          | `text` (string chunk)                                                                                                                                                                                                    | Append delta to `assistantMessageID` active text buffer (skip if replaying sequence `<=` last applied sequence).                                      |
| `reasoning_delta`                          | Content          | `text` (string chunk)                                                                                                                                                                                                    | Append delta to collapsible reasoning/thinking block.                                                                                                 |
| `tool_call`                                | Tool Lifecycle   | `toolCallID`, `tool` (name), `args`                                                                                                                                                                                      | Upsert tool item keyed by `toolCallID` in state `'pending'` / `'proposed'`.                                                                           |
| `permission_ask`                           | HITL Gate        | `permissionID`, `toolCallID?`, `tool`, `pattern?`, `reason?`, `command?`, `metadata?`                                                                                                                                    | Mount/focus inline `PermissionGateCard` bound to `permissionID` & `toolCallID`; transition tool state to `'awaiting_approval'`.                       |
| `permission_timeout`                       | HITL Gate        | `permissionID`, `toolCallID?`                                                                                                                                                                                            | Mark `PermissionGateCard` expired (`denied/timeout`); unblock input state.                                                                            |
| `tool_execute`                             | Tool Lifecycle   | `toolCallID`, `tool`, `args?`, `sandbox?`                                                                                                                                                                                | Update existing `toolCallID` entry in-place to `'running'` (never append duplicate row).                                                              |
| `tool_result`                              | Tool Lifecycle   | `toolCallID`, `tool`, `result`, `isError`, `durationMs?`                                                                                                                                                                 | Update existing `toolCallID` entry in-place to `'completed'` or `'error'` with structured output.                                                     |
| `workspace_escalated`                      | Sandbox/Policy   | `workspaceId?`, `fromTrust?`, `toTrust?`, `reason`                                                                                                                                                                       | Surface subtle workspace trust/escalation badge on turn.                                                                                              |
| `compaction`                               | Context Mgmt     | `beforeTokens?`, `afterTokens?`, `summary?`                                                                                                                                                                              | Insert compact context-summarization divider in live log.                                                                                             |
| `doom_loop` / `doom_loop_adjusted`         | Guardrail        | `tool?`, `count?`, `action`, `reason?`                                                                                                                                                                                   | Update `doomLoop` banner/notice for user visibility.                                                                                                  |
| `verification_state` / `completion_report` | Verification     | `state`, `checks?`, `summary?`                                                                                                                                                                                           | Render verification checklist summary under assistant turn.                                                                                           |
| `step_finish`                              | Turn Step        | `step`, `tokensIn?`, `tokensOut?`, `cost?`                                                                                                                                                                               | Update step metrics & token counters.                                                                                                                 |
| `finish`                                   | Terminal         | `tokensIn?`, `tokensOut?`, `finishReason?`                                                                                                                                                                               | Marks generation content complete (`sawTerminal` accompanies/precedes terminal `stream_status`).                                                      |
| `aborted`                                  | Terminal         | `reason?`                                                                                                                                                                                                                | User or policy cancelled turn (`sawTerminal` sets `'cancelled'`).                                                                                     |
| `error`                                    | Error / Terminal | `message`, `code?`, `retryable?`, `provider?`, `terminal?`                                                                                                                                                               | Classify error (provider rate-limit/auth/network/internal); if `terminal !== false`, transition turn to failed state.                                 |

### 3.3 Cross-Client Conformance Rules

- **Single Parser Contract:** Move SSE frame parsing (`id`, `event`, `data`), deduplication (`lastAppliedSequenceByStream`), and terminal detection into a lightweight shared helper in `@mira/shared` (or strictly synchronized schema/tests across `packages/web`, `packages/tui`, and `packages/vscode-mira`).
- **Consistent `sawTerminal` Set:** All three clients must recognize the exact same terminal event set: `stream_status` with `status !== 'running'`, `finish`, `aborted`, and terminal `error` (`data.terminal === true`, as implemented by all three clients and asserted by the shared conformance vectors), plus synthetic reconciliation via `stream_resync_required` + DB check.
- **No Unhandled Silent Drops:** Every unknown future event type must be ignored safely without breaking SSE stream parsing or resetting `lastEventId`.

---

## 4. Chat Experience, Resilience, Scale, & Accessibility Requirements

1. **Full Conversation Restoration on Reload or Reopen:**
   - Reloading `ChatView` must restore not only persisted messages and todos, but also:
     - Active running stream attachment (`CHAT-02`),
     - Any pending tool `PermissionGateCard` items (`loadPendingPermissions`),
     - Any pending HITL `QuestionPrompt` dialogs,
     - Any queued follow-up prompts (`queued`), and
     - Interruption/failure notices persisted on incomplete assistant messages (`CHAT-03`/`CHAT-05`).
2. **Idempotent `toolCallID` State Machine (No Duplicate Tool Rows):**
   - `ChatView.tsx` and client stores must reconcile live events keyed by `toolCallID`:
     - `tool_call` creates/updates entry in `status: 'proposed'`
     - `permission_ask` links `permissionID` and sets `status: 'awaiting_approval'`
     - `tool_execute` sets `status: 'running'`
     - `tool_result` sets `status: 'completed' | 'error'` and attaches `result`
   - Replay or `stream_resync_required` reconciling DB `tool-call` / `tool-result` parts with `liveStreamEvents` must merge deterministically by `toolCallID` (and `event_sequence`), never rendering duplicate cards for the same tool call.
3. **Failure-Class Differentiation & Retry UX:**
   - Replace generic `"prompt failed"` messages with explicit failure classes derived from HTTP codes, `error.code`, and `stream_status`:
     - **Provider Error** (e.g., `NO_API_KEY`, rate limit `429`, upstream 5xx): Show provider name, actionable remediation (settings link / backoff retry), preserve user draft/retry payload.
     - **Network Drop / Recovery Exhausted** (`STREAM_RECOVERY_EXHAUSTED`): Distinguish disconnect from model failure; offer **"Reconnect Stream"** (using same `streamId`/`lastEventId`) and **"Sync Transcript"** actions.
     - **User Cancelled (`aborted` / `cancelled`)**: Render clean muted `"Stopped by user"` indicator with partial output preserved and option to continue or rewind.
     - **Server Restart (`interrupted`)**: Render interruption banner + `"Continue from partial response"` CTA.
4. **Long-Conversation Scalability:**
   - Bound initial message load via cursor pagination (e.g., load latest 100 messages / parts with `"Load earlier messages"` upward infinite scroll or windowing), rather than hydrating unbounded message arrays into reactive stores.
   - Virtualize message rows (or collapsed older turns / large tool output blocks) when transcript length exceeds `50` turns so typing in the composer and streaming `text_delta` updates stay under `16ms` per frame without main-thread jank.
5. **Accessibility & Keyboard Focus Management:**
   - **ARIA Live Announcements:** Announce turn transitions (`"Mira started responding"`, `"Approval needed for bash"`, `"Response complete"`, `"Stream disconnected"`) via polite/assertive ARIA live regions without flooding screen readers on every `text_delta`.
   - **Approval & Question Keyboard Workflow:**
     - `PermissionGateCard` and HITL `QuestionPrompt` must support full keyboard navigation (`Tab` / `Shift+Tab`, Enter/Space to approve/deny, `Escape` to dismiss/defer focus back safely).
     - When an inline HITL dialog closes/resolves (approved, denied, or timed out), deterministically restore focus either to the next pending approval card or back to the composer `<textarea>`—never dropping focus onto `document.body`.

---

## 5. Prioritized Implementation Plan

| Phase                                                                                                                                | Scope                                                                                                                                                                                                                                        | Target Files                                                                                                                                                                                                                                                                          | Dependencies       |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| **Phase 1: Stabilize Event Delivery (`CHAT-01`)**                                                                                    | Enforce bounded queue overflow detachment (`SUBSCRIBER_QUEUE_OVERFLOW`), fail-fast write error cleanup, and heartbeat suppression while backlog > 0.                                                                                         | `packages/server/src/session/prompt.ts`, `packages/server/src/session/types.ts`                                                                                                                                                                                                       | None (land first). |
| **Phase 2: Stream Discovery, Durable Milestones, Strict Cursors & Terminal Accounting (`CHAT-02`, `CHAT-03`, `CHAT-04`, `CHAT-05`)** | Add `GET /session/:id/stream/status` + `chat_stream_events` milestone table, `stream_resync_required` protocol, strict `<streamId>:<seq>` + retention-bound checks, and explicit post-`404`/exhaustion DB reconciliation across all clients. | `packages/server/src/storage/db.ts`, `packages/server/src/session/prompt.ts`, `packages/server/src/routes/session-extras.ts`, `packages/web/src/stores/app.ts`, `packages/web/src/api/client.ts`, `packages/tui/src/rpc/client.ts`, `packages/vscode-mira/src/extension.ts`           | Phase 1.           |
| **Phase 3: Idempotent Prompt Submission & Retry Coordination (`CHAT-06`)**                                                           | Add `Idempotency-Key` support + `chat_streams.idempotency_key` schema/index, dedup/reattach in `POST /session/:id/prompt`, pre-first-event drop recovery, and safe Retry UX in `ChatView.tsx`.                                               | `packages/server/src/storage/db.ts`, `packages/server/src/routes/session-extras.ts`, `packages/server/src/session/prompt.ts`, `packages/web/src/api/client.ts`, `packages/web/src/components/ChatView.tsx`, `packages/tui/src/rpc/client.ts`, `packages/vscode-mira/src/extension.ts` | Phase 2.           |
| **Phase 4: Unified Contract & Chat UX Parity**                                                                                       | Extract shared event schema/parser types into `@mira/shared`, enforce in-place `toolCallID` upsert, differentiate failure banners, add transcript pagination/virtualization, and complete focus restoration tests.                           | `packages/shared/src/`, `packages/web/src/stores/app.ts`, `packages/web/src/components/ChatView.tsx`, `packages/tui/src/`, `packages/vscode-mira/src/`                                                                                                                                | Phase 3.           |
| **Phase 5: Cross-Client Integration & Regression Suite**                                                                             | Implement automated integration tests covering all 10 mandatory reliability scenarios + UX/a11y regressions in CI.                                                                                                                           | `packages/server/src/session/prompt-resume.test.ts`, `packages/web/src/__tests__/`, `packages/tui/`, `packages/vscode-mira/`                                                                                                                                                          | Phases 1–4.        |

---

## 6. Mandatory Regression & Acceptance Test Matrix

No chat reliability milestone is complete until the following automated tests pass:

| ID         | Scenario                                                                  | Setup & Fault Injection                                                                                                                                                        | Expected Verified Outcome                                                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **REG-01** | **Slow Consumer Backpressure (`CHAT-01`)**                                | Throttle subscriber `WritableStream` writer so `pendingWrites` approaches (`< MAX_QUEUE_SIZE`) and recovers without hitting cap.                                               | Events stall temporarily on slow consumer without server crash; all queued sequenced frames deliver in order once reader drains.                                                                                  |
| **REG-02** | **Subscriber Queue Overflow & Replay Recovery (`CHAT-01`)**               | Pause reader while emitting `> 250` (`MAX_QUEUE_SIZE`) sequenced events, then reconnect with client's last received `Last-Event-ID`.                                           | Overflowed subscriber receives explicit backpressure disconnect and detaches from `activeStream.subscribers`; reconnect replays missing sequence range `(lastSeq, currentSeq]` with zero dropped events.          |
| **REG-03** | **Network Drop Before First Event ID (`CHAT-06`)**                        | Send `POST /session/:id/prompt` with `Idempotency-Key`; sever client response stream before `stream_status` (`seq: 1`) reaches client, then retry with identical key.          | Server attaches client to existing active/finished stream; DB contains strictly **1** user message and **1** assistant message (no duplicate turn).                                                               |
| **REG-04** | **Browser Refresh Mid-Stream (`CHAT-02`)**                                | Start generation; clear client in-memory `streams` map (simulating full page reload) and run `selectSession(id)` while stream is still running (including pending permission). | UI discovers active stream via `/session/:id/stream/status`, reattaches SSE automatically, restores `streaming: true` + `PermissionGateCard`, and finishes cleanly.                                               |
| **REG-05** | **Reconnect After Server Restart (`CHAT-03`, `CHAT-05`)**                 | Start generation, simulate server restart (`recoverInterruptedStreams()`), then trigger client `resumeStream`.                                                                 | Server signals `interrupted` / `stream_resync_required (server_restarted)` or DB terminal reconciliation; client reconciles partial transcript + interruption notice instead of hanging or showing clean success. |
| **REG-06** | **Cursor Older Than 1,000-Event Retention Window (`CHAT-03`, `CHAT-04`)** | Emit `1,250` events on active stream (evicting sequences `1..250`), then reconnect with `Last-Event-ID: <streamId>:10`.                                                        | Server emits `stream_resync_required` (`reason: 'replay_window_expired'`, `earliest_retained_sequence: 251`) and replays `251..1250`; client reconciles DB snapshot before applying tail.                         |
| **REG-07** | **Cursor From Wrong Stream (`CHAT-04`)**                                  | Session has active `stream-B`; client connects `/session/:id/stream` with `Last-Event-ID: stream-A:4`.                                                                         | Server rejects mismatch (`409 STREAM_CURSOR_MISMATCH` or historical stream terminal notice) and never replays `stream-B` events starting at sequence 4.                                                           |
| **REG-08** | **404 on Resume Without Terminal Event (`CHAT-05`)**                      | Drop SSE after sequence `5`; force `/session/:id/stream` to return `404` across Web, TUI, and VS Code clients.                                                                 | None of the 3 clients silently resolve as completed; each verifies `/stream/status` + DB transcript or surfaces `STREAM_RECOVERY_EXHAUSTED` with recovery CTA.                                                    |
| **REG-09** | **Duplicate Submit Under Ambiguous Failure (`CHAT-06`)**                  | Trigger network failure after server commit; invoke UI Retry action in `ChatView.tsx` and concurrent TUI/VS Code double-submit with shared `Idempotency-Key`.                  | Duplicate request attaches/replays original turn; concurrent requests with differing payloads and same key fail with `409 IDEMPOTENCY_KEY_CONFLICT`.                                                              |
| **REG-10** | **Concurrent Dual-Session Isolation (`CHAT-02`, `CHAT-04`)**              | Stream Session A and Session B concurrently while switching rapidly in Web store (`A -> B -> A`) and checking `selectSeq` race conditions.                                     | Zero cross-session event, message, todo, or `PermissionGateCard` leakage; Session A reattaches cleanly on switch-back.                                                                                            |
| **REG-11** | **In-Place `toolCallID` & Keyboard Focus Parity (UX/A11y)**               | Emit `tool_call -> permission_ask -> tool_execute -> tool_result` followed by reconnect replay; drive `PermissionGateCard` and HITL `QuestionPrompt` solely via keyboard.      | Exactly 1 tool row exists per `toolCallID`; resolving approval/question restores focus to next pending gate or composer `<textarea>`.                                                                             |
