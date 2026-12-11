// 三路联查 · 第一路（Node 核心实况）：
//  A. 三万笔数据与尖峰锚点完整性；
//  B. 旧版等距抽样抹平尖峰 + 松手落点漂移的定量复现；
//  C. 新机制极值桶 100% 保真、ScrubController 零漂移 / 帧耗 P95；
//  D. 舱位放行：复核迭代、迟到投影、危品禁运、腹舱清零/不足、首单永久锁存与哈希链；
//  E. 冷屏静态依赖图体积 ≤ 125 KiB，时序组件确为动态引入。
// 运行：node scripts/verify-core.mjs

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { generateDataset, queryRecords, DAY_START_UTC, DAY_END_UTC } from '../src/shared/waybillData.js';
import { bucketExtremes, globalExtremes, equalStrideSample, legacyPointerIndex, ratioToIndex } from '../src/shared/bucket.js';
import { FrameGuard } from '../src/shared/frameGuard.js';
import { ScrubController } from '../src/replay/ScrubController.js';
import { StationStore, ReleaseLedger, decideRelease, REVIEW_CONCLUSION } from '../src/shared/station.js';
import { memoryStorage } from '../src/shared/persistence.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = '/tmp/cargo-verify';
mkdirSync(OUT_DIR, { recursive: true });

const results = [];
function check(name, fn) {
  try {
    const detail = fn() ?? '';
    results.push({ name, ok: true, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, detail: err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err) });
    console.log(`  ❌ ${name}\n     ${String(err && err.message ? err.message : err)}`);
  }
}
function approx(a, b, eps = 1e-9) {
  return Math.abs(a - b) <= eps;
}

console.log('\n=== A. 三万笔运单实况生成 ===');
const { records, meta } = generateDataset(20261211);
check('记录数 ≥ 30,000（三万余条连续时序点）', () => {
  assert.ok(records.length >= 30000, `n=${records.length}`);
  return `n=${records.length}`;
});
check('时间戳严格升序且唯一运单号', () => {
  for (let i = 1; i < records.length; i++) assert.ok(records[i].t > records[i - 1].t, `非单调 @${i}`);
  const wb = new Set(records.map((r) => r.waybillNo));
  assert.equal(wb.size, records.length);
  return `唯一运单 ${wb.size}`;
});
check('显式尖峰锚点齐备（高温 34 组 + 低温 10 组）', () => {
  const high = meta.spikeAnchors.filter((a) => a.kind === 'HIGH_SPIKE');
  const low = meta.spikeAnchors.filter((a) => a.kind === 'LOW_SPIKE');
  assert.equal(high.length, 34);
  assert.equal(low.length, 10);
  for (const a of meta.spikeAnchors) {
    const r = records[a.seq];
    assert.equal(r.waybillNo, a.waybillNo);
    assert.ok(approx(r.temp, a.value), `锚点温度不一致 ${a.seq}`);
    assert.ok(r.anomaly, '锚点必须带 anomaly 标记');
  }
  return `主锚点 ${meta.spikeAnchors.length}，含尾部窄峰 ${meta.tailAnchors.length}`;
});
check('常态温度不越限，越限全部来自植入尖峰', () => {
  const offenders = records.filter((r) => !r.anomaly && (r.temp > 8 || r.temp < 2));
  assert.equal(offenders.length, 0, `${offenders.length} 条非锚点越限`);
  return '噪声区间 2–8℃ 内';
});

