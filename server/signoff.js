// Construction sign-off backend (施工签批后端).
//
// Domain rules:
//  - Every submit carries 图号 (drawingNo), 签章 (seal) and 审校代号 (reviewCode).
//  - Radiation-safety stop-work red card present OR daily QA quota exhausted => reject.
//  - A drawing revision bump lets the same elevation be re-signed with a new order.
//  - Previously effective sign-offs are locked read-only forever: their stored
//    bytes are frozen and hashed, and nothing ever mutates them (supersession is
//    tracked in a separate index, not by editing the record).

import crypto from 'node:crypto';
import { AREAS, areaById } from './config.js';

export const REJECT = Object.freeze({
  UNKNOWN_AREA: 'UNKNOWN_AREA',
  BAD_INPUT: 'BAD_INPUT',
  STALE_DRAWING: 'STALE_DRAWING',
  UNKNOWN_DRAWING: 'UNKNOWN_DRAWING',
  RED_CARD: 'RED_CARD',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
});

export function drawingNoFor(areaId, revision) {
  return `DWG-${areaId.toUpperCase()}-R${revision}`;
}

function canonical(obj) {
  // Stable stringify for hashing (keys sorted).
  if (Array.isArray(obj)) return `[${obj.map(canonical).join(',')}]`;
  if (obj && typeof obj === 'object') {
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(obj);
}

function hashRecord(core) {
  return crypto.createHash('sha256').update(canonical(core)).digest('hex');
}

export class SignOffStore {
  constructor() {
    this.counter = 0;
    this.areas = new Map();
    this.signoffs = new Map(); // id -> frozen record
    this.activeByArea = new Map(); // areaId -> currently active signoff id
    this.attempts = []; // rejection log (append-only, for audit)

    for (const a of AREAS) {
      this.areas.set(a.id, {
        id: a.id,
        name: a.name,
        building: a.building,
        revision: 1,
        drawingNo: drawingNoFor(a.id, 1),
        redCard: null, // {reason, at} when suspended
        quotaRemaining: a.quotaBase,
        quotaBase: a.quotaBase,
      });
    }
  }

  _area(areaId) {
    const a = this.areas.get(areaId);
    if (!a) throw Object.assign(new Error(`unknown area: ${areaId}`), { code: REJECT.UNKNOWN_AREA });
    return a;
  }

  // --- admin operations ---------------------------------------------------

  setRedCard(areaId, on, reason = '辐射安全停工') {
    const a = this._area(areaId);
    a.redCard = on ? { reason, at: Date.now() } : null;
    return this.describeArea(areaId);
  }

  setQuota(areaId, remaining) {
    const a = this._area(areaId);
    if (!Number.isInteger(remaining) || remaining < 0) {
      throw Object.assign(new Error('remaining must be a non-negative integer'), {
        code: REJECT.BAD_INPUT,
      });
    }
    a.quotaRemaining = remaining;
    return this.describeArea(areaId);
  }

  // Bump the drawing revision for an elevation. Previously effective sign-offs
  // stay frozen; the active pointer moves off them (they become read-only).
  reviseDrawing(areaId, drawingNo) {
    const a = this._area(areaId);
    a.revision += 1;
    a.drawingNo = drawingNo || drawingNoFor(areaId, a.revision);
    this.activeByArea.delete(areaId);
    return this.describeArea(areaId);
  }

  // --- read operations ----------------------------------------------------

  describeArea(areaId) {
    const a = this._area(areaId);
    const activeId = this.activeByArea.get(areaId) || null;
    return {
      id: a.id,
      name: a.name,
      building: a.building,
      revision: a.revision,
      drawingNo: a.drawingNo,
      redCard: a.redCard,
      quotaRemaining: a.quotaRemaining,
      quotaBase: a.quotaBase,
      activeSignoffId: activeId,
    };
  }

  navigation() {
    const out = {};
    for (const a of AREAS) out[a.id] = this.describeArea(a.id);
    return out;
  }

  getSignoff(id) {
    const rec = this.signoffs.get(id);
    if (!rec) return null;
    return this._publicView(rec);
  }

  listSignoffs(areaId) {
    const all = [...this.signoffs.values()];
    const filtered = areaId ? all.filter((r) => r.areaId === areaId) : all;
    return filtered.map((r) => this._publicView(r));
  }

  _publicView(rec) {
    // Expose the frozen core (without the internal `core` back-reference) plus
    // live active/stale status. Spreading the frozen core yields a fresh object
    // that callers may inspect freely without ever mutating the record.
    return {
      ...rec.core,
      id: rec.id,
      hash: rec.hash,
      active: this.activeByArea.get(rec.areaId) === rec.id,
      // A record is "stale" (read-only history) once a newer revision exists.
      stale: this.areas.get(rec.areaId).revision !== rec.revision,
    };
  }

  verifySignoff(id) {
    const rec = this.signoffs.get(id);
    if (!rec) return { found: false };
    const recomputed = hashRecord(rec.core);
    return {
      found: true,
      id,
      hash: rec.hash,
      recomputed,
      intact: recomputed === rec.hash,
    };
  }

  // --- the sign-off decision ---------------------------------------------

  submit(input = {}) {
    const { areaId, drawingNo, seal, reviewCode, revision } = input;

    const reject = (code, message) => {
      const attempt = {
        id: `REJ-${++this.counter}`,
        areaId: areaId ?? null,
        drawingNo: drawingNo ?? null,
        code,
        message,
        at: Date.now(),
      };
      this.attempts.push(attempt);
      return { ok: false, status: 'rejected', code, message, attempt };
    };

    // 1. Structural validation (each of 图号 / 签章 / 审校代号 required).
    if (!areaId || typeof areaId !== 'string') {
      return reject(REJECT.BAD_INPUT, '缺少标高区域');
    }
    const area = this.areas.get(areaId);
    if (!area) return reject(REJECT.UNKNOWN_AREA, `未知标高区域: ${areaId}`);
    if (!drawingNo || typeof drawingNo !== 'string') {
      return reject(REJECT.BAD_INPUT, '缺少图号');
    }
    if (!seal || typeof seal !== 'string' || seal.trim().length < 2) {
      return reject(REJECT.BAD_INPUT, '缺少有效签章');
    }
    if (!reviewCode || typeof reviewCode !== 'string' || reviewCode.trim().length < 2) {
      return reject(REJECT.BAD_INPUT, '缺少有效审校代号');
    }

    // 2. Drawing must be the current revision. An older revision is a stale
    //    (过期) drawing and must not be signed.
    if (Number.isInteger(revision) && revision !== area.revision) {
      return reject(REJECT.STALE_DRAWING, `图纸已换版: 当前为 R${area.revision}, 提交为 R${revision}`);
    }
    if (drawingNo !== area.drawingNo) {
      // Distinguish "an old revision of this area" from a foreign drawing number.
      const looksLikeOldRev = /-R\d+$/.test(drawingNo) && drawingNo.startsWith(`DWG-${areaId.toUpperCase()}-R`);
      const code = looksLikeOldRev ? REJECT.STALE_DRAWING : REJECT.UNKNOWN_DRAWING;
      return reject(
        code,
        code === REJECT.STALE_DRAWING ? `过期底稿: ${drawingNo} 非当前 R${area.revision}` : `图号与标高区域不符: ${drawingNo}`,
      );
    }

    // 3. Radiation-safety stop-work red card.
    if (area.redCard) {
      return reject(REJECT.RED_CARD, `辐射安全停工红牌挂起: ${area.redCard.reason}`);
    }

    // 4. Daily QA quota.
    if (area.quotaRemaining <= 0) {
      return reject(REJECT.QUOTA_EXHAUSTED, '当日质保签批名额已告罄');
    }

    // 5. Approve: consume quota, freeze an immutable record.
    area.quotaRemaining -= 1;

    const core = Object.freeze({
      areaId,
      areaName: area.name,
      drawingNo,
      revision: area.revision,
      seal,
      reviewCode,
      approvedAt: Date.now(),
    });
    const hash = hashRecord(core);
    const id = `SO-${areaId}-R${area.revision}-${String(++this.counter).padStart(4, '0')}`;

    // Freeze both the flattened view and the nested core used for re-hashing.
    const record = Object.freeze({ id, ...core, core, hash });
    this.signoffs.set(id, record);
    this.activeByArea.set(areaId, id);

    return {
      ok: true,
      status: 'effective',
      signoff: this._publicView(record),
      area: this.describeArea(areaId),
    };
  }
}
