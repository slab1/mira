---
name: agentic-security-review
description: OWASP 2026 ASI security review for agentic systems — goal hijack, tool least-privilege, supply-chain pinning, and fail-closed isolation.
triggers:
  - agentic security
  - asi01
  - asi04
  - prompt injection
  - supply chain security
  - tool boundary
  - sandbox escape
---

# Agentic Security Review (OWASP ASI)

## Focus Areas
- **ASI01 (Goal Hijack)**: Inspect untrusted text paths (issues, web fetches, external skills, memory) for hidden directives, role spoofing, and zero-width/bidi obfuscation.
- **ASI02 & ASI03 (Tool Misuse & Privilege)**: Confirm server-side permission managers, workspace role policies, and lane allowlists remain authoritative; metadata or prompts must never grant tool access.
- **ASI04 (Supply Chain)**: Require slug/semver validation, safe YAML serialization, static scanning, and SHA-256 content pinning for external artifacts.
- **ASI05 & ASI08 (Code Exec & Cascading Failure)**: Check sandbox/container fail-closed behavior and prevent self-approval or unvalidated auto-promotion loops.

## Review Checklist
1. Can untrusted input cross into system instructions or YAML/shell boundaries unescaped?
2. Does execution fail closed when required isolation or verification is unavailable?
3. Are secrets scrubbed from child agent environments and public diagnostic payloads?
4. Do negative tests prove blocked escalation and prompt-injection quarantine?