console.log('\n=== B. 旧版等距隔点抽样顽疾复现 ===');
const LEGACY_M = 720; // 老版本抽样点数（步长约 44 笔）
const legacy = equalStrideSample(records, LEGACY_M);
const legacySeq = new Set(legacy.map((r) => r.seq));
check('旧法仅保留 720 个等距抽样点（抽样率 2.25%）', () => {
  assert.equal(legacy.length, LEGACY_M);
  return `保留 ${legacy.length}/${records.length}`;
});
function legacyDisplayAt(anchor) {
  // 旧曲线在尖峰时刻由相邻两个抽样点线性连接，还原屏幕上实际看到的峰值
  let a = -1;
  let b = -1;
  for (const s of legacySeq) {
    if (s <= anchor.seq && (a === -1 || s > a)) a = s;
    if (s >= anchor.seq && (b === -1 || s < b)) b = s;
  }
  if (a === anchor.seq) return { value: records[a].temp, exact: true };
  const ra = records[a];
  const rb = records[b];
  const f = (anchor.seq - a) / Math.max(1, b - a);
  return { value: ra.temp + (rb.temp - ra.temp) * f, exact: false };
}
const flattenStats = meta.spikeAnchors.map((a) => {
  const d = legacyDisplayAt(a);
  return { a, display: d.value, exact: d.exact, lost: Math.abs(a.value - d.value) };
});
const flattened = flattenStats.filter((x) => x.lost > 1.5);
const exactSurvived = flattenStats.filter((x) => x.exact).length;
const avgLost = flattenStats.reduce((s, x) => s + x.lost, 0) / flattenStats.length;
check('旧法把绝大多数窄尖峰削平（峰值损失 >1.5℃ 的锚点 ≥ 90%）', () => {
  assert.ok(flattened.length / meta.spikeAnchors.length >= 0.9, `仅 ${flattened.length}/${meta.spikeAnchors.length} 被削平`);
  return `削平 ${flattened.length}/${meta.spikeAnchors.length}；平均损失 ${avgLost.toFixed(2)}℃；恰好落在抽样格上的仅 ${exactSurvived}`;
});
const worst = meta.spikeAnchors.slice().sort((a, b) => b.value - a.value)[0];
const worstDisplay = legacyDisplayAt(worst).value;
check('最猛尖峰（' + worst.value + '℃）在旧曲线上被削到 ~' + worstDisplay.toFixed(1) + '℃', () => {
  assert.ok(worstDisplay < worst.value - 3, `旧显示 ${worstDisplay} vs 真峰 ${worst.value}`);
  return `真峰 ${worst.value}℃ @${worst.waybillNo} → 旧屏显 ${worstDisplay.toFixed(2)}℃`;
});
let maxJump = 0;
let sumJump = 0;
const JUMP_SAMPLES = 4001;
for (let i = 0; i < JUMP_SAMPLES; i++) {
  const ratio = i / (JUMP_SAMPLES - 1);
  const ideal = ratioToIndex(ratio, records.length);
  const old = legacyPointerIndex(ratio, records.length, LEGACY_M);
  const j = Math.abs(old - ideal);
  maxJump = Math.max(maxJump, j);
  sumJump += j;
}
check('旧滑块松手落点相对指针错开可达 ' + maxJump + ' 笔（平均 ' + (sumJump / JUMP_SAMPLES).toFixed(1) + ' 笔）', () => {
  assert.ok(maxJump >= 15, `maxJump=${maxJump}`);
  return `max=${maxJump} 笔 / mean=${(sumJump / JUMP_SAMPLES).toFixed(1)} 笔 —— 即“回弹错开好几笔”`;
});

