// 三万余笔运单时序流水生成器（同构 ESM：浏览器与 Node 联查共用同一份源程序）。
// 设计要点：
//  - 32,000 条按时间严格升序的运单扫描点，每条对应一笔运单（唯一运单号）；
//  - 温控曲线在冷链常规区间内带确定性噪声；
//  - 显式植入一批「单点窄尖峰」（高温超温 / 低温冻伤），它们正是等距隔点抽样最容易削平、
//    而极值桶必须完整保留的对象；锚点随数据一并导出，供三路联查逐条对账。

import { mulberry32, pad2 } from './rng.js';
import { FLIGHTS, SERVICE_DATE_COMPACT } from './flights.js';

export const RECORD_COUNT = 32000; // 三万余条连续运单时序点
export const TEMP_HIGH_LIMIT = 8.0; // 冷链温控上限 °C（超过即超温）
export const TEMP_LOW_LIMIT = 2.0; // 冷链温控下限 °C（低于即冻伤风险）

export const DAY_START_UTC = Date.UTC(2026, 11, 11, 4, 0, 0);
export const DAY_END_UTC = Date.UTC(2026, 11, 11, 23, 30, 0);

export function utcClock(t) {
  const d = new Date(t);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}.${String(
    d.getUTCMilliseconds()
  ).padStart(3, '0')}`;
}

function gaussian(rnd) {
  // Box-Muller，确定性
  let u = 0;
  let v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function generateDataset(seed = 20261211) {
  const rnd = mulberry32(seed);
  const span = DAY_END_UTC - DAY_START_UTC;
  const meanGap = span / (RECORD_COUNT - 1);

  // ---- 1. 时间轴：近似等间隔 + 亚间隔抖动，保证严格单调且相邻点足够密 ----
  const times = new Array(RECORD_COUNT);
  for (let i = 0; i < RECORD_COUNT; i++) {
    const base = DAY_START_UTC + (i / (RECORD_COUNT - 1)) * span;
    const jitter = (rnd() - 0.5) * meanGap * 0.7; // 抖动幅度小于半个平均间隔
    times[i] = Math.round(base + jitter);
  }

  // ---- 2. 选择尖峰锚点（稀疏、单点为主，位置散布全天） ----
  const anchors = [];
  const usedSeq = new Set();
  const pickSeq = () => {
    for (let tries = 0; tries < 64; tries++) {
      const s = 120 + Math.floor(rnd() * (RECORD_COUNT - 240));
      if (!usedSeq.has(s)) {
        usedSeq.add(s);
        return s;
      }
    }
    return 120 + Math.floor(rnd() * (RECORD_COUNT - 240));
  };

  const HIGH_SPIKE_COUNT = 34;
  const LOW_SPIKE_COUNT = 10;
  for (let k = 0; k < HIGH_SPIKE_COUNT; k++) {
    const seq = pickSeq();
    const value = Math.round((9.6 + rnd() * 4.6) * 100) / 100; // 9.6 ~ 14.2 °C
    anchors.push({ seq, kind: 'HIGH_SPIKE', value });
    // 约 1/3 的尖峰带一个紧邻的次高样点，形成 2 点窄峰，仍远窄于抽样步长
    if (rnd() < 0.34 && seq + 1 < RECORD_COUNT) {
      anchors.push({ seq: seq + 1, kind: 'HIGH_SPIKE_TAIL', value: Math.round((value - 1.6 - rnd() * 0.8) * 100) / 100 });
      usedSeq.add(seq + 1);
    }
  }
  for (let k = 0; k < LOW_SPIKE_COUNT; k++) {
    const seq = pickSeq();
    const value = Math.round((-1.6 + rnd() * 3.0) * 100) / 100; // -1.6 ~ 1.4 °C
    anchors.push({ seq, kind: 'LOW_SPIKE', value });
  }
  const anchorBySeq = new Map(anchors.map((a) => [a.seq, a]));

  // ---- 3. 逐笔生成运单流水 ----
  const records = new Array(RECORD_COUNT);
  const flightWeights = FLIGHTS.map((f) => 1 + (f.bellyCapacityKg % 7) / 3);
  const weightSum = flightWeights.reduce((a, b) => a + b, 0);

  for (let i = 0; i < RECORD_COUNT; i++) {
    const t = times[i];
    // 航班按权重确定性分配
    let pick = rnd() * weightSum;
    let fi = 0;
    while (pick > flightWeights[fi] && fi < FLIGHTS.length - 1) {
      pick -= flightWeights[fi];
      fi++;
    }
    const flight = FLIGHTS[fi];

    const hourPhase = ((t - DAY_START_UTC) / span) * Math.PI * 2;
    let temp =
      5.1 +
      flight.tempBias +
      0.55 * Math.sin(hourPhase * 1.3 + fi) + // 场站昼夜慢漂移
      gaussian(rnd) * 0.32; // 传感器噪声
    temp = Math.round(temp * 100) / 100;

    let anomaly = null;
    const anchor = anchorBySeq.get(i);
    if (anchor) {
      temp = anchor.value;
      anomaly = anchor.kind === 'LOW_SPIKE' ? 'LOW_SPIKE' : 'HIGH_SPIKE';
    } else if (temp > TEMP_HIGH_LIMIT) {
      temp = TEMP_HIGH_LIMIT - 0.05 - rnd() * 0.2; // 常态不自然越限，保证尖峰全部来自锚点
    } else if (temp < TEMP_LOW_LIMIT) {
      temp = TEMP_LOW_LIMIT + 0.05 + rnd() * 0.2;
    }

    const recheck = rnd() < 0.0062; // 安检待复检约 200 笔
    const dg = rnd() < 0.028; // 少量危品货票（受航班禁运开关独立审查）
    const loadKg = Math.round((18 + rnd() * 462) * 10) / 10;

    records[i] = {
      seq: i,
      waybillNo: `WB${SERVICE_DATE_COMPACT}-${String(100001 + i)}`,
      flightId: flight.id,
      flightNo: flight.flightNo,
      t,
      clock: utcClock(t),
      temp,
      sec: recheck ? 'RECHECK' : 'PASS', // 安检结论：通过 / 待复检
      anomaly,
      dg,
      dgClass: dg ? ['Class 3 易燃液体', 'Class 6.1 毒性物质', 'Class 9 杂项危品'][Math.floor(rnd() * 3)] : null,
      loadKg
    };
  }

  // 锚点回填运单号，供联查对账
  for (const a of anchors) {
    a.waybillNo = records[a.seq].waybillNo;
    a.t = records[a.seq].t;
    a.clock = records[a.seq].clock;
    a.temp = records[a.seq].temp;
  }

  const meta = {
    seed,
    count: RECORD_COUNT,
    dayStart: DAY_START_UTC,
    dayEnd: DAY_END_UTC,
    tempHigh: TEMP_HIGH_LIMIT,
    tempLow: TEMP_LOW_LIMIT,
    spikeAnchors: anchors.filter((a) => a.kind === 'HIGH_SPIKE' || a.kind === 'LOW_SPIKE'),
    tailAnchors: anchors.filter((a) => a.kind === 'HIGH_SPIKE_TAIL'),
    recheckCount: records.filter((r) => r.sec === 'RECHECK').length,
    dgCount: records.filter((r) => r.dg).length
  };

  return { records, meta };
}

// 按航班 + 时间窗取连续切片（records 必须按 t 升序）。
export function queryRecords(records, { flightId = 'ALL', start = -Infinity, end = Infinity } = {}) {
  let lo = 0;
  let hi = records.length;
  if (start > -Infinity) {
    lo = lowerBoundTime(records, start);
  }
  if (end < Infinity) {
    hi = upperBoundTime(records, end);
  }
  const slice = records.slice(lo, hi);
  if (flightId && flightId !== 'ALL') {
    return slice.filter((r) => r.flightId === flightId);
  }
  return slice;
}

export function lowerBoundTime(records, t) {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (records[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function upperBoundTime(records, t) {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (records[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 主页当日航班货邮总览聚合（与回放台同一份流水）。
export function summarizeFlights(records, flights = FLIGHTS) {
  const map = new Map(flights.map((f) => [f.id, { flight: f, count: 0, loadKg: 0, anomaly: 0, recheck: 0, dg: 0 }]));
  for (const r of records) {
    const s = map.get(r.flightId);
    if (!s) continue;
    s.count++;
    s.loadKg += r.loadKg;
    if (r.anomaly) s.anomaly++;
    if (r.sec === 'RECHECK') s.recheck++;
    if (r.dg) s.dg++;
  }
  return flights.map((f) => {
    const s = map.get(f.id);
    return {
      flight: f,
      waybillCount: s.count,
      cargoKg: Math.round(s.loadKg * 10) / 10,
      anomalyCount: s.anomaly,
      recheckCount: s.recheck,
      dgCount: s.dg
    };
  });
}
