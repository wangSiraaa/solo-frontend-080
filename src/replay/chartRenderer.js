// Canvas 底图渲染：静态极值包络栅格化（路线 A）。
// 拖动阶段本模块不参与每帧重绘——游标是 DOM 元素；仅在时间窗 / 航班过滤 / 指标维度 / 纵轴刻度
// 变化时由 ReplayConsole 重新栅格化整张底图（带代际令牌，晚到结果不得提交）。

import { clamp } from '../shared/bucket.js';
import { TEMP_HIGH_LIMIT, TEMP_LOW_LIMIT } from '../shared/waybillData.js';

export const LAYOUT = { padL: 60, padR: 18, padT: 18, padB: 54, secLaneH: 16 };

export function computeLayout(w, h) {
  const plotW = Math.max(10, w - LAYOUT.padL - LAYOUT.padR);
  const plotH = Math.max(10, h - LAYOUT.padT - LAYOUT.padB);
  return { ...LAYOUT, w, h, plotW, plotH, x0: LAYOUT.padL, y0: LAYOUT.padT, y1: LAYOUT.padT + plotH };
}

export function makeTimeScale(view, layout) {
  const span = Math.max(1, view.end - view.start);
  return {
    span,
    x(t) {
      return layout.x0 + ((t - view.start) / span) * layout.plotW;
    },
    ratioToX(r) {
      return layout.x0 + clamp(r, 0, 1) * layout.plotW;
    },
    xToRatio(x) {
      return clamp((x - layout.x0) / layout.plotW, 0, 1);
    }
  };
}

export function niceTicks(domainMin, domainMax, count = 5) {
  const span = domainMax - domainMin || 1;
  const rawStep = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(domainMin / step) * step;
  const ticks = [];
  for (let v = lo; v <= domainMax + step * 1e-6; v += step) {
    ticks.push(Math.round(v * 100) / 100);
  }
  return { ticks, step };
}

export function yDomainFor(mode, bucket, records) {
  if (mode === 'cold') return { min: 0, max: 12, ticks: [0, 2, 4, 6, 8, 10, 12] };
  if (mode === 'full') return { min: -2, max: 16, ticks: [-2, 0, 2, 4, 6, 8, 10, 12, 14, 16] };
  let mn = Infinity;
  let mx = -Infinity;
  const scan = (r) => {
    if (r.temp < mn) mn = r.temp;
    if (r.temp > mx) mx = r.temp;
  };
  if (bucket) {
    for (const b of bucket.buckets) {
      if (b.min) scan(b.min);
      if (b.max) scan(b.max);
    }
  }
  for (const r of records) scan(r);
  if (!isFinite(mn)) {
    mn = TEMP_LOW_LIMIT - 1;
    mx = TEMP_HIGH_LIMIT + 2;
  }
  const pad = Math.max(0.6, (mx - mn) * 0.12);
  const d = niceTicks(mn - pad, mx + pad, 5);
  return { min: d.ticks[0], max: d.ticks[d.ticks.length - 1], ticks: d.ticks };
}

const TIME_STEPS = [
  1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000, 1800000, 3600000, 7200000, 10800000
];

export function timeTickStep(span, targetCount = 7) {
  for (const s of TIME_STEPS) if (span / s <= targetCount + 1) return s;
  return TIME_STEPS[TIME_STEPS.length - 1];
}

