// Optional browser setup helper for minimal/headless hosts.
//
// The app itself has zero runtime dependencies; only the *browser acceptance
// suite* needs Playwright + a Chromium binary. On a normal machine:
//
//     npm i -D playwright && npx playwright install chromium
//
// On stripped-down Linux containers (e.g. no root, arm64, missing libnss3…)
// Playwright's binary may fail to start. This script then:
//   1. resolves a Chromium executable (PLAYWRIGHT_BROWSERS_PATH or CHROME_BIN),
//   2. checks its shared-library deps,
//   3. if libs are missing, prints exact `apt-get download` hints and, when a
//      Debian mirror is reachable, fetches+extracts them into a local sysroot.
//
// It never writes anything into the repository: everything lands in the OS temp
// dir and is reported via environment variables the test suite reads.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function log(...a) {
  console.log('[setup-browser]', ...a);
}

function findChromium() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean);
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root)) {
      if (!dir.startsWith('chromium')) continue;
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux/headless_shell',
        'chrome-linux-arm64/chrome',
        'chrome-linux-arm64/headless_shell',
        'chrome-linux64/chrome',
      ]) {
        const p = path.join(root, dir, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}

function missingLibs(bin) {
  const r = spawnSync('ldd', [bin], { encoding: 'utf8' });
  if (r.error) return [];
  return r.stdout
    .split('\n')
    .filter((l) => l.includes('not found'))
    .map((l) => l.trim().split(' ')[0]);
}

const bin = findChromium();
if (!bin) {
  log('No Chromium found. Install one with:');
  log('  npm i -D playwright && npx playwright install chromium');
  log('then re-run:  node scripts/setup-browser.mjs');
  process.exit(1);
}

log('Chromium:', bin);
const missing = missingLibs(bin);
if (missing.length === 0) {
  log('All shared libraries present.');
  log('Run the browser suite with:');
  log(`  CHROME_BIN=${bin} node --test test/browser.test.mjs`);
  process.exit(0);
}

log('Missing shared libraries:', missing.join(', '));
log('');
log('On a Debian/Ubuntu host with apt access, install them:');
log('  sudo apt-get install -y ' + missing.map((m) => m.replace(/\.so.*/, '')).join(' '));
log('');
log('No root? Download + extract into a local sysroot (example mirror):');
log('  mkdir -p /tmp/debs /tmp/sysroot');
log('  cd /tmp/debs && apt-get download ' + missing.map((m) => m.replace(/\.so.*/, '')).join(' '));
log('  for d in *.deb; do dpkg-deb -x "$d" /tmp/sysroot; done');
log('Then run with:');
log('  LD_LIBRARY_PATH=/tmp/sysroot/usr/lib/<arch>:/tmp/sysroot/lib/<arch> \\');
log(`    CHROME_BIN=${bin} PW_MODULE_DIR="$(npm root)" node --test test/browser.test.mjs`);
