// Backend sign-off acceptance tests (node:test, no dependencies).
// Covers: drawing revision + re-sign, stale-draft rejection, red-card block,
// quota exhaustion, adjacent-zone approval, and immutable first sign-off.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SignOffStore, REJECT } from '../server/signoff.js';
import { areaById } from '../server/config.js';

// Helper: build a valid submit payload for an area's current drawing.
function validPayload(store, areaId, over = {}) {
  const area = store.describeArea(areaId);
  return {
    areaId,
    drawingNo: area.drawingNo,
    seal: 'SEAL-张工-2026',
    reviewCode: 'RV-8842',
    revision: area.revision,
    ...over,
  };
}

test('常规岛汽机房在无红牌且名额宽裕时正常放行', () => {
  const s = new SignOffStore();
  const areaId = 'turbine-hall-0m';
  const r = s.submit(validPayload(s, areaId));
  assert.equal(r.ok, true);
  assert.equal(r.status, 'effective');
  assert.equal(r.signoff.areaId, areaId);
  assert.equal(s.verifySignoff(r.signoff.id).intact, true);
  assert.equal(s.describeArea(areaId).quotaRemaining, areaById(areaId).quotaBase - 1);
});

test('缺少图号/签章/审校代号均驳回', () => {
  const s = new SignOffStore();
  const base = validPayload(s, 'containment-12m');
  assert.equal(s.submit({ ...base, drawingNo: '' }).code, REJECT.BAD_INPUT);
  assert.equal(s.submit({ ...base, seal: '' }).code, REJECT.BAD_INPUT);
  assert.equal(s.submit({ ...base, reviewCode: '' }).code, REJECT.BAD_INPUT);
  assert.equal(s.submit({ ...base, areaId: '' }).code, REJECT.BAD_INPUT);
});

test('图纸换版后同标高可续签新施工单', () => {
  const s = new SignOffStore();
  const areaId = 'aux-8m-mezz';
  const first = s.submit(validPayload(s, areaId));
  assert.equal(first.ok, true);

  const revised = s.reviseDrawing(areaId);
  assert.equal(revised.revision, 2);
  assert.notEqual(revised.drawingNo, first.signoff.drawingNo);

  const second = s.submit(validPayload(s, areaId));
  assert.equal(second.ok, true);
  assert.notEqual(second.signoff.id, first.signoff.id);
  assert.equal(second.signoff.revision, 2);
  assert.equal(second.signoff.drawingNo, revised.drawingNo);
});

test('过期底稿（旧版本图号）滞读驳回，不得签批', () => {
  const s = new SignOffStore();
  const areaId = 'containment-20m';
  const first = s.submit(validPayload(s, areaId));
  assert.equal(first.ok, true);
  const oldDrawingNo = first.signoff.drawingNo;
  const oldRev = first.signoff.revision;

  s.reviseDrawing(areaId); // now R2

  // Re-submitting the now-stale first-version drawing must be rejected.
  const stale = s.submit({
    areaId,
    drawingNo: oldDrawingNo,
    seal: 'SEAL-李工',
    reviewCode: 'RV-1001',
    revision: oldRev,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, REJECT.STALE_DRAWING);

  // And without an explicit revision, the old drawing number is still stale.
  const stale2 = s.submit({ areaId, drawingNo: oldDrawingNo, seal: 'SEAL-李工', reviewCode: 'RV-1001' });
  assert.equal(stale2.code, REJECT.STALE_DRAWING);
});

test('辐射安全停工红牌挂起即驳回，撤牌后放行', () => {
  const s = new SignOffStore();
  const areaId = 'fuel-4m';
  s.setRedCard(areaId, true, '辐射剂量超标');
  const blocked = s.submit(validPayload(s, areaId));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, REJECT.RED_CARD);
  // Rejection must not consume quota.
  assert.equal(s.describeArea(areaId).quotaRemaining, areaById(areaId).quotaBase);

  s.setRedCard(areaId, false);
  const ok = s.submit(validPayload(s, areaId));
  assert.equal(ok.ok, true);
});

