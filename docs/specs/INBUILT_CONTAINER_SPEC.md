# Mira Engineering Specification: Inbuilt Container & Warm Sandbox Runtime

**Status:** Partially Implemented (Phase 1–3 Foundations & Hardening Landed; Phase 4 Partial — Not Yet Production-Verified)  
**Verification Taxonomy:** `Implemented` | `Tested` (unit/mock) | `Integration-tested` | `Production-verified` | `Not implemented`  
**Related Specs:** `docs/specs/CORE_PROTECTION_AND_ISOLATION_SPEC.md` (PITBE), `docs/MPEE_GAP_ANALYSIS.md`  
**Scope:** `packages/server/src/sandbox/`, `packages/server/src/workspace/`, `packages/server/src/tools/bash.ts`, `Dockerfile`, `docker-compose.yml`, and Web/API status surfaces.

---

## 1. Problem Statement, Current State, & Remaining Gaps

MICE was originally proposed when every `bash` invocation launched a cold ephemeral container (`docker/podman run --rm`), leaked host `/usr` into `bwrap`, hardcoded `node:22-alpine`, and dropped egress allowlists. Significant portions of the MICE architecture are now **Implemented** and unit-**Tested**, while real-runtime **Integration-tested** and **Production-verified** coverage remain open:

| Component                          | Current Implementation                                                                                                                                                                | Gap / Operational Pain                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Runtime Discovery**              | `detectIsolationProviders()` (`workspace/execution-boundary.ts:53`) checks `docker`, `podman`, or `bwrap` on `$PATH`.                                                                 | Fails closed (`SandboxIsolationError`) on hosts without Docker/Podman/bwrap installed (`session/prompt.ts:2220`).                 |
| **Cold Ephemeral Runs**            | `ExecutionBoundary.runShell()` (`execution-boundary.ts:169`) and `ContainerSandbox.run()` (`sandbox/isolation.ts:352`) invoke `docker/podman run --rm` on **every** `bash` tool call. | 1–4s startup penalty per command; package installs (`bun add`), build caches, and background test servers are lost between calls. |
| **Host Rootfs Leakage in `bwrap`** | `buildIsolatedMounts()` (`workspace/mount-manager.ts:77`) bind-mounts host `/usr`, `/bin`, `/lib`, `/lib64` into `bwrap`.                                                             | Not a reproducible container: depends on host OS packages, distro layout, and lacks an isolated toolchain image.                  |
| **Hardcoded Image**                | Defaults to `node:22-alpine` (`sandbox/isolation.ts:244`, `execution-boundary.ts:168`).                                                                                               | Lacks `bun`, `git`, `ripgrep`, `python3`, or project-specific toolchains unless manually overridden via `MIRA_SANDBOX_IMAGE`.     |
| **Divergent Paths**                | `tools/bash.ts:151–209` routes mock/profile overrides via `ContainerSandbox` (`/work:ro`) and normal runs via `ExecutionBoundary` (`/workspace`).                                     | Two separate `docker run` argument builders and mount layouts create policy drift.                                                |
| **Network Allowlist No-Op**        | `dockerNetworkFlags()` (`workspace/network-policy.ts:66`) returns `['--network', 'none']` for **all** modes, including `'allowlist'` and `'local-proxy'`.                             | Agents cannot fetch registries/packages even when `MIRA_ALLOWED_EGRESS_HOSTS` is explicitly configured.                           |
| **Nested Docker Catch-22**         | `Dockerfile` runs as `USER mira`; `docker-compose.yml` sets `read_only: true` and `no-new-privileges:true`.                                                                           | Blocks Docker-in-Docker and often breaks unprivileged `bwrap` user-namespace creation inside container hosts.                     |
| Component | Pre-MICE Baseline | Current Repository State | Remaining Gap / Status |
| --- | --- | --- | --- |
| **Runtime Discovery & Probe** | Checked binary existence only (`docker`, `podman`, `bwrap`). | `detectIsolationProviders()` + `probeBwrapRuntime()` (`workspace/execution-boundary.ts`, `sandbox/rootfs-manager.ts`) run a live harmless `bwrap --unshare-all` probe before claiming OS isolation readiness. | **Implemented & Tested** (via shims); **Not Production-verified** on target Linux hosts without Docker. |
| **Warm vs. Ephemeral Sessions** | Cold `docker/podman run --rm` on every call. | `SandboxSessionManager` (`sandbox/session-manager.ts`) reuses warm containers keyed by `computePolicyFingerprint()` (workspace, path, writable, trustClass, profile, allowedHosts, core-dev flag, image, limits), with `MIRA_SANDBOX_EPHEMERAL=1` fallback and ownership/lease-aware `reapOrphans()`. | **Implemented & Tested** (unit); live Docker/Podman warm-reuse benchmarks **Not Integration-tested / Not Production-verified**. |
| **Rootless OCI Rootfs (`bwrap`)** | Bound host `/usr`, `/bin`, `/lib`, `/lib64` into `bwrap`. | `rootfs-manager.ts` validates SHA-256 tarballs/manifests and `buildIsolatedMounts()` pivots `/` when an embedded rootfs is present. | **Implemented & Tested** (mock rootfs); published rootfs image downloads & `mira sandbox setup` CLI **Not implemented**. |
| **Toolchain Presets** | Hardcoded `node:22-alpine`. | `packages/server/src/sandbox/presets.ts` provides `minimal`, `base-js`, `polyglot`, and digest-pinned `custom` profiles. | **Implemented & Tested** (unit); preset OCI image builds/pinning in CI **Not Production-verified**. |
| **Controlled Egress Proxy** | `dockerNetworkFlags()` returned `--network none` with no proxy path. | `WorkspaceEgressProxy` + `EgressProxyRegistry` (`workspace/egress-proxy.ts`) enforce `validateOutboundAccess()` over per-workspace Unix sockets bridged in warm containers. | **Implemented & Tested** (socket CONNECT unit tests); live container proxy forwarding **Not Integration-tested**. |
| **Sidecar & Compose Deployment** | No sidecar; nested Docker/Compose read-only containers could not isolate. | `sidecar-server.ts` enforces mandatory bearer auth + server-side workspace/policy resolution; `docker-compose.yml` defines `mira-sandbox` profile and `GET /sandbox/status`. | **Partially implemented**; Web UI isolation display, live Compose multi-container E2E, and MPEE `run_workflow` consumer **Not implemented / Not Production-verified**. |

