// 冷屏入口：主页只展示当日航班货邮总览。
// 时序回放组件（含 Canvas 渲染器 / 滑块控制器 / Worker）仅在打开抽屉时动态 import；
// 舱位放行端也在首次切到该页签 / 收到交接时才动态引入，保证冷屏下发体积。

import { generateDataset, summarizeFlights, DAY_START_UTC, DAY_END_UTC } from './shared/waybillData.js';
import { FLIGHTS, SERVICE_DATE } from './shared/flights.js';
import { createStationStore } from './shared/station.js';

// 启服即生：三万余条运单流水与温控异常尖峰在模块加载时一次性确定性生成。
const dataset = generateDataset(20261211);
const store = createStationStore();

const homeEl = document.getElementById('home');
const drawerRoot = document.getElementById('drawer-root');
const replayMount = document.getElementById('replay-mount');
const releaseMount = document.getElementById('release-mount');
const clockPill = document.getElementById('clock-pill');

let replayHandle = null;
let releaseHandle = null;
let replayModule = null;
let releaseModule = null;
let activeTab = 'replay';

function anomalyRecordCount() {
  return dataset.records.reduce((n, r) => n + (r.anomaly ? 1 : 0), 0);
}

function renderHome() {
  const summary = summarizeFlights(dataset.records, FLIGHTS);
  const lockedCount = store.ledger.count();
  const stats = [
    { label: '运单时序流水', value: dataset.meta.count.toLocaleString(), unit: '条（≥30,000）', tone: '' },
    { label: '当日航班', value: String(FLIGHTS.length), unit: '架次', tone: '' },
    { label: '温控异常尖峰', value: String(anomalyRecordCount()), unit: `锚点 ${dataset.meta.spikeAnchors.length} 组`, tone: 'is-danger' },
    { label: '安检待复检', value: String(dataset.meta.recheckCount), unit: '笔', tone: 'is-warn' },
    { label: '已锁放行单', value: String(lockedCount), unit: '哈希链永久存证', tone: 'is-ok' }
  ];

  const cards = summary
    .map((s) => {
      const f = s.flight;
      const p = store.projections.snapshot(f.id);
      const dg = store.dgProhibited(f.id);
      const usedPct = Math.min(100, Math.round(((f.bellyCapacityKg - p.remainingKg) / f.bellyCapacityKg) * 100));
      return `
      <article class="flight-card" data-flight-card="${f.id}">
        <header class="flight-card-head">
          <div>
            <div class="flight-no">${f.flightNo} <span class="flight-airline">${f.airline}</span></div>
            <div class="flight-route">${f.route}</div>
          </div>
          <div class="flight-time">
            <b>${f.depTime}</b><span>起飞</span>
            <small>到 ${f.arrTime}</small>
          </div>
        </header>
        <div class="flight-kind">${f.cargoKind} · ${f.aircraft}</div>
        <div class="flight-metrics">
          <div class="fm"><b>${s.waybillCount.toLocaleString()}</b><span>运单笔数</span></div>
          <div class="fm"><b>${Math.round(s.cargoKg).toLocaleString()}</b><span>货邮 kg</span></div>
          <div class="fm fm-danger"><b>${s.anomalyCount}</b><span>温度异常</span></div>
          <div class="fm fm-warn"><b>${s.recheckCount}</b><span>待复检</span></div>
          <div class="fm fm-dg"><b>${s.dgCount}</b><span>危品票数</span></div>
        </div>
        <div class="belly">
          <div class="belly-label"><span>腹舱剩余 <b>${Math.round(p.remainingKg).toLocaleString()} kg</b> / ${f.bellyCapacityKg.toLocaleString()} kg</span>
            <span class="badge ${dg ? 'badge-dg-on' : 'badge-dg-off'}">危品禁运 ${dg ? '已拉下' : '正常'}</span>
          </div>
          <div class="belly-track"><div class="belly-fill ${p.remainingKg <= 0 ? 'is-full' : ''}" style="width:${usedPct}%"></div></div>
        </div>
        <footer class="flight-card-actions">
          <button type="button" class="btn btn-primary btn-sm" data-open-replay data-flight="${f.id}">回放该航班时序</button>
          <button type="button" class="btn btn-ghost btn-sm" data-open-release data-flight="${f.id}">舱位放行</button>
        </footer>
      </article>`;
    })
    .join('');

  homeEl.innerHTML = `
    <section class="hero">
      <div class="hero-text">
        <h2>当日航班货邮总览 <span class="hero-date">${SERVICE_DATE}</span></h2>
        <p>值班员沿时间轴拖动滑块回放全部安检与温控曲线；新机制以压缩时间桶极值包络保真尖峰，松手定格运单号 / 时间戳零偏移。</p>
      </div>
      <button type="button" class="btn btn-primary btn-lg" data-open-drawer>▶ 开启回放抽屉（动态引入时序组件）</button>
    </section>
    <section class="stats-grid">
      ${stats
        .map(
          (s) => `<div class="stat-card ${s.tone}"><div class="stat-value">${s.value}</div><div class="stat-label">${s.label} <small>${s.unit}</small></div></div>`
        )
        .join('')}
    </section>
    <section class="flights-grid">${cards}</section>`;
}

renderHome();
store.on('ledger', () => renderHome());
store.on('station', () => renderHome());
store.on('projection', () => renderHome());

