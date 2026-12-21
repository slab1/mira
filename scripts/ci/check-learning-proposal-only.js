#!/usr/bin/env node
/**
 * scripts/ci/check-learning-proposal-only.js
 *
 * Static invariant guard ensuring `packages/server/src/learning/` stays proposal-only:
 *   1. `improvement.ts` must keep `dryRun: true` hardcoded, `promoted: 0`, and `apply()` delegating to `propose()`.
 *   2. No new file under `packages/server/src/learning/` may call filesystem write APIs outside the grandfathered set.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const LEARNING_DIR = path.join(ROOT, 'packages/server/src/learning');
const IMPROVEMENT_PATH = path.join(LEARNING_DIR, 'improvement.ts');

// Files allowed to use fs write APIs (temp shadow worktrees, KNOWLEDGE.md draft, JSON ledger).
const ALLOWED_FS_WRITE_FILES = new Set([
  'improvement.ts',
  'ledger.ts',
  'scheduler.ts',
]);

const FS_WRITE_RE = /\b(writeFile|writeFileSync|appendFile|appendFileSync|unlinkSync|rmSync|mkdirSync)\b/;

let failed = false;

const improvementSrc = fs.readFileSync(IMPROVEMENT_PATH, 'utf8');

if (!/dryRun\s*:\s*true/.test(improvementSrc)) {
  console.error('::error::learning/improvement.ts must hardcode dryRun: true (proposal-only invariant).');
  failed = true;
}

if (!/async\s+apply\s*\([^)]*\)[^{]*\{\s*return\s+this\.propose\(/.test(improvementSrc)) {
  console.error('::error::learning/improvement.ts apply() must delegate directly to propose().');
  failed = true;
}

if (/promoted\s*:\s*(?!0\b)\d+/.test(improvementSrc)) {
  console.error('::error::learning/improvement.ts must never report non-zero promoted count.');
  failed = true;
}

function scanDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanDir(full);
    } else if (entry.isFile() && /\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      const rel = path.relative(LEARNING_DIR, full).replace(/\\/g, '/');
      if (ALLOWED_FS_WRITE_FILES.has(rel)) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (FS_WRITE_RE.test(text)) {
        console.error(`::error::Unexpected filesystem write API in packages/server/src/learning/${rel}`);
        failed = true;
      }
    }
  }
}

scanDir(LEARNING_DIR);

if (failed) {
  process.exit(1);
}

console.log('learning proposal-only guard ok.');
