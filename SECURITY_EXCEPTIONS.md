# Security Exceptions & Vulnerability Allowlist

All dependency exceptions in Mira are explicitly documented, temporary, and subject to periodic re-evaluation.
Exceptions are verified in CI via `.github/workflows/security.yml`.

---

## Active Allowlisted Exceptions

| ID | Package | Vulnerability | Severity | Context & Mitigation | Status / Expiration |
|---|---|---|---|---|---|
| `GHSA-mrhx-c7xc-m3w5` | `zod` | Constrained collection memory validation | High | Transitive dependency via `@jimp/*` plugins. Mira's core models and schemas run top-level `zod@4.6.7` (clean). No untrusted image parser collections are exposed to unauthenticated input. | Revisit Q1 2027 or upon Jimp 2.x upgrade |
| `GHSA-vrm6-8vpv-qv8q` | `undici` | Unbounded memory consumption in WebSocket permessage-deflate | High | Transitive dependency via `@ai-sdk/provider-utils@3.0.42` pinning `undici@^5.29.0`. Top-level `undici` is pinned to clean 8.x. Mira server does not use Undici's WebSocket client. | Revisit when `@ai-sdk` upgrades base undici |
| `GHSA-v9p9-hfj2-hcw8` | `undici` | Unhandled exception in WebSocket Client due to invalid server_max_window_bits | High | Transitive via `@ai-sdk/provider-utils`. Mira server does not establish WebSocket connections via undici. | Revisit when `@ai-sdk` upgrades base undici |
| `GHSA-2m5v-pch6-74hx` | `undici` | TLS certificate validation bypass via dropped tls options in Agent | High | Transitive via `@ai-sdk/provider-utils`. Mira uses Node/Bun native fetch with custom TLS validation for outbound requests. | Revisit when `@ai-sdk` upgrades base undici |
| `GHSA-qrxm-fqhp-jwvm` | `undici` | DoS via TLS 1.2 certificate-changing renegotiation | High | Transitive via `@ai-sdk/provider-utils`. Mira enforces TLS 1.3 on production endpoints. | Revisit when `@ai-sdk` upgrades base undici |
| `GHSA-vxpw-j846-p89q` | `undici` | WebSocket client DoS via fragment count bypass | High | Transitive via `@ai-sdk/provider-utils`. Not reachable from server request handlers. | Revisit when `@ai-sdk` upgrades base undici |
| `GHSA-w4pp-8pjf-rmxw` | `pacote` | DoS in addGitSha function | High | Build & release toolchain dependency (`semantic-release`), never bundled or executed at runtime. | Revisit when semantic-release updates pacote |
| `GHSA-52v5-jr5w-gjxr` | `sigstore` | certificateOIDs verification constraint dropped | High | Build & release toolchain dependency (`npm` provenance / `@sigstore`), never bundled or executed at runtime. | Revisit when npm/sigstore updates dependencies |
| `GHSA-25mm-r35j-6hgm`, `GHSA-wpwg-r92p-fjjh`, `GHSA-rgjp-p5j7-w36x`, `GHSA-qv2w-fc3h-pm27`, `GHSA-mpg7-vg3p-wc3m`, `GHSA-mhqm-9wj8-w7r4`, `GHSA-jmj2-9c5q-vw73`, `GHSA-hqgx-p3r3-2cfg`, `GHSA-gvrf-jx37-rjv5`, `GHSA-6wwr-g865-f46r`, `GHSA-4pf9-5fpx-xmr6`, `GHSA-3wwj-8j6r-q339`, `GHSA-98v3-7xjr-fg83`, `GHSA-ffhw-4r4q-5cwv`, `GHSA-7c32-79xj-j3jp`, `GHSA-72fp-85cc-g945`, `GHSA-ph3c-p786-j4rp`, `GHSA-9239-v992-p74f` | `tar` | `node-tar` extraction/PAX/symlink/DoS issues (`<8.0.2`) | High | Nested exclusively inside `npm@10.9.9` (`semantic-release` devDependency in `packages/cli`). Never bundled or executed in runtime packages. (`cross-spawn` `GHSA-ghv9-86vm-4v8m` and `ws` `GHSA-37g9-w4hg-h9qr` were resolved via lockfile upgrades.) | Revisit when `npm` migrates to `tar@>=8.0.2` |

---

## Policy & Verification
- Any new high or critical finding that does not match the explicit IDs above will fail `.github/workflows/security.yml` immediately.
- Regular audits are scheduled weekly (`cron: 0 6 * * 1`).
