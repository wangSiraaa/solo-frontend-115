// Nuclear multi-discipline slice viewer — client.
//
// Two engines coexist so the acceptance harness can demonstrate the defects of
// the old viewer and verify they are gone in the fixed one:
//
//  legacy  : no abort, no generation filter, unbounded offscreen/decode buffers.
//            Every decoded tile is blitted straight to the canvas when it lands
//            (even if its area is no longer current), so a slow old elevation
//            stamps itself on top of the new one ("反盖"). Nothing is evicted.
//  safe    : abort in-flight fetches on every area change, tag async callbacks
//            with a monotonic generation and drop stale ones, paint only the
//            current area over a freshly-cleared canvas, and bound the decoded
//            pool + transient offscreen buffers.
//
// window.__viewer is the acceptance harness.

const CFG = {
  AREA_W: 768,
  AREA_H: 512,
  TILE: 256,
  COLS: 3,
  ROWS: 2,
  PREVIEW_W: 192,
  PREVIEW_H: 128,
  TILES_PER_AREA: 18,
  HOT_POOL_MAX_TILES: 36, // 6 tiles * 3 layers * 2 areas
  HOT_POOL_MAX_AREAS: 2,
  MAX_OFFSCREEN_BUFFERS: 7, // hard ceiling for transient compositing canvases
  FRAME_BUDGET_MS: 24,
};

const LAYERS = ['civil', 'piping', 'hvac'];
const PROBES = [
  [128, 128],
  [384, 256],
  [640, 384],
];

const $ = (sel) => document.querySelector(sel);
const canvas = $('#canvas');
const ctx = canvas.getContext('2d', { alpha: false });

const els = {
  navPanel: $('#navPanel'),
  viewerPanel: $('#viewerPanel'),
  navTable: $('#navTable'),
  backBtn: $('#backBtn'),
  areaName: $('#areaName'),
  areaMeta: $('#areaMeta'),
  stageMsg: $('#stageMsg'),
  connDot: $('#connDot'),
  hudArea: $('#hudArea'),
  hudGen: $('#hudGen'),
  hudPool: $('#hudPool'),
  hudBuf: $('#hudBuf'),
  hudBundle: $('#hudBundle'),
  hudP90: $('#hudP90'),
  hudStale: $('#hudStale'),
  hudAbort: $('#hudAbort'),
  latencyMs: $('#latencyMs'),
  applyLatency: $('#applyLatency'),
};

const state = {
  nav: null,
  areaId: null,
  generation: 0,
  mode: 'safe',
  strategy: 'hot-pool',
  enabled: { civil: true, piping: true, hvac: true },
  inflight: new Map(), // tile key -> AbortController
  staleDropped: 0,
  aborts: 0,
  lastBundleBytes: 0,
  frameTimes: [],
  previewLayers: { civil: null, piping: null, hvac: null },
};

// Decoded hi-res tiles: key `${areaId}/${layer}/${tx}/${ty}` -> ImageBitmap.
const hotPool = new Map();
let hotPoolOrder = [];
const hotPoolAreas = []; // MRU area ids currently represented in the pool

// Transient compositing canvases (bounded in safe mode).
const offscreen = new Set();
// Legacy-only: every decoded bitmap/canvas the old viewer forgot to release.
const legacyLeak = new Set();

const now = () => performance.now();
const bump = (el, v) => {
  if (el) el.textContent = String(v);
};

function formatElev(v) {
  if (v > 0) return `+${v}m`;
  if (v < 0) return `${v}m`;
  return '±0m';
}

function setStageMessage(text) {
  if (!text) {
    els.stageMsg.hidden = true;
    els.stageMsg.textContent = '';
  } else {
    els.stageMsg.hidden = false;
    els.stageMsg.textContent = text;
  }
}

