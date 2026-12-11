// 本机货运站状态中枢（同构、无 DOM 依赖）：
//  - ProjectionBus：机坪腹舱配额投影，按单调序号接收，过时/迟到投影一律丢弃；
//  - ReviewRegistry：同一运单的温控复核版本迭代（每版带定稿序号）；
//  - ReleaseLedger：放行单只追加、深度冻结、哈希链永久落锁；
//  - decideRelease：对「危品禁运开关 / 剩余腹舱配额 / 温控复核结论」做独立审查。

import { cyrb53 } from './rng.js';
import { FLIGHTS, SERVICE_DATE_COMPACT } from './flights.js';
import { browserStorage, memoryStorage } from './persistence.js';

export const REVIEW_CONCLUSION = Object.freeze({
  PENDING: 'PENDING_RECHECK', // 待复检
  CLEARED: 'CLEARED', // 复核合格，可放行
  OVER_TEMP: 'OVER_TEMP_CONFIRMED' // 超温属实，禁止装机
});

export const REJECT_CODE = Object.freeze({
  REVIEW_MISSING: 'REVIEW_MISSING',
  TEMP_REVIEW_HOLD: 'TEMP_REVIEW_HOLD',
  DG_PROHIBITED: 'DG_PROHIBITED',
  BELLY_EMPTY: 'BELLY_EMPTY',
  BELLY_INSUFFICIENT: 'BELLY_INSUFFICIENT'
});

class Emitter {
  constructor() {
    this._listeners = new Map();
  }
  on(evt, fn) {
    if (!this._listeners.has(evt)) this._listeners.set(evt, new Set());
    this._listeners.get(evt).add(fn);
    return () => this.off(evt, fn);
  }
  off(evt, fn) {
    this._listeners.get(evt)?.delete(fn);
  }
  emit(evt, payload) {
    this._listeners.get(evt)?.forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.error('[station listener]', err);
      }
    });
  }
}

export function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

// ---------- 腹舱配额投影总线（处理过时投影迟到） ----------
export class ProjectionBus {
  constructor(flights = FLIGHTS) {
    this.latest = new Map();
    this.rejectedStale = [];
    for (const f of flights) {
      this.latest.set(f.id, { seq: 0, remainingKg: Math.round((f.bellyCapacityKg - f.bellyUsedKg) * 10) / 10, at: 0, source: 'INIT' });
    }
  }

  snapshot(flightId) {
    return this.latest.get(flightId) || { seq: 0, remainingKg: 0, at: 0, source: 'NONE' };
  }

  // 推送一帧配载投影；seq 必须严格大于已应用序号，否则判定为过时迟到投影并丢弃。
  push(flightId, { seq, remainingKg, at = Date.now(), source = 'APRON' }) {
    const cur = this.snapshot(flightId);
    if (!Number.isFinite(seq) || seq <= cur.seq) {
      const record = { flightId, incomingSeq: seq, currentSeq: cur.seq, remainingKg, at, reason: 'STALE_PROJECTION' };
      this.rejectedStale.push(record);
      return { applied: false, reason: 'STALE_PROJECTION', current: cur, record };
    }
    const next = { seq, remainingKg: Math.max(0, Math.round(remainingKg * 10) / 10), at, source };
    this.latest.set(flightId, next);
    return { applied: true, reason: 'OK', current: next };
  }

  // 签单成功后的配额预留：在最新投影上原子扣减并产生下一序号。
  reserve(flightId, kg, at = Date.now()) {
    const cur = this.snapshot(flightId);
    return this.push(flightId, {
      seq: cur.seq + 1,
      remainingKg: cur.remainingKg - kg,
      at,
      source: 'RELEASE_RESERVE'
    });
  }
}

// ---------- 温控复核版本 ----------
export class ReviewRegistry {
  constructor() {
    this.versions = new Map(); // waybillNo -> frozen version[]
    this.finalSeqCounter = 0;
  }

  nextFinalSeq() {
    this.finalSeqCounter += 1;
    return `FD${SERVICE_DATE_COMPACT}-${String(this.finalSeqCounter).padStart(6, '0')}`;
  }

  register(waybillNo, conclusion, at = Date.now()) {
    const list = this.versions.get(waybillNo) || [];
    const version = deepFreeze({
      rev: list.length + 1,
      conclusion,
      finalSeq: this.nextFinalSeq(),
      at
    });
    const next = [...list, version];
    this.versions.set(waybillNo, next);
    return version;
  }

  latest(waybillNo) {
    const list = this.versions.get(waybillNo);
    return list && list.length ? list[list.length - 1] : null;
  }

