#!/usr/bin/env node
/**
 * scripts/ci/check-ts-nocheck.js
 *
 * Ratchet guard preventing new `// @ts-nocheck` directives from entering `packages/`.
 * Existing grandfathered files live in `scripts/ci/ts-nocheck-baseline.txt`.
 *
 * Usage:
 *   node scripts/ci/check-ts-nocheck.js                  # fail on any new file
 *   node scripts/ci/check-ts-nocheck.js --write-baseline # refresh baseline
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const BASELINE_PATH = path.join(__dirname, 'ts-nocheck-baseline.txt');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.turbo', '.git']);
const CODE_EXT = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const TS_NOCHECK_RE = /^\s*\/\/\s*@ts-nocheck\b/m;

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile() && CODE_EXT.test(entry.name)) {
      const text = fs.readFileSync(full, 'utf8');
      if (TS_NOCHECK_RE.test(text)) {
        out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
      }
    }
  }
}

const found = [];
walk(PACKAGES_DIR, found);
found.sort();

if (process.argv.includes('--write-baseline')) {
  fs.writeFileSync(BASELINE_PATH, found.join('\n') + '\n', 'utf8');
  console.log(`Wrote ${found.length} baseline entries to ${path.relative(ROOT, BASELINE_PATH)}`);
  process.exit(0);
}

if (!fs.existsSync(BASELINE_PATH)) {
  console.error(`::error::Missing baseline file: ${path.relative(ROOT, BASELINE_PATH)}`);
  process.exit(1);
}

const baseline = fs
  .readFileSync(BASELINE_PATH, 'utf8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));

const baselineSet = new Set(baseline);
const foundSet = new Set(found);

const added = found.filter((f) => !baselineSet.has(f));
const removed = baseline.filter((f) => !foundSet.has(f));

if (removed.length > 0) {
  console.log(
    `::notice::${removed.length} file(s) no longer use @ts-nocheck — run "node scripts/ci/check-ts-nocheck.js --write-baseline" to tighten the ratchet.`,
  );
}

if (added.length > 0) {
  console.error('::error::New @ts-nocheck directive(s) introduced:');
  for (const file of added) console.error(`  - ${file}`);
  console.error('Remove @ts-nocheck and fix the underlying TypeScript types instead.');
  process.exit(1);
}

console.log(`@ts-nocheck ratchet ok — ${found.length} grandfathered file(s), 0 new.`);
