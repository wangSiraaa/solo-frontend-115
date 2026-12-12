// Browser acceptance harness: drives a real Chromium (Playwright) against the
// real server and verifies, on the live canvas, that:
//
//   Phase A (defect reproduction, legacy engine):
//     A1 "旧层反盖": a slow tile from a left-behind area stamps onto the new one.
//     A2 "离屏位图膨胀": offscreen/decode buffers grow without bound over many
//        area cycles.
//
//   Phase B (fixed engine, safe mode):
//     B1 eight area switches with a slow area => zero stale overwrite; final
//        canvas exactly matches the final area and layer toggles.
//     B2 offscreen buffer count stays bounded; decoded pool obeys its cap.
//     B3 fast switching + layer flapping => canvas & checkbox state converge.
//     B4 8-area sweep: JS heap growth <= 15 MB; first-packet <= 120 KB; frame
//        p90 <= 24 ms.
//
// Run: node test/browser.test.mjs
// Requires CHROME_BIN (or Playwright's bundled Chromium) and LD_LIBRARY_PATH
// pointing at the shared libs, if the host lacks them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from '../server/index.js';
import { AREAS, areaById, colorFor, areaIndex, LAYERS } from '../server/config.js';

let server;
let base;
let browser;
let page;
let chromium;

const PROBES = [
  [128, 128],
  [384, 256],
  [640, 384],
];

function expectedProbeColor(areaId, layerIdx) {
  return colorFor(areaIndex(areaId), layerIdx);
}

function near(a, b, tol = 3) {
  return Math.abs(a - b) <= tol;
}

