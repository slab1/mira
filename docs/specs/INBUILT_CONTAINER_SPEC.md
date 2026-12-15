# Mira Engineering Specification: Inbuilt Container & Warm Sandbox Runtime

**Status:** Draft Proposal  
**Related Specs:** `docs/specs/CORE_PROTECTION_AND_ISOLATION_SPEC.md` (PITBE), `docs/MPEE_GAP_ANALYSIS.md`  
**Scope:** `packages/server/src/sandbox/`, `packages/server/src/workspace/`, `packages/server/src/tools/bash.ts`, `Dockerfile`, `docker-compose.yml`, and Web/API status surfaces.

---

## 1. Problem Statement & Current Gaps

Mira already implements strong PITBE policy and mount confinement, but **does not yet ship a self-contained ("inbuilt") container runtime**:

| Component                          | Current Implementation                                                                                                                                                                | Gap / Operational Pain                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Runtime Discovery**              | `detectIsolationProviders()` (`workspace/execution-boundary.ts:53`) checks `docker`, `podman`, or `bwrap` on `$PATH`.                                                                 | Fails closed (`SandboxIsolationError`) on hosts without Docker/Podman/bwrap installed (`session/prompt.ts:2220`).                 |
| **Cold Ephemeral Runs**            | `ExecutionBoundary.runShell()` (`execution-boundary.ts:169`) and `ContainerSandbox.run()` (`sandbox/isolation.ts:352`) invoke `docker/podman run --rm` on **every** `bash` tool call. | 1–4s startup penalty per command; package installs (`bun add`), build caches, and background test servers are lost between calls. |
| **Host Rootfs Leakage in `bwrap`** | `buildIsolatedMounts()` (`workspace/mount-manager.ts:77`) bind-mounts host `/usr`, `/bin`, `/lib`, `/lib64` into `bwrap`.                                                             | Not a reproducible container: depends on host OS packages, distro layout, and lacks an isolated toolchain image.                  |
| **Hardcoded Image**                | Defaults to `node:22-alpine` (`sandbox/isolation.ts:244`, `execution-boundary.ts:168`).                                                                                               | Lacks `bun`, `git`, `ripgrep`, `python3`, or project-specific toolchains unless manually overridden via `MIRA_SANDBOX_IMAGE`.     |
| **Divergent Paths**                | `tools/bash.ts:151–209` routes mock/profile overrides via `ContainerSandbox` (`/work:ro`) and normal runs via `ExecutionBoundary` (`/workspace`).                                     | Two separate `docker run` argument builders and mount layouts create policy drift.                                                |
| **Network Allowlist No-Op**        | `dockerNetworkFlags()` (`workspace/network-policy.ts:66`) returns `['--network', 'none']` for **all** modes, including `'allowlist'` and `'local-proxy'`.                             | Agents cannot fetch registries/packages even when `MIRA_ALLOWED_EGRESS_HOSTS` is explicitly configured.                           |
| **Nested Docker Catch-22**         | `Dockerfile` runs as `USER mira`; `docker-compose.yml` sets `read_only: true` and `no-new-privileges:true`.                                                                           | Blocks Docker-in-Docker and often breaks unprivileged `bwrap` user-namespace creation inside container hosts.                     |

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
- **Process group isolation per `exec`**: each command uses a clean timeout + `AbortSignal` kill group so timing out one `bash` command kills its spawned children without corrupting the warm container (or recycles the container if health check fails).
- **Startup orphan reaper**: on server boot, prune any stale `mira-ws-*` containers/namespaces whose workspace ID is no longer active.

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

---

## 4. Security Invariants (Must Hold Across All Phases)

1. **Fail-closed in isolation modes:** Never fall back to `scoped-host` for shell commands when `requiresOsBoundary === true` (`untrusted`, `external`, `restricted`, `self-improvement`, `production`).
2. **Core separation:** `miraRepoRoot`, `mira.db`, `~/.mira`, and host credentials remain unmounted and unreferenced (`validateSafeMountHostPath()` + `credential-broker.ts`).
3. **Immutable images in production:** Enforce `@sha256` digest pinning and non-root container UID (`65534:65534`) for all `production` profiles.
4. **Zero raw network bypass:** Egress allowlisting must always run over `--network none` + Unix-socket proxy; containers must never receive bridge/host networking by default.
5. **Audit completeness:** Every session start, command exec, egress allow/deny, and session disposal emits a structured `recordIsolationAudit()` event.

---

## 5. Verification Strategy

- **Unit & policy tests:** Extend `sandbox/isolation.profiles.test.ts` and `workspace/workspace-architecture.test.ts` to verify unified provider precedence, idle TTL eviction, orphan cleanup, and fail-closed refusals.
- **Adversarial & escape tests:** Extend `workspace/core-protection-adversarial.test.ts` to assert:
  - `embedded-rootfs` cannot see host `/usr` packages or `~/.mira` secrets;
  - `allowlist` proxy blocks RFC1918/metadata IPs and non-allowlisted domains with `--network none`;
  - command timeouts kill background grandchild processes cleanly;
  - readonly/review workspaces cannot mutate `/workspace` inside warm sessions.
- **Live E2E smoke:** Test `docker-compose.yml` startup with `mira-sandbox` sidecar verifying `ExecutionBoundary.getCapabilityReport().compliantForUntrusted === true`.
