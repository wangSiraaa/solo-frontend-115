// HTTP integration tests against the real server (ephemeral port).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, MAX_BUNDLE_BYTES } from '../server/index.js';
import { AREAS, LAYERS } from '../server/config.js';

let server;
let base;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const post = (path, body) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('GET /api/nav lists all elevations and three layers', async () => {
  const r = await fetch(base + '/api/nav');
  assert.equal(r.status, 200);
  const nav = await r.json();
  assert.equal(nav.areas.length, AREAS.length);
  assert.equal(nav.layers.length, 3);
  assert.deepEqual(nav.layers.map((l) => l.id), LAYERS.map((l) => l.id));
});

test('composite bundle respects the 120 KB first-packet cap', async () => {
  for (const a of AREAS) {
    const r = await fetch(`${base}/api/areas/${a.id}/bundle`);
    assert.equal(r.status, 200);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.length <= MAX_BUNDLE_BYTES, `${a.id} bundle ${buf.length} > ${MAX_BUNDLE_BYTES}`);
    const declared = Number(r.headers.get('x-bundle-bytes'));
    assert.equal(declared, buf.length);
    const body = JSON.parse(buf.toString('utf8'));
    assert.equal(body.layers.length, 3);
    for (const l of body.layers) assert.ok(l.png.length > 0);
  }
});

test('hi-res tiles are valid PNGs of the expected size', async () => {
  const r = await fetch(`${base}/api/tiles/containment-12m/civil/0/0.png`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  // IHDR width/height big-endian at offset 16/20.
  assert.equal(buf.readUInt32BE(16), 256);
  assert.equal(buf.readUInt32BE(20), 256);
});

test('tile generation is deterministic (same bytes on repeat)', async () => {
  const one = Buffer.from(await (await fetch(`${base}/api/tiles/aux-8m-mezz/piping/1/1.png`)).arrayBuffer());
  const two = Buffer.from(await (await fetch(`${base}/api/tiles/aux-8m-mezz/piping/1/1.png`)).arrayBuffer());
  assert.ok(one.equals(two));
});

test('unknown area / out-of-range tile 404', async () => {
  assert.equal((await fetch(`${base}/api/tiles/nope/civil/0/0.png`)).status, 404);
  assert.equal((await fetch(`${base}/api/tiles/aux-8m-mezz/civil/9/9.png`)).status, 404);
  assert.equal((await fetch(`${base}/api/areas/nope/bundle`)).status, 404);
});

test('sign-off happy path via HTTP, immutable first order', async () => {
  const areaId = 'turbine-hall-0m';
  const nav = await (await fetch(base + '/api/nav')).json();
  const area = nav.areas.find((a) => a.id === areaId).status;

  const payload = { areaId, drawingNo: area.drawingNo, seal: 'SEAL-A', reviewCode: 'RV-1', revision: area.revision };
  const r1 = await post('/api/signoff/submit', payload);
  assert.equal(r1.status, 201);
  const res1 = await r1.json();
  assert.equal(res1.ok, true);
  const id1 = res1.signoff.id;
  const verify1 = await (await fetch(`${base}/api/signoff/verify?id=${id1}`)).json();
  assert.equal(verify1.intact, true);

  // Revise drawing and re-sign.
  await post('/api/admin/revise', { areaId });
  const nav2 = await (await fetch(base + '/api/nav')).json();
  const area2 = nav2.areas.find((a) => a.id === areaId).status;
  const r2 = await post('/api/signoff/submit', {
    areaId,
    drawingNo: area2.drawingNo,
    seal: 'SEAL-B',
    reviewCode: 'RV-2',
    revision: area2.revision,
  });
  assert.equal(r2.status, 201);

  // Old order immutable.
  const v2 = await (await fetch(`${base}/api/signoff/verify?id=${id1}`)).json();
  assert.equal(v2.intact, true);
  const list = await (await fetch(`${base}/api/signoff?areaId=${areaId}`)).json();
  assert.equal(list.signoffs.length, 2);
  const old = list.signoffs.find((s) => s.id === id1);
  assert.equal(old.stale, true);
  assert.equal(old.active, false);
});

test('HTTP: stale drawing / red card / quota exhaustion rejections', async () => {
  const areaId = 'aux-16m';
  const nav = await (await fetch(base + '/api/nav')).json();
  const area = nav.areas.find((a) => a.id === areaId).status;
  const oldDrawingNo = area.drawingNo;
  const oldRev = area.revision;

  await post('/api/admin/revise', { areaId });
  const staleRes = await post('/api/signoff/submit', {
    areaId,
    drawingNo: oldDrawingNo,
    seal: 'SEAL-C',
    reviewCode: 'RV-3',
    revision: oldRev,
  });
  assert.equal(staleRes.status, 409);
  assert.equal((await staleRes.json()).code, 'STALE_DRAWING');

  // Red card block.
  await post('/api/admin/redcard', { areaId, on: true, reason: '辐射监测异常' });
  const nav2 = await (await fetch(base + '/api/nav')).json();
  const cur = nav2.areas.find((a) => a.id === areaId).status;
  const redRes = await post('/api/signoff/submit', {
    areaId,
    drawingNo: cur.drawingNo,
    seal: 'SEAL-C',
    reviewCode: 'RV-3',
    revision: cur.revision,
  });
  assert.equal((await redRes.json()).code, 'RED_CARD');

  // Lift red card, drain quota, expect exhaustion.
  await post('/api/admin/redcard', { areaId, on: false });
  await post('/api/admin/quota', { areaId, remaining: 0 });
  const qRes = await post('/api/signoff/submit', {
    areaId,
    drawingNo: cur.drawingNo,
    seal: 'SEAL-C',
    reviewCode: 'RV-3',
    revision: cur.revision,
  });
  assert.equal((await qRes.json()).code, 'QUOTA_EXHAUSTED');

  // Adjacent regular area still approves.
  const nav3 = await (await fetch(base + '/api/nav')).json();
  const adj = nav3.areas.find((a) => a.id === 'turbine-hall-8m').status;
  const adjRes = await post('/api/signoff/submit', {
    areaId: 'turbine-hall-8m',
    drawingNo: adj.drawingNo,
    seal: 'SEAL-D',
    reviewCode: 'RV-4',
    revision: adj.revision,
  });
  assert.equal(adjRes.status, 201);
});

test('static viewer index is served', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /厂房标高导航表/);
  assert.match(html, /<canvas/);
});
