// Deterministic slice raster generation.
// A (area, layer) slice is a pure function of (areaIdx, layerIdx): same process
// => same bytes. Slices are tiled; the composite is drawn client-side.
//
// Rendering is parameterised by output size so we can produce both the full
// 768x512 hi-res raster and the 192x128 first-paint preview from one code path.

import {
  GEOMETRY,
  PROBES,
  PROBE_HALF,
  LAYERS,
  colorFor,
  areaIndex,
  PREVIEW_W,
  PREVIEW_H,
} from './config.js';

const { areaW, areaH, tile, cols, rows } = GEOMETRY;

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function put(buf, w, h, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const off = (y * w + x) * 4;
  buf[off] = clampByte(r);
  buf[off + 1] = clampByte(g);
  buf[off + 2] = clampByte(b);
  buf[off + 3] = clampByte(a);
}

function inAnyProbe(x, y, pad) {
  for (const [px, py] of PROBES) {
    if (
      x >= px - PROBE_HALF - pad &&
      x <= px + PROBE_HALF + pad &&
      y >= py - PROBE_HALF - pad &&
      y <= py + PROBE_HALF + pad
    ) {
      return true;
    }
  }
  return false;
}

// Stable pseudo-random in [0,1) from integer inputs (deterministic content).
function rnd(seed) {
  let x = (seed * 2654435761) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 2246822519) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 3266489917) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

// Draw a 1px (scaled) line in full-resolution coords onto the output buffer.
function lineFull(buf, w, h, x0, y0, x1, y1, sx, sy, r, g, b, a, thick = 1) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  const rad = Math.max(0, Math.round((thick * Math.min(sx, sy)) / 2) - 1);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const xf = x0 + dx * t;
    const yf = y0 + dy * t;
    if (inAnyProbe(xf, yf, 4)) continue;
    const px = Math.round(xf * sx);
    const py = Math.round(yf * sy);
    for (let oy = -rad; oy <= rad; oy++) {
      for (let ox = -rad; ox <= rad; ox++) put(buf, w, h, px + ox, py + oy, r, g, b, a);
    }
  }
}

function rectFull(buf, w, h, x0, y0, x1, y1, sx, sy, r, g, b, a) {
  const ax = Math.round(x0 * sx);
  const ay = Math.round(y0 * sy);
  const bx = Math.round(x1 * sx);
  const by = Math.round(y1 * sy);
  for (let y = Math.min(ay, by); y <= Math.max(ay, by); y++) {
    for (let x = Math.min(ax, bx); x <= Math.max(ax, bx); x++) {
      const xf = x / sx;
      const yf = y / sy;
      if (inAnyProbe(xf, yf, 4)) continue;
      put(buf, w, h, x, y, r, g, b, a);
    }
  }
}

/**
 * Render one slice at the requested output size.
 * `scaleX/scaleY` map full-resolution area coordinates into output pixels.
 */
