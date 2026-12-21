# Security Policy & Enforced Invariants

This document summarizes the live security boundaries enforced by Mira in code and tested in CI.

## Core Trust Boundaries

- **Authentication & Loopback Token Boundary (`packages/server/src/routes/health.ts`, `middleware/index.ts`, `ws-auth.ts`)**
  - Production mode requires auth (`MIRA_STRICT_AUTH=1` fails closed on startup when no token is configured).
  - Local dev token endpoints (`/auth/token`, `/__mira/token`) verify the TCP socket peer IP (`requestIP`), reject non-loopback `X-Forwarded-For` hops / `Forwarded:` / non-loopback `x-real-ip` even under `MIRA_TRUST_PROXY=1`, and enforce `Origin` validation.
  - Hosting tunnel CORS suffixes (`*.run.app`, `*.trycloudflare.com`, `*.github.dev`) are ignored in production and disabled by default in development unless `MIRA_ALLOW_TUNNEL_ORIGINS=1` is explicitly set.
  - WebSocket connections fail closed when auth is required without a valid token and revalidate active credentials on outbound broadcasts, terminal output, and inbound messages (closing with `1008` on revocation). Query-string tokens (`?token=`) are disabled unless `MIRA_ALLOW_WS_QUERY_TOKEN=1`.

- **Persistent L5 Maintainer Leases (`packages/server/src/workspace/credential-broker.ts`)**
  - L5 leases and audit events (`issued`, `revoked`, `expired`) are persisted in SQLite (`l5_maintainer_leases`).
  - Revocations survive restarts and are observed across independent connections; database errors fail closed.
  - `verifyL5LeaseActive()` enforces fail-closed `branch` and `sessionId` bindings whenever a lease carries scope bindings. All production call sites pass active `{ branch, sessionId }`.

- **Outbound Network & Browser Isolation (`packages/server/src/workspace/egress-proxy.ts`, `network-policy.ts`, `tools/browser.ts`)**
  - `local-proxy` enforces `allowedHosts` consistently alongside SSRF protections (blocking loopback, RFC1918 private ranges, cloud metadata endpoints, IPv6 zone IDs, and credential URLs).
  - Egress proxy performs single-lookup DNS resolution, validates every resolved IP, and pins outbound connections to the verified IP to prevent DNS rebinding.
  - Browser automation uses isolated per-session/workspace Playwright contexts with route-level SSRF/allowlist guards and automatic cleanup on session deletion.

- **Non-Bypassable Autonomy & Playbook Gating (`packages/server/src/session/autonomy.ts`, `playbooks/step-state.ts`)**
  - `autonomous` mode never bypasses `NON_BYPASSABLE_AUTONOMOUS_TOOLS` (`question`, `playbook_preflight`, `approval_gate`, `l5_lease`, `evolution_promote`) and never widens explicit `deny` rules.
  - Playbook step gates support mid-step output-schema and citation verification bound strictly to the active contract step; stale outputs are cleared if a required tool fails on retry.
  - Inbound MCP (`packages/server/src/mcp/inbound.ts`) enforces bearer auth, viewer RBAC, bounded limits, and session ownership.

- **Proposal-Only Self-Learning (`packages/server/src/learning/improvement.ts`)**
  - The learning engine hardcodes `dryRun: true`, runs shadow verification only inside isolated temporary `git worktree`s, and delegates `apply()` to `propose()`. `promoted` is always `0`.
  - Promotion of source changes goes exclusively through Evolution governance (`packages/server/src/evolution/approval.ts`) with artifact-hash binding and signed receipts. The web Approval Queue (`packages/web/src/components/ApprovalQueue.tsx`) displays `targetFile`, `artifactHash`, and change previews and sends `expectedHash` on approve to prevent TOCTOU approval.

- **Channel Relay Isolation & Voice Upload Bounds (`packages/slack/src/policy.ts`, `packages/server/src/middleware/index.ts`)**
  - Slack prefers a dedicated `MIRA_SLACK_RELAY_TOKEN` (then scoped `MIRA_API_KEY`) and refuses silent fallback to master `MIRA_TOKEN` unless `MIRA_SLACK_ALLOW_MASTER_TOKEN=1` is explicitly set. `MIRA_SLACK_ALLOWED_CHANNELS` restricts bot commands and mentions to approved channels.
  - Default POST body limit remains 5MB; only `POST /voice/transcribe` permits up to 22MB to match its 15MB decoded audio cap plus base64/multipart overhead.

- **CI & Supply-Chain Hygiene (`.github/workflows/`)**
  - Workflows enforce `bun install --frozen-lockfile`, least-privilege `permissions: { contents: read }` defaults, `bun audit`, Gitleaks, CodeQL, the `@ts-nocheck` PR ratchet (`scripts/ci/check-ts-nocheck.js`), and the proposal-only learning guard (`scripts/ci/check-learning-proposal-only.js`).

## Reporting a Vulnerability

Do not open public issues containing live tokens, credentials, or exploit payloads against production deployments. Report security issues privately to the repository maintainers with reproduction steps, affected component/path, and impact assessment.