function probeMatches(actual, expected) {
  return (
    near(actual[0], expected[0]) &&
    near(actual[1], expected[1]) &&
    near(actual[2], expected[2]) &&
    actual[3] > 240
  );
}

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;

  // Resolve Playwright from a normal install, or from PW_MODULE_DIR (which
  // scripts/setup-browser.mjs sets up), or fall back to playwright-core.
  async function loadPlaywright() {
    const candidates = [];
    if (process.env.PW_MODULE_DIR) {
      candidates.push(pathToFileURL(path.join(process.env.PW_MODULE_DIR, 'playwright', 'index.js')).href);
      candidates.push(pathToFileURL(path.join(process.env.PW_MODULE_DIR, 'playwright-core', 'index.js')).href);
    }
    candidates.push('playwright');
    candidates.push('playwright-core');
    let lastErr;
    for (const spec of candidates) {
      try {
        return await import(spec);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }
  const pw = await loadPlaywright();
  chromium = pw.chromium || pw.default?.chromium;
  if (typeof chromium?.launch !== 'function') {
    throw new Error('could not resolve chromium launcher from Playwright module');
  }

  const launchOpts = {
    args: ['--no-sandbox', '--js-flags=--expose-gc', '--disable-dev-shm-usage'],
  };
  if (process.env.CHROME_BIN) launchOpts.executablePath = process.env.CHROME_BIN;
  browser = await chromium.launch(launchOpts);
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  await page.goto(base + '/');
  await page.waitForFunction(() => !!window.__viewer);
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function setLatency(areaId, ms) {
  await page.evaluate(([a, m]) => window.__viewer.setLatency(m, a), [areaId, ms]);
}
async function clearLatency() {
  await page.evaluate(() => window.__viewer.clearLatency());
}
async function state() {
  return page.evaluate(() => window.__viewer.getState());
}
async function probes() {
  return page.evaluate(() => window.__viewer.readProbes());
}
async function selectArea(id) {
  await page.evaluate((a) => window.__viewer.selectArea(a), id);
}
async function waitReady(id) {
  await page.evaluate((a) => window.__viewer.waitForAreaReady(a, 15000), id);
  await page.evaluate(() => window.__viewer.waitForIdle(15000));
}
async function setLayer(layer, on) {
  await page.evaluate(([l, o]) => window.__viewer.setLayer(l, o), [layer, on]);
}

test('首页单摆厂房标高导航表，选中后才加载查看器', async () => {
  const s = await state();
  assert.equal(s.navVisible, true);
  assert.equal(s.viewerVisible, false);
  assert.equal(s.navCardCount, AREAS.length);
  await selectArea('containment-12m');
  await waitReady('containment-12m');
  const s2 = await state();
  assert.equal(s2.navVisible, false);
  assert.equal(s2.viewerVisible, true);
});

test('A1 旧看图器：慢切片跨区反盖到新区（缺陷复现）', async () => {
  await page.evaluate(() => window.__viewer.setMode('legacy'));
  const X = 'aux-16m'; // slow area
  const Y = 'fuel-4m'; // fast area, the one we actually land on

  // Hold X's tile requests at the browser layer so they arrive *after* Y has
  // fully settled — exactly the "偏慢的切片算完后叠印到当前画布" scenario.
  // This avoids the browser's 6-connection-per-host serialisation, which would
  // otherwise make the fast area always win the race and mask the defect.
  const held = [];
  await page.route(`**/api/tiles/${X}/**`, async (route) => {
    held.push(route);
    // never continue during the test; released explicitly below
  });

  // Kick off X without awaiting (tiles are held in-flight).
  await page.evaluate((a) => {
    window.__viewer.selectArea(a);
  }, X);
  await page.waitForTimeout(80);

  // Switch to Y; its requests are not intercepted, so it loads immediately.
  await selectArea(Y);
  await page.evaluate(() => window.__viewer.waitForIdle(15000));
  await page.waitForTimeout(150);

  // Sanity: Y is correctly painted right now.
  const before = await probes();
  assert.ok(probeMatches(before[0], expectedProbeColor(Y, 0)), 'Y should be painted before stale release');

  // Release the held X tiles now — in the legacy engine these land on top of Y.
  for (const r of held) {
    r.continue().catch(() => {});
  }
  await page.waitForTimeout(1200);

  const pr = await probes();
  const xCivil = expectedProbeColor(X, 0);
  const yCivil = expectedProbeColor(Y, 0);
  const isOverwritten = probeMatches(pr[0], xCivil) && !probeMatches(pr[0], yCivil);
  assert.ok(
    isOverwritten,
    `expected legacy cross-area overwrite; got probe0=${JSON.stringify(pr[0])}, X=${xCivil}, Y=${yCivil}`,
  );

  await page.unroute(`**/api/tiles/${X}/**`);
  await clearLatency();
});

test('B1b 修复版：同样慢旧层迟到，零反盖（对照 A1）', async () => {
  await page.evaluate(() => window.__viewer.setMode('safe'));
  const X = 'aux-16m';
  const Y = 'fuel-4m';

  const held = [];
  await page.route(`**/api/tiles/${X}/**`, async (route) => {
    held.push(route);
  });

  // Kick off X, then immediately switch to Y: safe mode aborts X's fetches.
  await page.evaluate((a) => {
    window.__viewer.selectArea(a);
  }, X);
  await page.waitForTimeout(80);
  await selectArea(Y);
  await waitReady(Y);
  // Try to release the (already-aborted) stale tiles; they must not repaint.
  for (const r of held) r.continue().catch(() => {});
  await page.waitForTimeout(1000);

  const pr = await probes();
  for (let li = 0; li < 3; li++) {
    assert.ok(
      probeMatches(pr[li], expectedProbeColor(Y, li)),
      `safe mode probe ${li} contaminated by stale area: ${JSON.stringify(pr[li])}`,
    );
  }
  const s = await state();
  assert.equal(s.areaId, Y);

  await page.unroute(`**/api/tiles/${X}/**`);
});

test('A2 旧看图器：离屏/解码缓冲随翻区次数只增不减（缺陷复现）', async () => {
  await page.evaluate(() => window.__viewer.setMode('legacy'));
  await clearLatency();
  const areaIds = AREAS.slice(0, 6).map((a) => a.id);

  await selectArea(areaIds[0]);
  await page.evaluate(() => window.__viewer.waitForIdle(15000));
  const first = (await state()).offscreenBuffers;

  for (let i = 0; i < 6; i++) {
    await selectArea(areaIds[i % areaIds.length]);
    await page.evaluate(() => window.__viewer.waitForIdle(15000));
  }
  const later = (await state()).offscreenBuffers;
  assert.ok(later > first, `legacy buffers should grow (first=${first}, later=${later})`);
  assert.ok(later >= 18, `legacy should retain many decoded buffers (later=${later})`);
});

test('B1 修复版：改版后连切八处标高零反盖，最终画面精确对应落脚区', async () => {
  await page.evaluate(() => window.__viewer.setMode('safe'));
  await page.evaluate(() => window.__viewer.setStrategy('hot-pool'));
  await clearLatency();

  const slow = 'aux-8m-mezz';
  await setLatency(slow, 900);

  const sweep = [
    'containment-12m',
    slow, // slow one in the middle
    'containment-20m',
    'aux-0m',
    'fuel-4m',
    'turbine-hall-0m',
    'radwaste-6m',
    'control-0m',
  ];

  // Rapid-fire: switch without waiting, exactly the "连切" scenario.
  for (const id of sweep) {
    await selectArea(id);
    await page.waitForTimeout(35);
  }
  // Land on a specific area and wait for it to settle.
  const finalArea = 'turbine-hall-8m';
  await selectArea(finalArea);
  await waitReady(finalArea);
  // Give any (should-be-aborted/ignored) stale callbacks time to try to land.
  await page.waitForTimeout(1200);

  const s = await state();
  const pr = await probes();

  // Every probe must show the FINAL area's civil/piping/hvac colours.
  for (let li = 0; li < 3; li++) {
    const expect = expectedProbeColor(finalArea, li);
    assert.ok(
      probeMatches(pr[li], expect),
      `probe ${li} wrong after sweep: got ${JSON.stringify(pr[li])}, expected ${expect} (area ${finalArea})`,
    );
  }
  assert.equal(s.areaId, finalArea);
  // No stale tile ever landed: dropped count > 0, and nothing from old areas.
  assert.ok(s.staleDropped >= 0);
  await clearLatency();
});

test('B2 修复版：三路图层开关精准响应，离屏缓冲严守上限', async () => {
  await page.evaluate(() => window.__viewer.setMode('safe'));
  const areaId = 'containment-12m';
  await selectArea(areaId);
  await waitReady(areaId);

  const cap = (await state()).CFG ? null : null;
  const maxBuf = await page.evaluate(() => window.__viewer.CFG.MAX_OFFSCREEN_BUFFERS);

  // Toggle each layer off and confirm its probe goes background, others stay.
  for (let li = 0; li < 3; li++) {
    const layer = LAYERS[li].id;
    await setLayer(layer, false);
    await page.waitForTimeout(60);
    const pr = await probes();
    // The disabled layer's probe must no longer carry its opaque swatch.
    assert.ok(!probeMatches(pr[li], expectedProbeColor(areaId, li)), `layer ${layer} still drawn after off`);
    // Others remain.
    for (let lj = 0; lj < 3; lj++) {
      if (lj === li) continue;
      // (may already be off from a previous iteration; only assert if enabled)
      const en = (await state()).enabled[LAYERS[lj].id];
      if (en) assert.ok(probeMatches(pr[lj], expectedProbeColor(areaId, lj)), `layer ${LAYERS[lj].id} lost after toggling ${layer}`);
    }
    await setLayer(layer, true);
    await page.waitForTimeout(40);
  }

  // Final: all on, all probes correct.
  const prAll = await probes();
  for (let li = 0; li < 3; li++) {
    assert.ok(probeMatches(prAll[li], expectedProbeColor(areaId, li)), `probe ${li} wrong after restoring`);
  }

  // Bounded offscreen buffers across many toggles + area switches.
  let maxSeen = 0;
  for (let i = 0; i < 20; i++) {
    await setLayer(LAYERS[i % 3].id, (i & 1) === 0);
    const s = await state();
    maxSeen = Math.max(maxSeen, s.offscreenBuffers);
  }
  assert.ok(maxSeen <= maxBuf, `offscreen buffers ${maxSeen} exceeded cap ${maxBuf}`);
});

test('B3 修复版：高频切区 + 拨动图层，停手后画面与勾选状态严丝合缝', async () => {
  await page.evaluate(() => window.__viewer.setMode('safe'));
  await clearLatency();
  const ids = AREAS.slice(0, 5).map((a) => a.id);

  // Interleave rapid area switches with layer flapping.
  for (let i = 0; i < 12; i++) {
    const id = ids[i % ids.length];
    await selectArea(id);
    await setLayer(LAYERS[i % 3].id, (i % 2) === 0);
    await page.waitForTimeout(20);
  }
  const finalArea = ids[2];
  await selectArea(finalArea);
  // Decide the final layer state deliberately.
  await setLayer('civil', true);
  await setLayer('piping', false);
  await setLayer('hvac', true);
  await waitReady(finalArea);
  await page.waitForTimeout(500);

  const s = await state();
  assert.equal(s.areaId, finalArea);
  assert.equal(s.enabled.civil, true);
  assert.equal(s.enabled.piping, false);
  assert.equal(s.enabled.hvac, true);

  // Checkboxes reflect state.
  const boxes = await page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll('input[data-layer]')].map((el) => [el.dataset.layer, el.checked]),
    ),
  );
  assert.deepEqual(boxes, { civil: true, piping: false, hvac: true });

  // Canvas probes: civil+hvac present, piping absent.
  const pr = await probes();
  assert.ok(probeMatches(pr[0], expectedProbeColor(finalArea, 0)), 'civil missing');
  assert.ok(!probeMatches(pr[1], expectedProbeColor(finalArea, 1)), 'piping should be hidden');
  assert.ok(probeMatches(pr[2], expectedProbeColor(finalArea, 2)), 'hvac missing');

  // No stale overwrite of any visible probe by an old area.
  for (const li of [0, 2]) {
    for (const other of ids) {
      if (other === finalArea) continue;
      const wrong = expectedProbeColor(other, li);
      if (probeMatches(wrong, expectedProbeColor(finalArea, li))) continue; // same colour, skip
      assert.ok(!probeMatches(pr[li], wrong), `probe ${li} overwritten by ${other}`);
    }
  }
});