function tileKeysForArea(areaId) {
  const out = [];
  for (const layer of LAYERS)
    for (let ty = 0; ty < CFG.ROWS; ty++)
      for (let tx = 0; tx < CFG.COLS; tx++) out.push(`${areaId}/${layer}/${tx}/${ty}`);
  return out;
}

function touchArea(areaId) {
  const i = hotPoolAreas.indexOf(areaId);
  if (i >= 0) hotPoolAreas.splice(i, 1);
  hotPoolAreas.push(areaId);
}

// ---------------------------------------------------------------------------
// Offscreen + decode buffer bookkeeping
// ---------------------------------------------------------------------------
function createOffscreen(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  if (state.mode === 'legacy') {
    legacyLeak.add(c);
    return c;
  }
  // Hard ceiling: never hold more than MAX_OFFSCREEN_BUFFERS transient
  // canvases; if at the cap, evict the oldest immediately.
  while (offscreen.size >= CFG.MAX_OFFSCREEN_BUFFERS) {
    const oldest = offscreen.values().next().value;
    if (oldest) {
      offscreen.delete(oldest);
      oldest.width = 0;
      oldest.height = 0;
    } else break;
  }
  offscreen.add(c);
  return c;
}

function releaseOffscreen(c) {
  if (!c) return;
  if (state.mode === 'legacy') return; // old viewer never frees
  offscreen.delete(c);
  if (c.width) c.width = 0;
  if (c.height) c.height = 0;
}

function releaseAllOffscreen() {
  if (state.mode === 'legacy') return;
  for (const c of offscreen) {
    c.width = 0;
    c.height = 0;
  }
  offscreen.clear();
}

function closeBitmap(b) {
  if (!b) return;
  try {
    if (typeof b.close === 'function') b.close();
  } catch {
    /* ignore */
  }
}

function releasePreview() {
  for (const l of LAYERS) {
    const b = state.previewLayers[l];
    if (b) closeBitmap(b);
    state.previewLayers[l] = null;
  }
}

const hasPreview = () => LAYERS.some((l) => !!state.previewLayers[l]);

// ---------------------------------------------------------------------------
// Decoded tile pool
// ---------------------------------------------------------------------------
function poolAdd(key, bitmap) {
  if (hotPool.has(key)) return;
  hotPool.set(key, bitmap);
  hotPoolOrder.push(key);
  trimPool();
}

function trimPool() {
  if (state.mode === 'legacy') return; // never evicts
  while (hotPoolAreas.length > CFG.HOT_POOL_MAX_AREAS) {
    const evict = hotPoolAreas.shift();
    for (const key of [...hotPool.keys()]) {
      if (key.startsWith(`${evict}/`)) {
        closeBitmap(hotPool.get(key));
        hotPool.delete(key);
      }
    }
  }
  hotPoolOrder = hotPoolOrder.filter((k) => hotPool.has(k));
  while (hotPool.size > CFG.HOT_POOL_MAX_TILES && hotPoolOrder.length) {
    const key = hotPoolOrder.shift();
    if (hotPool.has(key)) {
      closeBitmap(hotPool.get(key));
      hotPool.delete(key);
    }
  }
}

function clearPool() {
  for (const b of hotPool.values()) closeBitmap(b);
  hotPool.clear();
  hotPoolOrder = [];
  hotPoolAreas.length = 0;
}

const poolCount = () => hotPool.size;
const bufCount = () =>
  state.mode === 'legacy' ? legacyLeak.size + offscreen.size : offscreen.size;

// ---------------------------------------------------------------------------
// Tile loading
// ---------------------------------------------------------------------------
function tileUrl(areaId, layer, tx, ty) {
  return `/api/tiles/${encodeURIComponent(areaId)}/${encodeURIComponent(layer)}/${tx}/${ty}.png`;
}

function blitTile(bitmap, tx, ty) {
  ctx.drawImage(bitmap, tx * CFG.TILE, ty * CFG.TILE, CFG.TILE, CFG.TILE);
}