function renderSlice(ai, li, w, h) {
  const buf = new Uint8Array(w * h * 4);
  const sx = w / areaW;
  const sy = h / areaH;
  const [cr, cg, cb] = colorFor(ai, li);

  const gridTint = [
    clampByte(90 + li * 30),
    clampByte(110 + ai * 7),
    clampByte(130 + li * 20),
  ];
  const gridAlpha = 60;
  const stepFull = 48 + (ai % 3) * 8;

  // Vertical + horizontal structural grid (skip probe neighbourhoods).
  for (let xf = 0; xf < areaW; xf += stepFull) {
    const px = Math.round(xf * sx);
    for (let y = 0; y < h; y++) {
      const yf = Math.round(y / sy);
      if (inAnyProbe(xf, yf, 2)) continue;
      put(buf, w, h, px, y, gridTint[0], gridTint[1], gridTint[2], gridAlpha);
    }
  }
  for (let yf = 0; yf < areaH; yf += stepFull) {
    const py = Math.round(yf * sy);
    for (let x = 0; x < w; x++) {
      const xf = Math.round(x / sx);
      if (inAnyProbe(xf, yf, 2)) continue;
      put(buf, w, h, x, py, gridTint[0], gridTint[1], gridTint[2], gridAlpha);
    }
  }

  // Diagonal hatch, offset per (area, layer). Sparse at full res, skipped at
  // preview res so the preview stays crisp and tiny.
  if (sx >= 0.99) {
    const off = (ai * 37 + li * 91) % 160;
    for (let y = 0; y < h; y++) {
      const xf = (off - y) % 160;
      for (let x = xf; x < w; x += 160) {
        if (x < 0) continue;
        if (inAnyProbe(x, y, 2)) continue;
        put(buf, w, h, x, y, gridTint[0], gridTint[1], gridTint[2], 45);
      }
    }
  }

  // ---- discipline-specific drawing content ---------------------------------
  // Deterministic per (area, layer). Rendered in full-resolution coordinates
  // and scaled to the output; skipped at preview resolution to stay crisp/tiny.
  if (sx >= 0.99) {
    if (li === 0) drawCivil(buf, w, h, ai, sx, sy);
    else if (li === 1) drawPiping(buf, w, h, ai, sx, sy);
    else drawHvac(buf, w, h, ai, sx, sy);
  }

  // Registration swatch: opaque, exact colour, this layer's probe only.
  const [cxFull, cyFull] = PROBES[li];
  const cx = Math.round(cxFull * sx);
  const cy = Math.round(cyFull * sy);
  const half = Math.max(1, Math.round(PROBE_HALF * Math.min(sx, sy)));
  for (let y = cy - half; y <= cy + half; y++) {
    for (let x = cx - half; x <= cx + half; x++) {
      put(buf, w, h, x, y, cr, cg, cb, 255);
    }
  }

  return buf;
}

export function generateLayer(areaId, layerId) {
  const ai = areaIndex(areaId);
  const li = LAYERS.findIndex((l) => l.id === layerId);
  if (li < 0) throw new Error(`unknown layer: ${layerId}`);
  return renderSlice(ai, li, areaW, areaH);
}

// --- civil: room partitions, columns, elevation markers ---------------------
function drawCivil(buf, w, h, ai, sx, sy) {
  const ink = [186, 196, 214];
  const util = [120, 134, 158];
  // Outer shell walls.
  rectFull(buf, w, h, 24, 24, 744, 28, sx, sy, ink[0], ink[1], ink[2], 150);
  rectFull(buf, w, h, 24, 484, 744, 488, sx, sy, ink[0], ink[1], ink[2], 150);
  rectFull(buf, w, h, 24, 24, 28, 488, sx, sy, ink[0], ink[1], ink[2], 150);
  rectFull(buf, w, h, 740, 24, 744, 488, sx, sy, ink[0], ink[1], ink[2], 150);
  // Interior partitions: a few deterministic vertical/horizontal walls.
  const nV = 3 + (ai % 3);
  for (let i = 0; i < nV; i++) {
    const x = 90 + Math.floor(rnd(ai * 7 + i) * 560);
    const y0 = 40 + Math.floor(rnd(ai * 13 + i) * 120);
    const y1 = 300 + Math.floor(rnd(ai * 17 + i) * 160);
    lineFull(buf, w, h, x, y0, x, y1, sx, sy, ink[0], ink[1], ink[2], 120, 2);
  }
  const nH = 2 + (ai % 2);
  for (let i = 0; i < nH; i++) {
    const y = 100 + Math.floor(rnd(ai * 19 + i) * 320);
    const x0 = 60 + Math.floor(rnd(ai * 23 + i) * 100);
    const x1 = 560 + Math.floor(rnd(ai * 29 + i) * 160);
    lineFull(buf, w, h, x0, y, x1, y, sx, sy, util[0], util[1], util[2], 90);
  }
  // Columns (small squares) on a deterministic lattice.
  for (let i = 0; i < 8; i++) {
    const cx = 100 + Math.floor(rnd(ai * 31 + i * 3) * 580);
    const cy = 80 + Math.floor(rnd(ai * 37 + i * 5) * 360);
    rectFull(buf, w, h, cx - 5, cy - 5, cx + 5, cy + 5, sx, sy, ink[0], ink[1], ink[2], 170);
  }
}

