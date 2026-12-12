// Shared configuration + deterministic slice geometry.
// Everything here is pure data / pure functions so the server and the tests
// agree bit-for-bit on what a given elevation + discipline slice looks like.

export const GEOMETRY = Object.freeze({
  areaW: 768,
  areaH: 512,
  tile: 256,
  cols: 3,
  rows: 2,
});

// Per-discipline registration probes. Each layer paints an opaque swatch at its
// own probe and stays fully transparent inside the other layers' probes. That
// makes "which area / which layers are actually on the canvas" machine-readable
// without special-casing the viewer.
export const PROBES = Object.freeze([
  [128, 128],
  [384, 256],
  [640, 384],
]);
export const PROBE_HALF = 20;

export const LAYERS = Object.freeze([
  { id: 'civil', name: '土建结构', index: 0 },
  { id: 'piping', name: '核级管线', index: 1 },
  { id: 'hvac', name: '暖通仪控', index: 2 },
]);

// Building groups used by the start-page elevation navigation table.
export const BUILDINGS = Object.freeze({
  containment: '安全壳厂房',
  auxiliary: '辅助厂房',
  fuel: '燃料厂房',
  turbine: '常规岛汽机房',
  radwaste: '三废处理厂房',
  control: '主控室',
  switchgear: '配电厂房',
  diesel: '应急柴油机房',
});

export const AREAS = Object.freeze([
  { id: 'containment-12m', name: '安全壳 12m 平台', building: 'containment', elevation: 12, quotaBase: 3 },
  { id: 'containment-20m', name: '安全壳 20m 检修层', building: 'containment', elevation: 20, quotaBase: 3 },
  { id: 'aux-8m-mezz', name: '辅助厂房 8m 夹层', building: 'auxiliary', elevation: 8, quotaBase: 3 },
  { id: 'aux-0m', name: '辅助厂房 ±0m', building: 'auxiliary', elevation: 0, quotaBase: 3 },
  { id: 'aux-16m', name: '辅助厂房 16m 层', building: 'auxiliary', elevation: 16, quotaBase: 3 },
  { id: 'fuel-4m', name: '燃料厂房 4m 层', building: 'fuel', elevation: 4, quotaBase: 3 },
  { id: 'turbine-hall-0m', name: '常规岛汽机房 ±0m', building: 'turbine', elevation: 0, quotaBase: 5 },
  { id: 'turbine-hall-8m', name: '常规岛汽机房 8m 运转层', building: 'turbine', elevation: 8, quotaBase: 5 },
  { id: 'radwaste-6m', name: '三废处理厂房 6m 层', building: 'radwaste', elevation: 6, quotaBase: 3 },
  { id: 'control-0m', name: '主控室 ±0m', building: 'control', elevation: 0, quotaBase: 3 },
  { id: 'switchgear-4m', name: '配电厂房 4m 层', building: 'switchgear', elevation: 4, quotaBase: 3 },
  { id: 'diesel-0m', name: '应急柴油机房 ±0m', building: 'diesel', elevation: 0, quotaBase: 3 },
]);

// Index lookup for the deterministic colour / probe mapping.
const AREA_INDEX = new Map(AREAS.map((a, i) => [a.id, i]));

export function areaIndex(areaId) {
  const i = AREA_INDEX.get(areaId);
  if (i === undefined) throw new Error(`unknown area: ${areaId}`);
  return i;
}

export function areaById(areaId) {
  return AREAS.find((a) => a.id === areaId) || null;
}

export function layerById(layerId) {
  return LAYERS.find((l) => l.id === layerId) || null;
}

// Exact, reproducible registration colour for a (area, layer) pair.
export function colorFor(areaIdx, layerIdx) {
  const r = 40 + ((areaIdx * 53 + layerIdx * 17) % 180);
  const g = 50 + ((areaIdx * 29 + layerIdx * 97) % 180);
  const b = 60 + ((areaIdx * 71 + layerIdx * 43) % 180);
  return [r, g, b];
}

// Preview (first-paint) dimensions. Kept tiny so the composite bundle stays
// well under the 120 KB budget while still giving instant feedback.
export const PREVIEW_W = 192;
export const PREVIEW_H = 128;
