// 舱位放行端（动态引入）：承接回放台锁定的运单号 / 温控复核结论 / 定稿序号，
// 独立审查航班危品禁运开关与机坪剩余腹舱配额；通过即签出永久锁存放行单，
// 复核升级可就同一运单签出新单，历史单据只追加、不可改。

import { REJECT_CODE, REVIEW_CONCLUSION, decideRelease } from '../shared/station.js';
import { FLIGHTS } from '../shared/flights.js';

function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
}

const CONCLUSION_LABEL = {
  PENDING_RECHECK: '待复检',
  CLEARED: '复核合格',
  OVER_TEMP_CONFIRMED: '超温确认'
};

const LOCK_SVG =
  '<svg class="lock-svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';

export async function mountReleaseTerminal(container, store) {
  container.classList.add('rt-root');
  container.innerHTML = `
    <div class="rt-top">
      <div class="rt-title">舱位放行端 <span class="rt-sub">独立审查 · 当场裁决 · 放行单永久落锁</span></div>
      <div class="rt-chain-status" data-chain>哈希链校验：—</div>
    </div>
    <div class="rt-grid">
      <section class="rt-card rt-ticket-card">
        <h3>① 承接锁定运单（来自回放台松手定格）</h3>
        <div data-ticket></div>
        <div class="rt-review-box" data-review-box></div>
      </section>
      <section class="rt-card rt-station-card">
        <h3>② 飞行侧独立审查</h3>
        <label class="rt-field-line">审查航班
          <select data-flight-select class="rt-select"></select>
        </label>
        <div class="rt-switch-row">
          <label class="rt-switch">
            <input type="checkbox" data-dg-switch />
            <span class="rt-switch-track"><span class="rt-switch-thumb"></span></span>
          </label>
          <div>
            <div class="rt-switch-label" data-dg-label>危品禁运开关：未拉下</div>
            <div class="rt-hint">开关拉下即对该航班所有货票当场拒单</div>
          </div>
        </div>
        <div class="rt-belly">
          <div class="rt-belly-head">
            <span>机坪剩余腹舱配额</span>
            <b data-belly-value>— kg</b>
          </div>
          <div class="rt-belly-meta" data-belly-meta></div>
          <div class="rt-proj-row">
            <input type="number" class="rt-input" data-proj-kg placeholder="推送剩余配额 kg" min="0" step="10" />
            <button type="button" class="rt-btn" data-push-proj>推送投影</button>
            <button type="button" class="rt-btn rt-btn-warn" data-stale-proj>注入迟到旧投影</button>
            <button type="button" class="rt-btn rt-btn-danger" data-zero-belly>腹舱清零</button>
          </div>
          <div class="rt-proj-log" data-proj-log></div>
        </div>
        <div class="rt-decision" data-decision>等待锁定运单…</div>
        <div class="rt-sign-row">
          <button type="button" class="rt-btn rt-btn-sign" data-sign disabled>签发放行单</button>
          <button type="button" class="rt-btn" data-verify-chain>校验锁存哈希链</button>
        </div>
      </section>
    </div>
    <section class="rt-card rt-ledger-card">
      <h3>③ 永久锁存放行台账 <span class="rt-hint">（只追加 · 深度冻结 · 哈希链；首单与全部历史单不可篡改）</span></h3>
      <div class="rt-table-wrap">
        <table class="rt-table">
          <thead><tr>
            <th>放行单号</th><th>运单号</th><th>航班</th><th>复核版本/定稿序号</th><th>结论</th>
            <th>货邮 kg</th><th>禁运</th><th>签时剩余</th><th>哈希(前12)</th><th>锁</th>
          </tr></thead>
          <tbody data-ledger-body></tbody>
        </table>
      </div>
      <div class="rt-order-detail" data-order-detail></div>
      <h3 class="rt-attempts-title">当场拒单记录</h3>
      <div class="rt-attempts" data-attempts></div>
    </section>
  `;

  const q = (s) => container.querySelector(s);
  const ticketBox = q('[data-ticket]');
  const reviewBox = q('[data-review-box]');
  const flightSelect = q('[data-flight-select]');
  const dgSwitch = q('[data-dg-switch]');
  const dgLabel = q('[data-dg-label]');
  const bellyValue = q('[data-belly-value]');
  const bellyMeta = q('[data-belly-meta]');
  const projKg = q('[data-proj-kg]');
  const projLog = q('[data-proj-log]');
  const decisionBox = q('[data-decision]');
  const signBtn = q('[data-sign]');
  const ledgerBody = q('[data-ledger-body]');
  const orderDetail = q('[data-order-detail]');
  const attemptsBox = q('[data-attempts]');
  const chainStatus = q('[data-chain]');

  for (const f of FLIGHTS) {
    const o = document.createElement('option');
    o.value = f.id;
    o.textContent = `${f.flightNo} · ${f.route}`;
    flightSelect.appendChild(o);
  }

  const abort = new AbortController();
  const unsubs = [];
  let currentTicket = null;
  let selectedFlightId = FLIGHTS[0].id;
  let pendingConclusion = REVIEW_CONCLUSION.CLEARED;
  let lastResult = null;
  const projEvents = [];

  // ---------- 渲染 ----------
  function renderFlightStation() {
    const f = FLIGHTS.find((x) => x.id === selectedFlightId);
    flightSelect.value = selectedFlightId;
    const dg = store.dgProhibited(selectedFlightId);
    dgSwitch.checked = dg;
    dgLabel.textContent = `危品禁运开关：${dg ? '已拉下（禁运）' : '未拉下（正常）'}`;
    dgLabel.classList.toggle('is-bad', dg);
    const p = store.projections.snapshot(selectedFlightId);
    bellyValue.textContent = `${p.remainingKg.toLocaleString()} kg`;
    bellyValue.classList.toggle('is-zero', p.remainingKg <= 0);
    bellyMeta.innerHTML = `${f.flightNo} 腹舱容量 ${f.bellyCapacityKg.toLocaleString()}kg · 投影序号 seq#${p.seq} · 来源 ${p.source}${p.at ? ' · ' + new Date(p.at).toLocaleTimeString() : ''}`;
  }

  function renderTicket() {
    if (!currentTicket) {
      ticketBox.innerHTML = `<div class="rt-empty">尚未承接锁定运单。请在「时序回放」中拖动滑块松手定格，点击「锁定并送往舱位放行端」。</div>`;
      reviewBox.innerHTML = '';
      signBtn.disabled = true;
      decisionBox.className = 'rt-decision is-idle';
      decisionBox.textContent = '等待锁定运单…';
      return;
    }
    const t = currentTicket;
    const rv = store.reviews.latest(t.waybillNo);
    ticketBox.innerHTML = `
      <div class="rt-ticket-grid">
        <div><label>运单号</label><b class="rt-mono">${t.waybillNo}</b></div>
        <div><label>航班</label><b>${t.flightNo}</b></div>
        <div><label>定格时间戳</label><b class="rt-mono">${t.clock}</b></div>
        <div><label>温度</label><b class="${t.temp > 8 || t.temp < 2 ? 'rt-hot' : ''}">${t.temp.toFixed(2)}℃</b></div>
        <div><label>安检</label><b>${t.sec === 'RECHECK' ? '待复检' : '通过'}</b></div>
        <div><label>货邮</label><b>${t.loadKg} kg${t.dg ? ` · ${t.dgClass}` : ''}</b></div>
      </div>`;
    const versions = store.reviews.all(t.waybillNo);
    reviewBox.innerHTML = `
      <div class="rt-review-line">
        <span class="rt-hint">复核迭代（每登记一次生成新定稿序号，签出新单）：</span>
        <div class="rt-seg" data-rt-seg>
          <button type="button" data-conclusion="PENDING_RECHECK">待复检</button>
          <button type="button" data-conclusion="CLEARED" class="is-active">复核合格</button>
          <button type="button" data-conclusion="OVER_TEMP_CONFIRMED">超温确认</button>
        </div>
        <button type="button" class="rt-btn rt-btn-primary" data-register-review>登记复核升级</button>
      </div>
      <div class="rt-rev-list">${
        versions.length
          ? versions
              .map(
                (v) =>
                  `<span class="rt-rev-tag ${v.conclusion === 'CLEARED' ? 'is-clear' : v.conclusion === 'OVER_TEMP_CONFIRMED' ? 'is-bad' : 'is-pending'}">R${v.rev} ${CONCLUSION_LABEL[v.conclusion]} · <b>${v.finalSeq}</b></span>`
              )
              .join('')
          : '<span class="rt-hint">该票尚无复核版本</span>'
      }</div>
      <div class="rt-current-review">当前承接：${
        rv ? `<b>${CONCLUSION_LABEL[rv.conclusion]}</b> / 定稿序号 <b class="rt-mono">${rv.finalSeq}</b>（R${rv.rev}）` : '<span class="rt-hint">缺失</span>'
      }</div>`;
    reviewBox.querySelector('[data-rt-seg]')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-conclusion]');
      if (!btn) return;
      pendingConclusion = btn.dataset.conclusion;
      reviewBox.querySelectorAll('[data-rt-seg] button').forEach((b) => b.classList.toggle('is-active', b === btn));
    });
    reviewBox.querySelector('[data-register-review]')?.addEventListener('click', () => {
      const v = store.registerReview(t.waybillNo, pendingConclusion);
      renderTicket();
      appendProjLog(`复核升级 ${t.waybillNo} → R${v.rev} ${CONCLUSION_LABEL[v.conclusion]} ${v.finalSeq}`, 'info');
      refreshDecisionPreview();
    });
    signBtn.disabled = !rv;
    refreshDecisionPreview();
  }

  function currentReview() {
    return currentTicket ? store.reviews.latest(currentTicket.waybillNo) : null;
  }

  function evaluate() {
    if (!currentTicket) return null;
    return decideRelease({
      ticket: currentTicket,
      review: currentReview(),
      dgProhibited: store.dgProhibited(selectedFlightId),
      projection: store.projections.snapshot(selectedFlightId)
    });
  }

  function refreshDecisionPreview() {
    if (!currentTicket) {
      decisionBox.className = 'rt-decision is-idle';
      decisionBox.textContent = '等待锁定运单…';
      return;
    }
    const d = evaluate();
    if (d.approved) {
      decisionBox.className = 'rt-decision is-ok';
      decisionBox.innerHTML = `预检通过：危品开关未拉下 · 腹舱剩余 ${store.projections.snapshot(selectedFlightId).remainingKg}kg ≥ 本票 ${currentTicket.loadKg}kg · 复核 ${CONCLUSION_LABEL[currentReview()?.conclusion] || '—'}`;
      signBtn.disabled = false;
    } else {
      decisionBox.className = 'rt-decision is-reject';
      decisionBox.innerHTML = d.reasons
        .map((r) => `<div>✕ <b>${r.code}</b>：${r.message}</div>`)
        .join('');
      signBtn.disabled = true;
    }
  }

  function renderLedger() {
    const orders = store.ledger.list().slice().reverse();
    ledgerBody.innerHTML = orders
      .map(
        (o) => `<tr data-order="${o.orderNo}">
          <td class="rt-mono">${o.orderNo}</td>
          <td class="rt-mono">${o.waybillNo}</td>
          <td>${o.flightNo}</td>
          <td>R${o.review.rev} <span class="rt-mono">${o.review.finalSeq}</span></td>
          <td><span class="chip ${o.review.conclusion === 'CLEARED' ? 'chip-ok' : 'chip-warn'}">${CONCLUSION_LABEL[o.review.conclusion]}</span></td>
          <td>${o.loadKg}</td>
          <td>${o.dgProhibitedAtSign ? '是(禁运中)' : '否'}</td>
          <td>${o.remainingKgAtSign}</td>
          <td class="rt-mono">${o.hash.slice(0, 12)}</td>
          <td class="rt-lock-cell" title="已深度冻结，哈希链永久存证">${LOCK_SVG}</td>
        </tr>`
      )
      .join('');
    ledgerBody.querySelectorAll('tr').forEach((tr) =>
      tr.addEventListener('click', () => showOrderDetail(tr.dataset.order))
    );
    const chain = store.ledger.verifyChain();
    chainStatus.textContent = `哈希链校验：${chain.ok ? `通过（${chain.length} 单，首单永久锁存）` : `断裂 @ ${chain.brokenAt} (${chain.reason})`}`;
    chainStatus.classList.toggle('is-bad', !chain.ok);
  }

  function showOrderDetail(orderNo) {
    const o = store.ledger.list().find((x) => x.orderNo === orderNo);
    if (!o) return;
    orderDetail.innerHTML = `<div class="rt-order-detail-head">${LOCK_SVG}<span><b>${o.orderNo}</b> 已深度冻结 · 点击行可复核</span></div>
      <pre class="rt-mono">${JSON.stringify(o, null, 2)}</pre>`;
  }

  function renderAttempts() {
    const list = store.attempts.slice().reverse();
    attemptsBox.innerHTML = list.length
      ? list
          .map(
            (a) =>
              `<div class="rt-attempt"><span class="rt-mono">${a.waybillNo}</span> · ${new Date(a.at).toLocaleTimeString()} · <b class="rt-reject-codes">${a.codes.join(' + ')}</b> ${a.reasons.map((r) => r.message).join('；')}</div>`
          )
          .join('')
      : '<span class="rt-hint">暂无拒单记录</span>';
  }

  function appendProjLog(msg, kind) {
    projEvents.unshift({ at: Date.now(), msg, kind });
    projEvents.splice(20);
    projLog.innerHTML = projEvents
      .map((e) => `<div class="rt-proj-log-line is-${e.kind || 'info'}">${new Date(e.at).toLocaleTimeString()} ${e.msg}</div>`)
      .join('');
  }

  function renderAll() {
    renderFlightStation();
    renderTicket();
    renderLedger();
    renderAttempts();
  }

  // ---------- 事件 ----------
  flightSelect.addEventListener('change', () => {
    selectedFlightId = flightSelect.value;
    renderFlightStation();
    refreshDecisionPreview();
  });
  dgSwitch.addEventListener('change', () => {
    store.setDgProhibited(selectedFlightId, dgSwitch.checked);
    renderFlightStation();
    refreshDecisionPreview();
    appendProjLog(`危品禁运开关 → ${dgSwitch.checked ? '拉下' : '复位'}（${FLIGHTS.find((f) => f.id === selectedFlightId).flightNo}）`, dgSwitch.checked ? 'bad' : 'ok');
  });

  q('[data-push-proj]').addEventListener('click', () => {
    const kg = Number(projKg.value);
    if (!Number.isFinite(kg) || kg < 0) {
      appendProjLog('请输入有效的剩余配额 kg', 'bad');
      return;
    }
    const cur = store.projections.snapshot(selectedFlightId);
    const r = store.pushProjection(selectedFlightId, { seq: cur.seq + 1, remainingKg: kg, source: 'MANUAL_FEED' });
    appendProjLog(`推送投影 seq#${cur.seq + 1} 剩余 ${kg}kg → ${r.applied ? '已应用' : '丢弃:' + r.reason}`, r.applied ? 'ok' : 'bad');
    projKg.value = '';
    renderFlightStation();
    refreshDecisionPreview();
  });

  q('[data-stale-proj]').addEventListener('click', () => {
    const cur = store.projections.snapshot(selectedFlightId);
    const staleSeq = Math.max(1, cur.seq - 1);
    const r = store.pushProjection(selectedFlightId, { seq: staleSeq, remainingKg: 99999, source: 'LATE_OLD_PROJECTION' });
    appendProjLog(`迟到的旧投影 seq#${staleSeq}（声称 99999kg）→ ${r.applied ? '错误应用!' : '已按序号丢弃 STALE_PROJECTION'}`, r.applied ? 'bad' : 'ok');
    renderFlightStation();
    refreshDecisionPreview();
  });

  q('[data-zero-belly]').addEventListener('click', () => {
    const cur = store.projections.snapshot(selectedFlightId);
    store.pushProjection(selectedFlightId, { seq: cur.seq + 1, remainingKg: 0, source: 'APRON_ZERO' });
    appendProjLog('机坪腹舱配额清零投影已应用（BELLY_EMPTY 演练）', 'bad');
    renderFlightStation();
    refreshDecisionPreview();
  });

  signBtn.addEventListener('click', () => {
    const res = store.sign();
    lastResult = res;
    if (res.ok) {
      decisionBox.className = 'rt-decision is-ok';
      decisionBox.innerHTML = `✅ 放票成功：<b class="rt-mono">${res.order.orderNo}</b> 已签出并永久锁存（哈希 ${res.order.hash.slice(0, 16)}…）。配额已预留，最新剩余 ${store.projections.snapshot(selectedFlightId).remainingKg}kg。`;
      appendProjLog(`签单 ${res.order.orderNo} for ${res.order.waybillNo}`, 'ok');
    } else {
      decisionBox.className = 'rt-decision is-reject';
      decisionBox.innerHTML = `✕ 当场拒单（未生成放行单）：<div>${res.result.reasons.map((r) => `<b>${r.code}</b>：${r.message}`).join('<br>')}</div>`;
      appendProjLog(`拒单 ${currentTicket?.waybillNo}：${res.result.reasons.map((r) => r.code).join('+')}`, 'bad');
    }
    renderLedger();
    renderAttempts();
    renderFlightStation();
    refreshDecisionPreview();
  });

  q('[data-verify-chain]').addEventListener('click', () => {
    renderLedger();
    const chain = store.ledger.verifyChain();
    appendProjLog(`哈希链校验：${chain.ok ? `通过 ${chain.length} 单` : '断裂 ' + chain.brokenAt}`, chain.ok ? 'ok' : 'bad');
  });

  // 中枢事件 → 界面
  unsubs.push(
    store.on('handoff', (h) => {
      currentTicket = h.ticket;
      selectedFlightId = h.ticket.flightId;
      renderAll();
    }),
    store.on('ledger', () => renderLedger()),
    store.on('attempt', () => renderAttempts()),
    store.on('projection', () => {
      renderFlightStation();
      refreshDecisionPreview();
    }),
    store.on('station', () => {
      renderFlightStation();
      refreshDecisionPreview();
    }),
    store.on('review', () => {
      if (currentTicket) renderTicket();
    })
  );

  // 若放行端晚于 handoff 挂载，承接已有锁定单
  if (store.handoff) {
    currentTicket = store.handoff.ticket;
    selectedFlightId = store.handoff.ticket.flightId;
  }
  renderAll();

  const api = {
    root: container,
    get currentTicket() {
      return currentTicket;
    },
    get lastResult() {
      return lastResult;
    },
    get selectedFlightId() {
      return selectedFlightId;
    },
    sign: () => signBtn.click(),
    registerReview: (conclusion) => {
      pendingConclusion = conclusion;
      return store.registerReview(currentTicket.waybillNo, conclusion);
    },
    setDg: (v) => {
      dgSwitch.checked = v;
      dgSwitch.dispatchEvent(new Event('change', { bubbles: true }));
    },
    pushProjection: (remainingKg, seq) => {
      const cur = store.projections.snapshot(selectedFlightId);
      return store.pushProjection(selectedFlightId, { seq: seq ?? cur.seq + 1, remainingKg });
    },
    injectStale: () => q('[data-stale-proj]').click(),
    zeroBelly: () => q('[data-zero-belly]').click(),
    verifyChain: () => store.ledger.verifyChain(),
    ledgerOrders: () => store.ledger.list(),
    attempts: () => store.attempts.slice()
  };

  function dispose() {
    abort.abort();
    unsubs.forEach((u) => u && u());
    container.innerHTML = '';
    container.classList.remove('rt-root');
  }

  return { dispose, api };
}