console.log('\n=== C. 新机制：极值桶保真 + 零漂移控制器 + 帧耗 ===');
const B = 1000; // 与典型图表 CSS 像素桶数同量级
const br = bucketExtremes(records, { start: DAY_START_UTC, end: DAY_END_UTC, bucketCount: B });
const ge = globalExtremes(br);
const trueMax = records.reduce((m, r) => Math.max(m, r.temp), -Infinity);
const trueMin = records.reduce((m, r) => Math.min(m, r.temp), Infinity);
check('全量桶全局最高/最低与三万条原始记录完全一致（极值包络无损失）', () => {
  assert.ok(approx(ge.max.temp, trueMax), `bucket max ${ge.max.temp} != true ${trueMax}`);
  assert.ok(approx(ge.min.temp, trueMin), `bucket min ${ge.min.temp} != true ${trueMin}`);
  assert.equal(ge.max.seq, worst.seq);
  return `max=${ge.max.temp}@${ge.max.waybillNo}；min=${ge.min.temp}@${ge.min.waybillNo}；非空桶 ${br.buckets.length}`;
});
let anchorExactBucketExtreme = 0;
let anchorMagnitudeKept = 0;
for (const a of meta.spikeAnchors) {
  const bi = Math.min(B - 1, Math.max(0, Math.floor(((a.t - DAY_START_UTC) / (DAY_END_UTC - DAY_START_UTC)) * B)));
  const b = br.buckets.find((x) => x.index === bi);
  assert.ok(b, `桶 ${bi} 缺失`);
  if ((b.max && b.max.seq === a.seq) || (b.min && b.min.seq === a.seq)) anchorExactBucketExtreme++;
  if (a.kind === 'HIGH_SPIKE' || a.kind === 'HIGH_SPIKE_TAIL') {
    if (b.max.temp + 1e-9 >= a.value) anchorMagnitudeKept++;
  } else if (b.min.temp - 1e-9 <= a.value) anchorMagnitudeKept++;
}
check('每个尖峰所在桶都保住了不低于尖峰的极值幅度（100% 幅度保留）', () => {
  assert.equal(anchorMagnitudeKept, meta.spikeAnchors.length, `${anchorMagnitudeKept}/${meta.spikeAnchors.length}`);
  return `${anchorMagnitudeKept}/${meta.spikeAnchors.length} 幅度完整；其中 ${anchorExactBucketExtreme} 个锚点本身即桶极值（同桶碰撞其余由锚点层精绘）`;
});
// 局部拉近到 10 分钟窗口：桶宽 < 记录间隔，每桶至多 1 点 → 锚点 100% 即桶极值
const zoomAnchors = meta.spikeAnchors.filter((_, i) => i % 4 === 0).slice(0, 12);
let zoomExact = 0;
for (const a of zoomAnchors) {
  const win = 5 * 60e3;
  const zr = bucketExtremes(records, { start: a.t - win, end: a.t + win, bucketCount: 900 });
  const bi = Math.min(899, Math.max(0, Math.floor(((a.t - (a.t - win)) / (2 * win)) * 900)));
  const b = zr.buckets.find((x) => x.index === bi);
  if (b && ((b.max && b.max.seq === a.seq) || (b.min && b.min.seq === a.seq))) zoomExact++;
}
check('局部时间段拉近（10 分钟窗 / 900 桶）后抽样即全精度，锚点全部精确成桶极值', () => {
  assert.equal(zoomExact, zoomAnchors.length, `${zoomExact}/${zoomAnchors.length}`);
  return `${zoomExact}/${zoomAnchors.length}`;
});
check('时间窗 + 航班过滤切片正确', () => {
  const win = queryRecords(records, { flightId: 'F3', start: DAY_START_UTC + 4 * 3600e3, end: DAY_START_UTC + 8 * 3600e3 });
  assert.ok(win.length > 0 && win.length < records.length);
  assert.ok(win.every((r) => r.flightId === 'F3' && r.t >= DAY_START_UTC + 4 * 3600e3 && r.t <= DAY_START_UTC + 8 * 3600e3));
  return `F3 四小时窗切片 ${win.length} 条`;
});

// ---- ScrubController：手动 RAF + mock surface ----
function manualRaf() {
  const queue = [];
  let id = 0;
  return {
    raf(cb) {
      const my = ++id;
      queue.push({ id: my, cb });
      return my;
    },
    cancel(id) {
      const i = queue.findIndex((q) => q.id === id);
      if (i >= 0) queue.splice(i, 1);
    },
    flush() {
      while (queue.length) queue.shift().cb();
    },
    pending: () => queue.length
  };
}
const moves = [];
const freezes = [];
const manual = manualRaf();
const ctrl = new ScrubController({
  getRecords: () => records,
  raf: manual.raf,
  cancelRaf: manual.cancel,
  now: () => performance.now(),
  surface: {
    moveCursor: (i, r) => moves.push({ i, seq: r?.seq }),
    setTip: () => {},
    freeze: (f) => freezes.push(f)
  }
});
check('拖动合并：一帧内多个 input 只渲染最后序号', () => {
  ctrl.onRangeInput(100);
  ctrl.onRangeInput(200);
  ctrl.onRangeInput(300);
  assert.equal(manual.pending(), 1);
  manual.flush();
  assert.equal(moves.at(-1).seq, records[300].seq);
  return '合并到 idx=300';
});
check('松手零漂移：release(v) 定格记录严格等于全分辨率切片[v]（300 个随机落点）', () => {
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let k = 0; k < 300; k++) {
    const v = Math.floor(rnd() * records.length);
    const f = ctrl.release(v);
    assert.equal(f.record.seq, records[v].seq);
    assert.equal(f.record.waybillNo, records[v].waybillNo);
    assert.equal(f.record.t, records[v].t);
    assert.equal(f.token, k + 1); // 每次 release 代际递增
  }
  return '300/300 落点运单号与时间戳逐字段一致';
});
check('在途慢帧可被松手取消，不得倒盖最终定格', () => {
  const before = moves.length;
  ctrl.onRangeInput(12345); // 排队一帧
  assert.equal(manual.pending(), 1);
  const f = ctrl.release(23456); // 松手：取消排队帧并同步定格
  assert.equal(manual.pending(), 0);
  manual.flush(); // 即使冲刷也没有残留回调
  assert.equal(f.record.seq, records[23456].seq);
  assert.equal(moves.at(-1).seq, records[23456].seq);
  assert.ok(moves.length - before <= 2); // release 同步一帧；被取消的 12345 帧不产生 move
  return '排队帧已取消，最终定格 seq=23456';
});
check('FrameGuard 乱序慢任务只有最新一代提交', async () => {
  const g = new FrameGuard();
  const log = [];
  const oldId = g.begin();
  const newId = g.begin();
  await Promise.all([
    Promise.resolve().then(() => g.commit(oldId, 'OLD', (v) => log.push(v))),
    Promise.resolve().then(() => g.commit(newId, 'NEW', (v) => log.push(v)))
  ]);
  assert.deepEqual(log, ['NEW']);
  assert.equal(g.rejected, 1);
  return `提交=${log.join(',')}，拒绝过期帧 ${g.rejected}`;
});