function loadTile(areaId, layer, tx, ty, generation) {
  const key = `${areaId}/${layer}/${tx}/${ty}`;
  if (hotPool.has(key)) return Promise.resolve(hotPool.get(key));

  const ctrl = new AbortController();
  if (state.mode === 'safe') state.inflight.set(key, ctrl);

  return fetch(tileUrl(areaId, layer, tx, ty), {
    signal: state.mode === 'safe' ? ctrl.signal : undefined,
  })
    .then((r) => {
      if (!r.ok) throw new Error(`tile ${r.status}`);
      return r.blob();
    })
    .then((blob) => createImageBitmap(blob))
    .then((bitmap) => {
      if (state.mode === 'legacy') {
        // Old viewer: stamp the tile wherever it belongs, right now, even if
        // the user has already moved to another elevation. Never evicted.
        hotPool.set(key, bitmap);
        if (hotPoolOrder.indexOf(key) < 0) hotPoolOrder.push(key);
        legacyLeak.add(bitmap);
        blitTile(bitmap, tx, ty);
        renderHud();
        return bitmap;
      }

      state.inflight.delete(key);
      // Generation filter: drop results from a superseded area/load.
      if (generation !== state.generation || areaId !== state.areaId) {
        state.staleDropped += 1;
        closeBitmap(bitmap);
        renderHud();
        return null;
      }
      poolAdd(key, bitmap);
      return bitmap;
    })
    .catch((err) => {
      if (state.mode === 'safe') state.inflight.delete(key);
      if (err && err.name === 'AbortError') return null;
      throw err;
    });
}

function abortInflight() {
  if (state.mode !== 'safe') return;
  for (const ctrl of state.inflight.values()) {
    try {
      ctrl.abort();
      state.aborts += 1;
    } catch {
      /* ignore */
    }
  }
  state.inflight.clear();
}

// ---------------------------------------------------------------------------
// Coalesced painting: at most one paint per animation frame.
// ---------------------------------------------------------------------------
let renderScheduled = false;
let renderPending = false;

function scheduleRender() {
  if (renderScheduled) {
    renderPending = true;
    return;
  }
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    const pending = renderPending;
    renderPending = false;
    paint();
    if (pending) scheduleRender();
  });
}

function areaFullyLoaded(areaId) {
  const keys = tileKeysForArea(areaId);
  let have = 0;
  for (const k of keys) if (hotPool.has(k)) have++;
  return have >= keys.length;
}

function paint() {
  const t0 = now();
  const areaId = state.areaId;
  if (!areaId) return;

  // Legacy never clears: old pixels persist and late tiles overwrite.
  if (state.mode === 'safe') {
    ctx.fillStyle = '#0a0d12';
    ctx.fillRect(0, 0, CFG.AREA_W, CFG.AREA_H);
    // First-paint preview (only until the hi-res tiles fully cover the area),
    // composited from per-layer previews so visibility toggles stay exact even
    // during the brief preview window.
    if (!areaFullyLoaded(areaId) && hasPreview()) {
      ctx.imageSmoothingEnabled = false;
      for (const layer of LAYERS) {
        if (!state.enabled[layer]) continue;
        const b = state.previewLayers[layer];
        if (b) ctx.drawImage(b, 0, 0, CFG.AREA_W, CFG.AREA_H);
      }
      ctx.imageSmoothingEnabled = true;
    }
  }

  for (const layer of LAYERS) {
    if (!state.enabled[layer]) continue;
    for (let ty = 0; ty < CFG.ROWS; ty++) {
      for (let tx = 0; tx < CFG.COLS; tx++) {
        const bitmap = hotPool.get(`${areaId}/${layer}/${tx}/${ty}`);
        if (bitmap) blitTile(bitmap, tx, ty);
      }
    }
  }

  state.frameTimes.push(now() - t0);
  if (state.frameTimes.length > 240) state.frameTimes.shift();
  updateP90();
  renderHud();
}

