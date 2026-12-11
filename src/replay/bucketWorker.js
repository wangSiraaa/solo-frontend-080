// 底图栅格化 Worker：把 32k 记录的时间桶极值计算移出主线程。
// 主线程拖动滑块只移动 DOM 游标；切筛选 / 缩放 / 改刻度时才发任务，
// 结果按代际 id 回传，过期结果在主线程被 FrameGuard 丢弃。

import { bucketExtremes, bucketSecurity, equalStrideSample } from '../shared/bucket.js';

self.onmessage = (e) => {
  const msg = e.data || {};
  try {
    if (msg.kind === 'base-temp') {
      const bucket = bucketExtremes(msg.records, {
        start: msg.start,
        end: msg.end,
        bucketCount: msg.bucketCount
      });
      const legacy = msg.legacyOverlay
        ? equalStrideSample(msg.records, Math.min(720, msg.records.length))
        : null;
      self.postMessage({ id: msg.id, ok: true, bucket, legacy });
    } else if (msg.kind === 'base-security') {
      const security = bucketSecurity(msg.records, {
        start: msg.start,
        end: msg.end,
        bucketCount: msg.bucketCount
      });
      self.postMessage({ id: msg.id, ok: true, security });
    } else if (msg.kind === 'overview') {
      const bucket = bucketExtremes(msg.records, {
        start: msg.start,
        end: msg.end,
        bucketCount: msg.bucketCount
      });
      self.postMessage({ id: msg.id, ok: true, bucket });
    } else {
      self.postMessage({ id: msg.id, ok: false, error: `unknown kind ${msg.kind}` });
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String(err && err.stack ? err.stack : err) });
  }
};