// ---- 帧耗基准：复刻浏览器帧体（几何 + DOM 字符串），5000 次 ----
const benchCtrl = new ScrubController({
  getRecords: () => records,
  now: () => performance.now(),
  surface: {
    moveCursor(i, r) {
      const span = DAY_END_UTC - DAY_START_UTC;
      const layout = { x0: 60, plotW: 1180 };
      const x = layout.x0 + ((r.t - DAY_START_UTC) / span) * layout.plotW;
      const transform = `translate3d(${x.toFixed(2)}px,0,0)`;
      void transform;
    },
    setTip(r) {
      const s = `<b>${r.waybillNo}</b><span>${r.clock}</span><span>${r.temp.toFixed(2)}℃</span>`;
      void s;
    }
  }
});
for (let i = 0; i < 5000; i++) benchCtrl.paintNow((i * 7919) % records.length);
const fs = benchCtrl.frameStats();
check('连拖帧体 P95 ≤ 16ms（Node 基准，真实浏览器见 verify-browser）', () => {
  assert.ok(fs.p95 <= 16, `p95=${fs.p95.toFixed(3)}ms`);
  return `P50=${fs.p50.toFixed(3)} P95=${fs.p95.toFixed(3)} P99=${fs.p99.toFixed(3)} max=${fs.max.toFixed(3)} ms / ${fs.count} 帧`;
});
const bucketTimes = [];
for (let i = 0; i < 20; i++) {
  const t0 = performance.now();
  bucketExtremes(records, { start: DAY_START_UTC, end: DAY_END_UTC, bucketCount: 1000 });
  bucketTimes.push(performance.now() - t0);
}
bucketTimes.sort((a, b) => a - b);
check('32k 极值分桶单次栅格化耗时（换筛选/缩放代价）', () => {
  const p95 = bucketTimes[Math.floor(0.95 * bucketTimes.length)];
  assert.ok(p95 < 50, `p95=${p95}ms`);
  return `中位 ${bucketTimes[10].toFixed(2)}ms / P95 ${p95.toFixed(2)}ms（Worker 移出主线程）`;
});

