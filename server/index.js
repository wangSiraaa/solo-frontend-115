// Self-hosted HTTP server: static viewer + slice API + construction sign-off API.
// Zero runtime dependencies. All slice imagery is generated on demand from a
// deterministic algorithm (no build artefacts, no generated files on disk).

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AREAS,
  LAYERS,
  BUILDINGS,
  GEOMETRY,
  areaById,
  layerById,
  PREVIEW_W,
  PREVIEW_H,
} from './config.js';
import {
  generateLayer,
  generateLayerPreview,
  cropTile,
  tileRect,
  cols,
  rows,
} from './raster.js';
import { encodePNG } from './png.js';
import { SignOffStore } from './signoff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

export const MAX_BUNDLE_BYTES = 120 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Full-area layer buffers are expensive to regenerate; memoise per process.
// This is a pure cache of deterministic output — it adds no observable state.
const fullLayerCache = new Map();
function getFullLayer(areaId, layerId) {
  const key = `${areaId}/${layerId}`;
  let buf = fullLayerCache.get(key);
  if (!buf) {
    buf = generateLayer(areaId, layerId);
    fullLayerCache.set(key, buf);
  }
  return buf;
}

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, { 'Content-Length': buf.length, ...headers });
  res.end(buf);
}

function sendJSON(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
}

async function readJSONBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Resolve after `ms`, or as soon as the client connection closes. Returns true
// if the client went away first (so the caller skips generating/replying).
function waitOrAbort(req, res, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (aborted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('close', onClose);
      res.off('close', onClose);
      resolve(aborted);
    };
    const onClose = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    req.on('close', onClose);
    res.on('close', onClose);
  });
}