function computeP90(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
}

function updateP90() {
  if (state.frameTimes.length) bump(els.hudP90, computeP90(state.frameTimes).toFixed(1));
}

// ---------------------------------------------------------------------------
// Area switching
// ---------------------------------------------------------------------------
async function selectArea(areaId) {
  if (!areaId) return;
  if (els.navPanel) els.navPanel.hidden = true;
  if (els.viewerPanel) els.viewerPanel.hidden = false;
  if (els.backBtn) els.backBtn.hidden = false;

  const areaChanged = state.areaId !== areaId;

  // Every selection is a new logical load generation.
  state.generation += 1;
  const myGen = state.generation;

  // Abort in-flight tile fetches (safe mode).
  abortInflight();

  if (areaChanged) {
    // Transient buffers must not survive an area change.
    releaseAllOffscreen();
    releasePreview();
    if (state.mode === 'safe' && state.strategy === 'destroy') clearPool();
    state.areaId = areaId;
    touchArea(areaId);
    if (state.mode === 'safe') {
      ctx.fillStyle = '#0a0d12';
      ctx.fillRect(0, 0, CFG.AREA_W, CFG.AREA_H);
    }
    setStageMessage('正在加载高分辨率切片…');
  }

  const area = state.nav?.areas.find((a) => a.id === areaId);
  if (area) {
    els.areaName.textContent = area.name;
    els.areaMeta.textContent = `${area.building} · 标高 ${formatElev(area.elevation)}`;
  }
  bump(els.hudArea, areaId);
  bump(els.hudGen, state.generation);
  renderHud();

  // First packet: composite preview bundle (async, after selection).
  loadBundle(areaId, myGen).catch(() => {});

  // Then the hi-res tile set for the current area.
  await loadAreaTiles(areaId, myGen);
}

async function loadBundle(areaId, generation) {
  const res = await fetch(`/api/areas/${encodeURIComponent(areaId)}/bundle`);
  const bytes = Number(res.headers.get('X-Bundle-Bytes') || 0) || 0;
  const bundle = await res.json();
  if (state.mode === 'safe' && generation !== state.generation) return;
  state.lastBundleBytes = bytes;
  await paintBundlePreview(bundle, generation);
}

async function paintBundlePreview(bundle, generation) {
  if (!bundle?.layers) return;
  const decoded = {};
  for (const l of bundle.layers) {
    if (!l.png) continue;
    decoded[l.id] = await decodeDataUrl(l.png);
    if (state.mode === 'safe' && generation !== state.generation) return;
  }

  if (state.mode === 'safe') {
    // Convert each layer PNG to a bitmap and store separately (no flattened
    // composite) so visibility toggles remain exact in the preview window.
    const bitmaps = {};
    for (const l of LAYERS) {
      if (!decoded[l]) continue;
      bitmaps[l] = await createImageBitmap(decoded[l]);
    }
    if (generation !== state.generation) {
      for (const b of Object.values(bitmaps)) closeBitmap(b);
      return;
    }
    releasePreview();
    Object.assign(state.previewLayers, bitmaps);
  } else {
    // Legacy: flatten onto the canvas directly and never free anything.
    const c = createOffscreen(CFG.PREVIEW_W, CFG.PREVIEW_H);
    const pctx = c.getContext('2d');
    for (const l of bundle.layers) {
      if (decoded[l.id] && state.enabled[l.id]) pctx.drawImage(decoded[l.id], 0, 0);
    }
    ctx.drawImage(c, 0, 0, CFG.AREA_W, CFG.AREA_H);
    // c stays in legacyLeak
  }
  scheduleRender();
}

function decodeDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl.startsWith('data:') ? dataUrl : `data:image/png;base64,${dataUrl}`;
  });
}