console.log('\n=== D. 舱位放行端全场景 ===');
const mem = memoryStorage();
const store = new StationStore({ storage: mem });
const ticket = (seq, over = {}) => ({ ...records[seq], flightId: 'F1', flightNo: 'CA1831', ...over });
const T_A = ticket(3000, { loadKg: 200 });
const rvA1 = store.registerReview(T_A.waybillNo, REVIEW_CONCLUSION.CLEARED);
check('正常货票（开关正常 + 腹舱宽裕 + 复核合格）首单签出', () => {
  store.handoffTicket(T_A, rvA1);
  const res = store.sign();
  assert.ok(res.ok, JSON.stringify(res.result.reasons));
  assert.equal(res.order.orderNo, 'RL20261211-0001');
  assert.equal(store.ledger.count(), 1);
  assert.ok(Object.isFrozen(res.order) && Object.isFrozen(res.order.review));
  const chain = store.ledger.verifyChain();
  assert.ok(chain.ok);
  return `${res.order.orderNo} hash=${res.order.hash.slice(0, 12)}…`;
});
const firstOrderSnapshot = JSON.stringify(store.ledger.list()[0]);
check('首单深度冻结：严格模式下篡改抛 TypeError', () => {
  const o = store.ledger.list()[0];
  assert.throws(() => {
    'use strict';
    o.waybillNo = 'WB-FAKE';
  }, TypeError);
  assert.throws(() => {
    'use strict';
    o.review.finalSeq = 'FD-FAKE';
  }, TypeError);
  return 'order 与 review 均 Object.isFrozen';
});
check('复核迭代：同一运单升级 R2 后签出新放行单，历史首单原样锁存', () => {
  const rvA2 = store.registerReview(T_A.waybillNo, REVIEW_CONCLUSION.CLEARED);
  assert.equal(rvA2.rev, 2);
  assert.notEqual(rvA2.finalSeq, rvA1.finalSeq);
  const res = store.sign();
  assert.ok(res.ok);
  assert.equal(res.order.orderNo, 'RL20261211-0002');
  assert.equal(res.order.review.rev, 2);
  assert.equal(store.ledger.count(), 2);
  const first = store.ledger.list()[0];
  assert.equal(JSON.stringify(first), firstOrderSnapshot);
  assert.equal(first.review.rev, 1);
  assert.ok(store.ledger.verifyChain().ok);
  return `定稿序号 ${rvA1.finalSeq} → ${rvA2.finalSeq}；台账 2 单链完整`;
});
check('过时投影迟到：低序号投影（声称 99999kg）被丢弃，不影响最新配额', () => {
  const cur = store.projections.snapshot('F1');
  const stale = store.pushProjection('F1', { seq: cur.seq - 1, remainingKg: 99999, source: 'LATE_OLD' });
  assert.equal(stale.applied, false);
  assert.equal(stale.reason, 'STALE_PROJECTION');
  const now = store.projections.snapshot('F1');
  assert.equal(now.seq, cur.seq);
  assert.equal(now.remainingKg, cur.remainingKg);
  assert.ok(store.projections.rejectedStale.length >= 1);
  return `当前 seq#${cur.seq} remaining=${cur.remainingKg}kg；迟到帧 seq#${cur.seq - 1} 已拒`;
});
check('腹舱配额不足 → 当场拒单 BELLY_INSUFFICIENT 且不产生单据', () => {
  store.pushProjection('F1', { seq: 90, remainingKg: 100 });
  const T_B = ticket(4000, { loadKg: 250 });
  store.registerReview(T_B.waybillNo, REVIEW_CONCLUSION.CLEARED);
  const res = store.sign({ ticket: T_B });
  assert.equal(res.ok, false);
  assert.ok(res.result.reasons.some((r) => r.code === 'BELLY_INSUFFICIENT'));
  assert.equal(store.ledger.count(), 2);
  return '剩余 100kg < 本票 250kg';
});
check('腹舱清零 → BELLY_EMPTY 拒单', () => {
  store.pushProjection('F1', { seq: 91, remainingKg: 0 });
  const T_C = ticket(5000, { loadKg: 50 });
  store.registerReview(T_C.waybillNo, REVIEW_CONCLUSION.CLEARED);
  const res = store.sign({ ticket: T_C });
  assert.ok(res.result.reasons.some((r) => r.code === 'BELLY_EMPTY'));
  assert.equal(store.ledger.count(), 2);
  return 'remaining=0';
});
check('危品禁运开关拉下 + 腹舱清零：双原因同时返回，仍拒单', () => {
  store.setDgProhibited('F1', true);
  const T_D = ticket(6000, { loadKg: 10, dg: true, dgClass: 'Class 9 杂项危品' });
  store.registerReview(T_D.waybillNo, REVIEW_CONCLUSION.CLEARED);
  const res = store.sign({ ticket: T_D });
  const codes = res.result.reasons.map((r) => r.code);
  assert.ok(codes.includes('DG_PROHIBITED'), codes.join(','));
  assert.ok(codes.includes('BELLY_EMPTY'), codes.join(','));
  assert.equal(store.ledger.count(), 2);
  store.setDgProhibited('F1', false);
  return `codes=${codes.join('+')}`;
});
check('温控复核未合格（待复检/超温确认）→ TEMP_REVIEW_HOLD 拒单', () => {
  store.pushProjection('F1', { seq: 92, remainingKg: 5000 });
  const T_E = ticket(7000, { loadKg: 120 });
  const rvPending = store.registerReview(T_E.waybillNo, REVIEW_CONCLUSION.PENDING);
  const res1 = store.sign({ ticket: T_E, review: rvPending });
  assert.ok(res1.result.reasons.some((r) => r.code === 'TEMP_REVIEW_HOLD'));
  const rvBad = store.registerReview(T_E.waybillNo, REVIEW_CONCLUSION.OVER_TEMP);
  const res2 = store.sign({ ticket: T_E, review: rvBad });
  assert.ok(res2.result.reasons.some((r) => r.code === 'TEMP_REVIEW_HOLD'));
  assert.equal(store.ledger.count(), 2);
  // 复核升级为合格后可签出新单
  const rvOk = store.registerReview(T_E.waybillNo, REVIEW_CONCLUSION.CLEARED);
  const res3 = store.sign({ ticket: T_E, review: rvOk });
  assert.ok(res3.ok, JSON.stringify(res3.result?.reasons));
  assert.equal(res3.order.orderNo, 'RL20261211-0003');
  assert.equal(store.ledger.count(), 3);
  return 'PENDING→OVER_TEMP 均拒；升级 CLEARED 后签出第 3 单';
});
check('拒单进入会话 attempts 日志（共 4 次拒单：不足/清零/双闸/复核两版+合格?）', () => {
  // B(不足) C(清零) D(双) E-PENDING E-OVER_TEMP = 5 次拒单
  assert.equal(store.attempts.length, 5, `attempts=${store.attempts.length}`);
  const codes = store.attempts.map((a) => a.codes.join('+'));
  assert.ok(codes.some((c) => c.includes('BELLY_INSUFFICIENT')));
  assert.ok(codes.some((c) => c.includes('DG_PROHIBITED') && c.includes('BELLY_EMPTY')));
  return `attempts=${store.attempts.length}`;
});
check('台账持久化往返：新 Store 从同一存储恢复 3 单且哈希链通过、首单不变', () => {
  const restored = new StationStore({ storage: mem });
  assert.equal(restored.ledger.count(), 3);
  assert.ok(restored.ledger.verifyChain().ok);
  assert.equal(JSON.stringify(restored.ledger.list()[0]), firstOrderSnapshot);
  return 'localStorage/内存适配器往返一致';
});
check('篡改持久化台账 → 哈希链校验立刻发现', () => {
  const key = 'cargo-station:release-ledger:v1';
  const raw = JSON.parse(mem.getItem(key));
  raw.orders[0].waybillNo = 'WB-TAMPERED';
  mem.setItem(key, JSON.stringify(raw));
  const tampered = new StationStore({ storage: mem });
  const chain = tampered.ledger.verifyChain();
  assert.equal(chain.ok, false);
  assert.equal(chain.brokenAt, 'RL20261211-0001');
  return `检测到 ${chain.brokenAt} / ${chain.reason}`;
});
check('decideRelease 纯函数对缺复核的 intake 校验', () => {
  const d = decideRelease({ ticket: { loadKg: 10 }, review: null, dgProhibited: false, projection: { remainingKg: 100 } });
  assert.ok(d.reasons.some((r) => r.code === 'REVIEW_MISSING'));
});