export function createServer() {
  const store = new SignOffStore();
  const debug = { latencyByArea: {}, defaultLatency: 0 };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;

      // ---- Static viewer assets ------------------------------------------
      if (req.method === 'GET' && !p.startsWith('/api/')) {
        const rel = p === '/' ? '/index.html' : p;
        const safe = path.normalize(rel).replace(/^([.]{2}[/\\])+/, '');
        const full = path.join(PUBLIC_DIR, safe);
        if (!full.startsWith(PUBLIC_DIR + path.sep) && full !== PUBLIC_DIR) {
          return send(res, 403, 'forbidden');
        }
        try {
          const data = await fs.readFile(full);
          const ext = path.extname(full).toLowerCase();
          return send(res, 200, data, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
          });
        } catch {
          return send(res, 404, 'not found');
        }
      }

      // ---- Navigation table ---------------------------------------------
      if (req.method === 'GET' && p === '/api/nav') {
        return sendJSON(res, 200, {
          buildings: BUILDINGS,
          areas: AREAS.map((a) => ({ ...a, status: store.describeArea(a.id) })),
          layers: LAYERS,
          geometry: GEOMETRY,
          preview: { w: PREVIEW_W, h: PREVIEW_H },
        });
      }

      // ---- Composite bundle (previews for all three layers) --------------
      // The "first packet" the browser needs to paint anything. Hard-capped.
      const bundleMatch = p.match(/^\/api\/areas\/([^/]+)\/bundle$/);
      if (req.method === 'GET' && bundleMatch) {
        const areaId = decodeURIComponent(bundleMatch[1]);
        const area = areaById(areaId);
        if (!area) return sendJSON(res, 404, { error: 'unknown area' });
        const layers = LAYERS.map((l) => {
          const rgba = generateLayerPreview(areaId, l.id);
          const png = encodePNG(PREVIEW_W, PREVIEW_H, rgba);
          return { id: l.id, name: l.name, png: png.toString('base64'), bytes: png.length };
        });
        const bundle = {
          area: { id: area.id, name: area.name, building: area.building, elevation: area.elevation },
          preview: { w: PREVIEW_W, h: PREVIEW_H },
          layers,
        };
        const body = Buffer.from(JSON.stringify(bundle));
        if (body.length > MAX_BUNDLE_BYTES) {
          return sendJSON(res, 500, {
            error: 'bundle too large',
            bytes: body.length,
            limit: MAX_BUNDLE_BYTES,
          });
        }
        return send(res, 200, body, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Bundle-Bytes': String(body.length),
        });
      }

      // ---- High-resolution tiles ----------------------------------------
      const tileMatch = p.match(/^\/api\/tiles\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\.png$/);
      if (req.method === 'GET' && tileMatch) {
        const areaId = decodeURIComponent(tileMatch[1]);
        const layerId = decodeURIComponent(tileMatch[2]);
        const tx = Number(tileMatch[3]);
        const ty = Number(tileMatch[4]);
        const area = areaById(areaId);
        const layer = layerById(layerId);
        if (!area || !layer) return sendJSON(res, 404, { error: 'unknown area/layer' });
        if (tx < 0 || tx >= cols || ty < 0 || ty >= rows) {
          return sendJSON(res, 404, { error: 'tile out of range' });
        }

        // Optional per-area simulated decode latency (for demonstrating the
        // "slow old layer" defect and for exercising abort). The wait races
        // against the client disconnecting so aborted switches free the server
        // promptly instead of sleeping out the full delay.
        const latency = debug.latencyByArea[areaId] ?? debug.defaultLatency;
        if (latency > 0) {
          const aborted = await waitOrAbort(req, res, latency);
          if (aborted || res.destroyed || res.writableEnded) return; // client aborted
        }

        const full = getFullLayer(areaId, layerId);
        const tileBuf = cropTile(full, tx, ty);
        const { w, h } = tileRect(tx, ty);
        const png = encodePNG(w, h, tileBuf);
        return send(res, 200, png, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
          'X-Tile-Rect': `${tx},${ty},${w},${h}`,
        });
      }

      // ---- Sign-off API --------------------------------------------------
      if (req.method === 'GET' && p === '/api/signoff') {
        const areaId = url.searchParams.get('areaId') || undefined;
        return sendJSON(res, 200, {
          areas: store.navigation(),
          signoffs: store.listSignoffs(areaId),
        });
      }

      if (req.method === 'GET' && p === '/api/signoff/verify') {
        const id = url.searchParams.get('id');
        if (!id) return sendJSON(res, 400, { error: 'id required' });
        return sendJSON(res, 200, store.verifySignoff(id));
      }

      const soAreaMatch = p.match(/^\/api\/signoff\/([^/]+)$/);
      if (req.method === 'GET' && soAreaMatch) {
        const areaId = decodeURIComponent(soAreaMatch[1]);
        if (!areaById(areaId)) return sendJSON(res, 404, { error: 'unknown area' });
        return sendJSON(res, 200, {
          area: store.describeArea(areaId),
          signoffs: store.listSignoffs(areaId),
        });
      }

      if (req.method === 'POST' && p === '/api/signoff/submit') {
        const body = await readJSONBody(req);
        const result = store.submit(body);
        return sendJSON(res, result.ok ? 201 : 409, result);
      }

      // ---- Admin controls (used by tests / on-site supervisors) ----------
      if (req.method === 'POST' && p === '/api/admin/redcard') {
        const b = await readJSONBody(req);
        if (!areaById(b.areaId)) return sendJSON(res, 404, { error: 'unknown area' });
        return sendJSON(res, 200, store.setRedCard(b.areaId, !!b.on, b.reason));
      }
      if (req.method === 'POST' && p === '/api/admin/quota') {
        const b = await readJSONBody(req);
        if (!areaById(b.areaId)) return sendJSON(res, 404, { error: 'unknown area' });
        try {
          return sendJSON(res, 200, store.setQuota(b.areaId, b.remaining));
        } catch (e) {
          return sendJSON(res, 400, { error: e.message, code: e.code });
        }
      }
      if (req.method === 'POST' && p === '/api/admin/revise') {
        const b = await readJSONBody(req);
        if (!areaById(b.areaId)) return sendJSON(res, 404, { error: 'unknown area' });
        return sendJSON(res, 200, store.reviseDrawing(b.areaId, b.drawingNo));
      }
      if (req.method === 'POST' && p === '/api/debug/latency') {
        const b = await readJSONBody(req);
        if (b.areaId) debug.latencyByArea[b.areaId] = Number(b.ms) || 0;
        if (b.default !== undefined) debug.defaultLatency = Number(b.default) || 0;
        return sendJSON(res, 200, { latencyByArea: debug.latencyByArea, defaultLatency: debug.defaultLatency });
      }

      if (req.method === 'GET' && p === '/api/health') {
        return sendJSON(res, 200, { ok: true, areas: AREAS.length, layers: LAYERS.length });
      }

      return sendJSON(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      if (!res.headersSent) sendJSON(res, status, { error: err.message });
      else res.destroy();
    }
  });

  server.store = store;
  return server;
}

// Bootstrap when run directly (not when imported by tests).
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(`[viewer] http://${host}:${port}  (areas=${AREAS.length}, layers=${LAYERS.length})`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => server.close(() => process.exit(0)));
  }
}