---

## 2. Target Architecture: Mira Inbuilt Container Engine (MICE)

### 2.1 Unified `SandboxProvider` Interface

Consolidate `ContainerSandbox` (`sandbox/isolation.ts`) and `ExecutionBoundary` (`workspace/execution-boundary.ts`) behind a single provider contract in `packages/server/src/sandbox/provider.ts`:

```ts
export type SandboxProviderKind =
  | 'embedded-rootfs' // Bundled static bwrap + Mira immutable OCI rootfs (zero daemon)
  | 'sidecar' // Authenticated Unix-socket / gRPC runner container (Docker Compose)
  | 'oci-container' // Local Docker / Podman daemon (rootless preferred)
  | 'microvm' // Optional high-isolation Firecracker / Kata / gVisor tier
  | 'scoped-host' // Non-prod, non-shell or explicit test-hook only

export interface SandboxSession {
  readonly id: string
  readonly workspaceId: string
  readonly provider: SandboxProviderKind
  readonly runtime: string
  readonly imageDigest: string
  readonly startedAt: number
  lastUsedAt: number
  exec(req: SandboxExecRequest): Promise<ExecutionOutcome>
  dispose(): Promise<void>
}

export interface SandboxProvider {
  readonly kind: SandboxProviderKind
  probe(): Promise<ProviderProbeResult>
  acquireSession(spec: SandboxSessionSpec): Promise<SandboxSession>
}
```

**Selection Precedence (`ExecutionBoundary`):**

