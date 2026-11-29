// 自动更新管线 E2E 用本地源:提供 latest.yml + 假安装包(校验用 sha512/size 真实匹配)
// 用法:node scripts/mock-update.cjs  (后台常驻,127.0.0.1:9465)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE = path.join(process.env.TEMP || 'C:\\Temp', 'mineradio-update-mock', 'Mineradio-pro-99.0.0.exe');
fs.mkdirSync(path.dirname(FILE), { recursive: true });
// 1MB 伪安装包(下载约 1-2 秒,进度事件可观测)
const buf = crypto.randomBytes(1024 * 1024);
fs.writeFileSync(FILE, buf);
const sha512 = crypto.createHash('sha512').update(buf).digest('base64');
const size = buf.length;

const latestYml = [
  'version: 99.0.0',
  "releaseDate: '2026-11-29T00:00:00.000Z'",
  'releaseName: 99.0.0 测试更新',
  'path: Mineradio-pro-99.0.0.exe',
  'files:',
  `  - url: Mineradio-pro-99.0.0.exe`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  '',
].join('\n');

const server = http.createServer((req, res) => {
  console.log('[mock-update]', req.method, req.url);
  const pathname = new URL(req.url, 'http://127.0.0.1:9465').pathname; // electron-updater 带 ?noCache= 查询串
  if (pathname.endsWith('/latest.yml')) {
    res.writeHead(200, { 'Content-Type': 'text/yaml' });
    res.end(latestYml);
    return;
  }
  if (pathname.endsWith('.exe')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
    res.end(buf);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(9465, '127.0.0.1', () => {
  console.log('[mock-update] listening on 127.0.0.1:9465');
  console.log('[mock-update] payload:', size, 'bytes, sha512:', sha512.slice(0, 12) + '…');
});