async function loadAreaTiles(areaId, generation) {
  const jobs = [];
  for (const layer of LAYERS)
    for (let ty = 0; ty < CFG.ROWS; ty++)
      for (let tx = 0; tx < CFG.COLS; tx++)
        jobs.push(loadTile(areaId, layer, tx, ty, generation).catch(() => null));

  await Promise.all(jobs);

  if (state.mode === 'legacy') return; // per-tile blits already painted

  if (generation !== state.generation || areaId !== state.areaId) return;
  if (areaFullyLoaded(areaId)) {
    releasePreview(); // hi-res now covers the area; drop the preview
    setStageMessage('');
  }
  scheduleRender();
}

// ---------------------------------------------------------------------------
// Layer toggles — must be reflected immediately and exactly.
// ---------------------------------------------------------------------------
function setLayer(layer, on) {
  if (!(layer in state.enabled)) return;
  state.enabled[layer] = !!on;
  const input = document.querySelector(`input[data-layer="${layer}"]`);
  if (input) input.checked = !!on;
  const label = input?.closest('.layer-toggle');
  if (label) label.classList.toggle('on', !!on);
  scheduleRender(); // paint() re-clears and redraws with the new visibility set
  // options object state is the single source of truth for the next paint
}

// ---------------------------------------------------------------------------
// HUD + navigation
// ---------------------------------------------------------------------------
function renderHud() {
  bump(els.hudGen, state.generation);
  bump(els.hudPool, poolCount());
  bump(els.hudBuf, bufCount());
  bump(els.hudBundle, (state.lastBundleBytes / 1024).toFixed(1));
  bump(els.hudStale, state.staleDropped);
  bump(els.hudAbort, state.aborts);
  bump(els.hudArea, state.areaId || '—');
}

async function loadNav() {
  const res = await fetch('/api/nav');
  const nav = await res.json();
  state.nav = nav;
  renderNavTable(nav);
  els.connDot.classList.add('ok');
  els.connDot.classList.remove('bad');
}

