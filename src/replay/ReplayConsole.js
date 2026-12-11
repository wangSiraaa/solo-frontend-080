// 货运时序回放台（动态导入的时序组件）。
// 架构（路线 A 为主、代际防护兜底）：
//   底图 Canvas：时间桶极值包络预栅格化（Worker 分桶 / 主线程同步兜底），
//               仅在窗口、航班过滤、指标维度、纵轴刻度、旧法对照切换时重绘；
//   游标 + 浮签：纯 DOM transform/text，高频拖动每帧仅做 O(1) 更新；
//   定格 Overlay + 复核卡：松手时以 range 最终整数序号取全分辨率记录精绘，零偏移。

import { bucketExtremes, bucketSecurity, equalStrideSample, ratioToIndex } from '../shared/bucket.js';
import { FrameGuard } from '../shared/frameGuard.js';
import { queryRecords, DAY_START_UTC, DAY_END_UTC } from '../shared/waybillData.js';
import { FLIGHTS } from '../shared/flights.js';
import { ScrubController } from './ScrubController.js';
import { renderBase, renderFreezeOverlay, clearOverlay, renderOverview, computeLayout, makeTimeScale } from './chartRenderer.js';

let liveInstances = 0;
export function replayLiveCount() {
  return liveInstances;
}

const VIEW_PRESETS = [
  { id: 'day', label: '全天', span: DAY_END_UTC - DAY_START_UTC },
  { id: '6h', label: '6小时', span: 6 * 3600e3 },
  { id: '1h', label: '1小时', span: 3600e3 },
  { id: '10m', label: '10分钟', span: 10 * 60e3 },
  { id: '1m', label: '1分钟', span: 60e3 }
];
const MIN_SPAN = 30e3;

// 内联锁形图标（不依赖 emoji 字体，保证任何本机环境下“永久落锁”语义可见）。
const LOCK_SVG =
  '<svg class="lock-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';

function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
}

class BaseLayer {
  constructor(canvas) {
    this.canvas = canvas;
    this.guard = new FrameGuard();
    this.state = null;
    this.computed = null;
    this.layout = null;
    this.worker = null;
    this.onCommitted = null;
    this._waiters = [];
    try {
      this.worker = new Worker(new URL('./bucketWorker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e) => this._onMessage(e.data);
      this.worker.onerror = () => {
        this.worker = null; // 后续请求走主线程同步兜底
      };
    } catch {
      this.worker = null;
    }
  }

  settled() {
    if (!this._latestId) return Promise.resolve();
    return new Promise((resolve) => this._waiters.push(resolve));
  }

  _resolveWaiters() {
    const ws = this._waiters.splice(0);
    ws.forEach((w) => w());
  }

  request(state) {
    this.state = state;
    const id = this.guard.begin();
    this._latestId = id;
    const bucketCount = Math.max(48, Math.round(state.width));
    if (this.worker) {
      this.worker.postMessage({
        id,
        kind: state.metric === 'security' ? 'base-security' : 'base-temp',
        records: state.records,
        start: state.view.start,
        end: state.view.end,
        bucketCount,
        legacyOverlay: state.legacyOverlay
      });
    } else {
      this._computeAndCommit(id, state);
    }
  }

  _onMessage(msg) {
    if (!msg || msg.id === undefined) return;
    if (!msg.ok) {
      if (msg.id === this.guard.latestId) this._computeAndCommit(msg.id, this.state);
      else this.guard.rejected++;
      return;
    }
    const applied = this.guard.commit(msg.id, msg, (computed) => {
      this.computed = computed;
      const result = renderBase(this.canvas, this.state, computed);
      this.layout = result.layout; // 纯布局几何（x0/plotW/...）
      this.timeScale = result.time;
    });
    if (applied) {
      this.onCommitted?.(this.layout, this.computed);
      if (msg.id === this._latestId) this._resolveWaiters();
    }
  }

  _computeAndCommit(id, state) {
    const bucketCount = Math.max(48, Math.round(state.width));
    let computed;
    if (state.metric === 'security') {
      computed = { security: bucketSecurity(state.records, { start: state.view.start, end: state.view.end, bucketCount }) };
    } else {
      const bucket = bucketExtremes(state.records, { start: state.view.start, end: state.view.end, bucketCount });
      const legacy = state.legacyOverlay ? equalStrideSample(state.records, Math.min(720, state.records.length)) : null;
      computed = { bucket, legacy };
    }
    const applied = this.guard.commit(id, computed, (c) => {
      this.computed = c;
      const result = renderBase(this.canvas, state, c);
      this.layout = result.layout;
      this.timeScale = result.time;
    });
    if (applied) {
      this.onCommitted?.(this.layout, this.computed);
      if (id === this._latestId) this._resolveWaiters();
    }
  }

  dispose() {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        /* noop */
      }
      this.worker = null;
    }
    this._resolveWaiters();
  }
}

