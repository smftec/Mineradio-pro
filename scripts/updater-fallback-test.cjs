// 自动更新模块的行为验证 —— 独立 Electron 进程 + 真实 electron-updater + 两个本地更新源。
// 用法:./node_modules/electron/dist/electron.exe scripts/updater-fallback-test.cjs
// 背景:
//   · "直连下载失败自动切镜像"是 README 明确宣传的能力,但 electron-updater 的 downloadUpdate() 沿用
//     检测阶段缓存的源信息(setFeedURL 只清客户端不清缓存),不重新检测就不会真的从镜像下载;
//   · 跳过了某个版本之后手动"检查更新",该版本既不发"有更新"也不发"已是最新",界面停在"正在检查…"。
// 两个问题都只在打包版出现(开发模式直接短路),所以在独立进程里把 isPackaged 伪造为 true 来走真实代码。
// 更新源 A:提供 latest.yml,但安装包 404(检测可达、下载失败);源 B:两者都提供。
const { app, dialog } = require('electron');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmpRoot = os.tmpdir();
// 临时 userData 在进程存活期间被 Chromium 锁着(Local Storage 的 LOCK 文件),退出前删不干净:
// 每次启动先清掉上一次运行留下的目录
for (const name of fs.readdirSync(tmpRoot)) {
  if (name.startsWith('mpro-updater-test-')) { try { fs.rmSync(path.join(tmpRoot, name), { recursive: true, force: true }); } catch { /* ignore */ } }
}
const tmp = fs.mkdtempSync(path.join(tmpRoot, 'mpro-updater-test-'));
app.setPath('userData', tmp);
// electron-updater 的下载缓存不在 userData 里,而在 %LOCALAPPDATA%\<updaterCacheDirName>:
// 用测试专用名字,不碰真实应用的缓存目录
const CACHE_NAME = 'mineradio-pro-updater-harness';
const cacheDir = path.join(process.env.LOCALAPPDATA || '', CACHE_NAME);
// 独立进程里没人点模态框:主进程未捕获异常一律打印后退出,并设总看门狗
dialog.showErrorBox = (title, content) => console.error('[errbox]', title, String(content).split('\n')[0]);
process.on('uncaughtException', (e) => { console.error('[uncaught]', e?.stack || e); app.exit(2); });
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e?.stack || e));
setTimeout(() => { console.error('[watchdog] harness did not finish in 150s'); app.exit(3); }, 150_000).unref?.();
require('electron-updater').autoUpdater.logger = {
  info: (m) => console.log('[eu]', ...[].concat(m)), warn: (m) => console.log('[eu:warn]', ...[].concat(m)),
  error: (m) => console.log('[eu:error]', ...[].concat(m)), debug: () => {},
};

// 当前"发布版本":每个场景换一个版本与载荷,避免 electron-updater 直接命中上一场景的下载缓存
function makeRelease(version) {
  const payload = crypto.randomBytes(1024 * 1024); // 1MB 伪安装包
  const sha512 = crypto.createHash('sha512').update(payload).digest('base64');
  const asset = `Mineradio-pro-${version}.exe`;
  const yml = [
    `version: ${version}`,
    "releaseDate: '2026-11-29T00:00:00.000Z'",
    `releaseName: ${version} 测试更新`,
    `path: ${asset}`,
    'files:',
    `  - url: ${asset}`,
    `    sha512: ${sha512}`,
    `    size: ${payload.length}`,
    '',
  ].join('\n');
  return { version, asset, payload, yml };
}
const release = makeRelease('99.0.0');

function startServer(serveAsset) {
  const log = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname; // electron-updater 带 ?noCache= 查询串
    log.push(pathname.split('/').pop());
    if (pathname.endsWith('/latest.yml')) { res.writeHead(200, { 'Content-Type': 'text/yaml' }); res.end(release.yml); return; }
    if (pathname.endsWith(release.asset) && serveAsset) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': release.payload.length });
      res.end(release.payload);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, log, url: `http://127.0.0.1:${server.address().port}/` })));
}

