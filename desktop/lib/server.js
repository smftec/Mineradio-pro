// 本地 HTTP 静态服务:为 Folia 同源 iframe 集成提供页面与资产(127.0.0.1 仅本机)
// 参考原版 server.js 的架构思路(随机端口 + 仅本机绑定),实现自研。
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { getCoverDir } from './metadata.js';

let server = null;
let port = 0;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.vtt': 'text/vtt', '.bin': 'application/octet-stream',
};

function safeJoin(root, urlPath) {
  const clean = normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, '');
  return join(root, clean);
}

export function startServer(publicRoot) {
  if (server) {
    return new Promise((resolve) => {
      if (port) resolve({ port, origin: `http://127.0.0.1:${port}` });
      else server.once('listening', () => resolve({ port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` }));
    });
  }
  server = http.createServer((req, res) => {
    try {
      // Host 校验:仅接受本机来源,DNS rebinding / 跨站探测直接拒绝
      const host = String(req.headers.host || '');
      if (!/^127\.0\.0\.1(:\d+)?$/.test(host)) {
        res.writeHead(403); res.end('forbidden'); return;
      }
      const u = new URL(req.url, 'http://127.0.0.1');
      let pathname = u.pathname;

      // 封面端点:/api/cover?path=<封面绝对路径>(限封面缓存目录)
      if (pathname === '/api/cover') {
        // normalize 消除 .. 段后再做前缀校验(与 mpro:// 同一策略)
        let p = u.searchParams.get('path') || '';
        try { p = normalize(p); } catch { res.writeHead(403); res.end('forbidden'); return; }
        const coverDir = (getCoverDir() || '').toLowerCase();
        // 前缀必须带分隔符,避免 covers-evil 同级目录绕过
        if (!p || !coverDir || p.includes('\u0000') || !p.toLowerCase().startsWith(coverDir + '\\')) {
          res.writeHead(403); res.end('forbidden'); return;
        }
        let st = null;
        try { st = statSync(p); } catch { /* not found below */ }
        if (!st || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, {
          'Content-Type': p.endsWith('.png') ? 'image/png' : 'image/jpeg',
          'Cache-Control': 'max-age=86400',
        });
        const stream = createReadStream(p);
        stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }

      // 根 → index.html
      if (pathname === '/') pathname = '/index.html';
      const file = safeJoin(publicRoot, pathname);
      // 前缀必须带分隔符 + 拒绝 null 字节
      if (!file.toLowerCase().startsWith(publicRoot.toLowerCase() + '\\')
        || file.includes('\u0000')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return;
      }
      let st2 = null;
      try { st2 = statSync(file); } catch { /* not found below */ }
      if (!st2 || !st2.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      const stream2 = createReadStream(file);
      stream2.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      res.on('close', () => stream2.destroy());
      stream2.pipe(res);
    } catch (e) {
      try { res.writeHead(500); res.end('error'); } catch { /* ignore */ }
    }
  });
  server.on('error', (e) => console.error('[server]', e.message));
  return new Promise((resolve, reject) => {
    // 监听失败(EMFILE/套接字异常等低概率)必须 reject,否则 await startServer
    // 永不结算,whenReady 链停在第一句 —— 窗口永不创建且零反馈
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      console.log('[server] listening on http://127.0.0.1:' + port);
      resolve({ port, origin: `http://127.0.0.1:${port}` });
    });
  });
}

export function getServerOrigin() {
  return port ? `http://127.0.0.1:${port}` : '';
}

export function stopServer() {
  if (server) { server.close(); server = null; port = 0; }
}
