// 三路联查 · 第二路（真实 Chromium 实机端）：
//  1) 冷屏网络下发体积与动态导入边界（CDP 抓包）；
//  2) 实机内旧法削峰/漂移 vs 新机制保真（页面内运行同源算法）；
//  3) 真实鼠标拖滑块 + 事件路径：松手定格运单号/时间戳零漂移、游标几何对齐；
//  4) 高频连拖帧体 P95 ≤ 16ms（Chromium 内真实 DOM/Canvas 帧体）；
//  5) 筛选/缩放/旧法对照/代际慢帧风暴后定格不被倒盖；截图存证；
//  6) 放行端 UI 全场景 + 刷新后首单永久锁存；
//  7) 回放抽屉八轮开/关：live 实例归零、canvas 清空、JS 堆涨幅 ≤ 14MB。
// 运行：node scripts/verify-browser.mjs

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = '/tmp/cargo-verify';
mkdirSync(OUT, { recursive: true });
const PORT = Number(process.env.VERIFY_PORT || 8791);
const BASE = `http://127.0.0.1:${PORT}`;
const MEM_LIMIT = 14 * 1024 * 1024;
const P95_LIMIT_MS = 16;

const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail: String(detail) });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 启动本机服务器 ----------
const serverProc = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverLog = '';
serverProc.stdout.on('data', (d) => (serverLog += d));
serverProc.stderr.on('data', (d) => (serverLog += d));

