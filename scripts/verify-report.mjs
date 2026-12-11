// 汇总两路联查证据（core-report.json + browser-report.json）为 Markdown 报告。
// 用法：node scripts/verify-report.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const DIR = '/tmp/cargo-verify';
const readJson = (f) => {
  const p = `${DIR}/${f}`;
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
};

const core = readJson('core-report.json');
const browser = readJson('browser-report.json');

const lines = [];
lines.push('# 机场冷链货站回放台 / 放行端 —— 三路联查报告');
lines.push('');
lines.push(`生成时间：${new Date().toISOString()}`);
lines.push('');

if (core) {
  lines.push('## 第一路 · Node 核心实况（`npm test`）');
  lines.push('');
  lines.push(`结果：**${core.passed} 通过 / ${core.failed} 失败**`);
  lines.push('');
  lines.push('| 指标 | 实测 | 门槛 | 结论 |');
  lines.push('| --- | --- | --- | --- |');
  lines.push(`| 运单时序点 | ${core.dataset.count.toLocaleString()} | ≥ 30,000 | ${core.dataset.count >= 30000 ? '✅' : '❌'} |`);
  lines.push(`| 尖峰锚点 | ${core.dataset.spikes} 组（异常记录 ${core.dataset.anomalyRecords}） | 44 | ${core.dataset.spikes === 44 ? '✅' : '❌'} |`);
  lines.push(`| 旧法削平尖峰 | ${core.legacy.flattened}/${core.legacy.total}，平均损失 ${core.legacy.avgLostC}℃ | ≥90% | ${core.legacy.flattened / core.legacy.total >= 0.9 ? '✅' : '❌'} |`);
  lines.push(`| 旧滑块落点最大错开 | ${core.legacy.maxJump} 笔 | ≥15 | ${core.legacy.maxJump >= 15 ? '✅' : '❌'} |`);
  lines.push(`| 新桶尖峰幅度保留 | ${core.bucket.anchorMagnitudeKept}/${core.dataset.spikes} | 100% | ${core.bucket.anchorMagnitudeKept === core.dataset.spikes ? '✅' : '❌'} |`);
  lines.push(`| 拉近窗口锚点精确成极值 | ${core.bucket.zoomExact}/${core.bucket.zoomTotal} | 100% | ${core.bucket.zoomExact === core.bucket.zoomTotal ? '✅' : '❌'} |`);
  lines.push(`| 拖动帧体 P95（Node 基准） | ${core.frame.p95.toFixed(3)} ms | ≤16 ms | ${core.frame.p95 <= 16 ? '✅' : '❌'} |`);
  lines.push(`| 冷屏明文体积 | ${(core.bundle.rawBytes / 1024).toFixed(1)} KiB（gzip ${(core.bundle.gzipBytes / 1024).toFixed(1)}） | ≤125 KiB | ${core.bundle.rawBytes <= 125 * 1024 ? '✅' : '❌'} |`);
  lines.push('');
  const coreFails = core.results.filter((r) => !r.ok);
  if (coreFails.length) {
    lines.push('### 失败项');
    coreFails.forEach((r) => lines.push(`- ❌ ${r.name}: ${r.detail}`));
    lines.push('');
  }
}