// --- piping: orthogonal pipe runs with valve markers ------------------------
function drawPiping(buf, w, h, ai, sx, sy) {
  const pipe = [90, 170, 230];
  const valve = [230, 200, 120];
  const runs = 4 + (ai % 3);
  for (let i = 0; i < runs; i++) {
    const y = 70 + Math.floor(rnd(ai * 41 + i) * 360);
    const x0 = 50 + Math.floor(rnd(ai * 43 + i) * 80);
    const x1 = 600 + Math.floor(rnd(ai * 47 + i) * 120);
    // horizontal trunk with a vertical branch
    lineFull(buf, w, h, x0, y, x1, y, sx, sy, pipe[0], pipe[1], pipe[2], 200, 3);
    const bx = x0 + Math.floor((x1 - x0) * (0.3 + rnd(ai * 53 + i) * 0.5));
    const by = 60 + Math.floor(rnd(ai * 59 + i) * 400);
    lineFull(buf, w, h, bx, y, bx, by, sx, sy, pipe[0], pipe[1], pipe[2], 200, 3);
    // valve marker at the branch
    rectFull(buf, w, h, bx - 4, y - 4, bx + 4, y + 4, sx, sy, valve[0], valve[1], valve[2], 235);
  }
}

// --- hvac: duct runs (double-line) with registers ---------------------------
function drawHvac(buf, w, h, ai, sx, sy) {
  const duct = [120, 210, 150];
  const reg = [150, 240, 170];
  const runs = 3 + (ai % 3);
  for (let i = 0; i < runs; i++) {
    const y = 90 + Math.floor(rnd(ai * 61 + i) * 320);
    const x0 = 60 + Math.floor(rnd(ai * 67 + i) * 90);
    const x1 = 580 + Math.floor(rnd(ai * 71 + i) * 140);
    const gap = 6;
    lineFull(buf, w, h, x0, y, x1, y, sx, sy, duct[0], duct[1], duct[2], 160, 1);
    lineFull(buf, w, h, x0, y + gap, x1, y + gap, sx, sy, duct[0], duct[1], duct[2], 160, 1);
    // registers along the duct
    const n = 2 + Math.floor(rnd(ai * 73 + i) * 3);
    for (let k = 1; k <= n; k++) {
      const rx = x0 + ((x1 - x0) * k) / (n + 1);
      rectFull(buf, w, h, rx - 6, y - 2, rx + 6, y + gap + 2, sx, sy, reg[0], reg[1], reg[2], 210);
    }
    // a vertical drop
    const dx = x0 + Math.floor((x1 - x0) * (0.4 + rnd(ai * 79 + i) * 0.4));
    lineFull(buf, w, h, dx, y, dx, y + 40 + Math.floor(rnd(ai * 83 + i) * 120), sx, sy, duct[0], duct[1], duct[2], 150, 1);
  }
}

export function generateLayerPreview(areaId, layerId) {
  const ai = areaIndex(areaId);
  const li = LAYERS.findIndex((l) => l.id === layerId);
  if (li < 0) throw new Error(`unknown layer: ${layerId}`);
  return renderSlice(ai, li, PREVIEW_W, PREVIEW_H);
}

export function tileRect(tx, ty) {
  const x = tx * tile;
  const y = ty * tile;
  return { x, y, w: Math.min(tile, areaW - x), h: Math.min(tile, areaH - y) };
}

/** Crop a full-area RGBA buffer to a tile RGBA buffer. */
export function cropTile(fullBuf, tx, ty) {
  const { x, y, w, h } = tileRect(tx, ty);
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    const srcOff = ((y + row) * areaW + x) * 4;
    out.set(fullBuf.subarray(srcOff, srcOff + w * 4), row * w * 4);
  }
  return out;
}

export { areaW, areaH, tile, cols, rows, PREVIEW_W, PREVIEW_H };