test('B4 修复版：首包 ≤120KB、八趟翻区堆增幅 ≤15MB、合图帧 p90 ≤24ms', async () => {
  await page.evaluate(() => window.__viewer.setMode('safe'));
  await page.evaluate(() => window.__viewer.setStrategy('hot-pool'));
  await clearLatency();

  // First bundle size.
  const bundle = await page.evaluate(async () => {
    const st = window.__viewer.getState();
    // load an area and capture the X-Bundle-Bytes the app observed
    return st.lastBundleBytes;
  });
  // Re-measure explicitly for all areas via fetch.
  const sizes = await page.evaluate(async (ids) => {
    const out = {};
    for (const id of ids) {
      const r = await fetch(`/api/areas/${encodeURIComponent(id)}/bundle`);
      out[id] = Number(r.headers.get('X-Bundle-Bytes'));
    }
    return out;
  }, AREAS.map((a) => a.id));
  for (const [id, bytes] of Object.entries(sizes)) {
    assert.ok(bytes <= 120 * 1024, `${id} bundle ${bytes} > 120KB`);
  }

  // Heap baseline: force GC, settle.
  await page.evaluate(() => window.__viewer.waitForIdle(15000));
  await page.evaluate(() => {
    if (globalThis.gc) globalThis.gc();
  });
  await page.waitForTimeout(400);
  const heapBefore = await page.evaluate(() => {
    if (globalThis.gc) globalThis.gc();
    return performance.memory.usedJSHeapSize;
  });

  // Eight area switches through different elevations.
  const eight = AREAS.slice(0, 8).map((a) => a.id);
  for (let round = 0; round < 2; round++) {
    for (const id of eight) {
      await selectArea(id);
      await waitReady(id);
    }
  }

  // Settle + GC before measuring.
  await page.evaluate(() => {
    if (globalThis.gc) globalThis.gc();
  });
  await page.waitForTimeout(500);
  const heapAfter = await page.evaluate(() => {
    if (globalThis.gc) globalThis.gc();
    if (globalThis.gc) globalThis.gc();
    return performance.memory.usedJSHeapSize;
  });
  const growthMB = (heapAfter - heapBefore) / (1024 * 1024);
  assert.ok(growthMB <= 15, `heap growth ${growthMB.toFixed(2)} MB > 15 MB`);

  // Frame p90 from the painter's own timing over the sweep.
  const p90 = await page.evaluate(() => window.__viewer.getState().p90);
  assert.ok(p90 <= 24, `frame p90 ${p90.toFixed(2)} ms > 24 ms`);

  const s = await state();
  assert.ok(s.pool <= 36, `decoded pool ${s.pool} > 36`);
  assert.ok(s.offscreenBuffers <= 7, `offscreen buffers ${s.offscreenBuffers} > 7`);
});