console.log('\n=== E. 冷屏体积与动态导入边界 ===');
function walkStaticGraph() {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const entryJs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  const css = [...html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)].map((m) => m[1]);
  const files = new Set();
  const bytes = { raw: 0, gzip: 0 };
  const pending = [...entryJs, ...css];
  const pushFile = (urlPath) => {
    const rel = urlPath.replace(/^\//, '').split('?')[0];
    const fp = path.join(ROOT, rel);
    if (files.has(fp)) return;
    files.add(fp);
    const buf = readFileSync(fp);
    bytes.raw += buf.length;
    bytes.gzip += zlib.gzipSync(buf, { level: 9 }).length;
  };
  while (pending.length) {
    const u = pending.shift();
    pushFile(u);
    if (!u.endsWith('.js')) continue;
    const fp = path.join(ROOT, u.replace(/^\//, ''));
    const src = readFileSync(fp, 'utf8');
    // 仅静态 import / export-from；动态 import() 不计入冷屏图
    const re = /(?:^|\n)\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src))) {
      let spec = m[1];
      if (!spec.startsWith('.')) continue;
      const base = path.dirname(fp);
      const resolved = path.resolve(base, spec);
      const rel = path.relative(ROOT, resolved).split(path.sep).join('/');
      pending.push('/' + rel);
    }
  }
  return { html, files: [...files], bytes, entryJs, css };
}
const graph = walkStaticGraph();
check('冷屏静态资源（HTML+CSS+main 静态依赖图）明文 ≤ 125 KiB', () => {
  assert.ok(graph.bytes.raw <= 125 * 1024, `raw=${graph.bytes.raw}`);
  return `明文 ${(graph.bytes.raw / 1024).toFixed(1)} KiB / gzip ${(graph.bytes.gzip / 1024).toFixed(1)} KiB；文件 ${graph.files.length}`;
});
check('冷屏图不含回放组件 / 放行端 / Worker（确为动态引入）', () => {
  const joined = graph.files.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).join('\n');
  for (const banned of ['src/replay/ReplayConsole.js', 'src/replay/ReleaseTerminal.js', 'src/replay/bucketWorker.js', 'src/replay/chartRenderer.js']) {
    assert.ok(!joined.includes(banned), `冷屏图泄漏 ${banned}`);
  }
  return graph.files.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).join(', ');
});
check('main.js 以动态 import 引入时序组件与放行端，index.html 无回放脚本标签', () => {
  const mainSrc = readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
  assert.ok(mainSrc.includes("import('./replay/ReplayConsole.js')"));
  assert.ok(mainSrc.includes("import('./release/ReleaseTerminal.js')"));
  assert.ok(!graph.html.includes('ReplayConsole') && !graph.html.includes('ReleaseTerminal'));
  return '动态导入边界正确';
});