1. If `MIRA_SANDBOX_SIDECAR_SOCK` is configured and reachable → `sidecar`
2. If embedded rootfs + static `bwrap` is healthy (Linux with userns/bwrap) and no OCI daemon override is set → `embedded-rootfs`
3. If `docker` / `podman` daemon passes `defaultRuntimeProbe()` → `oci-container`
4. Optional `microvm` tier when `MIRA_SANDBOX_PROVIDER=microvm` is required for `untrusted`/`external` in multi-tenant production
5. Otherwise **fail closed** (`SandboxIsolationError`), never silently degrading to host execution for shell commands.

---

### 2.2 Embedded Immutable Rootfs (`embedded-rootfs`) — Zero-Daemon Inbuilt Container

To make Mira work out of the box on Linux without requiring a Docker daemon:

1. **Bundled Assets (`~/.mira/sandbox/` or `/opt/mira/sandbox/`):**
   - Static `bwrap` binary (verified SHA-256 checksum).
   - Content-addressed OCI/tarball rootfs presets unpacked read-only into `~/.mira/sandbox/rootfs/<sha256>/`:
     - `mira-base-js` (~120 MB): Alpine/Debian slim + `bun`, `node`, `git`, `ripgrep`, `bash`, `ca-certificates`, `socat`.
     - `mira-polyglot` (on-demand download): adds `python3`, `uv`/`pip`, `go`, `rust`, `gcc`.
   - `rootfs` manifests are pinned in `packages/server/src/sandbox/presets.ts` with immutable `@sha256` digests.
2. **Mount Layout inside `bwrap`:**
   - `--ro-bind <rootfsDir> /` (eliminates host `/usr`, `/bin`, `/lib` leakage)
   - `--tmpfs /tmp` and `--tmpfs /var/tmp` (`noexec,nosuid,nodev`)
   - `--bind` (or `--ro-bind` for L0/`readonly`/`review-snapshot`) `<workspace.workingDirectory>` → `/workspace`
   - Per-workspace persistent scratch volume (`~/.mira/sandbox/cache/<workspaceId>/`) → `/home/mira-agent` (retains package caches across commands, destroyed on workspace cleanup)
   - Never mounts `miraRepoRoot` (unless authorized L5 `isMiraCoreDev` dev worktree), `mira.db`, `~/.mira`, `~/.ssh`, or host env secrets (`credential-broker.ts`).

---

### 2.3 Warm Per-Workspace Container Lifecycle (`SandboxSessionManager`)

Replace per-command `run --rm` with a managed session pool in `packages/server/src/sandbox/session-manager.ts`:

```text
Workspace allocated/active
   │
   ├──▶ SandboxSessionManager.acquire(workspaceContext)
   │       ├─ Starts ONE long-lived sandbox (sleep infinity / tini / mira-runner)
   │       ├─ Enforces --read-only, --cap-drop=ALL, --security-opt=no-new-privileges:true
   │       ├─ Applies cgroup/runtime resource limits (memory, cpus, pids)
   │       └─ Mounts /workspace + /home/mira-agent + /run/mira-proxy.sock (if allowlisted)
   │
   ├──▶ bash / diagnose / future run_workflow
   │       └─ Runs via `docker exec` or JSON-lines RPC inside the warm session (~10-40ms)
   │
   └──▶ Idle TTL (default 10m) OR Workspace status → terminal (completed/failed/promoted/archived)
           └─ Auto-teardown (`stop` + `rm -f`), freeing memory, PIDs, and scratch mounts
```

**Concurrency & Safety Rules:**

