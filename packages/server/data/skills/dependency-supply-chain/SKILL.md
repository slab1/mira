---
name: dependency-supply-chain
description: Dependency and supply-chain hygiene — lockfile verification, version/hash pinning, minimal footprint, and CVE triage.
triggers:
  - dependency audit
  - lockfile
  - supply chain
  - package upgrade
  - cve triage
  - pin version
---

# Dependency & Supply-Chain Hygiene

## Rules
1. **Minimize new dependencies**: Prefer standard library and existing workspace packages before adding third-party code.
2. **Pin and verify integrity**: Keep lockfiles consistent, validate semver bounds, and verify content hashes or digests for external artifacts.
3. **Inspect install & build scripts**: Treat unpinned external manifests, floating tags (`latest`), and post-install hooks as high-risk review items.
4. **Assess exploitability**: Triage CVEs by reachability in the actual runtime path (server vs dev-only) before rushing major bumps.

## Upgrade Checklist
- Check changelog/breaking changes and license compatibility.
- Run typecheck, lint, build, and affected test suites after lockfile updates.
- Verify no unintended transitive packages or credentials leak into bundle outputs.
