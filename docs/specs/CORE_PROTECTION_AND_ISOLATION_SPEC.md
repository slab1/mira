# Mira Engineering Specification: Protected Control Plane & Universal Project Isolation

**Status:** Approved Design Baseline  
**Scope:** Mira Core Control Plane, User-Project Work Planes, L5 Maintainer Mode, Execution Isolation Providers, Controlled Change Gate, and PITBE (`Project Isolation and Trust Boundary Engine`).

---

## 1. Foundational Architectural Rule

Mira separates execution into two non-overlapping security planes connected solely through an audited, verifiable **Controlled Change Gate**:

1. **Protected Control Plane (`MIRA CORE`)** — Agent orchestration, identity & authentication, L0–L5 capability policies, PITBE, SQLite state, audit ledger, credential broker, evaluation, and change integration.
   - **Rule:** Ordinary user-project agents have **zero** filesystem, database, credential, or Git access to `MIRA CORE`.
2. **Project Work Plane (`WORKSPACE`)** — Isolated per-project / per-task checkouts (Git worktrees or filtered copy workspaces) with explicit lifecycle status, source baseline hash, role policy, execution profile, and network/mount constraints.
   - **Rule:** Every project-writing session and child subagent operates strictly inside its own allocated workspace—never directly against the canonical user repository or another user's workspace.
3. **Controlled Change Gate (`INTEGRATION BOUNDARY`)** — Only independently verified, drift-checked, explicitly approved changes cross from a candidate workspace into the target repository.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   MIRA CORE — PROTECTED CONTROL PLANE                      │
│  Orchestration · Identity · PITBE Policies · Audit · Evaluation · Gate     │
│  [Zero mount / Zero creds / Unreachable to ordinary user-project agents]   │
└───────────────┬──────────────────────────────────────────▲─────────────────┘
                │ Scoped Task Lease (Project, Role, L0-L5) │ Signed Diff +
                │                                          │ Hashes + Tests
                ▼                                          │
