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

// 解码后的路径里凡以 ".." 开头的段一律拒绝:Win32 会剥离段尾的点和空格,
// ".. " 这类段 normalize 不认为是父目录、前缀校验也拦不住,文件系统却按 ".." 解析
function safeJoin(root, urlPath) {
  let dec;
  try { dec = decodeURIComponent(urlPath); } catch { return null; }
  if (dec.split(/[/\\]/).some((s) => /^\.\.[ .]*$/.test(s))) return null;
  return join(root, normalize(dec).replace(/^(\.\.[/\\])+/, ''));
}

// 默认固定端口(避开 Windows 临时端口段 49152-65535)。localStorage 以 origin(含端口)
// 为键:端口每次随机 → origin 每次不同 → 界面模式/Folia 视觉状态等持久化数据每次启动清零
// (此前 listen(0) 导致"恢复上次界面选择"自始不生效)。首选上次端口,其次默认端口,
// 都被占用才回退随机端口,由调用方把新端口写回 config
export const DEFAULT_PORT = 47803;

const listenOn = (srv, p) => new Promise((resolve, reject) => {
  const onErr = (e) => { srv.removeListener('listening', onOk); reject(e); };
  const onOk = () => { srv.removeListener('error', onErr); resolve(); };
  // 监听失败(EMFILE/端口被占/套接字异常)必须 reject,否则 await startServer
  // 永不结算,whenReady 链停在第一句 —— 窗口永不创建且零反馈
  srv.once('error', onErr);
  srv.once('listening', onOk);
  srv.listen(p, '127.0.0.1');
});

export function startServer(publicRoot, preferredPort = 0) {
  if (server) {
    return new Promise((resolve) => {
      if (port) resolve({ port, origin: `http://127.0.0.1:${port}` });
      else server.once('listening', () => resolve({ port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` }));
    });
  }
  const handler = (req, res) => {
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
      // 前缀必须带分隔符 + 拒绝 null 字节 + 穿越段(safeJoin 返回 null)
      if (!file || !file.toLowerCase().startsWith(publicRoot.toLowerCase() + '\\')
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
  };
  const make = () => {
    const s = http.createServer(handler);
    s.on('error', (e) => console.error('[server]', e.message));
    return s;
  };
  server = make();
  return (async () => {
    const ok = (p) => Number.isInteger(p) && p > 1024 && p < 65536;
    const cands = [...new Set([preferredPort, DEFAULT_PORT].filter(ok))];
    let bound = false;
    for (const p of cands) {
      try { await listenOn(server, p); bound = true; break; }
      catch { server = make(); /* 端口被占/被系统保留:换新实例试下一个 */ }
    }
    if (!bound) await listenOn(server, 0); // 随机端口兜底;再失败向上抛出由启动流程兜底
    port = server.address().port;
    console.log('[server] listening on http://127.0.0.1:' + port);
    return { port, origin: `http://127.0.0.1:${port}` };
  })();
}

export function getServerOrigin() {
  return port ? `http://127.0.0.1:${port}` : '';
}

export function stopServer() {
  if (server) { server.close(); server = null; port = 0; }
}