app.whenReady().then(async () => {
  const out = {};
  let A = null, B = null;
  const events = [];
  // 伪造打包态后,electron-updater 会在可执行文件旁找打包版才有的 resources/app-update.yml:
  // 临时放一份(generic 指向源 B),结束时删除
  const updateYml = path.join(process.resourcesPath, 'app-update.yml');
  const hadUpdateYml = fs.existsSync(updateYml);
  const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_r, rej) => setTimeout(() => rej(new Error('timeout: ' + label)), ms))]);
  const lastType = () => events[events.length - 1]?.type;
  try {
    A = await startServer(false);
    B = await startServer(true);
    // 伪造打包态(开发模式下 updater.checkForUpdates 直接返回)
    try { Object.defineProperty(app, 'isPackaged', { value: true, configurable: true }); } catch (e) { out.isPackagedFakeFailed = e.message; }
    out.fakedPackaged = app.isPackaged === true;
    fs.writeFileSync(updateYml, `provider: generic\nurl: ${B.url}\nupdaterCacheDirName: ${CACHE_NAME}\n`);

    const store = await import('../desktop/lib/store.js');
    store.initStores();
    const { windows } = await import('../desktop/lib/windows.js');
    windows.main = { isDestroyed: () => false, destroy() {}, webContents: { send: (ch, payload) => { if (ch === 'update:event') events.push(payload); } } };
    const safe = await import('../desktop/lib/safe-config.js');
    // 镜像表只能在内置范围内取值:原地替换为本地两个源(同一个数组对象,校验与使用处同时生效)
    safe.MIRRORS.splice(0, safe.MIRRORS.length, A.url, B.url);
    const updater = await import('../desktop/lib/updater.js');
    updater.initUpdater({ autoCheckDelayMs: 1e12 });
    // 产品代码在 initUpdater 里开启"退出时安装":测试进程退出时不得尝试执行"已下载的安装包"(这里下载的是伪安装包)
    require('electron-updater').autoUpdater.autoInstallOnAppQuit = false;
    const cfg = () => store.getStore('config').data;

    // 1. 自定义源完整链路(v3.16 打包版实测过的路径,作为回归)
    Object.assign(cfg(), { update: { autoCheck: true, customUrl: B.url, skippedVersion: '', mirror: 'off', preferredMirror: '' } });
    events.length = 0;
    await withTimeout(updater.checkForUpdates(true), 30000, 'custom check');
    out.customSourceDetects = events.some((e) => e.type === 'available' && e.version === release.version);
    await withTimeout(updater.downloadUpdate(), 30000, 'custom download');
    out.customSourceDownloads = events.some((e) => e.type === 'downloaded') && events.some((e) => e.type === 'progress');

    // 2. 跳过了最新版本后再手动检查:必须有一个终态事件,不能停在"正在检查…"
    Object.assign(cfg(), { update: { autoCheck: true, customUrl: B.url, skippedVersion: release.version, mirror: 'off', preferredMirror: '' } });
    events.length = 0;
    await withTimeout(updater.checkForUpdates(true), 30000, 'skipped check');
    out.skippedCheckEvents = events.map((e) => e.type).join(' → ');
    out.skippedCheckSettles = ['skipped', 'not-available', 'available'].includes(lastType());

    // 3. 镜像回退:换一个新版本(不命中上一场景的缓存)。检测走源 A 成功,下载时 A 不可用 →
    //    必须真的改从源 B 下载(此配置下"直连"候选落到 preferredMirror = A,同样失败;只有 B 能提供安装包)
    Object.assign(release, makeRelease('99.1.0'));
    Object.assign(cfg(), { update: { autoCheck: true, customUrl: '', skippedVersion: '', mirror: 'auto', preferredMirror: A.url } });
    events.length = 0; A.log.length = 0; B.log.length = 0;
    await withTimeout(updater.checkForUpdates(false), 30000, 'mirror check');
    out.mirrorCheckAvailable = events.some((e) => e.type === 'available' && e.version === '99.1.0');
    const before = events.length;
    let downloadError = null;
    try { await withTimeout(updater.downloadUpdate(), 40000, 'fallback download'); } catch (e) { downloadError = e.message; }
    out.fallbackDownloadEvents = events.slice(before).map((e) => e.type).filter((t) => t !== 'progress').join(' → ');
    out.fallbackDownloadsFromMirror = events.some((e) => e.type === 'downloaded' && e.version === '99.1.0') && B.log.includes(release.asset);
    out.preferredMirrorUpdated = cfg().update.preferredMirror === B.url;
    out.downloadError = downloadError || events.filter((e) => e.type === 'error').map((e) => e.message).join(' | ') || '';

    // 4. 所有候选都不可达:给出明确的失败终态(而不是一直转圈)
    Object.assign(cfg(), { update: { autoCheck: true, customUrl: 'http://127.0.0.1:9/', skippedVersion: '', mirror: 'off', preferredMirror: '' } });
    events.length = 0;
    await withTimeout(updater.checkForUpdates(true), 30000, 'unreachable check');
    out.unreachableSettles = lastType() === 'error' && /检查更新失败/.test(events[events.length - 1].message || '');
  } catch (e) {
    out.error = String(e?.stack || e).slice(0, 500);
  } finally {
    A?.server.close(); B?.server.close();
    if (!hadUpdateYml) { try { fs.unlinkSync(updateYml); } catch { /* ignore */ } }
    try { fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    // 临时 userData 退出前删不干净(见文件头):下次运行启动时清理
  }
  out.allPass = Object.entries(out).every(([k, v]) => ['allPass', 'skippedCheckEvents', 'fallbackDownloadEvents', 'downloadError', 'error', 'fakedPackaged'].includes(k)
    ? (k === 'error' ? !out.error : true) : v === true) && out.fakedPackaged;
  console.log(JSON.stringify(out, null, 1));
  app.exit(out.allPass ? 0 : 1);
});