// 语法检查（遍历 src + server + 本脚本）
import { readdirSync, statSync } from 'node:fs';
{
  const srcFiles = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules' || name === '.git') continue;
      const fp = path.join(d, name);
      const st = statSync(fp);
      if (st.isDirectory()) walk(fp);
      else if (/\.(js|mjs)$/.test(name)) srcFiles.push(fp);
    }
  };
  walk(path.join(ROOT, 'src'));
  srcFiles.push(path.join(ROOT, 'server.mjs'), path.join(ROOT, 'scripts/verify-core.mjs'));
  let bad = [];
  for (const fp of srcFiles) {
    const r = spawnSync(process.execPath, ['--check', fp], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${path.relative(ROOT, fp)}: ${(r.stderr || r.stdout).slice(0, 300)}`);
  }
  check(`全部 ${srcFiles.length} 个 JS 源文件 node --check 通过`, () => {
    assert.equal(bad.length, 0, bad.join('\n'));
    return `${srcFiles.length} files`;
  });
}

// ---------- 汇总 ----------
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
const report = {
  generatedAt: new Date().toISOString(),
  suite: 'verify-core',
  passed,
  failed,
  dataset: { count: records.length, spikes: meta.spikeAnchors.length, anomalyRecords: records.filter((r) => r.anomaly).length },
  legacy: { m: LEGACY_M, flattened: flattened.length, total: flattenStats.length, avgLostC: Number(avgLost.toFixed(3)), maxJump },
  bucket: { b: B, anchorMagnitudeKept, anchorExactBucketExtreme, zoomExact, zoomTotal: zoomAnchors.length },
  frame: fs,
  bundle: { rawBytes: graph.bytes.raw, gzipBytes: graph.bytes.gzip, limitBytes: 125 * 1024, files: graph.files.map((f) => path.relative(ROOT, f).split(path.sep).join('/')) },
  results
};
writeFileSync(path.join(OUT_DIR, 'core-report.json'), JSON.stringify(report, null, 2));
console.log(`\n=== 核心联查结果：${passed} 通过 / ${failed} 失败；报告 ${OUT_DIR}/core-report.json ===`);
process.exit(failed ? 1 : 0);