function utcHM(t, withSec) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return withSec ? `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` : `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function setupCanvas(canvas, cssW, cssH, dpr, applyStyle = true) {
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  if (applyStyle) {
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

function drawGrid(ctx, layout, yScale, yTicks) {
  ctx.save();
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const v of yTicks) {
    const y = yScale(v);
    ctx.strokeStyle = 'rgba(148,163,184,0.13)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(layout.x0, Math.round(y) + 0.5);
    ctx.lineTo(layout.x0 + layout.plotW, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillStyle = '#8ea0bd';
    ctx.fillText(`${v.toFixed(v % 1 === 0 ? 0 : 1)}°`, layout.x0 - 8, y);
  }
  ctx.restore();
}

function drawThresholds(ctx, layout, yScale) {
  const lines = [
    { v: TEMP_HIGH_LIMIT, color: 'rgba(248,113,113,0.85)', label: `超温上限 ${TEMP_HIGH_LIMIT}°C`, align: 'right' },
    { v: TEMP_LOW_LIMIT, color: 'rgba(56,189,248,0.85)', label: `低温下限 ${TEMP_LOW_LIMIT}°C`, align: 'right' }
  ];
  ctx.save();
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1.2;
  for (const ln of lines) {
    const y = yScale(ln.v);
    if (y < layout.y0 - 4 || y > layout.y1 + 4) continue;
    ctx.strokeStyle = ln.color;
    ctx.beginPath();
    ctx.moveTo(layout.x0, y);
    ctx.lineTo(layout.x0 + layout.plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = ln.color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(ln.label, layout.x0 + 6, y - 3);
    ctx.setLineDash([6, 4]);
  }
  ctx.restore();
}

// 极值包络迹线：桶内 min/max 按各自时间先后排序后连成一条完整触达极值的折线。
function traceExtremes(ctx, bucket, time, yScale) {
  const pts = [];
  for (const b of bucket.buckets) {
    const pair = [];
    if (b.min) pair.push({ x: time.x(b.min.t), y: yScale(b.min.temp), r: b.min, kind: 'min' });
    if (b.max && b.max !== b.min) pair.push({ x: time.x(b.max.t), y: yScale(b.max.temp), r: b.max, kind: 'max' });
    pair.sort((a, b2) => a.r.t - b2.r.t);
    pts.push(...pair);
  }
  return pts;
}

function drawTempChart(ctx, layout, time, state, computed) {
  const { bucket } = computed;
  const domain = yDomainFor(state.yScale, bucket, state.records);
  const yScale = (v) => layout.y1 - ((v - domain.min) / (domain.max - domain.min || 1)) * layout.plotH;

  drawGrid(ctx, layout, yScale, domain.ticks);
  drawTimeAxisWithView(ctx, layout, time, state.view.start);
  drawThresholds(ctx, layout, yScale);

  // 桶范围细须（压缩桶的最高-最低跨度可见）
  ctx.save();
  ctx.strokeStyle = 'rgba(148,163,184,0.20)';
  ctx.lineWidth = 1;
  for (const b of bucket.buckets) {
    if (!b.min || !b.max || b.min === b.max) continue;
    const xc = time.x((b.t0 + b.t1) / 2);
    ctx.beginPath();
    ctx.moveTo(xc, yScale(b.min.temp));
    ctx.lineTo(xc, yScale(b.max.temp));
    ctx.stroke();
  }
  ctx.restore();

  // 包络主迹线 + 淡面积
  const pts = traceExtremes(ctx, bucket, time, yScale);
  if (pts.length > 1) {
    ctx.save();
    const grad = ctx.createLinearGradient(0, layout.y0, 0, layout.y1);
    grad.addColorStop(0, 'rgba(56,189,248,0.16)');
    grad.addColorStop(1, 'rgba(56,189,248,0.01)');
    ctx.beginPath();
    ctx.moveTo(pts[0].x, layout.y1);
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(pts[pts.length - 1].x, layout.y1);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  // 旧版等距抽样对照层：灰色虚线，直观呈现被削平的尖峰
  if (state.legacyOverlay && computed.legacy && computed.legacy.length > 1) {
    ctx.save();
    ctx.beginPath();
    computed.legacy.forEach((r, i) => {
      const x = time.x(r.t);
      const y = yScale(r.temp);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = 'rgba(203,213,225,0.85)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(226,232,240,0.9)';
    for (const r of computed.legacy) {
      ctx.beginPath();
      ctx.arc(time.x(r.t), yScale(r.temp), 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // 越限桶极值点（精确坐标 + 精确值）
  ctx.save();
  for (const b of bucket.buckets) {
    if (b.max && b.max.temp > TEMP_HIGH_LIMIT) drawDiamond(ctx, time.x(b.max.t), yScale(b.max.temp), 4.2, '#ef4444');
    if (b.min && b.min.temp < TEMP_LOW_LIMIT) drawDiamond(ctx, time.x(b.min.t), yScale(b.min.temp), 4.2, '#22d3ee');
  }
  ctx.restore();

  // 全部显式尖峰锚点层（无论落在哪个桶都按真实坐标绘制，带辉光）
  ctx.save();
  for (const r of state.records) {
    if (r.anomaly === 'HIGH_SPIKE') {
      drawTriangle(ctx, time.x(r.t), yScale(r.temp), 6, '#fca5a5', '#dc2626');
    } else if (r.anomaly === 'LOW_SPIKE') {
      drawTriangle(ctx, time.x(r.t), yScale(r.temp), 6, '#a5f3fc', '#0891b2');
    }
  }
  ctx.restore();

  // 安检复检事件 Rug 条（底部泳道）
  ctx.save();
  const rugY = layout.y1 + 6;
  for (const r of state.records) {
    if (r.sec === 'RECHECK') {
      const x = time.x(r.t);
      ctx.strokeStyle = 'rgba(251,191,36,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, rugY - 5);
      ctx.lineTo(x, rugY + 3);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawSecurityChart(ctx, layout, time, state, computed) {
  const sec = computed.security;
  let maxCount = 1;
  for (const b of sec.buckets) if (b.count > maxCount) maxCount = b.count;
  drawGrid(ctx, layout, (v) => layout.y1 - (v / maxCount) * layout.plotH, [0, Math.round(maxCount / 2), maxCount]);
  drawTimeAxisWithView(ctx, layout, time, state.view.start);

  const bw = Math.max(1, (layout.plotW / sec.bucketCount) * 0.72);
  for (const b of sec.buckets) {
    const xc = layout.x0 + ((b.index + 0.5) / sec.bucketCount) * layout.plotW;
    const h = (b.count / maxCount) * layout.plotH;
    const g = ctx.createLinearGradient(0, layout.y1 - h, 0, layout.y1);
    g.addColorStop(0, 'rgba(96,165,250,0.95)');
    g.addColorStop(1, 'rgba(30,64,175,0.55)');
    ctx.fillStyle = g;
    ctx.fillRect(xc - bw / 2, layout.y1 - h, bw, h);
    if (b.recheck > 0) {
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(xc - Math.max(1, bw / 2), layout.y1 - h - 4, Math.max(2, bw), 3);
    }
  }
  // 复检 / 危品精确事件
  ctx.save();
  for (const r of state.records) {
    const x = time.x(r.t);
    if (r.sec === 'RECHECK') {
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(x - 1.5, layout.y1 - 12, 3, 12);
    }
    if (r.dg) {
      ctx.fillStyle = '#c084fc';
      ctx.beginPath();
      ctx.arc(x, layout.y0 + 8, 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawTimeAxisWithView(ctx, layout, time, viewStart) {
  const step = timeTickStep(time.span);
  const withSec = step < 60000;
  ctx.save();
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#8ea0bd';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const firstAbs = Math.ceil(viewStart / step) * step;
  for (let t = firstAbs; t <= viewStart + time.span; t += step) {
    const x = time.x(t);
    if (x < layout.x0 - 1 || x > layout.x0 + layout.plotW + 1) continue;
    ctx.strokeStyle = 'rgba(148,163,184,0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, layout.y0);
    ctx.lineTo(Math.round(x) + 0.5, layout.y1);
    ctx.stroke();
    ctx.fillText(utcHM(t, withSec), x, layout.y1 + 18);
  }
  ctx.restore();
}

export function drawDiamond(ctx, x, y, r, fill) {
  ctx.save();
  ctx.shadowColor = fill;
  ctx.shadowBlur = 6;
  ctx.fillStyle = fill;
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

export function drawTriangle(ctx, x, y, r, fill, stroke) {
  ctx.save();
  ctx.shadowColor = stroke;
  ctx.shadowBlur = 8;
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r * 0.9, y + r * 0.75);
  ctx.lineTo(x - r * 0.9, y + r * 0.75);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

// 底图主入口。
export function renderBase(canvas, state, computed) {
  const ctx = setupCanvas(canvas, state.width, state.height, state.dpr);
  ctx.clearRect(0, 0, state.width, state.height);
  ctx.fillStyle = '#0c1426';
  ctx.fillRect(0, 0, state.width, state.height);

  const layout = computeLayout(state.width, state.height);
  const time = makeTimeScale(state.view, layout);

  if (state.metric === 'security') {
    drawSecurityChart(ctx, layout, time, state, computed);
  } else {
    drawTempChart(ctx, layout, time, state, computed);
  }
  return { layout, time };
}

// 松手全精度定格overlay：十字线 + 精确运单点 + 信息锚。
export function renderFreezeOverlay(canvas, state, freeze) {
  const ctx = setupCanvas(canvas, state.width, state.height, state.dpr);
  ctx.clearRect(0, 0, state.width, state.height);
  if (!freeze) return;
  const { record } = freeze;
  const layout = computeLayout(state.width, state.height);
  const time = makeTimeScale(state.view, layout);
  const domain = yDomainFor(state.yScale, state.lastBucket || null, state.records);
  const yScale = (v) => layout.y1 - ((v - domain.min) / (domain.max - domain.min || 1)) * layout.plotH;
  const x = time.x(record.t);
  const y = state.metric === 'security' ? layout.y1 - 6 : yScale(record.temp);

  ctx.save();
  // 十字准线
  ctx.strokeStyle = 'rgba(250,204,21,0.9)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(Math.round(x) + 0.5, layout.y0);
  ctx.lineTo(Math.round(x) + 0.5, layout.y1);
  ctx.stroke();
  ctx.setLineDash([]);
  // 精确点外圈
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, y, 7, 0, Math.PI * 2);
  ctx.stroke();
  drawDiamond(ctx, x, y, 3.2, '#facc15');

  // 锚定浮签（canvas 内，保证截图可见）
  const label = `${record.waybillNo}  ${record.clock}`;
  ctx.font = '12px ui-monospace, Menlo, monospace';
  const tw = ctx.measureText(label).width + 16;
  const bx = clamp(x - tw / 2, layout.x0 + 2, layout.x0 + layout.plotW - tw - 2);
  const by = clamp(y - 40, layout.y0 + 2, layout.y1 - 30);
  ctx.fillStyle = 'rgba(15,23,42,0.92)';
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 1;
  roundRect(ctx, bx, by, tw, 24, 6);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#fde68a';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, bx + 8, by + 12);
  ctx.restore();
}

export function clearOverlay(canvas, state) {
  const ctx = setupCanvas(canvas, state.width, state.height, state.dpr);
  ctx.clearRect(0, 0, state.width, state.height);
}

export function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// 总览小地图（全天极值包络 + 当前窗口框）。尺寸由 CSS（width:100%/height:64px）控制，
// 这里只设置绘图缓冲区，不回写 style 宽高，避免与 ResizeObserver 形成尺寸自激循环。
export function renderOverview(canvas, cssW, cssH, dpr, allBucket, view, fullSpan) {
  const ctx = setupCanvas(canvas, cssW, cssH, dpr, false);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = 'rgba(10,18,38,0.9)';
  ctx.fillRect(0, 0, cssW, cssH);
  const pad = 6;
  const xOf = (t) => pad + ((t - fullSpan.start) / (fullSpan.end - fullSpan.start)) * (cssW - pad * 2);
  let mn = Infinity;
  let mx = -Infinity;
  for (const b of allBucket.buckets) {
    if (b.min) mn = Math.min(mn, b.min.temp);
    if (b.max) mx = Math.max(mx, b.max.temp);
  }
  if (!isFinite(mn)) {
    mn = 2;
    mx = 8;
  }
  const yOf = (v) => cssH - pad - ((v - mn) / (mx - mn || 1)) * (cssH - pad * 2);
  ctx.save();
  ctx.beginPath();
  let started = false;
  for (const b of allBucket.buckets) {
    if (!b.min || !b.max) continue;
    const pair = [
      { x: xOf(b.min.t), y: yOf(b.min.temp), t: b.min.t },
      { x: xOf(b.max.t), y: yOf(b.max.temp), t: b.max.t }
    ].sort((a, c) => a.t - c.t);
    for (const p of pair) {
      if (!started) {
        ctx.moveTo(p.x, p.y);
        started = true;
      } else ctx.lineTo(p.x, p.y);
    }
  }
  ctx.strokeStyle = 'rgba(56,189,248,0.8)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  // 窗口遮罩 + 框
  const wx0 = xOf(view.start);
  const wx1 = xOf(view.end);
  ctx.fillStyle = 'rgba(2,6,23,0.55)';
  ctx.fillRect(pad, 0, Math.max(0, wx0 - pad), cssH);
  ctx.fillRect(wx1, 0, Math.max(0, cssW - pad - wx1), cssH);
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(wx0, 1, Math.max(4, wx1 - wx0), cssH - 2);
  return { xOf, wx0, wx1 };
}