  all(waybillNo) {
    return this.versions.get(waybillNo) || [];
  }
}

// ---------- 放行决策（纯函数，独立审查两条飞行侧闸门 + 复核结论） ----------
export function decideRelease({ ticket, review, dgProhibited, projection }) {
  const reasons = [];
  if (!review || !review.finalSeq) {
    reasons.push({ code: REJECT_CODE.REVIEW_MISSING, message: '未承接有效的温控复核结论 / 定稿序号' });
  } else if (review.conclusion !== REVIEW_CONCLUSION.CLEARED) {
    reasons.push({
      code: REJECT_CODE.TEMP_REVIEW_HOLD,
      conclusion: review.conclusion,
      message: `温控复核结论为 ${review.conclusion}，未判定合格，不得签发放行单`
    });
  }
  if (dgProhibited) {
    reasons.push({ code: REJECT_CODE.DG_PROHIBITED, message: '航班危品禁运开关处于拉下状态' });
  }
  const remaining = projection ? projection.remainingKg : 0;
  const need = Number(ticket?.loadKg || 0);
  if (remaining <= 0) {
    reasons.push({ code: REJECT_CODE.BELLY_EMPTY, remainingKg: remaining, needKg: need, message: '机坪剩余腹舱配额为 0，腹舱额满' });
  } else if (remaining + 1e-9 < need) {
    reasons.push({
      code: REJECT_CODE.BELLY_INSUFFICIENT,
      remainingKg: remaining,
      needKg: need,
      message: `剩余腹舱 ${remaining}kg 小于本票货邮 ${need}kg`
    });
  }
  return { approved: reasons.length === 0, reasons };
}

// ---------- 永久锁存放行台账（只追加 + 哈希链 + 深度冻结） ----------
const LEDGER_KEY = 'cargo-station:release-ledger:v1';

function orderHashFields(o, prevHash) {
  return [
    o.orderNo, o.waybillNo, o.flightId, o.flightNo, o.seq, o.t, o.clock,
    o.temp, o.sec, o.anomaly || '', o.loadKg, o.dg ? 1 : 0,
    o.review.rev, o.review.conclusion, o.review.finalSeq,
    o.dgProhibitedAtSign ? 1 : 0, o.remainingKgAtSign, o.decidedAt, prevHash
  ].join('|');
}

export class ReleaseLedger {
  constructor(storage) {
    this.storage = storage || browserStorage();
    this._orders = [];
    this._counter = 0;
    this.load();
  }

  load() {
    let raw = null;
    try {
      raw = this.storage.getItem(LEDGER_KEY);
    } catch {
      raw = null;
    }
    if (!raw) return { restored: 0, chainOk: true };
    try {
      const data = JSON.parse(raw);
      this._orders = Array.isArray(data.orders) ? data.orders.map((o) => deepFreeze(o)) : [];
      this._counter = Number(data.counter) || this._orders.length;
      const check = this.verifyChain();
      if (!check.ok) console.error('[ledger] 哈希链校验失败：', check);
      return { restored: this._orders.length, chainOk: check.ok };
    } catch (err) {
      console.error('[ledger] 台账读取失败，重建空账：', err);
      this._orders = [];
      this._counter = 0;
      return { restored: 0, chainOk: false };
    }
  }

  persist() {
    try {
      this.storage.setItem(LEDGER_KEY, JSON.stringify({ counter: this._counter, orders: this._orders }));
      return true;
    } catch (err) {
      console.error('[ledger] 落锁持久化失败：', err);
      return false;
    }
  }

  list() {
    return this._orders.slice();
  }

  count() {
    return this._orders.length;
  }

  verifyChain() {
    let prev = 'GENESIS';
    for (let i = 0; i < this._orders.length; i++) {
      const o = this._orders[i];
      if (o.prevHash !== prev) return { ok: false, brokenAt: o.orderNo, reason: 'PREV_HASH_MISMATCH' };
      const expect = cyrb53(orderHashFields(o, o.prevHash));
      if (o.hash !== expect) return { ok: false, brokenAt: o.orderNo, reason: 'HASH_MISMATCH' };
      prev = o.hash;
    }
    return { ok: true, length: this._orders.length };
  }

