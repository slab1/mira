# Design & UI Contract (`packages/web`)

This document establishes calm, accessible, maintainable frontend standards for Mira's SolidJS web application.

## Core Principles

- **Calm by default:** Show concise summaries first; keep verbose tool traces, logs, provenance details, and raw diffs progressively disclosed behind explicit toggles.
- **Clarity over noise:** Avoid telemetry banners, ambient debug indicators, or redundant badges on primary reading surfaces.
- **Dark & light parity:** Maintain readable contrast (WCAG AA minimum for body text and interactive controls) across both themes using shared design tokens rather than ad-hoc hardcoded colors.

## Accessibility & Keyboard Navigation

- Every interactive control (permission prompts, autonomy selector, diff toggles, approval actions, modals, drawers) must be keyboard-reachable with visible focus indicators.
- Dialogs and drawers trap focus while open and restore focus on close (`useFocusTrap`).
- Icon-only buttons and custom controls require descriptive `aria-label` / `aria-pressed` / `aria-expanded` attributes.
- Destructive or privileged actions (permission replies, revocations, evolution approvals) require explicit, non-ambiguous labels stating scope and effect.

## Architecture & Type Safety

- Keep SolidJS as the web framework; avoid large cross-framework rewrites.
- Validate inbound WebSocket frames at runtime via `packages/web/src/realtime/ws-contract.ts` and keep it aligned with `@mira/shared`.
- **No new `// @ts-nocheck` directives:** Existing legacy files are grandfathered in `scripts/ci/ts-nocheck-baseline.txt` and enforced by `scripts/ci/check-ts-nocheck.js`. Remove entries from the baseline whenever touching a legacy component.
- Prefer decomposing oversized components (e.g., `SessionTurn.tsx`) incrementally with focused subcomponents and tests rather than big-bang rewrites.

## Verification Expectations

- Web changes should pass `turbo run typecheck`, `eslint . --max-warnings 0`, `node scripts/ci/check-ts-nocheck.js`, and relevant suites under `packages/web/src/__tests__/`.