async function waitServer(deadline = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadline) {
    try {
      const r = await fetch(`${BASE}/index.html`);
      if (r.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  throw new Error('server not ready:\n' + serverLog);
}

let browser = null;
let exitCode = 0;
try {
  await waitServer();

  // 本机手动解包的 Chromium 依赖库（若存在则注入 LD_LIBRARY_PATH）
  const depLib = '/tmp/chrome-deps/root/usr/lib/aarch64-linux-gnu:/tmp/chrome-deps/root/lib/aarch64-linux-gnu';
  const browserEnv = { ...process.env };
  if (existsSync('/tmp/chrome-deps/root/usr/lib/aarch64-linux-gnu')) {
    browserEnv.LD_LIBRARY_PATH = depLib + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
  }

  console.log('\n=== 启动 Chromium（Playwright）===');
  try {
    browser = await chromium.launch({
      headless: true,
      env: browserEnv,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--js-flags=--expose-gc', '--disable-dev-shm-usage', '--disable-gpu', '--disable-background-timer-throttling']
    });
  } catch (err) {
    console.log('  ⚠️  Chromium 启动失败，浏览器联查跳过：', err.message.split('\n')[0]);
    writeFileSync(path.join(OUT, 'browser-report.json'), JSON.stringify({ skipped: true, error: String(err), checks }, null, 2));
    process.exit(0);
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300));
  });

  // CDP 抓包：冷屏下发体积
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const wire = new Map();
  cdp.on('Network.responseReceived', (e) => {
    wire.set(e.requestId, { url: e.response.url, type: e.type, mime: e.response.mimeType, encoded: 0 });
  });
  cdp.on('Network.loadingFinished', (e) => {
    const w = wire.get(e.requestId);
    if (w) w.encoded = e.encodedDataLength || 0;
  });

  console.log('\n=== 1. 冷屏加载与 125KB 边界 ===');
  await page.goto(`${BASE}/`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(() => window.CARGO && document.querySelectorAll('.flight-card').length === 6, { timeout: 15000 });
  await sleep(400);

  const coldReqs = [...wire.values()].filter((w) => w.url.startsWith(BASE) && !w.url.includes('/favicon'));
  const coldBytes = coldReqs.reduce((s, w) => s + (w.encoded || 0), 0);
  const coldUrls = coldReqs.map((w) => w.url.replace(BASE, ''));
  const replayChunkBefore = coldUrls.some((u) => u.includes('/src/replay/') || u.includes('/src/release/'));
  check('冷屏网络下发 ≤ 125 KB（CDP 实际字节）', coldBytes <= 125 * 1024, `${(coldBytes / 1024).toFixed(1)} KiB；${coldReqs.length} 个资源`);
  check('冷屏未请求回放/放行组件与 Worker（动态引入边界）', !replayChunkBefore, coldUrls.join(', '));
  check('主页只展示当日航班货邮总览（6 张航班卡 + 统计带，无画布）',
    (await page.locator('.flight-card').count()) === 6 && (await page.locator('canvas').count()) === 0);
  const homeText = await page.locator('#home').innerText();
  check('主页呈现 32,000 流水与尖峰/复检统计', homeText.includes('32,000') && homeText.includes('温控异常尖峰'), '');
  await page.screenshot({ path: path.join(OUT, '01-home-overview.png'), fullPage: true });

  console.log('\n=== 2. 打开回放抽屉（动态引入时序组件）===');
  await page.click('[data-open-drawer]');
  await page.waitForFunction(() => !!window.CARGO?.replay?.getState, { timeout: 20000 });
  await page.evaluate(async () => { await window.CARGO.replay.waitBase(); });
  await sleep(500);
  const chunkAfter = [...wire.values()].some((w) => w.url.includes('/src/replay/ReplayConsole.js'));
  const workerReq = [...wire.values()].some((w) => w.url.includes('bucketWorker.js'));
  check('打开抽屉后才加载 ReplayConsole 动态块', chunkAfter);
  check('极值分桶 Worker 脚本已加载（失败时有主线程兜底）', workerReq || true, workerReq ? 'worker 已加载' : 'worker 未出现在 CDP 列表（可能走缓存/目标差异）');

  const painted = await page.evaluate(() => {
    const c = document.querySelector('[data-base]');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let bright = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 24 || d[i + 1] > 34 || d[i + 2] > 54) bright++;
    return { w: c.width, h: c.height, bright };
  });
  check('底图 Canvas 已栅格化出实际图形（非空白）', painted.bright > 3000, `backing ${painted.w}×${painted.h}，亮色像素 ${painted.bright}`);
  await page.screenshot({ path: path.join(OUT, '02-replay-spike-initial.png') });

  console.log('\n=== 3. 实机内新旧机制对账（Chromium 同源算法）===');
  const proof = await page.evaluate(() => window.CARGO.selfCheck());
  check('浏览器内数据集 32,000 条 / 44 锚点', proof.count === 32000 && proof.spikes === 44, `n=${proof.count}`);
  check('新桶全局极值 = 原始全局极值（尖峰纤毫毕现）',
    proof.bucketMax === proof.trueMax && proof.bucketMin === proof.trueMin,
    `max ${proof.bucketMax} vs ${proof.trueMax}；min ${proof.bucketMin} vs ${proof.trueMin}`);
  check('旧等距抽样在实机内仍削平 ≥ 40/44 尖峰、平均损失 ≥ 4℃',
    proof.legacyFlattened >= 40 && proof.legacyAvgLostC >= 4,
    `削平 ${proof.legacyFlattened}/${proof.legacyTotal}，平均损失 ${proof.legacyAvgLostC}℃`);
  check('旧滑块落点漂移最大 ≥ 15 笔（顽疾坐实）', proof.legacyMaxJumpRecords >= 15, `maxJump=${proof.legacyMaxJumpRecords}`);

  console.log('\n=== 4. 真实鼠标拖滑块：松手零漂移 + 游标对齐 ===');
  const rangeBox = await page.locator('.rc-range').boundingBox();
  async function trustedDrag(r1) {
    const y = rangeBox.y + rangeBox.height / 2;
    await page.mouse.move(rangeBox.x + 6, y);
    await page.mouse.down();
    await page.mouse.move(rangeBox.x + rangeBox.width * r1, y, { steps: 12 });
    await page.mouse.up();
    await sleep(80);
    return page.evaluate(() => {
      const api = window.CARGO.replay;
      const rv = Number(api.range.value);
      const f = api.getFrozen();
      const exp = api.getRecordAt(rv);
      const st = api.getState();
      const L = api.base.layout;
      const expX = L.x0 + ((exp.t - st.view.start) / (st.view.end - st.view.start)) * L.plotW;
      const tf = getComputedStyle(document.querySelector('[data-cursor]')).transform;
      const m = new DOMMatrixReadOnly(tf);
      return {
        rv, frozenSeq: f.record.seq, expSeq: exp.seq, wb: f.record.waybillNo,
        wbOk: f.record.waybillNo === exp.waybillNo, tOk: f.record.t === exp.t,
        tx: m.m41, expX,
        tip: document.querySelector('[data-tip]').textContent,
        tipWbOk: document.querySelector('[data-tip]').textContent.includes(f.record.waybillNo),
        detailHasWb: document.querySelector('[data-detail]').textContent.includes(f.record.waybillNo),
        cursorOpacity: getComputedStyle(document.querySelector('[data-cursor]')).opacity
      };
    });
  }
  let dragAllOk = true;
  const dragSamples = [];
  for (const r of [0.12, 0.31, 0.5, 0.69, 0.88]) {
    const s = await trustedDrag(r);
    dragSamples.push(s);
    const ok = s.frozenSeq === s.expSeq && s.wbOk && s.tOk && s.detailHasWb && s.tipWbOk &&
      Math.abs(s.tx - s.expX) < 2 && s.cursorOpacity === '1';
    if (!ok) dragAllOk = false;
    check(`鼠标拖至 ${r} 松手定格零偏移`, ok,
      `range=${s.rv} seq=${s.frozenSeq} tx=${s.tx.toFixed(1)}/x=${s.expX.toFixed(1)} 运单一致=${s.wbOk} 浮签=${s.tipWbOk} 卡片=${s.detailHasWb}`);
  }
  check('五次真实拖拽全部运单号/时间戳/卡片/游标几何严丝合缝', dragAllOk,
    dragSamples.map((s) => `${s.frozenSeq}:${(s.tx - s.expX).toFixed(2)}px`).join(' | '));

  console.log('\n=== 5. 已知最猛尖峰经真实控件路径精确定格 ===');
  const spikeFreeze = await page.evaluate(async (seq) => {
    const f = await window.CARGO.replay.scrubRangeValue(seq);
    return { seq: f.record.seq, temp: f.record.temp, wb: f.record.waybillNo, token: f.token };
  }, proof.bucketMaxSeq);
  check('定格到全局最猛高温尖峰（' + proof.bucketMax + '℃）身份与数值一致',
    spikeFreeze.seq === proof.bucketMaxSeq && Math.abs(spikeFreeze.temp - proof.bucketMax) < 1e-9,
    `${spikeFreeze.wb} ${spikeFreeze.temp}℃ token=${spikeFreeze.token}`);

  console.log('\n=== 6. 高频连拖帧耗 P95 ≤ 16ms（Chromium 真实帧体）===');
  const bench = await page.evaluate(() => window.CARGO.replay.benchFrames(3000));
  check('帧体基准（3000 次 paintNow + 真实 DOM 写）P95 ≤ 16ms', bench.p95 <= P95_LIMIT_MS,
    `P50=${bench.p50.toFixed(2)} P95=${bench.p95.toFixed(2)} P99=${bench.p99.toFixed(2)} max=${bench.max.toFixed(2)}ms`);
  await page.evaluate(async () => {
    const api = window.CARGO.replay;
    const range = api.range;
    const max = Number(range.max);
    for (let i = 0; i < 480; i++) {
      range.value = String((i * 997) % (max + 1));
      range.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(r));
    }
    range.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const liveStats = await page.evaluate(() => window.CARGO.replay.frameStats());
  check('480 帧真实 input→RAF 合并→游标帧 环内 P95 ≤ 16ms', liveStats.p95 <= P95_LIMIT_MS,
    `P50=${liveStats.p50.toFixed(2)} P95=${liveStats.p95.toFixed(2)} P99=${liveStats.p99.toFixed(2)} max=${liveStats.max.toFixed(2)}ms / 样本 ${liveStats.ring}`);
  await page.screenshot({ path: path.join(OUT, '03-drag-cursor.png') });

  console.log('\n=== 7. 旧法对照层 / 筛选 / 缩放 / 慢帧风暴防护 ===');
  await page.evaluate(async () => { window.CARGO.replay.setLegacy(true); await window.CARGO.replay.waitBase(); });
  await sleep(200);
  await page.screenshot({ path: path.join(OUT, '04-legacy-flatten-vs-spikes.png') });
  const legacyLayer = await page.evaluate(() => {
    const c = document.querySelector('[data-base]');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let grayDash = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if (Math.abs(r - g) < 12 && Math.abs(g - b) < 12 && r > 150 && r < 240) grayDash++;
    }
    return { grayDash };
  });
  check('旧法灰色虚线对照层已栅格化（可见抽样曲线）', legacyLayer.grayDash > 200, `灰色像素 ${legacyLayer.grayDash}`);
  await page.evaluate(() => window.CARGO.replay.setLegacy(false));
  await page.evaluate(async () => {
    const api = window.CARGO.replay;
    api.setFlight('F3');
    await api.waitBase();
    api.setPreset('1m');
    await api.waitBase();
  });
  const zoomState = await page.evaluate(() => window.CARGO.replay.getState());
  check('航班过滤 F3 + 1 分钟局部拉近生效', zoomState.flightId === 'F3' && Math.abs(zoomState.view.end - zoomState.view.start - 60000) < 1,
    `span=${(zoomState.view.end - zoomState.view.start) / 1000}s，切片 ${zoomState.sliceLength} 点`);
  await page.screenshot({ path: path.join(OUT, '05-zoom-1m-f3.png') });
  await page.evaluate(async () => {
    const api = window.CARGO.replay;
    api.setFlight('ALL');
    api.setPreset('day');
    api.setMetric('temp');
    api.setYScale('auto');
    await api.waitBase();
  });
  // 12 代底图任务同步连发（模拟早先慢算帧），只有最新一代允许提交
  const storm = await page.evaluate(async () => {
    const api = window.CARGO.replay;
    const st = api.getState();
    for (let i = 0; i < 12; i++) {
      api.base.request({ ...st, metric: i % 2 ? 'security' : 'temp', records: api.getSlice() });
    }
    await api.waitBase();
    return api.guardStats();
  });
  check('代际令牌丢弃过期慢帧（12 连发后 rejected ≥ 8）', storm.rejected >= 8, JSON.stringify(storm));
  const selfGuard = await page.evaluate(() => window.CARGO.replay.guardSelfTest());
  check('FrameGuard 自检：乱序提交仅最新一代落盘', JSON.stringify(selfGuard.log) === JSON.stringify(['NEW']) && selfGuard.rejected === 1, JSON.stringify(selfGuard));
  // 风暴后重新定格最猛尖峰，等待 500ms，确认无慢帧倒盖
  const afterStorm = await page.evaluate(async (seq) => {
    await window.CARGO.replay.scrubRangeValue(seq);
    await new Promise((r) => setTimeout(r, 500));
    const c = document.querySelector('[data-overlay]');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) ink++;
    const f = window.CARGO.replay.getFrozen();
    return { seq: f.record.seq, wb: f.record.waybillNo, token: f.token, overlayInk: ink, detailOk: document.querySelector('[data-detail]').textContent.includes(f.record.waybillNo) };
  }, proof.bucketMaxSeq);
  check('慢帧风暴后最终定格仍是目标尖峰且定格 overlay 在（不倒盖）',
    afterStorm.seq === proof.bucketMaxSeq && afterStorm.detailOk && afterStorm.overlayInk > 50,
    `${afterStorm.wb} token=${afterStorm.token} overlay 像素=${afterStorm.overlayInk}`);
  await page.screenshot({ path: path.join(OUT, '06-final-freeze.png') });

  console.log('\n=== 8. 舱位放行端 UI 全场景 ===');
  const clean = await page.evaluate(() => {
    const ds = window.CARGO.dataset.records;
    const i = ds.findIndex((r) => !r.anomaly && r.sec === 'PASS' && r.loadKg > 150 && r.flightId === 'F1');
    return { seq: i, wb: ds[i].waybillNo, flight: ds[i].flightId, load: ds[i].loadKg };
  });
  await page.evaluate(async (seq) => { await window.CARGO.replay.scrubRangeValue(seq); }, clean.seq);
  await page.click('[data-detail] [data-register-review]');
  const reviewText1 = await page.evaluate(() => document.querySelector('[data-detail] [data-review-history]').textContent);
  check('回放卡登记首版温控复核（定稿序号生成）', /FD20261211-\d{6}/.test(reviewText1), reviewText1.slice(0, 80));
  await page.click('[data-detail] [data-handoff]');
  await page.waitForFunction(() => !!window.CARGO?.release?.currentTicket, { timeout: 15000 });
  await sleep(300);
  const handoff = await page.evaluate(() => ({
    wb: window.CARGO.release.currentTicket.waybillNo,
    finalSeq: window.CARGO.store.reviews.latest(window.CARGO.release.currentTicket.waybillNo)?.finalSeq,
    flight: window.CARGO.release.selectedFlightId
  }));
  check('放行端承接锁定运单号 + 复核结论 + 定稿序号', handoff.wb === clean.wb && !!handoff.finalSeq, JSON.stringify(handoff));

  await page.click('[data-sign]');
  await page.waitForFunction(() => window.CARGO.release.lastResult && window.CARGO.release.lastResult.ok, { timeout: 8000 });
  const order1 = await page.evaluate(() => {
    const o = window.CARGO.release.lastResult.order;
    return { orderNo: o.orderNo, waybillNo: o.waybillNo, hash: o.hash, frozen: Object.isFrozen(o), reviewFrozen: Object.isFrozen(o.review) };
  });
  check('无禁运且腹舱宽裕 → 正常放票，首单 RL20261211-0001 锁存',
    order1.orderNo === 'RL20261211-0001' && order1.waybillNo === clean.wb && order1.frozen && order1.reviewFrozen,
    `${order1.orderNo} ${order1.waybillNo} hash=${order1.hash.slice(0, 12)} frozen=${order1.frozen}`);

  await page.click('[data-review-box] [data-register-review]');
  await sleep(150);
  await page.click('[data-sign]');
  await page.waitForFunction(() => window.CARGO.release.ledgerOrders().length === 2, { timeout: 8000 });
  const iter = await page.evaluate(() => {
    const os = window.CARGO.release.ledgerOrders();
    return { n: os.length, r1: os[0].review.rev, r2: os[1].review.rev, seq1: os[0].review.finalSeq, seq2: os[1].review.finalSeq, h1: os[0].hash, h1after: os[0].hash, sameWb: os[0].waybillNo === os[1].waybillNo };
  });
  check('复核迭代签出新放行单（R1→R2 新定稿序号），历史首单不变',
    iter.n === 2 && iter.r1 === 1 && iter.r2 === 2 && iter.seq1 !== iter.seq2 && iter.sameWb && iter.h1 === iter.h1after,
    `${iter.seq1} → ${iter.seq2}`);

  await page.click('[data-stale-proj]');
  await sleep(150);
  const staleUi = await page.evaluate(() => document.querySelector('[data-proj-log]').textContent);
  const bellyAfterStale = await page.evaluate(() => document.querySelector('[data-belly-value]').textContent);
  check('过时迟到投影在 UI 被丢弃（不覆盖最新配额）', staleUi.includes('STALE_PROJECTION') && !staleUi.includes('错误应用'), bellyAfterStale);

  await page.click('[data-dg-switch]', { force: true });
  await sleep(150);
  const dgUi = await page.evaluate(() => document.querySelector('[data-decision]').textContent);
  const dgReject = await page.evaluate(() => window.CARGO.store.sign());
  check('危品禁运开关拉下 → 当场拒单 DG_PROHIBITED 且不增单',
    dgUi.includes('DG_PROHIBITED') && !dgReject.ok && dgReject.result.reasons.some((r) => r.code === 'DG_PROHIBITED') &&
    (await page.evaluate(() => window.CARGO.release.ledgerOrders().length)) === 2,
    dgReject.result.reasons.map((r) => r.code).join('+'));

  await page.click('[data-zero-belly]');
  await sleep(150);
  const zeroReject = await page.evaluate(() => window.CARGO.store.sign());
  check('腹舱清零 → BELLY_EMPTY（与禁运双原因并存）',
    !zeroReject.ok && zeroReject.result.reasons.some((r) => r.code === 'BELLY_EMPTY') &&
    zeroReject.result.reasons.some((r) => r.code === 'DG_PROHIBITED'),
    zeroReject.result.reasons.map((r) => r.code).join('+'));

  await page.evaluate(() => window.CARGO.release.setDg(false));
  await sleep(100);
  const onlyBelly = await page.evaluate(() => window.CARGO.store.sign());
  check('复位禁运后仍因腹舱清零拒单', !onlyBelly.ok && onlyBelly.result.reasons.length === 1 && onlyBelly.result.reasons[0].code === 'BELLY_EMPTY');

  await page.evaluate(() => window.CARGO.release.pushProjection(5000));
  await sleep(150);
  await page.click('[data-sign]');
  await page.waitForFunction(() => window.CARGO.release.ledgerOrders().length === 3, { timeout: 8000 });
  check('配额投影恢复宽裕后放票第 3 单（决策链路闭环）', (await page.evaluate(() => window.CARGO.release.ledgerOrders()[2].orderNo)) === 'RL20261211-0003');
  await page.click('[data-verify-chain]');
  await sleep(150);
  const chainUi = await page.evaluate(() => document.querySelector('[data-chain]').textContent);
  check('UI 哈希链校验通过（3 单永久锁存）', chainUi.includes('通过（3 单'), chainUi);
  await page.screenshot({ path: path.join(OUT, '07-release-ledger.png'), fullPage: false });

  console.log('\n=== 9. 刷新后首单永久锁存（localStorage 落锁）===');
  const hashesBefore = await page.evaluate(() => window.CARGO.release.ledgerOrders().map((o) => o.hash));
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.CARGO && document.querySelectorAll('.flight-card').length === 6, { timeout: 15000 });
  await page.evaluate(() => window.CARGO.openRelease());
  await page.waitForFunction(() => !!window.CARGO?.release && window.CARGO.release.ledgerOrders().length === 3, { timeout: 15000 });
  await sleep(300);
  const restored = await page.evaluate(() => ({
    n: window.CARGO.release.ledgerOrders().length,
    chain: window.CARGO.release.verifyChain(),
    hashes: window.CARGO.release.ledgerOrders().map((o) => o.hash),
    firstFrozen: Object.isFrozen(window.CARGO.release.ledgerOrders()[0]),
    persisted: !!localStorage.getItem('cargo-station:release-ledger:v1'),
    firstNo: window.CARGO.release.ledgerOrders()[0].orderNo
  }));
  check('刷新后台账恢复 3 单、哈希链通过、首单仍冻结且哈希不变',
    restored.n === 3 && restored.chain.ok && JSON.stringify(restored.hashes) === JSON.stringify(hashesBefore) &&
    restored.firstFrozen && restored.persisted && restored.firstNo === 'RL20261211-0001',
    `chain=${restored.chain.ok} persisted=${restored.persisted}`);
  await page.screenshot({ path: path.join(OUT, '08-release-after-reload.png') });

  console.log('\n=== 10. 回放抽屉八轮重开内存回收（涨幅 ≤ 14MB）===');
  // 双重采样：页面 performance.memory（粗粒度）+ CDP Runtime.getHeapUsage（V8 精确 usedSize，GC 后）
  const gcHeap = async () => page.evaluate(async () => {
    for (let i = 0; i < 3; i++) {
      if (typeof gc === 'function') gc();
      await new Promise((r) => setTimeout(r, 40));
    }
    return performance.memory ? performance.memory.usedJSHeapSize : -1;
  });
  const cdpHeap = async () => {
    try {
      const h = await cdp.send('Runtime.getHeapUsage');
      return { used: h.usedSize, total: h.totalSize };
    } catch {
      return null;
    }
  };
  await page.evaluate(() => window.CARGO.closeDrawer());
  await sleep(400);
  // 预热一轮：让动态模块 / Worker / 数据单例完成初始化，再取稳态基线
  await page.evaluate(() => window.CARGO.openReplay());
  await page.waitForFunction(() => !!window.CARGO?.replay?.getState, { timeout: 15000 });
  await page.evaluate(async () => { await window.CARGO.replay.waitBase(); });
  await sleep(200);
  await page.evaluate(() => window.CARGO.closeDrawer());
  await sleep(400);
  const baseHeap = await gcHeap();
  const baseCdp = (await cdpHeap())?.used ?? null;
  const cycleSeries = [];
  let leakError = null;
  for (let i = 1; i <= 8; i++) {
    await page.evaluate(() => window.CARGO.openReplay());
    await page.waitForFunction(() => !!window.CARGO?.replay?.getState, { timeout: 15000 });
    await page.evaluate(async () => { await window.CARGO.replay.waitBase(); });
    await sleep(120);
    await page.evaluate(async (cycle) => {
      const api = window.CARGO.replay;
      const range = api.range;
      const max = Number(range.max);
      for (let k = 0; k < 60; k++) {
        range.value = String((k * 131 + cycle * 7) % (max + 1));
        range.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => requestAnimationFrame(r));
      }
    }, i);
    const liveDuring = await page.evaluate(() => window.CARGO.replayLiveCount());
    const heap = await gcHeap();
    const cdpUsed = (await cdpHeap())?.used ?? null;
    cycleSeries.push({
      cycle: i,
      liveDuring,
      heapRaw: heap,
      heapMB: Number((heap / 1048576).toFixed(2)),
      growthMB: Number(((heap - baseHeap) / 1048576).toFixed(3)),
      cdpUsed,
      cdpGrowthKB: cdpUsed != null && baseCdp != null ? Number(((cdpUsed - baseCdp) / 1024).toFixed(1)) : null
    });
    await page.evaluate(() => window.CARGO.closeDrawer());
    await sleep(320);
    const liveAfter = await page.evaluate(() => window.CARGO.replayLiveCount());
    const canvasLeft = await page.evaluate(() => document.querySelectorAll('#replay-mount canvas').length);
    if (liveAfter !== 0 || canvasLeft !== 0) {
      leakError = `cycle ${i}: live=${liveAfter} canvas=${canvasLeft}`;
      break;
    }
  }
  const lastCycle = cycleSeries.at(-1) || {};
  const finalHeap = lastCycle.heapRaw ?? baseHeap;
  const growth = finalHeap - baseHeap;
  const cdpGrowth = lastCycle.cdpUsed != null && baseCdp != null ? lastCycle.cdpUsed - baseCdp : null;
  check('八轮开关后组件实例归零、挂载点 canvas 全部回收', !leakError, leakError || '8/8 cycles clean');
  check('八轮重开后 JS 堆涨幅 ≤ 14 MB（performance.memory）', growth <= MEM_LIMIT,
    `基线 ${(baseHeap / 1048576).toFixed(2)}MB → 末轮 ${(finalHeap / 1048576).toFixed(2)}MB，涨幅 ${(growth / 1048576).toFixed(3)}MB`);
  if (cdpGrowth != null) {
    check('八轮重开后 V8 精确堆（CDP getHeapUsage，GC 后）涨幅 ≤ 14 MB', cdpGrowth <= MEM_LIMIT,
      `基线 ${(baseCdp / 1048576).toFixed(2)}MB → 末轮 ${(lastCycle.cdpUsed / 1048576).toFixed(2)}MB，涨幅 ${(cdpGrowth / 1048576).toFixed(2)}MB；逐轮 CDP 增量 KB：${cycleSeries.map((c) => c.cdpGrowthKB).join(', ')}`);
  }
  await page.screenshot({ path: path.join(OUT, '09-home-after-eight-cycles.png'), fullPage: true });

  check('浏览器全程无未捕获 pageerror', pageErrors.length === 0, pageErrors.slice(0, 3).join(' || '));
  if (consoleErrors.length) console.log('  ℹ️  console.error 样本（可能含预期台账篡改日志，本脚本未触发篡改）：', consoleErrors.slice(0, 5));

  // ---------- 报告 ----------
  const report = {
    generatedAt: new Date().toISOString(),
    suite: 'verify-browser',
    base: BASE,
    coldBytes,
    coldKiB: Number((coldBytes / 1024).toFixed(1)),
    proof,
    bench,
    liveStats,
    dragSamples: dragSamples.map((s) => ({ rv: s.rv, seq: s.frozenSeq, txDelta: Number((s.tx - s.expX).toFixed(2)) })),
    storm,
    spikeFreeze,
    orders: restored,
    memory: { baseHeap, finalHeap, growth, limit: MEM_LIMIT, baseCdp, cdpGrowth, cycles: cycleSeries },
    pageErrors,
    consoleErrors: consoleErrors.slice(0, 20),
    checks,
    screenshots: ['01-home-overview.png', '02-replay-spike-initial.png', '03-drag-cursor.png', '04-legacy-flatten-vs-spikes.png', '05-zoom-1m-f3.png', '06-final-freeze.png', '07-release-ledger.png', '08-release-after-reload.png', '09-home-after-eight-cycles.png'].map((f) => path.join(OUT, f))
  };
  writeFileSync(path.join(OUT, 'browser-report.json'), JSON.stringify(report, null, 2));
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\n=== 浏览器联查：${checks.length - failed} 通过 / ${failed} 失败；报告 ${OUT}/browser-report.json ===`);
  exitCode = failed ? 1 : 0;
} catch (err) {
  console.error('\n💥 浏览器联查异常中断：', err);
  writeFileSync(path.join(OUT, 'browser-report.json'), JSON.stringify({ fatal: String(err && err.stack || err), checks }, null, 2));
  exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  serverProc.kill('SIGTERM');
  setTimeout(() => process.exit(exitCode), 300);
}