  // 签出一张新放行单（仅在决策通过后调用）。历史单据不可变。
  appendApproved({ ticket, review, dgProhibited, projection, decidedAt = Date.now() }) {
    this._counter += 1;
    const orderNo = `RL${SERVICE_DATE_COMPACT}-${String(this._counter).padStart(4, '0')}`;
    const prevHash = this._orders.length ? this._orders[this._orders.length - 1].hash : 'GENESIS';
    const order = {
      orderNo,
      seqNo: this._counter,
      waybillNo: ticket.waybillNo,
      flightId: ticket.flightId,
      flightNo: ticket.flightNo,
      seq: ticket.seq,
      t: ticket.t,
      clock: ticket.clock,
      temp: ticket.temp,
      sec: ticket.sec,
      anomaly: ticket.anomaly || null,
      dg: !!ticket.dg,
      dgClass: ticket.dgClass || null,
      loadKg: ticket.loadKg,
      review: { rev: review.rev, conclusion: review.conclusion, finalSeq: review.finalSeq },
      dgProhibitedAtSign: !!dgProhibited,
      remainingKgAtSign: projection.remainingKg,
      decidedAt,
      decision: 'APPROVED',
      prevHash
    };
    order.hash = cyrb53(orderHashFields(order, prevHash));
    deepFreeze(order);
    this._orders.push(order);
    this.persist();
    return order;
  }

  // 仅供联查/灾备演练：用外部存储构造一个被篡改的台账实例。
  static fromDump(storage, dump) {
    const ledger = new ReleaseLedger(storage || memoryStorage());
    ledger._orders = dump.orders.map((o) => deepFreeze(o));
    ledger._counter = dump.counter || dump.orders.length;
    return ledger;
  }
}

// ---------- 站场中枢 ----------
export class StationStore extends Emitter {
  constructor({ storage } = {}) {
    super();
    this.storage = storage || browserStorage();
    this.ledger = new ReleaseLedger(this.storage);
    this.projections = new ProjectionBus(FLIGHTS);
    this.dgSwitch = new Map(FLIGHTS.map((f) => [f.id, !!f.dgProhibited]));
    this.reviews = new ReviewRegistry();
    this.handoff = null; // 回放台锁定并送来的运单 + 复核版本
    this.attempts = []; // 当场拒单记录（会话内）
  }

  setDgProhibited(flightId, value) {
    this.dgSwitch.set(flightId, !!value);
    this.emit('station', { type: 'DG_SWITCH', flightId, dgProhibited: !!value });
  }

  dgProhibited(flightId) {
    return !!this.dgSwitch.get(flightId);
  }

  pushProjection(flightId, payload) {
    const result = this.projections.push(flightId, payload);
    this.emit('projection', { flightId, ...result });
    return result;
  }

  registerReview(waybillNo, conclusion) {
    const version = this.reviews.register(waybillNo, conclusion);
    this.emit('review', { waybillNo, version });
    return version;
  }

  // 回放台松手定格后把「锁定运单号 + 温控复核结论 + 定稿序号」送达放行端。
  handoffTicket(ticket, review) {
    const resolvedReview = review || this.reviews.latest(ticket.waybillNo);
    this.handoff = { ticket, review: resolvedReview, handedAt: Date.now() };
    this.emit('handoff', this.handoff);
    return this.handoff;
  }

  // 放行端签单：以当前最新复核版本为准（支持复核迭代后签新单）。
  sign({ ticket, review } = {}) {
    const t = ticket || this.handoff?.ticket;
    if (!t) return { ok: false, result: { approved: false, reasons: [{ code: 'NO_TICKET', message: '尚无锁定运单' }] } };
    const rv = review || this.reviews.latest(t.waybillNo) || this.handoff?.review;
    const flightId = t.flightId;
    const dgProhibited = this.dgProhibited(flightId);
    const projection = this.projections.snapshot(flightId);
    const result = decideRelease({ ticket: t, review: rv, dgProhibited, projection });

    if (!result.approved) {
      const attempt = deepFreeze({
        at: Date.now(),
        waybillNo: t.waybillNo,
        flightNo: t.flightNo,
        reviewFinalSeq: rv?.finalSeq || null,
        codes: result.reasons.map((r) => r.code),
        reasons: result.reasons
      });
      this.attempts.push(attempt);
      this.emit('attempt', attempt);
      return { ok: false, result, attempt };
    }

    const order = this.ledger.appendApproved({ ticket: t, review: rv, dgProhibited, projection });
    this.projections.reserve(flightId, t.loadKg);
    this.emit('ledger', order);
    this.emit('station', { type: 'RESERVE', flightId, remainingKg: this.projections.snapshot(flightId).remainingKg });
    return { ok: true, result, order };
  }
}

export function createStationStore(options) {
  return new StationStore(options);
}
