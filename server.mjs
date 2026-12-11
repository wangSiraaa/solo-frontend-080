// 本机静态服务器：node server.mjs [port]，默认 127.0.0.1:8787。
// 仅服务项目源程序；对文本资源启用 gzip，便于检验「冷屏下发 ≤ 125KB」。

import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readFile as rf } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const PORT = Number(process.env.PORT || process.argv[2] || 8787);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8'
};

const gzipCache = new Map();

async function gzipCached(filePath, mtime) {
  const key = filePath;
  const hit = gzipCache.get(key);
  if (hit && hit.mtime === mtime) return hit.buf;
  const raw = await rf(filePath);
  const buf = await new Promise((resolve, reject) =>
    zlib.gzip(raw, { level: 9 }, (err, out) => (err ? reject(err) : resolve(out)))
  );
  gzipCache.set(key, { mtime, buf });
  return buf;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}`);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';

    // 防路径穿越：规范化后必须仍在 ROOT 内
    const filePath = path.normalize(path.join(ROOT, pathname));
    if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
      send(res, 403, 'Forbidden');
      return;
    }

    let st;
    try {
      st = await stat(filePath);
    } catch {
      send(res, 404, 'Not Found');
      return;
    }
    if (st.isDirectory()) {
      send(res, 403, 'Directory listing disabled');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const acceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');

    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (acceptGzip && (ext === '.js' || ext === '.mjs' || ext === '.css' || ext === '.html' || ext === '.json')) {
      try {
        const gz = await gzipCached(filePath, st.mtimeMs);
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', gz.length);
        res.writeHead(200);
        res.end(gz);
        return;
      } catch {
        // 压缩失败则回退明文
      }
    }

    res.setHeader('Content-Length', st.size);
    res.writeHead(200);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(filePath).pipe(res);
  } catch (err) {
    send(res, 500, `Server error: ${err.message}`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[cargo-station] http://${HOST}:${PORT}/  (root=${ROOT})`);
});

// 供联查脚本优雅关闭
export { server };
