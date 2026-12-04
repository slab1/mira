---
name: evidence-synthesis
description: Grounded research and technical synthesis — claim-to-citation mapping, contradicting source checks, and confidence labeling.
triggers:
  - evidence synthesis
  - research synthesis
  - cite sources
  - fact check
  - verify claims
  - source comparison
---

# Evidence Synthesis

## Method
1. **Decompose claims**: Break the question into discrete, falsifiable technical claims before searching.
2. **Trace primary sources**: Prefer primary code, specifications, RFCs, or measured benchmarks over secondary summaries.
3. **Verify citations directly**: Read the actual source lines/sections before attributing behavior or metrics to them.
4. **Search for contradictions**: Actively check counter-evidence, version caveats, and deprecations.

## Output discipline
- Map each key conclusion to exact `file:line`, spec section, or URL citation.
- Separate **observed** facts (verified directly) from **inferred** conclusions and **unknowns**.
- Surface conflicts across sources instead of smoothing them over.

## Rules
- Never fabricate citations, test results, file paths, or metrics.
- Flag stale or unverified sources explicitly rather than presenting them as current truth.