if (browser) {
  lines.push('## 第二路 · 真实 Chromium 实机端（`npm run verify:browser`）');
  lines.push('');
  if (browser.skipped) {
    lines.push('⚠️ 浏览器联查被跳过：' + (browser.error || '浏览器不可用'));
  } else if (browser.fatal) {
    lines.push(`💥 套件异常中断：\n\n\`\`\`\n${browser.fatal}\n\`\`\``);
  } else {
    const failed = browser.checks.filter((c) => !c.ok);
    lines.push(`结果：**${browser.checks.length - failed.length} 通过 / ${failed.length} 失败**`);
    lines.push('');
    lines.push('### 关键实测');
    lines.push('');
    lines.push('| 检验项 | 实测 | 门槛 | 结论 |');
    lines.push('| --- | --- | --- | --- |');
    lines.push(`| 冷屏 CDP 实际下发 | ${browser.coldKiB} KiB | ≤125 KiB | ${browser.coldBytes <= 125 * 1024 ? '✅' : '❌'} |`);
    if (browser.proof) {
      lines.push(`| 浏览器内新桶全局极值对账 | max ${browser.proof.bucketMax}=${browser.proof.trueMax} / min ${browser.proof.bucketMin}=${browser.proof.trueMin} | 完全相等 | ${browser.proof.bucketMax === browser.proof.trueMax && browser.proof.bucketMin === browser.proof.trueMin ? '✅' : '❌'} |`);
      lines.push(`| 浏览器内旧法削峰 | ${browser.proof.legacyFlattened}/${browser.proof.legacyTotal}，均损 ${browser.proof.legacyAvgLostC}℃ | ≥40 | ${browser.proof.legacyFlattened >= 40 ? '✅' : '❌'} |`);
      lines.push(`| 浏览器内旧落点漂移 | ${browser.proof.legacyMaxJumpRecords} 笔 | ≥15 | ${browser.proof.legacyMaxJumpRecords >= 15 ? '✅' : '❌'} |`);
    }
    if (browser.bench) {
      lines.push(`| 帧体基准 P95（3000 帧真实 DOM） | ${browser.bench.p95.toFixed(2)} ms | ≤16 ms | ${browser.bench.p95 <= 16 ? '✅' : '❌'} |`);
    }
    if (browser.liveStats) {
      lines.push(`| 480 真实 input→RAF 连拖 P95 | ${browser.liveStats.p95.toFixed(2)} ms（max ${browser.liveStats.max.toFixed(2)}） | ≤16 ms | ${browser.liveStats.p95 <= 16 ? '✅' : '❌'} |`);
    }
    if (browser.dragSamples) {
      const maxGeom = Math.max(...browser.dragSamples.map((d) => Math.abs(d.txDelta)));
      lines.push(`| 五次真实鼠标拖拽游标几何偏差 | 最大 ${maxGeom.toFixed(2)} px，身份/时间戳全一致 | <2 px 且零漂移 | ${maxGeom < 2 ? '✅' : '❌'} |`);
    }
    if (browser.storm) {
      lines.push(`| 慢帧风暴代际防护 | latest=${browser.storm.latest} rejected=${browser.storm.rejected} committed=${browser.storm.committed} | 过期帧丢弃 | ${browser.storm.rejected >= 8 ? '✅' : '❌'} |`);
    }
    if (browser.orders) {
      lines.push(`| 刷新后首单永久锁存 | ${browser.orders.n} 单，chain=${browser.orders.chain.ok}，firstFrozen=${browser.orders.firstFrozen}，persisted=${browser.orders.persisted} | 3 单链完整 | ${browser.orders.n === 3 && browser.orders.chain.ok && browser.orders.firstFrozen ? '✅' : '❌'} |`);
    }
    if (browser.memory) {
      const m = browser.memory;
      lines.push(`| 八轮开关回放抽屉堆涨幅（performance.memory） | ${(m.growth / 1048576).toFixed(2)} MB（基线 ${(m.baseHeap / 1048576).toFixed(1)} MB） | ≤14 MB | ${m.growth <= m.limit ? '✅' : '❌'} |`);
      if (m.cdpGrowth != null) {
        lines.push(`| 八轮开关 V8 精确堆涨幅（CDP getHeapUsage，GC 后） | ${(m.cdpGrowth / 1048576).toFixed(2)} MB（基线 ${(m.baseCdp / 1048576).toFixed(1)} MB） | ≤14 MB | ${m.cdpGrowth <= m.limit ? '✅' : '❌'} |`);
      }
      lines.push('');
      lines.push('| 轮次 | 实例数(开) | 堆 MB | 相对基线 MB | CDP 堆增量 KB |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const c of m.cycles) lines.push(`| ${c.cycle} | ${c.liveDuring} | ${c.heapMB} | ${c.growthMB} | ${c.cdpGrowthKB ?? '—'} |`);
    }
    lines.push('');
    lines.push('### 全部检查项');
    for (const c of browser.checks) lines.push(`- ${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
    if (browser.pageErrors && browser.pageErrors.length) {
      lines.push('');
      lines.push('### 页面未捕获错误');
      browser.pageErrors.forEach((e) => lines.push(`- ${e}`));
    }
    lines.push('');
    lines.push('### 截图证据');
    for (const s of browser.screenshots || []) lines.push(`- \`${s}\``);
  }
}

lines.push('');
lines.push('---');
lines.push('报告由 `scripts/verify-report.mjs` 汇总；原始 JSON 与截图位于 `/tmp/cargo-verify/`。');

const md = lines.join('\n');
writeFileSync(`${DIR}/VERIFICATION-REPORT.md`, md);
console.log(md);

const coreFailed = core ? core.failed : 0;
const browserFailed = browser && !browser.skipped && !browser.fatal ? browser.checks.filter((c) => !c.ok).length : (browser?.fatal ? 1 : 0);
process.exit(coreFailed + browserFailed > 0 ? 1 : 0);