test('当日质保名额清零后驳回，邻区不受影响', () => {
  const s = new SignOffStore();
  const areaId = 'radwaste-6m';
  s.setQuota(areaId, 0);
  const blocked = s.submit(validPayload(s, areaId));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, REJECT.QUOTA_EXHAUSTED);

  // Adjacent regular area still approves.
  const ok = s.submit(validPayload(s, 'turbine-hall-8m'));
  assert.equal(ok.ok, true);
});

test('名额随签批逐次消耗直至告罄', () => {
  const s = new SignOffStore();
  const areaId = 'control-0m';
  s.setQuota(areaId, 2);
  assert.equal(s.submit(validPayload(s, areaId)).ok, true);
  assert.equal(s.submit(validPayload(s, areaId)).ok, true);
  const third = s.submit(validPayload(s, areaId));
  assert.equal(third.ok, false);
  assert.equal(third.code, REJECT.QUOTA_EXHAUSTED);
});

test('初代签批单原封未动：换版续签后旧单只读且哈希不变', () => {
  const s = new SignOffStore();
  const areaId = 'aux-0m';
  const first = s.submit(validPayload(s, areaId, { seal: 'SEAL-初代', reviewCode: 'RV-0001' }));
  assert.equal(first.ok, true);
  const firstId = first.signoff.id;
  // Snapshot the immutable content (everything except derived live status).
  const contentOf = (o) => {
    const { active, stale, ...content } = o;
    return JSON.stringify(content);
  };
  const firstContent = contentOf(s.getSignoff(firstId));
  const firstHash = s.getSignoff(firstId).hash;
  const firstVerify = s.verifySignoff(firstId);
  assert.equal(firstVerify.intact, true);

  // Bump revision and sign a second order.
  s.reviseDrawing(areaId);
  const second = s.submit(validPayload(s, areaId, { seal: 'SEAL-二代', reviewCode: 'RV-0002' }));
  assert.equal(second.ok, true);

  // First record's content is byte-identical and still verifies; its *derived*
  // live status flips to inactive/stale, which is expected and not a mutation.
  const after = s.getSignoff(firstId);
  assert.equal(contentOf(after), firstContent, 'first signoff content mutated by later actions');
  assert.equal(after.hash, firstHash);
  assert.equal(s.verifySignoff(firstId).intact, true);
  assert.equal(after.active, false);
  assert.equal(after.stale, true);

  // The second order is the active one; the first is locked read-only history.
  assert.equal(s.getSignoff(second.signoff.id).active, true);
  assert.equal(s.getSignoff(second.signoff.id).stale, false);
  assert.equal(s.listSignoffs(areaId).length, 2);
});

test('触碰冻结记录会抛错（对象冻结）', () => {
  const s = new SignOffStore();
  const r = s.submit(validPayload(s, 'diesel-0m'));
  const rec = s.signoffs.get(r.signoff.id);
  assert.throws(() => {
    rec.seal = 'tampered';
  });
  assert.equal(s.verifySignoff(r.signoff.id).intact, true);
});

test('图号与区域不符驳回', () => {
  const s = new SignOffStore();
  const bad = s.submit({
    areaId: 'switchgear-4m',
    drawingNo: 'DWG-COMPLETELY-OTHER-AREA-R1',
    seal: 'SEAL-X',
    reviewCode: 'RV-9',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, REJECT.UNKNOWN_DRAWING);
});

test('拒绝记录进入审计日志但不改变区域状态', () => {
  const s = new SignOffStore();
  const areaId = 'switchgear-4m';
  s.setRedCard(areaId, true);
  const before = s.describeArea(areaId);
  s.submit(validPayload(s, areaId));
  const after = s.describeArea(areaId);
  assert.equal(before.quotaRemaining, after.quotaRemaining);
  assert.equal(s.attempts.length, 1);
  assert.equal(s.attempts[0].code, REJECT.RED_CARD);
});