function renderNavTable(nav) {
  const frag = document.createDocumentFragment();
  for (const a of nav.areas) {
    const card = document.createElement('button');
    card.className = 'nav-card';
    card.dataset.areaId = a.id;
    const st = a.status || {};
    const redPill = st.redCard
      ? '<span class="pill bad">红牌停工</span>'
      : '<span class="pill ok">无停工红牌</span>';
    const quotaPill = `<span class="pill ${
      (st.quotaRemaining ?? 0) > 0 ? 'ok' : 'bad'
    }">质保名额 ${st.quotaRemaining ?? '—'}</span>`;
    card.innerHTML = `
      <div class="nc-top">
        <span class="nc-building">${nav.buildings[a.building] || a.building}</span>
        <span class="nc-elev">${formatElev(a.elevation)}</span>
      </div>
      <div class="nc-name">${a.name}</div>
      <div class="nc-status">${redPill}${quotaPill}</div>`;
    card.addEventListener('click', () => selectArea(a.id));
    frag.appendChild(card);
  }
  els.navTable.innerHTML = '';
  els.navTable.appendChild(frag);
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------
document.querySelectorAll('input[data-layer]').forEach((input) => {
  // Reflect initial checked state on its pill.
  input.closest('.layer-toggle')?.classList.toggle('on', input.checked);
  input.addEventListener('change', () => setLayer(input.dataset.layer, input.checked));
});

document.querySelectorAll('input[name="mode"]').forEach((r) => {
  r.addEventListener('change', () => {
    const mode = document.querySelector('input[name="mode"]:checked').value;
    harness.setMode(mode);
  });
});

document.querySelectorAll('input[name="strategy"]').forEach((r) => {
  r.addEventListener('change', () => {
    harness.setStrategy(document.querySelector('input[name="strategy"]:checked').value);
  });
});

els.backBtn?.addEventListener('click', () => harness.back());

els.applyLatency?.addEventListener('click', () => {
  harness.setLatency(Number(els.latencyMs.value) || 0, state.areaId);
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
function resetRuntime() {
  state.staleDropped = 0;
  state.aborts = 0;
  state.frameTimes = [];
  clearPool();
  legacyLeak.clear();
  releaseAllOffscreen();
  releasePreview();
  ctx.fillStyle = '#0a0d12';
  ctx.fillRect(0, 0, CFG.AREA_W, CFG.AREA_H);
}

const harness = {
  CFG,
  PROBES,
  selectArea,
  setLayer,
  setMode(mode) {
    state.mode = mode;
    const input = document.querySelector(`input[name="mode"][value="${mode}"]`);
    if (input) input.checked = true;
    resetRuntime();
    renderHud();
    if (state.areaId) selectArea(state.areaId).catch(() => {});
  },
  setStrategy(s) {
    state.strategy = s;
    const input = document.querySelector(`input[name="strategy"][value="${s}"]`);
    if (input) input.checked = true;
    if (s === 'destroy') {
      releasePreview();
      clearPool();
    }
    renderHud();
  },
  setLatency(ms, areaId) {
    return fetch('/api/debug/latency', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ areaId: areaId || state.areaId, ms }),
    });
  },
  clearLatency() {
    return fetch('/api/debug/latency', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ default: 0 }),
    });
  },
  back() {
    if (els.viewerPanel) els.viewerPanel.hidden = true;
    if (els.navPanel) els.navPanel.hidden = false;
    els.backBtn.hidden = true;
  },
  getState() {
    return {
      mode: state.mode,
      strategy: state.strategy,
      areaId: state.areaId,
      generation: state.generation,
      enabled: { ...state.enabled },
      pool: poolCount(),
      offscreenBuffers: bufCount(),
      staleDropped: state.staleDropped,
      aborts: state.aborts,
      inflight: state.inflight.size,
      lastBundleBytes: state.lastBundleBytes,
      frameTimes: [...state.frameTimes],
      p90: computeP90(state.frameTimes),
      previewActive: hasPreview(),
      canvasNonBlank: canvasHasInk(),
      navVisible: !els.navPanel.hidden,
      viewerVisible: !els.viewerPanel.hidden,
      navCardCount: els.navTable.querySelectorAll('.nav-card').length,
    };
  },
  readPixel(x, y) {
    return Array.from(ctx.getImageData(x, y, 1, 1).data);
  },
  readProbes() {
    return PROBES.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
  },
  canvasDataUrl() {
    return canvas.toDataURL('image/png');
  },
  isAreaFullyLoaded(areaId) {
    return areaFullyLoaded(areaId || state.areaId);
  },
  async waitForAreaReady(areaId, timeoutMs = 12000) {
    await waitFor(() => {
      const s = harness.getState();
      if (s.areaId !== areaId || s.inflight > 0) return false;
      return areaFullyLoaded(areaId);
    }, timeoutMs);
  },
  async waitForIdle(timeoutMs = 12000) {
    await waitFor(() => harness.getState().inflight === 0, timeoutMs);
    // let a coalesced frame flush
    await new Promise((r) => requestAnimationFrame(() => r()));
    await new Promise((r) => requestAnimationFrame(() => r()));
  },
};

function canvasHasInk() {
  // Sparse scan; background is ~ (10,13,18).
  const w = CFG.AREA_W;
  const h = CFG.AREA_H;
  for (let y = 4; y < h; y += 16) {
    for (let x = 4; x < w; x += 16) {
      const d = ctx.getImageData(x, y, 1, 1).data;
      if (d[0] > 24 || d[1] > 28 || d[2] > 34) return true;
    }
  }
  return false;
}

function waitFor(pred, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = now();
    const tick = () => {
      let ok = false;
      try {
        ok = pred();
      } catch {
        ok = false;
      }
      if (ok) return resolve(true);
      if (now() - t0 > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 16);
    };
    tick();
  });
}

window.__viewer = harness;

loadNav().catch(() => {
  els.connDot.classList.add('bad');
});
renderHud();