// 站钟（UTC，与运单时间戳同一时区基准）
setInterval(() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  clockPill.textContent = `站钟 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}, 1000);

// ---------- 抽屉开关与动态加载 ----------
function openDrawer() {
  drawerRoot.hidden = false;
  // 强制一帧后再加 class，保证过渡生效
  requestAnimationFrame(() => requestAnimationFrame(() => drawerRoot.classList.add('is-open')));
}

function closeDrawer() {
  drawerRoot.classList.remove('is-open');
  // 八轮重开内存回收验证依赖完整销毁：卸载组件实例、取消 RAF / Observer / Worker、清空 DOM
  if (replayHandle) {
    replayHandle.dispose();
    replayHandle = null; // window.CARGO.replay getter 随之返回 null
  }
  if (releaseHandle) {
    releaseHandle.dispose();
    releaseHandle = null; // window.CARGO.release getter 随之返回 null
  }
  setTimeout(() => {
    drawerRoot.hidden = true;
  }, 240);
  activeTab = 'replay';
  syncTabButtons();
}

async function ensureReplay(flightId) {
  openDrawer();
  switchTab('replay');
  if (!replayHandle) {
    replayModule = await import('./replay/ReplayConsole.js');
    replayHandle = await replayModule.mountReplay(replayMount, {
      dataset,
      store,
      onHandoff: () => switchTab('release')
    });
  }
  if (flightId && flightId !== 'ALL') replayHandle.api.setFlight(flightId);
  return replayHandle.api;
}

async function ensureRelease(flightId) {
  openDrawer();
  await switchTab('release');
  if (!releaseHandle) {
    releaseModule = await import('./release/ReleaseTerminal.js');
    releaseHandle = await releaseModule.mountReleaseTerminal(releaseMount, store);
  }
  if (flightId) {
    const sel = releaseMount.querySelector('[data-flight-select]');
    if (sel && [...sel.options].some((o) => o.value === flightId) && sel.value !== flightId) {
      sel.value = flightId;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  return releaseHandle.api;
}

function syncTabButtons() {
  document.querySelectorAll('.dtab').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === activeTab));
  document.querySelectorAll('[data-tab-panel]').forEach((p) => {
    const on = p.dataset.tabPanel === activeTab;
    p.classList.toggle('is-active', on);
    p.hidden = !on;
  });
}

async function switchTab(tab) {
  activeTab = tab;
  syncTabButtons();
  if (tab === 'release' && !releaseHandle) {
    releaseModule = await import('./release/ReleaseTerminal.js');
    releaseHandle = await releaseModule.mountReleaseTerminal(releaseMount, store);
  }
  return releaseHandle?.api || null;
}

// ---------- 事件委托 ----------
document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('[data-close]');
  if (closeBtn) {
    closeDrawer();
    return;
  }
  const openReplayBtn = e.target.closest('[data-open-replay]');
  if (openReplayBtn) {
    ensureReplay(openReplayBtn.dataset.flight || null);
    return;
  }
  const openReleaseBtn = e.target.closest('[data-open-release]');
  if (openReleaseBtn) {
    ensureRelease(openReleaseBtn.dataset.flight || null);
    return;
  }
  const headerOpen = e.target.closest('[data-open-drawer]');
  if (headerOpen) {
    ensureReplay(null);
  }
});

document.querySelectorAll('.dtab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !drawerRoot.hidden) closeDrawer();
});

// ---------- 本机联查 / 三路检验钩子 ----------
window.CARGO = {
  dataset,
  store,
  flights: FLIGHTS,
  openReplay: ensureReplay,
  openRelease: ensureRelease,
  closeDrawer,
  switchTab,
  get replay() {
    return replayHandle?.api || null;
  },
  get release() {
    return releaseHandle?.api || null;
  },
  replayLiveCount: () => (replayModule ? replayModule.replayLiveCount() : 0),
  // 浏览器实机内运行同一套极值桶 / 旧抽样算法，供三路联查在 Chromium 内对账
  async selfCheck() {
    const bucket = await import('./shared/bucket.js');
    const { records, meta } = dataset;
    const br = bucket.bucketExtremes(records, { start: DAY_START_UTC, end: DAY_END_UTC, bucketCount: 1000 });
    const ge = bucket.globalExtremes(br);
    const legacy = bucket.equalStrideSample(records, 720);
    const legacySeq = new Set(legacy.map((r) => r.seq));
    let flattened = 0;
    let lostSum = 0;
    for (const a of meta.spikeAnchors) {
      let lo = -1;
      let hi = -1;
      for (const s of legacySeq) {
        if (s <= a.seq && (lo === -1 || s > lo)) lo = s;
        if (s >= a.seq && (hi === -1 || s < hi)) hi = s;
      }
      let display;
      if (lo === a.seq) display = records[a.seq].temp;
      else {
        const f = (a.seq - lo) / Math.max(1, hi - lo);
        display = records[lo].temp + (records[hi].temp - records[lo].temp) * f;
      }
      const lost = Math.abs(a.value - display);
      lostSum += lost;
      if (lost > 1.5) flattened++;
    }
    let maxJump = 0;
    for (let i = 0; i <= 4000; i++) {
      const ratio = i / 4000;
      maxJump = Math.max(maxJump, Math.abs(bucket.ratioToIndex(ratio, records.length) - bucket.legacyPointerIndex(ratio, records.length, 720)));
    }
    return {
      count: records.length,
      spikes: meta.spikeAnchors.length,
      bucketMax: ge.max.temp,
      bucketMaxSeq: ge.max.seq,
      trueMax: records.reduce((m, r) => Math.max(m, r.temp), -Infinity),
      bucketMin: ge.min.temp,
      trueMin: records.reduce((m, r) => Math.min(m, r.temp), Infinity),
      legacyFlattened: flattened,
      legacyTotal: meta.spikeAnchors.length,
      legacyAvgLostC: Number((lostSum / meta.spikeAnchors.length).toFixed(2)),
      legacyMaxJumpRecords: maxJump
    };
  }
};
