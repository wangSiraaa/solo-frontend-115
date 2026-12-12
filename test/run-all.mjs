// Run every test suite in sequence: backend (unit), http (integration),
// browser (real Chromium acceptance). Exits non-zero on any failure.
//
// For the browser suite you need a Chromium binary and, on minimal hosts, the
// shared libs it links against. scripts/setup-browser.mjs sets both up.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const suites = [
  ['backend', 'backend.test.mjs'],
  ['http', 'http.test.mjs'],
  ['browser', 'browser.test.mjs'],
];

let failed = 0;
for (const [name, file] of suites) {
  // eslint-disable-next-line no-console
  console.log(`\n=== ${name} ===`);
  const r = spawnSync(process.execPath, ['--test', path.join(here, file)], {
    stdio: 'inherit',
    env: process.env,
  });
  if (r.status !== 0) {
    failed += 1;
    // eslint-disable-next-line no-console
    console.error(`suite ${name} FAILED (exit ${r.status})`);
  }
}

if (failed) {
  // eslint-disable-next-line no-console
  console.error(`\n${failed} suite(s) failed`);
  process.exit(1);
}
// eslint-disable-next-line no-console
console.log('\nAll suites passed.');