- **One session key per `(workspaceId, writable, networkMode, imageDigest)`**: readonly review agents and writable coder agents never share a mutable container.
- **Canonical security-policy session key (`makeSessionKey` / `computePolicyFingerprint`)**: session identity includes `workspaceId`, `workingDirectory`, `writable`, `trustClass`, `profile`, `networkMode`, normalized `allowedHosts`, `isMiraCoreDev`, `image`, `preset`, `user`, `embeddedRootfsDir`, egress socket presence, and resource limits so incompatible security policies cannot reuse a warm container.
- **Process group isolation per `exec`**: each command uses a clean timeout + `AbortSignal` kill group so timing out one `bash` command kills its spawned children without corrupting the warm container (or recycles the container if health check fails).
- **Ownership- and lease-verified orphan reaper**: containers carry `mira.instance`, `mira.pid`, `mira.workspace`, `mira.policy`, `mira.created_at`, and `mira.lease_until` labels; `reapOrphans()` inspects container labels and only removes containers proven orphaned (never terminating another active instance's containers).

---

### 2.4 Controlled Unix-Socket Egress Proxy (Fixing `network-policy.ts`)

Keep every sandbox at `--network none` at the kernel level while making `'allowlist'` and `'local-proxy'` actually functional:

1. **Host-side Proxy (`packages/server/src/workspace/egress-proxy.ts`):**
   - Listens on a per-workspace Unix domain socket (`~/.mira/sandbox/socks/<workspaceId>.sock`).
   - Implements HTTP/HTTPS `CONNECT` tunneling gated through `validateOutboundAccess(targetUrl, policy)` (`network-policy.ts:30`), which already runs `isBlockedFetchUrl()` (blocking `169.254.169.254`, RFC1918, `localhost`, `.internal`) + `allowedHosts` glob matching.
   - Emits `recordIsolationAudit()` entries for allowed and denied egress attempts.
2. **In-container Forwarder:**
   - Only mounted when `policy.networkMode !== 'none'`.
   - A lightweight loopback bridge inside the container maps `127.0.0.1:3128` → `/run/mira-proxy.sock`, exporting `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY=localhost,127.0.0.1`.
   - Because `--network none` remains active, raw TCP/UDP/DNS bypasses are impossible at the kernel network-namespace boundary.

---

### 2.5 Containerized Deployment Sidecar (`docker-compose.yml`)

When Mira itself runs inside Docker (`read_only: true`, `no-new-privileges:true`, non-root `USER mira`):

- Add a dedicated `mira-sandbox` sidecar service in `docker-compose.yml` running a hardened rootless container/runner daemon (e.g., `quay.io/podman/stable` or a minimal `mira-sandbox-runner` image) sharing only the workspace scratch volume (`/var/lib/mira/workspaces`) and a Unix socket (`/run/mira-sandbox/runner.sock`).
- The main `mira` server container retains `read_only: true`, `no-new-privileges:true`, and zero access to the host `/var/run/docker.sock`.
- `ExecutionBoundary.getCapabilityReport()` detects the sidecar socket and reports `compliantForUntrusted: true, preferredProvider: 'sidecar'`.

---

### 2.6 Toolchain Presets & Workspace Configuration

Allow projects (`mira.json` / workspace allocation options) to declare a sandbox preset without compromising digest pinning:

| Preset              | Included Runtimes                                | Default Profile Applicability                                                        |
| ------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `base-js` (default) | Bun 1.4, Node 22, Git, ripgrep, bash             | `trusted-local`, `restricted`, `isolated-experiment`, `production`                   |
| `polyglot`          | `base-js` + Python 3.12, uv, Go, build-essential | `restricted`, `isolated-experiment`, `production`                                    |
| `custom`            | User-specified image / `.devcontainer` image     | Requires immutable `@sha256:...` digest in `production` (`validateContainerImage()`) |

---

## 3. Phased Implementation Plan

### Phase 1: Unify Provider Interface & Warm OCI Sessions (Immediate High-Impact Win)

1. Extract `SandboxProvider` & `SandboxSession` interfaces (`packages/server/src/sandbox/provider.ts`).
2. Implement `SandboxSessionManager` (`packages/server/src/sandbox/session-manager.ts`) for warm `docker` / `podman` containers with idle TTL, orphan reaping, and workspace lifecycle cleanup hooks.
3. Route both `ContainerSandbox` and `ExecutionBoundary.runShell()` through the unified provider so `/workspace` mount specs, `buildAgentExecutionEnv()`, and `limitFlags()` share a single codepath.
4. Keep `MIRA_SANDBOX_EPHEMERAL=1` escape hatch for stateless one-shot runs.

### Phase 2: Controlled Egress Proxy & Toolchain Presets

1. Implement `WorkspaceEgressProxy` (`packages/server/src/workspace/egress-proxy.ts`) using `validateOutboundAccess()`.
2. Update `dockerNetworkFlags()` and `mount-manager.ts` to bind-mount the workspace proxy socket only when `networkMode` is `'allowlist'` or `'local-proxy'`.
3. Add built-in image presets (`packages/server/src/sandbox/presets.ts`) replacing the hardcoded `node:22-alpine` string.

### Phase 3: Embedded Rootless `bwrap` + Immutable OCI Rootfs (`embedded-rootfs`)

1. Add rootfs manager (`packages/server/src/sandbox/rootfs-manager.ts`) to fetch/verify SHA-256–pinned rootfs archives into `~/.mira/sandbox/rootfs/` (or bundle minimal rootfs in release Docker images).
2. Update `buildIsolatedMounts()` (`workspace/mount-manager.ts`) to pivot root to the Mira-owned rootfs rather than bind-mounting host `/usr`, `/bin`, `/lib`.
3. Add CLI helper (`mira sandbox setup` / `mira sandbox doctor`) to pre-warm rootfs and verify host namespace support.

### Phase 4: Sidecar Runner, Web UI Status, & MPEE Bridge

1. Add `mira-sandbox` sidecar service in `docker-compose.yml` + `SidecarSandboxProvider`.
2. Expose `GET /sandbox/status` (wrapping `ExecutionBoundary.getCapabilityReport()` + active warm sessions) and display isolation state/provider in the web UI.
3. Expose `SandboxSession.openRpcStream()` (JSON-lines over stdin/stdout) so the future MPEE `run_workflow` tool (`docs/MPEE_GAP_ANALYSIS.md`) can execute inside the warm sandbox directly. Note: `openRpcStream()` is only the raw stream. The MPEE bridge additionally needs a request/response protocol with ids, schema validation, a host dispatcher that calls `ToolRegistry.authorizeAndExecute` per operation, call/output limits, cancellation, and workflow evidence (see the implementation status table in `docs/MPEE_GAP_ANALYSIS.md`).
## 3. Phased Implementation & Verification Matrix

| Phase & Deliverable | Repository Evidence | Verification State |
| --- | --- | --- |
| **Phase 1.1** Unified `SandboxProvider` & `SandboxSession` contracts | `packages/server/src/sandbox/provider.ts` | **Implemented & Tested** |
| **Phase 1.2** `SandboxSessionManager` warm pool, policy fingerprinting, idle TTL, & ownership-verified `reapOrphans()` | `packages/server/src/sandbox/session-manager.ts`, `bootstrap/main.ts` | **Implemented & Tested** (unit); live container pool **Not Production-verified** |
| **Phase 1.3** Unified execution routing & `MIRA_SANDBOX_EPHEMERAL=1` escape hatch | `packages/server/src/workspace/execution-boundary.ts` | **Implemented & Tested** (unit); **Not Integration-tested** with Docker/Podman daemon |
| **Phase 2.1** `WorkspaceEgressProxy` & `EgressProxyRegistry` over Unix domain sockets | `packages/server/src/workspace/egress-proxy.ts` | **Implemented & Tested** (Unix socket CONNECT tests); live container bridge **Not Integration-tested** |
| **Phase 2.2** `--network none` + conditional proxy socket mount flags | `packages/server/src/workspace/network-policy.ts`, `mount-manager.ts` | **Implemented & Tested** |
| **Phase 2.3** Toolchain presets (`minimal`, `base-js`, `polyglot`, `custom`) | `packages/server/src/sandbox/presets.ts` | **Implemented & Tested** (unit); preset image verification **Not Production-verified** |
| **Phase 3.1** Embedded rootfs manager (SHA-256 tarball verification, path-traversal guard, manifest) | `packages/server/src/sandbox/rootfs-manager.ts` | **Implemented & Tested** (local tarballs); remote asset fetch **Not implemented** |
| **Phase 3.2** Root-pivot `bwrap` mount layout + live harmless `probeBwrapRuntime()` gate | `packages/server/src/workspace/mount-manager.ts`, `execution-boundary.ts` | **Implemented & Tested** (shims); real kernel `bwrap` E2E **Not Production-verified** |
| **Phase 3.3** CLI helpers (`mira sandbox setup` / `mira sandbox doctor`) & bundled release rootfs assets | — | **Not implemented** |
| **Phase 4.1** `mira-sandbox` sidecar server (mandatory bearer auth, server-side workspace & policy resolution) & Compose service | `packages/server/src/sandbox/sidecar-server.ts`, `docker-compose.yml` | **Implemented & Tested** (in-process HTTP); live Compose E2E **Not Production-verified** |
| **Phase 4.2** `GET /sandbox/status` & `POST /sandbox/sessions/:id/dispose` API routes | `packages/server/src/routes/workspace.ts` | **Implemented & Tested** (API route) |
| **Phase 4.2b** Web UI isolation provider & warm session status surface | — | **Not implemented** |
| **Phase 4.3** `SandboxSession.openRpcStream()` + MPEE `run_workflow` bridge | `session-manager.ts` (`openRpcStream` implemented); `run_workflow` consumer absent | **Partially implemented** (RPC stream exists; MPEE consumer **Not implemented**) |

---

## 4. Security Invariants (Must Hold Across All Phases)

1. **Fail-closed in isolation modes:** Never fall back to `scoped-host` for shell commands when `requiresOsBoundary === true` (`untrusted`, `external`, `restricted`, `self-improvement`, `production`), and verify live `bwrap` namespace execution via `probeBwrapRuntime()` before reporting OS isolation readiness.
2. **Core separation & workspace binding:** `miraRepoRoot`, `mira.db`, `~/.mira`, and host credentials remain unmounted and unreferenced (`validateSafeMountHostPath()` + `credential-broker.ts`); the sidecar `/v1/exec` endpoint resolves workspace ownership, containment, and effective `trustClass`/`writable` strictly on the server side.
3. **Immutable images & mandatory authentication:** Enforce `@sha256` digest pinning and non-root container UID (`65534:65534`) for all `production` profiles; require `MIRA_SANDBOX_SIDECAR_TOKEN` for sidecar startup and Compose deployments.
4. **Zero raw network bypass & policy-isolated sessions:** Egress allowlisting always runs over `--network none` + Unix-socket proxy; warm sessions isolate on the full canonical policy fingerprint and orphan reaping checks instance/PID/lease ownership.
5. **Verifiable approvals & audit completeness:** Programmatic `ToolRegistry.authorizeAndExecute()` requires a signed, single-use, context-bound approval token for `'ask'` decisions; every session start, command exec, egress allow/deny, orphan reap, and session disposal emits a structured `recordIsolationAudit()` event.

---

## 5. Verification Strategy

- **Unit & policy tests (Tested):** `sandbox/inbuilt-container.test.ts`, `sandbox/isolation.profiles.test.ts`, `tools/registry.test.ts`, and `workspace/workspace-architecture.test.ts` verify policy-fingerprinted session keys, ownership-aware orphan reaping, mandatory sidecar auth and workspace binding, live `bwrap` probe failure propagation, HMAC-signed approval tokens, idle TTL eviction, and fail-closed refusals.
- **Adversarial & escape tests (Tested / Integration target):** `workspace/core-protection-adversarial.test.ts` and `inbuilt-container.test.ts` verify rootfs traversal rejection, metadata-IP egress blocking, and blocked host root rejection; real container grandchild timeout cleanup and kernel `bwrap` rootfs isolation require host runtime E2E.
- **Live E2E & production verification (Not yet run):** Execute `docker compose --profile sandbox-sidecar up` with `MIRA_SANDBOX_SIDECAR_TOKEN` set and run live `docker`/`podman`/`bwrap` smoke suites to promote Phases 1–4 to **Integration-tested** and **Production-verified**.
