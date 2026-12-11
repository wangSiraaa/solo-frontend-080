// 高频滑块控制器（无 DOM 依赖，可在 Node 联查中注入手动 RAF 做帧耗与零漂移验证）。
//
// 零漂移的唯一真相链：
//   range.value（整数切片序号） -> getRecords()[index] -> 游标/浮签/定格卡片/放行载荷
// 拖动中的每一帧与松手定格走同一个 _paintFrame，松手时取消尚未执行的合并帧并同步补绘，
// 因此定格运单号与时间戳与滑块最终位置严丝合缝，不存在第二套抽样/吸附网格。

export class ScrubController {
  constructor({ getRecords, surface, raf, cancelRaf, now, perfRing = 240 } = {}) {
    this.getRecords = getRecords || (() => []);
    this.surface = surface || {};
    this._raf = raf || (typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : null);
    this._cancelRaf = cancelRaf || (typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : null);
    this.now = now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.perfRing = perfRing;
    this.index = 0;
    this.pendingIndex = null;
    this.rafId = 0;
    this.frozen = null;
    this.freezeToken = 0;
    this.frameMs = [];
    this.totalFrames = 0;
    this.scheduledDropped = 0;
  }

  _schedule() {
    if (this.rafId || !this._raf) return;
    this.rafId = this._raf(() => this._flush());
  }

  _flush() {
    this.rafId = 0;
    if (this.pendingIndex === null) return;
    const idx = this.pendingIndex;
    this.pendingIndex = null;
    this.paintNow(idx);
  }

  clampIndex(value) {
    const n = this.getRecords().length;
    if (n <= 0) return 0;
    return Math.max(0, Math.min(n - 1, Math.trunc(Number(value) || 0)));
  }

  // range 的 input 事件：高频到达，RAF 合并（同一帧内只保留最后一个序号）。
  onRangeInput(value) {
    const idx = this.clampIndex(value);
    this.pendingIndex = idx;
    this._schedule();
  }

  // 直接同步绘制一帧（图表点击 / 自动播放 / 联查基准使用）。
  paintNow(value) {
    const idx = this.clampIndex(value);
    const t0 = this.now();
    const record = this.getRecords()[idx] || null;
    this.index = idx;
    this.surface.moveCursor?.(idx, record);
    this.surface.setTip?.(record, idx);
    const ms = this.now() - t0;
    this.totalFrames++;
    this.frameMs.push(ms);
    if (this.frameMs.length > this.perfRing) this.frameMs.shift();
    return { index: idx, record, frameMs: ms };
  }

  // range 的 change / 指针松手：取消在途合并帧，以控件最终值同步定格。
  release(value) {
    if (this.rafId && this._cancelRaf) {
      this._cancelRaf(this.rafId);
      this.rafId = 0;
    }
    this.pendingIndex = null;
    const idx = value === undefined || value === null ? this.index : this.clampIndex(value);
    this.paintNow(idx);
    this.freezeToken += 1;
    const record = this.getRecords()[idx] || null;
    this.frozen = Object.freeze({ index: idx, record, token: this.freezeToken, at: this.now() });
    this.surface.freeze?.(this.frozen);
    return this.frozen;
  }

  // 供联查：把排队帧立即冲刷（注入手动 RAF 时使用）。
  flushQueued() {
    if (this.rafId) {
      this._flush();
    }
  }

  frameStats() {
    const a = this.frameMs.slice().sort((x, y) => x - y);
    const p = (q) => (a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : 0);
    const sum = this.frameMs.reduce((s, v) => s + v, 0);
    return {
      count: this.totalFrames,
      ring: this.frameMs.length,
      avg: a.length ? sum / a.length : 0,
      p50: p(0.5),
      p95: p(0.95),
      p99: p(0.99),
      max: a.length ? a[a.length - 1] : 0
    };
  }

  dispose() {
    if (this.rafId && this._cancelRaf) this._cancelRaf(this.rafId);
    this.rafId = 0;
    this.pendingIndex = null;
  }
}