export async function mountReplay(container, ctx) {
  const { dataset, store } = ctx;
  const recordsAll = dataset.records;
  const meta = dataset.meta;

  liveInstances++;
  const abort = new AbortController();
  const on = (target, type, fn, opts) => target.addEventListener(type, fn, { signal: abort.signal, ...opts });

  // ---------- 组件结构 ----------
  container.classList.add('rc-root');
  container.innerHTML = `
    <div class="rc-toolbar">
      <div class="rc-group" data-group="flight" role="tablist" aria-label="航班过滤"></div>
      <div class="rc-sep"></div>
      <div class="rc-group" data-group="metric">
        <button type="button" class="rc-chip is-active" data-metric="temp">温控曲线</button>
        <button type="button" class="rc-chip" data-metric="security">安检流水</button>
      </div>
      <div class="rc-sep"></div>
      <div class="rc-group" data-group="yscale">
        <button type="button" class="rc-chip is-active" data-yscale="auto">纵轴自适应</button>
        <button type="button" class="rc-chip" data-yscale="cold">冷链 2–8℃</button>
        <button type="button" class="rc-chip" data-yscale="full">全量程</button>
      </div>
      <div class="rc-sep"></div>
      <div class="rc-group rc-zoom" data-zoom-group>
        <button type="button" class="rc-zoom-step" data-zoom="out" title="拉远">−</button>
        <button type="button" class="rc-zoom-step" data-zoom="in" title="拉近">＋</button>
        ${VIEW_PRESETS.map((p) => `<button type="button" class="rc-chip rc-preset" data-preset="${p.id}">${p.label}</button>`).join('')}
      </div>
      <label class="rc-switch-label"><input type="checkbox" data-legacy /> 叠加旧版等距抽样对照</label>
    </div>
    <div class="rc-chart-wrap" data-chart-wrap>
      <canvas class="rc-base" data-base></canvas>
      <canvas class="rc-overlay" data-overlay></canvas>
      <div class="rc-cursor" data-cursor><div class="rc-tip" data-tip></div></div>
      <div class="rc-hud" data-hud>初始化…</div>
      <div class="rc-legend">
        <span><i class="dot dot-high"></i>高温尖峰</span>
        <span><i class="dot dot-low"></i>低温尖峰</span>
        <span><i class="dot dot-recheck"></i>安检待复检</span>
        <span><i class="dot dot-legacy"></i>旧法抽样(灰虚线)</span>
      </div>
    </div>
    <div class="rc-scrub-row">
      <button type="button" class="rc-play" data-play aria-label="自动回放">▶</button>
      <input type="range" class="rc-range" data-range min="0" max="0" step="1" aria-label="运单时间轴滑块" />
      <div class="rc-readout" data-readout>—</div>
    </div>
    <div class="rc-overview-wrap"><canvas class="rc-overview" data-overview-map></canvas><div class="rc-overview-hint">总览窗：拖动框体平移 / 拖两端拉手缩放 / 点击定位</div></div>
    <div class="rc-detail" data-detail>
      <div class="rc-detail-empty">拖动下方滑块，松手即定格单笔运单；也可直接在曲线上按下拖动后松手定格。</div>
    </div>
  `;

  const q = (sel) => container.querySelector(sel);
  const flightGroup = q('[data-group="flight"]');
  const chartWrap = q('[data-chart-wrap]');
  const baseCanvas = q('[data-base]');
  const overlayCanvas = q('[data-overlay]');
  const mapCanvas = q('[data-overview-map]');
  const cursorEl = q('[data-cursor]');
  const tipEl = q('[data-tip]');
  const hudEl = q('[data-hud]');
  const rangeEl = q('[data-range]');
  const readoutEl = q('[data-readout]');
  const detailEl = q('[data-detail]');
  const playBtn = q('[data-play]');
  const legacyCheck = q('[data-legacy]');

  // 航班过滤 chips
  const flightChips = [{ id: 'ALL', flightNo: '全部航班' }, ...FLIGHTS.map((f) => ({ id: f.id, flightNo: f.flightNo }))];
  for (const f of flightChips) {
    const b = el('button', 'rc-chip' + (f.id === 'ALL' ? ' is-active' : ''), f.flightNo);
    b.type = 'button';
    b.dataset.flight = f.id;
    flightGroup.appendChild(b);
  }

  // ---------- 状态 ----------
  const state = {
    flightId: 'ALL',
    metric: 'temp',
    yScale: 'auto',
    legacyOverlay: false,
    view: { start: DAY_START_UTC, end: DAY_END_UTC },
    width: 800,
    height: 360,
    dpr: Math.min(2, globalThis.devicePixelRatio || 1)
  };
  let slice = recordsAll;
  let mapGeom = null;
  let playing = false;
  let playRaf = 0;
  let playLastTs = 0;
  let hudTimer = 0;
  let baseRaf = 0;
  let resizeObs = null;

  const baseLayer = new BaseLayer(baseCanvas);

  // ---------- 游标 surface（每帧 O(1) DOM 更新） ----------
  const surface = {
    moveCursor(idx, rec) {
      cursorEl.classList.remove('is-frozen');
      if (!rec || !baseLayer.layout) {
        cursorEl.style.opacity = '0';
        return;
      }
      const time = makeTimeScale(state.view, baseLayer.layout);
      const x = time.x(rec.t);
      cursorEl.style.opacity = '1';
      cursorEl.style.transform = `translate3d(${x.toFixed(2)}px,0,0)`;
      const tipAlign = x < 110 ? 'translateX(0)' : x > state.width - 130 ? 'translateX(-100%)' : 'translateX(-50%)';
      tipEl.style.transform = tipAlign;
    },
    setTip(rec) {
      if (!rec) {
        tipEl.textContent = '';
        return;
      }
      const hot = rec.temp > meta.tempHigh || rec.temp < meta.tempLow;
      tipEl.innerHTML = `<b>${rec.waybillNo}</b><span class="rc-tip-time">${rec.clock}</span><span class="rc-tip-temp ${hot ? 'is-hot' : ''}">${rec.temp.toFixed(2)}℃</span>`;
    },
    freeze(frozen) {
      cursorEl.classList.add('is-frozen'); // 定格后由 Canvas 锚签 + 复核卡承载信息，隐藏悬浮浮签避免重叠
      renderDetail(frozen.record);
      redrawFreeze();
      updateReadout(frozen.record, frozen.index);
      syncReviewButtons(frozen.record);
    }
  };

  const controller = new ScrubController({
    getRecords: () => slice,
    surface,
    now: () => performance.now()
  });
  // 底图（含窗口/刻度变化导致的坐标变换）提交后，用同一序号把游标与定格层补到新坐标。
  baseLayer.onCommitted = () => {
    controller.paintNow(controller.index);
    if (controller.frozen) {
      cursorEl.classList.add('is-frozen'); // paintNow 会清掉该标记，按定格相位补回
      redrawFreeze();
    }
  };

  // ---------- 切片 / 控件同步 ----------
  function rebuildSlice(preferRecord) {
    slice = queryRecords(recordsAll, { flightId: state.flightId, start: state.view.start, end: state.view.end });
    rangeEl.max = String(Math.max(0, slice.length - 1));
    rangeEl.disabled = slice.length === 0;
    let idx = 0;
    if (preferRecord) {
      const found = slice.findIndex((r) => r.seq === preferRecord.seq);
      if (found >= 0) idx = found;
    } else if (controller.frozen?.record) {
      const found = slice.findIndex((r) => r.seq === controller.frozen.record.seq);
      if (found >= 0) idx = found;
    } else if (state.flightId !== 'ALL') {
      const firstAnomaly = slice.findIndex((r) => r.anomaly);
      idx = firstAnomaly >= 0 ? firstAnomaly : Math.floor(slice.length / 2);
    } else {
      // 初始：落在最严重的高温尖峰锚点
      const worst = meta.spikeAnchors.slice().sort((a, b) => b.value - a.value)[0];
      const found = slice.findIndex((r) => r.seq === worst.seq);
      idx = found >= 0 ? found : Math.floor(slice.length / 2);
    }
    rangeEl.value = String(idx);
    controller.index = idx;
    return idx;
  }

  function updateReadout(rec, idx) {
    if (!rec) {
      readoutEl.textContent = `0 / 0`;
      return;
    }
    readoutEl.innerHTML = `<span class="rc-readout-idx">${(idx + 1).toLocaleString()} / ${slice.length.toLocaleString()}</span>
      <span class="rc-readout-wb">${rec.waybillNo}</span><span>${rec.clock}</span>`;
  }

  // ---------- 底图调度（RAF 合并 + 代际） ----------
  function scheduleBase() {
    if (baseRaf) return;
    baseRaf = requestAnimationFrame(() => {
      baseRaf = 0;
      baseLayer.request({ ...state, records: slice });
      drawOverview();
    });
  }

  function redrawFreeze() {
    if (controller.frozen) {
      renderFreezeOverlay(overlayCanvas, { ...state, records: slice, lastBucket: baseLayer.computed?.bucket || null }, controller.frozen);
    } else {
      clearOverlay(overlayCanvas, state);
    }
  }

  // ---------- 总览地图 ----------
  function drawOverview() {
    const w = mapCanvas.clientWidth || chartWrap.clientWidth || 900;
    const h = mapCanvas.clientHeight || 64;
    state.dpr = state.dpr || Math.min(2, devicePixelRatio || 1);
    const bucket = bucketExtremes(
      queryRecords(recordsAll, { flightId: state.flightId, start: DAY_START_UTC, end: DAY_END_UTC }),
      { start: DAY_START_UTC, end: DAY_END_UTC, bucketCount: Math.max(64, Math.round(w)) }
    );
    mapGeom = renderOverview(mapCanvas, w, h, state.dpr, bucket, state.view, { start: DAY_START_UTC, end: DAY_END_UTC });
  }

  // ---------- 定格复核卡 ----------
  let pendingConclusion = 'CLEARED';
  let currentReview = null;

  function tempChipClass(r) {
    if (r.temp > meta.tempHigh) return 'chip chip-high';
    if (r.temp < meta.tempLow) return 'chip chip-low';
    return 'chip chip-ok';
  }

  function renderDetail(r) {
    const reviews = store.reviews.all(r.waybillNo);
    currentReview = store.reviews.latest(r.waybillNo);
    const anomalyText = r.anomaly === 'HIGH_SPIKE' ? '高温尖峰（超温）' : r.anomaly === 'LOW_SPIKE' ? '低温尖峰（冻伤风险）' : '无';
    detailEl.innerHTML = `
      <div class="rc-detail-grid">
        <div class="rc-field"><label>锁定运单号</label><div class="rc-value rc-mono" data-f-wb>${r.waybillNo}</div></div>
        <div class="rc-field"><label>航班</label><div class="rc-value">${r.flightNo} · ${r.flightId}</div></div>
        <div class="rc-field"><label>时间戳（UTC）</label><div class="rc-value rc-mono">${r.clock}</div></div>
        <div class="rc-field"><label>温度极值</label><div class="rc-value">${r.temp.toFixed(2)}℃ <span class="${tempChipClass(r)}">${r.temp > meta.tempHigh ? '超温' : r.temp < meta.tempLow ? '低温' : '正常区间'}</span></div></div>
        <div class="rc-field"><label>安检结论</label><div class="rc-value"><span class="chip ${r.sec === 'RECHECK' ? 'chip-warn' : 'chip-ok'}">${r.sec === 'RECHECK' ? '待复检' : '通过'}</span>${r.dg ? ` <span class="chip chip-dg">${r.dgClass}</span>` : ''}</div></div>
        <div class="rc-field"><label>异常尖峰</label><div class="rc-value">${anomalyText}</div></div>
        <div class="rc-field"><label>货邮重量</label><div class="rc-value">${r.loadKg} kg</div></div>
        <div class="rc-field"><label>全分辨率序号</label><div class="rc-value rc-mono">seq #${r.seq}（第 ${r.seq + 1} 条）</div></div>
      </div>
      <div class="rc-review">
        <div class="rc-review-title">温控复核结论（随复核升级可迭代，每次生成新定稿序号）</div>
        <div class="rc-review-actions">
          <div class="rc-seg" data-review-seg>
            <button type="button" data-conclusion="PENDING_RECHECK">待复检</button>
            <button type="button" data-conclusion="CLEARED" class="is-active">复核合格</button>
            <button type="button" data-conclusion="OVER_TEMP_CONFIRMED">超温确认</button>
          </div>
          <button type="button" class="rc-btn rc-btn-primary" data-register-review>登记复核版本 · 生成定稿序号</button>
          <button type="button" class="rc-btn rc-btn-release" data-handoff>锁定并送往舱位放行端 →</button>
        </div>
        <div class="rc-review-history" data-review-history></div>
      </div>`;

    // 默认结论跟随记录性质
    pendingConclusion = r.anomaly ? 'PENDING_RECHECK' : 'CLEARED';
    syncReviewButtons(r);

    q('[data-review-seg]')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-conclusion]');
      if (!btn) return;
      pendingConclusion = btn.dataset.conclusion;
      detailEl.querySelectorAll('[data-review-seg] button').forEach((b) => b.classList.toggle('is-active', b === btn));
    });
    q('[data-register-review]')?.addEventListener('click', () => {
      const v = store.registerReview(r.waybillNo, pendingConclusion);
      currentReview = v;
      syncReviewButtons(r); // 登记后刷新版本历史并启用「送往放行端」
      hudFlash(`已登记复核 ${r.waybillNo} R${v.rev} · 定稿序号 ${v.finalSeq}`);
    });
    q('[data-handoff]')?.addEventListener('click', () => {
      const rv = store.reviews.latest(r.waybillNo);
      if (!rv) {
        hudFlash('请先登记温控复核结论与定稿序号');
        return;
      }
      store.handoffTicket(r, rv);
      ctx.onHandoff?.(r, rv);
    });
    renderReviewHistory(r.waybillNo);
  }

  function renderReviewHistory(wb) {
    const box = q('[data-review-history]');
    if (!box) return;
    const versions = store.reviews.all(wb);
    if (!versions.length) {
      box.innerHTML = `<span class="rc-hint">尚无复核版本；登记后可送往放行端签单。</span>`;
      return;
    }
    box.innerHTML = versions
      .map(
        (v) =>
          `<span class="rc-rev-tag ${v.conclusion === 'CLEARED' ? 'is-clear' : v.conclusion === 'OVER_TEMP_CONFIRMED' ? 'is-bad' : 'is-pending'}">R${v.rev} · ${conclusionText(v.conclusion)} · <b>${v.finalSeq}</b>${LOCK_SVG}</span>`
      )
      .join('');
  }

  function syncReviewButtons(r) {
    const seg = q('[data-review-seg]');
    if (!seg) return;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.conclusion === pendingConclusion));
    const handoffBtn = q('[data-handoff]');
    if (handoffBtn) handoffBtn.disabled = !store.reviews.latest(r.waybillNo);
    renderReviewHistory(r.waybillNo);
  }

  function conclusionText(c) {
    return c === 'CLEARED' ? '复核合格' : c === 'OVER_TEMP_CONFIRMED' ? '超温确认' : '待复检';
  }

  let flashTimer = 0;
  function hudFlash(msg) {
    hudEl.textContent = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      const s = controller.frameStats();
      hudEl.textContent = `拖动帧 P95 ${s.p95.toFixed(2)}ms · 帧均 ${s.avg.toFixed(2)}ms · 累计 ${s.totalFrames} 帧 · 切片 ${slice.length.toLocaleString()} 点`;
    }, 1800);
  }

  // ---------- 工具栏事件 ----------
  flightGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-flight]');
    if (!btn) return;
    state.flightId = btn.dataset.flight;
    flightGroup.querySelectorAll('.rc-chip').forEach((b) => b.classList.toggle('is-active', b === btn));
    const keep = controller.frozen?.record;
    rebuildSlice(keep);
    rangeEl.value = String(controller.index);
    controller.paintNow(controller.index);
    controller.release?.(null); // 不改变定格身份？—— 过滤后重新定格当前序号
    scheduleBase();
  });

  container.querySelector('[data-group="metric"]').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-metric]');
    if (!btn) return;
    state.metric = btn.dataset.metric;
    container.querySelectorAll('[data-group="metric"] .rc-chip').forEach((b) => b.classList.toggle('is-active', b === btn));
    q('[data-group="yscale"]').style.opacity = state.metric === 'temp' ? '1' : '0.45';
    scheduleBase();
    redrawFreeze();
  });

  container.querySelector('[data-group="yscale"]').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-yscale]');
    if (!btn) return;
    state.yScale = btn.dataset.yscale;
    container.querySelectorAll('[data-group="yscale"] .rc-chip').forEach((b) => b.classList.toggle('is-active', b === btn));
    scheduleBase();
    redrawFreeze();
  });

  legacyCheck.addEventListener('change', () => {
    state.legacyOverlay = legacyCheck.checked;
    scheduleBase();
  });

  // ---------- 缩放 ----------
  function zoomAround(centerT, factor) {
    const fullSpan = DAY_END_UTC - DAY_START_UTC;
    let span = clampSpan((state.view.end - state.view.start) * factor);
    span = Math.min(fullSpan, Math.max(MIN_SPAN, span));
    let start = centerT - (centerT - state.view.start) * (span / (state.view.end - state.view.start));
    let end = start + span;
    if (start < DAY_START_UTC) {
      end += DAY_START_UTC - start;
      start = DAY_START_UTC;
    }
    if (end > DAY_END_UTC) {
      start -= end - DAY_END_UTC;
      end = DAY_END_UTC;
    }
    start = Math.max(DAY_START_UTC, start);
    state.view = { start, end };
    afterViewChange();
  }
  function clampSpan(v) {
    return Math.max(MIN_SPAN, Math.min(DAY_END_UTC - DAY_START_UTC, v));
  }
  function setPreset(id) {
    const p = VIEW_PRESETS.find((x) => x.id === id);
    if (!p) return;
    const center = controller.frozen?.record?.t ?? (state.view.start + state.view.end) / 2;
    const span = Math.min(p.span, DAY_END_UTC - DAY_START_UTC);
    let start = center - span / 2;
    let end = center + span / 2;
    if (start < DAY_START_UTC) {
      end += DAY_START_UTC - start;
      start = DAY_START_UTC;
    }
    if (end > DAY_END_UTC) {
      start -= end - DAY_END_UTC;
      end = DAY_END_UTC;
    }
    state.view = { start: Math.max(DAY_START_UTC, start), end: Math.min(DAY_END_UTC, end) };
    afterViewChange();
  }
  function afterViewChange() {
    const keep = controller.frozen?.record;
    rebuildSlice(keep);
    rangeEl.value = String(controller.index);
    controller.paintNow(controller.index);
    scheduleBase();
    redrawFreeze();
  }

  q('[data-zoom="in"]').addEventListener('click', () => zoomAround((state.view.start + state.view.end) / 2, 0.5));
  q('[data-zoom="out"]').addEventListener('click', () => zoomAround((state.view.start + state.view.end) / 2, 2));
  container.querySelectorAll('[data-preset]').forEach((b) =>
    b.addEventListener('click', () => setPreset(b.dataset.preset))
  );

  chartWrap.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = baseCanvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const time = baseLayer.layout ? makeTimeScale(state.view, baseLayer.layout) : makeTimeScale(state.view, computeLayout(state.width, state.height));
      const tAt = state.view.start + time.xToRatio(x) * (state.view.end - state.view.start);
      zoomAround(tAt, e.deltaY < 0 ? 0.8 : 1.25);
    },
    { passive: false, signal: abort.signal }
  );

  // ---------- 曲线直接按下拖动 / 松手定格（与滑块同一映射） ----------
  let chartDrag = null;
  chartWrap.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.rc-zoom') || e.target.closest('.rc-hud') || e.target.closest('.rc-legend')) return;
    const rect = baseCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const time = baseLayer.layout ? makeTimeScale(state.view, baseLayer.layout) : makeTimeScale(state.view, computeLayout(state.width, state.height));
    const idx = ratioToIndex(time.xToRatio(x), slice.length);
    chartDrag = { pointerId: e.pointerId };
    chartWrap.setPointerCapture?.(e.pointerId);
    rangeEl.value = String(idx);
    controller.onRangeInput(idx);
    controller.paintNow(idx);
  });
  chartWrap.addEventListener('pointermove', (e) => {
    if (!chartDrag || e.pointerId !== chartDrag.pointerId) return;
    const rect = baseCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const time = baseLayer.layout ? makeTimeScale(state.view, baseLayer.layout) : makeTimeScale(state.view, computeLayout(state.width, state.height));
    const idx = ratioToIndex(time.xToRatio(x), slice.length);
    rangeEl.value = String(idx);
    controller.paintNow(idx);
  });
  const endChartDrag = (e) => {
    if (!chartDrag) return;
    chartDrag = null;
    const idx = Number(rangeEl.value);
    controller.release(idx);
  };
  chartWrap.addEventListener('pointerup', endChartDrag);
  chartWrap.addEventListener('pointercancel', endChartDrag);

  // ---------- 滑块事件（高频输入 RAF 合并；change/松手精确定格） ----------
  rangeEl.addEventListener('input', () => controller.onRangeInput(Number(rangeEl.value)));
  rangeEl.addEventListener('change', () => controller.release(Number(rangeEl.value)));
  rangeEl.addEventListener('pointerup', () => {
    // 兜底：部分浏览器 change 略晚于 pointerup；以最终值立即定格一次（幂等）
    queueMicrotask(() => controller.release(Number(rangeEl.value)));
  });

  // ---------- 自动回放 ----------
  playBtn.addEventListener('click', () => {
    playing = !playing;
    playBtn.textContent = playing ? '⏸' : '▶';
    playBtn.classList.toggle('is-playing', playing);
    if (playing) {
      playLastTs = 0;
      const tick = (ts) => {
        if (!playing) return;
        const dt = playLastTs ? Math.min(64, ts - playLastTs) : 16;
        playLastTs = ts;
        const step = Math.max(1, Math.round((slice.length / 26000) * dt)); // 约 26s 扫完当前切片
        let idx = controller.index + step;
        if (idx >= slice.length - 1) {
          idx = slice.length - 1;
          playing = false;
          playBtn.textContent = '▶';
          playBtn.classList.remove('is-playing');
        }
        rangeEl.value = String(idx);
        controller.paintNow(idx);
        playRaf = requestAnimationFrame(tick);
      };
      playRaf = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(playRaf);
    }
  });

  // ---------- 总览地图交互（平移 / 缩放窗口） ----------
  let mapDrag = null;
  function mapXToTime(clientX) {
    const rect = mapCanvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const w = rect.width;
    return { x, t: DAY_START_UTC + (x / w) * (DAY_END_UTC - DAY_START_UTC) };
  }
  mapCanvas.addEventListener('pointerdown', (e) => {
    const { x, t } = mapXToTime(e.clientX);
    mapCanvas.setPointerCapture?.(e.pointerId);
    let mode = 'pan';
    if (mapGeom) {
      if (Math.abs(x - mapGeom.wx0) < 10) mode = 'left';
      else if (Math.abs(x - mapGeom.wx1) < 10) mode = 'right';
      else if (x < mapGeom.wx0 || x > mapGeom.wx1) {
        // 点击空白：窗口中心跳到该时刻
        const span = state.view.end - state.view.start;
        state.view = { start: clampTime(t - span / 2), end: clampTime(t + span / 2, true) };
        afterViewChange();
        mapDrag = { mode: 'pan', lastX: x };
        return;
      }
    }
    mapDrag = { mode, lastX: x, view0: { ...state.view } };
  });
  mapCanvas.addEventListener('pointermove', (e) => {
    if (!mapDrag) return;
    const { x } = mapXToTime(e.clientX);
    const rect = mapCanvas.getBoundingClientRect();
    const dt = ((x - mapDrag.lastX) / rect.width) * (DAY_END_UTC - DAY_START_UTC);
    mapDrag.lastX = x;
    const v0 = mapDrag.view0;
    if (mapDrag.mode === 'pan') {
      let s = v0.start + dt;
      let en = v0.end + dt;
      const span = v0.end - v0.start;
      if (s < DAY_START_UTC) {
        en += DAY_START_UTC - s;
        s = DAY_START_UTC;
      }
      if (en > DAY_END_UTC) {
        s -= en - DAY_END_UTC;
        en = DAY_END_UTC;
      }
      state.view = { start: s, end: en };
    } else if (mapDrag.mode === 'left') {
      state.view = { start: Math.min(v0.start + dt, v0.end - MIN_SPAN), end: v0.end };
      if (state.view.start < DAY_START_UTC) state.view.start = DAY_START_UTC;
    } else if (mapDrag.mode === 'right') {
      state.view = { start: v0.start, end: Math.max(v0.end + dt, v0.start + MIN_SPAN) };
      if (state.view.end > DAY_END_UTC) state.view.end = DAY_END_UTC;
    }
    scheduleBase();
    redrawFreeze();
  });
  const endMapDrag = () => {
    if (mapDrag) {
      mapDrag = null;
      rebuildSlice(controller.frozen?.record);
      rangeEl.value = String(controller.index);
      controller.paintNow(controller.index);
    }
  };
  mapCanvas.addEventListener('pointerup', endMapDrag);
  mapCanvas.addEventListener('pointercancel', endMapDrag);
  function clampTime(t, isEnd) {
    const span = state.view.end - state.view.start;
    if (isEnd) return Math.min(DAY_END_UTC, Math.max(DAY_START_UTC + MIN_SPAN, t));
    return Math.max(DAY_START_UTC, Math.min(DAY_END_UTC - MIN_SPAN, t));
  }

  // ---------- 尺寸自适应 ----------
  function resize() {
    const w = chartWrap.clientWidth;
    const h = chartWrap.clientHeight;
    if (w > 10 && h > 10) {
      state.width = w;
      state.height = h;
      state.dpr = Math.min(2, globalThis.devicePixelRatio || 1);
      scheduleBase();
      redrawFreeze();
    }
    drawOverview();
  }
  resizeObs = new ResizeObserver(() => resize());
  resizeObs.observe(chartWrap);
  // 总览画布宽度由 CSS 100% 跟随容器，chartWrap 尺寸变化时 resize() 会重绘总览；
  // 不直接 observe mapCanvas，避免其缓冲区/样式尺寸与 RO 形成反馈循环。

  // ---------- 性能 HUD ----------
  hudTimer = setInterval(() => {
    const s = controller.frameStats();
    const p95Class = s.p95 <= 16 ? 'is-good' : 'is-bad';
    hudEl.innerHTML = `拖动帧 <b class="${p95Class}">P95 ${s.p95.toFixed(2)}ms</b> / P50 ${s.p50.toFixed(2)} / max ${s.max.toFixed(2)} · 帧样本 ${s.ring} · 切片 ${slice.length.toLocaleString()} 点 · 桶 ${baseLayer.computed?.bucket?.buckets?.length || baseLayer.computed?.security?.buckets?.length || 0}`;
  }, 500);

  // ---------- 初始定位到最严重尖峰并自动定格 ----------
  const initialIdx = rebuildSlice(null);
  rangeEl.value = String(initialIdx);
  controller.paintNow(initialIdx);
  controller.release(initialIdx);
  scheduleBase();
  drawOverview();
  resize();
  // 等首帧底图栅格化完成，坐标尺度就绪后把游标补位（onCommitted 也会补一次）。
  await new Promise((r) => requestAnimationFrame(r));
  await baseLayer.settled().catch(() => {});
  controller.paintNow(controller.index);

  // ---------- 对外联查 API ----------
  const api = {
    root: container,
    range: rangeEl,
    cursor: cursorEl,
    tip: tipEl,
    hud: hudEl,
    controller,
    base: baseLayer,
    getState: () => ({ ...state, sliceLength: slice.length, frozen: controller.frozen }),
    getFrozen: () => controller.frozen,
    getSlice: () => slice,
    getRecordAt: (i) => {
      const n = slice.length;
      const idx = Math.max(0, Math.min(n - 1, Math.trunc(Number(i) || 0)));
      return slice[idx] || null;
    },
    frameStats: () => controller.frameStats(),
    // 真实帧体基准：走与拖动完全相同的 paintNow -> surface（含 DOM transform / 浮签 innerHTML）
    benchFrames(n = 2000) {
      controller.frameMs.length = 0;
      controller.totalFrames = 0;
      for (let i = 0; i < n; i++) controller.paintNow((i * 7919) % Math.max(1, slice.length));
      return controller.frameStats();
    },
    async waitBase() {
      scheduleBase();
      await new Promise((r) => requestAnimationFrame(r));
      await baseLayer.settled();
      await new Promise((r) => setTimeout(r, 30));
    },
    setFlight(id) {
      flightGroup.querySelector(`[data-flight="${id}"]`)?.click();
    },
    setMetric(m) {
      container.querySelector(`[data-metric="${m}"]`)?.click();
    },
    setYScale(m) {
      container.querySelector(`[data-yscale="${m}"]`)?.click();
    },
    setLegacy(v) {
      legacyCheck.checked = v;
      legacyCheck.dispatchEvent(new Event('change', { bubbles: true }));
    },
    setPreset(id) {
      setPreset(id);
    },
    // 真实控件路径：设置 range 值并派发 input/change（与用户拖动同一条代码路径）
    async scrubRangeValue(value) {
      rangeEl.value = String(value);
      rangeEl.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(r));
      rangeEl.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(r));
      return controller.frozen;
    },
    guardStats() {
      return { latest: baseLayer.guard.latestId, committed: baseLayer.guard.committedId, rejected: baseLayer.guard.rejected };
    },
    // 代际防护自检：两个慢任务乱序提交，只有最新一代允许落盘
    async guardSelfTest() {
      const g = new FrameGuard();
      const log = [];
      const idOld = g.begin();
      const idNew = g.begin();
      const pOld = Promise.resolve().then(() => g.commit(idOld, 'OLD', (v) => log.push(v)));
      const pNew = Promise.resolve().then(() => g.commit(idNew, 'NEW', (v) => log.push(v)));
      await Promise.all([pOld, pNew]);
      return { log, rejected: g.rejected, committed: g.committedId };
    }
  };

  function dispose() {
    liveInstances--;
    abort.abort();
    clearInterval(hudTimer);
    cancelAnimationFrame(baseRaf);
    cancelAnimationFrame(playRaf);
    playing = false;
    resizeObs?.disconnect();
    controller.dispose();
    baseLayer.dispose();
    container.innerHTML = '';
    container.classList.remove('rc-root');
  }

  return { dispose, api };
}