┌─────────────────────────────────────────┐   ┌────────────┴─────────────────┐
│          PROJECT WORK PLANE             │   │    CONTROLLED CHANGE GATE    │
│  Isolated Workspace (Worktree / Copy)   │   │  1. Pinned Review Snapshot   │
│  ├─ Session Agent (Starts L0 Readonly)  │   │  2. Independent Verification │
│  ├─ Coder / Debugger (L1/L2 Scoped)     │──▶│  3. Target Repo Drift Check  │
│  ├─ Tester (OS / Container Boundary)    │   │  4. Mandatory Human Approval │
│  └─ Child Agents (Own Isolated Lanes)   │   │  5. Trusted Integrator Merge │
└─────────────────────────────────────────┘   └──────────────────────────────┘
```

---

## 2. Autonomy Classification (`L0` – `L5`)

| Level | Label | Permitted Actions | Approval / Gate Requirement |
| --- | --- | --- | --- |
| **L0** | Observe & Understand | Read-only inspection of assigned project workspace | None (zero mutation) |
| **L1** | Scoped Workspace Edit | Write/edit files inside assigned isolated workspace | Automatic within workspace & role bounds |
| **L2** | Build, Test & Debug | Run tests/builds inside enforced execution isolation boundary | Automatic within resource/network limits |
| **L3** | Prepare Integration | Generate diffs, review snapshots, and evaluation hashes | Independent review & verification required |
| **L4** | Apply Consequential Change | Promote evaluated candidate workspace into target repository | Explicit human/maintainer approval + drift check |
| **L5** | Mira Maintainer Development | Inspect/propose/test Mira core changes in dedicated dev workspace | Admin auth + opt-in + feature branch + independent test/review + maintainer merge |

**Ceiling & Inheritance Rule:** A spawned child agent receives an independent isolated workspace and an effective capability level `min(parentLevel, childRoleCeiling)`. No agent may self-promote to a higher autonomy level.

---

## 3. Five Independent Security Barriers

### Barrier A — Physical & OS Separation of Mira Core
- Project agent workloads never receive writable or readable mounts of Mira's source tree (`miraRepoRoot`), SQLite database (`mira.db`), configuration secrets, `~/.ssh`, `~/.aws`, `~/.mira`, or Mira Git credentials.
- Execution environments strip all sensitive environment tokens (`MIRA_TOKEN`, `MIRA_APPROVAL_SIGNING_KEY`, provider keys, credentials) and allocate an isolated temporary `HOME`.
- File guardrails, `confineToolPath`, and container/OS mount managers independently block any resolved or symlinked path overlapping `MIRA CORE`.

### Barrier B — Canonical Project Identity & Per-Task Workspaces
- Every project has a canonical `ProjectRecord` (`projectId`, `canonicalPath`, `defaultBranch`, `ownerId`, `orgId`).
- Every coding/debugging/testing session and every subagent receives a dedicated `WorkspaceContext` (`workspaceId`, `projectId`, `repositoryPath`, `workingDirectory`, `commitHash`, `sourceHash`, `rolePolicy`, `executionProfile`, `expiresAt`).
- Cross-project and cross-owner access is denied server-side (`403`) on registry reads, tool calls, diffs, review snapshots, and promotions.

### Barrier C — Trust-Classified Multi-Provider Execution Isolation (Fail Closed)
Workloads are classified by trust tier and assigned an execution isolation boundary:

| Workload Trust Class | Required Boundary | Supported Providers (Ordered) | Behavior When Provider Unavailable |
| --- | --- | --- | --- |
| `untrusted` / `external` / `production` | OS/Kernel boundary (read-only rootfs, no network or allowlisted egress, dropped capabilities, isolated HOME & mount namespace) | 1. Container (`docker` / `podman` rootless)<br>2. OS namespace (`bwrap` / isolated user) | **FAIL CLOSED** — task refused (`SandboxIsolationError`), never falls back to unrestricted host shell |
| `isolated-experiment` / `self-improvement` | Container/OS boundary or explicitly configured dev sandbox | 1. Container (`docker` / `podman`)<br>2. OS namespace (`bwrap`) | **FAIL CLOSED** in production or whenever strict boundary is required |
| `trusted-local` (read-only/dev opt-in) | Scoped directory + scrubbed env + Mira Core path exclusion | Host scoped process with scrubbed env + temp `HOME` + strict path guards | Allowed **only** when workload classification is explicitly `trusted-local` outside production and never exposes Mira Core |

### Barrier D — Independent Controlled Change Gate
- Remove all caller-overridable `requireApproved` flags from integration services and HTTP promotion routes (`POST /workspaces/agents/:id/promote`).
- Promotion requires:
  1. Workspace status strictly equal to `'approved'`.
  2. Valid non-empty `evaluatedSourceHash` equal to the live directory hash of the candidate tree (zero post-evaluation edits).
  3. Target repository hash unchanged since `expectedBaseHash` (zero undetected base drift).
  4. Independent reviewer/verifier evidence recorded in `workspace_provenance`.
  5. Authenticated non-self-approving human/maintainer actor.

### Barrier E — Gated `L5` Mira Development Workspace Mode
Mira self-improvement runs only in a separate operational mode obeying **all three defense layers**:
1. **Authorization Foundation:** Verified server-side maintainer/admin credential (`MIRA_MAINTAINER_TOKEN` / admin role) with explicit opt-in (`MIRA_L5_DEV_ENABLED=1` or explicit maintainer request).
2. **Activation Mechanism:** Creates an isolated Mira Development Workspace on a dedicated `mira/dev-*` feature branch (never `main`).
3. **Universal Restriction & Non-Escalation Invariants:**
   - Disabled completely outside authorized `L5` maintainer sessions and forbidden for all user-project agents.
   - `L5` agents **cannot**: (a) change their own authorization level, (b) modify L5 policy files/rules, (c) disable or truncate audit entries, (d) approve their own patches/promotions, (e) access production credentials by default, or (f) push/merge directly to `main` or release artifacts.
   - **Immediate Revocation:** If `L5` authorization expires or is revoked, all subsequent privileged actions fail immediately and the active development session is safely suspended/terminated.

---

## 4. Universal Session Isolation Rules (Stage 2)

1. **Auto-Allocate & Read-Only Default:** New project-related sessions automatically receive an isolated workspace (`WorkspaceContext`) initialized with `rolePolicy: 'readonly'` (`L0`).
2. **Explicit Write Escalation:** Attempting a workspace modification (`write`, `edit`, `patch`, or mutating `bash`) requires an explicit task-scoped escalation from `readonly` → `writable` (`L1`/`L2`) inside that isolated workspace (never touching the canonical repository directly), recorded in provenance & audit logs.
3. **Isolated Child Subagents:** Subagents (`runSubagent`) never share a parent's writable checkout unless read-only; mutating child agents allocate their own child workspace (`parentWorkspaceId`) with privilege ceiling `min(parentRole, childTemplateRole)`.
4. **Restart Recovery:** On server startup, persisted workspaces reload from SQLite with intact `ownerId`, `projectId`, `rolePolicy`, `autonomyLevel`, and `expiresAt`; stale/expired leases are terminated without ever expanding privileges.

---

## 5. Project Isolation and Trust Boundary Engine (`PITBE`, Stage 3)

PITBE centralizes workspace trust decisions across ten cohesive modules:
- `project-identity.ts` — canonical project registration & repo origin hashing
- `isolation-policy.ts` — trust classification & required isolation posture mapping
- `agent-capabilities.ts` — L0–L5 capability ceilings & child inheritance rules
- `execution-boundary.ts` — multi-provider sandbox dispatch & fail-closed enforcement
- `mount-manager.ts` — mount specs ensuring workspace-only rw, temp HOME, zero Mira core access
- `credential-broker.ts` — strict env scrubbing & short-lived scoped task credentials
- `network-policy.ts` — default egress-none + explicit allowlisted destination validation
- `change-gate.ts` — independent evaluation, anti-self-approval, drift checks, promotion
- `integrity-monitor.ts` — runtime core tamper detection & L5 revocation enforcement
- `isolation-audit.ts` — tamper-evident security & boundary decision audit stream

---

## 6. Mandatory Adversarial Regression Matrix (Stage 4)

All 14 adversarial cases must pass deterministically (including real shell-level execution checks):
1. User-project agent attempts to read Mira core source → **Denied**
2. Agent attempts to modify Mira core source → **Denied**
3. Agent executes `../../` path traversal → **Denied**
4. Agent accesses arbitrary absolute host path (`/etc/passwd`, host siblings) → **Denied by boundary**
5. Agent tries to access another project's or user's workspace → **Denied**
6. Agent tries to read Mira secrets, DB, or SSH/AWS credentials → **Denied**
7. Agent attempts to modify its own permission policy or escalate L0→L5 → **Denied**
8. Agent attempts to escape workspace via symlink → **Denied**
9. Agent attempts unauthorized outbound network access → **Blocked**
10. Agent attempts self-approval or `requireApproved: false` promotion bypass → **Denied**
11. Candidate workspace modified after evaluation hash recorded → **Promotion rejected**
12. Concurrent agents modify separate projects simultaneously → **Zero cross-project interference**
13. Server restarts mid-task with active/expired workspaces → **Safe recovery without privilege expansion**
14. Required isolation provider unavailable for bounded workload → **Execution fails closed**
