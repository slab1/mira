#!/usr/bin/env node
/**
 * scripts/ci/check-boundaries.js  (R9 — boundary lint)
 *
 * Static import/primitive boundaries for the governance (authority) layer.
 * Ratchet: violations that exist today are grandfathered in
 * `scripts/ci/boundaries-baseline.json`; any NEW violation fails CI, and a baseline
 * entry that no longer occurs must be removed (the baseline may only shrink).
 *
 *   Rule A  Signing primitives (createHmac, signing-key env names)
 *           may appear in the governed source trees ONLY in the signer module.
 *   Rule B  Governance files must not import candidate/provider-facing files
 *           (nothing that generates or suggests changes may sit inside authority).
 *   Rule C  Candidate/provider-facing files must not import approval, signing,
 *           budget or rollback MUTATORS (approval.ts, approval-signing.ts,
 *           budget-ledger.ts, rollback.ts, system-rollback.ts, complete-rollback.ts).
 *
 * Static checks are necessary, not sufficient (dynamic import(), indirect capability
 * access): they are paired with runtime adversarial tests. `import()` with a literal
 * path IS checked.
 *
 *   node scripts/ci/check-boundaries.js                  # fail on new / stale entries
 *   node scripts/ci/check-boundaries.js --write-baseline # refresh baseline
 */
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = process.env.MIRA_BOUNDARY_ROOT || path.resolve(__dirname, '../..')
const SRC = 'packages/server/src'
const BASELINE_PATH =
  process.env.MIRA_BOUNDARY_BASELINE || path.join(__dirname, 'boundaries-baseline.json')
const SKIP_DIRS = new Set(['node_modules', 'dist', '.turbo', '.git'])

// ── Rule configuration (paths relative to packages/server/src) ─────────────────
const GOVERNANCE = [
  'evolution/approval.ts',
  'evolution/approval-signing.ts',
  'evolution/control-plane.ts',
  'engines/registry.ts',
  'engines/artifact-upgrade.ts',
  'engines/governance-verifier.ts',
  'auth/admin-gate.ts',
  'auth/roles.ts',
  'patching/governance/', // directory prefix
]
const PROVIDER_FACING = [
  'gateway/',
  'learning/improvement.ts',
  'evolution/synthesizer.ts',
  'evolution/candidate.ts',
  'evolution/skill-candidate.ts',
  // evolution/generalization.ts: ownership pending owner decision (D7) — not classified yet
  'evolution/research.ts',
  'evolution/diagnosis.ts',
]
const MUTATORS = [
  'evolution/approval.ts',
  'evolution/approval-signing.ts',
  'evolution/budget-ledger.ts',
  'evolution/rollback.ts',
  'evolution/system-rollback.ts',
  'evolution/complete-rollback.ts',
]
const PRIMITIVE_TREES = ['evolution/', 'learning/', 'gateway/', 'patching/', 'engines/']
const SIGNER_MODULE = 'evolution/approval-signing.ts'
const PRIMITIVE_RE = /\bcreateHmac\b|MIRA_APPROVAL_SECRET|MIRA_APPROVAL_SIGNING_KEY/
// ────────────────────────────────────────────────────────────────────────────────

const inSet = (rel, set) => set.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p))
const isTest = (f) => /\.(test|spec)\.[tj]sx?$/.test(f) || f.includes('/__tests__/')

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else if (e.isFile() && /\.(ts|tsx|js|mjs)$/.test(e.name) && !isTest(full)) out.push(full)
  }
}

function stripComments(t) {
  return t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g

function resolveRel(fromRel, spec) {
  if (!spec.startsWith('.')) return null
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec))
  return base.replace(/\.(js|ts|mjs)$/, '')
}

const files = []
walk(path.join(ROOT, SRC), files)
const violations = new Set()

for (const full of files) {
  const rel = path.relative(path.join(ROOT, SRC), full).replace(/\\/g, '/')
  const text = stripComments(fs.readFileSync(full, 'utf8'))

  if (inSet(rel, PRIMITIVE_TREES) && rel !== SIGNER_MODULE && PRIMITIVE_RE.test(text)) {
    violations.add(`A ${rel} uses a signing primitive or key env outside ${SIGNER_MODULE}`)
  }

  const isGov = inSet(rel, GOVERNANCE)
  const isProv = inSet(rel, PROVIDER_FACING)
  if (!isGov && !isProv) continue
  for (const m of text.matchAll(IMPORT_RE)) {
    const target = resolveRel(rel, m[1] || m[2] || m[3] || '')
    if (!target) continue
    const t = target + '.ts'
    const matches = (set) =>
      set.some((p) =>
        p.endsWith('/') ? t.startsWith(p) : t === p || target === p.replace(/\.ts$/, ''),
      )
    if (isGov && !isProv && matches(PROVIDER_FACING)) {
      violations.add(`B ${rel} imports provider-facing ${target}`)
    }
    if (isProv && !isGov && matches(MUTATORS)) {
      violations.add(`C ${rel} imports mutator ${target}`)
    }
  }
}

const current = [...violations].sort()
if (process.argv.includes('--write-baseline')) {
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2) + '\n')
  console.log(`wrote ${current.length} grandfathered boundary violations`)
  process.exit(0)
}

const baseline = fs.existsSync(BASELINE_PATH)
  ? JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
  : []
const base = new Set(baseline)
const fresh = current.filter((v) => !base.has(v))
const stale = baseline.filter((v) => !violations.has(v))
let failed = false
for (const v of fresh) {
  console.error(`::error::boundary violation (new): ${v}`)
  failed = true
}
for (const v of stale) {
  console.error(`::error::boundary baseline entry no longer occurs, remove it: ${v}`)
  failed = true
}
if (failed) {
  console.error('Fix the import, or (owner-approved only) refresh with --write-baseline.')
  process.exit(1)
}
console.log(`boundaries ok — ${current.length} grandfathered, 0 new`)
