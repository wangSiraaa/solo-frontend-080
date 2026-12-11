// 存储适配器：浏览器用 localStorage 永久落锁；Node 联查用内存 Map（同接口）。

export function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _dump: () => ({ ...Object.fromEntries(map) })
  };
}

export function browserStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      const ls = globalThis.localStorage;
      const probe = '__cargo_probe__';
      ls.setItem(probe, '1');
      ls.removeItem(probe);
      return ls;
    }
  } catch {
    /* 隐私模式 / 受限环境下降级为内存 */
  }
  return memoryStorage();
}
