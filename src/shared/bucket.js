// 压缩时间桶极值抽稀（新机制）与等距隔点抽样（老顽疾）的同构实现。
// 新机制铁律：每个桶必须原样保留桶内最高 / 最低温记录的完整身份（seq、运单号、时间戳、温度），
// 尖峰不会因为像素压缩被削平；松手定格直接取全分辨率记录，不经过任何抽样网格。

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function ratioToIndex(ratio, n) {
  if (n <= 1) return 0;
  return clamp(Math.round(ratio * (n - 1)), 0, n - 1);
}

// 老版本：等距隔点抽样。只按序号等距取点，与时间桶 / 极值无关，窄尖峰大概率被整笔跳过。
export function equalStrideSample(records, targetPoints) {
  const n = records.length;
  const m = Math.max(2, Math.min(targetPoints, n));
  const out = [];
  const seen = new Set();
  for (let i = 0; i < m; i++) {
    const idx = Math.round((i * (n - 1)) / (m - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      out.push(records[idx]);
    }
  }
  return out;
}

// 老版本滑块落点：指针比例 -> 抽样槽位 -> 抽样对应的原序列下标。
// 与“指针理想下标”之间的差就是松手时“回弹错开好几笔”的来源。
export function legacyPointerIndex(ratio, n, targetPoints) {
  const m = Math.max(2, Math.min(targetPoints, n));
  const slot = clamp(Math.round(ratio * (m - 1)), 0, m - 1);
  return Math.round((slot * (n - 1)) / (m - 1));
}

function emptyBucket(index, start, step) {
  return {
    index,
    t0: start + index * step,
    t1: start + (index + 1) * step,
    count: 0,
    min: null, // 桶内最低温记录（完整引用）
    max: null, // 桶内最高温记录（完整引用）
    firstT: null,
    lastT: null,
    recheck: 0,
    highAnomaly: 0,
    lowAnomaly: 0
  };
}

// 对时间窗 [start, end] 做 bucketCount 个等时间桶，单遍扫描，O(n + buckets)。
export function bucketExtremes(records, { start, end, bucketCount }) {
  const bc = Math.max(1, Math.floor(bucketCount));
  const span = Math.max(1, end - start);
  const step = span / bc;
  const buckets = new Array(bc);
  for (let i = 0; i < bc; i++) buckets[i] = emptyBucket(i, start, step);

  for (let k = 0; k < records.length; k++) {
    const r = records[k];
    let bi = Math.floor(((r.t - start) / span) * bc);
    if (bi < 0) bi = 0;
    else if (bi >= bc) bi = bc - 1;
    const b = buckets[bi];
    b.count++;
    if (b.firstT === null || r.t < b.firstT) b.firstT = r.t;
    if (b.lastT === null || r.t > b.lastT) b.lastT = r.t;
    if (!b.min || r.temp < b.min.temp) b.min = r;
    if (!b.max || r.temp > b.max.temp) b.max = r;
    if (r.sec === 'RECHECK') b.recheck++;
    if (r.anomaly === 'HIGH_SPIKE') b.highAnomaly++;
    else if (r.anomaly === 'LOW_SPIKE') b.lowAnomaly++;
  }

  return {
    start,
    end,
    bucketCount: bc,
    step,
    buckets: buckets.filter((b) => b.count > 0)
  };
}

// 从桶结果中取全局极值（联查对账用）。
export function globalExtremes(bucketResult) {
  let min = null;
  let max = null;
  for (const b of bucketResult.buckets) {
    if (b.min && (!min || b.min.temp < min.temp)) min = b.min;
    if (b.max && (!max || b.max.temp > max.temp)) max = b.max;
  }
  return { min, max };
}

// 安全维度分桶：每桶安检复检计数 + 危品计数（供安检泳道渲染）。
export function bucketSecurity(records, { start, end, bucketCount }) {
  const bc = Math.max(1, Math.floor(bucketCount));
  const span = Math.max(1, end - start);
  const step = span / bc;
  const out = [];
  for (let i = 0; i < bc; i++) out.push({ index: i, t0: start + i * step, t1: start + (i + 1) * step, count: 0, recheck: 0, dg: 0 });
  for (const r of records) {
    let bi = Math.floor(((r.t - start) / span) * bc);
    if (bi < 0) bi = 0;
    else if (bi >= bc) bi = bc - 1;
    const b = out[bi];
    b.count++;
    if (r.sec === 'RECHECK') b.recheck++;
    if (r.dg) b.dg++;
  }
  return { start, end, bucketCount: bc, step, buckets: out.filter((b) => b.count > 0) };
}
