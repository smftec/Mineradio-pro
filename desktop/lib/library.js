// 曲库:扫描 / 监控(chokidar)/ 索引
import chokidar from 'chokidar';
import { statSync, existsSync } from 'node:fs';
// readdir 必须取 Promise 版:fs.readdir 省略回调不返回 Promise,而是抛 ERR_INVALID_ARG_TYPE
import { stat, readdir } from 'node:fs/promises';
import { join, extname, basename, dirname, normalize } from 'node:path';
import { createHash } from 'node:crypto';
import { getStore } from './store.js';
import { readMetadata, initMetadata, ensureThumbs } from './metadata.js';

export const AUDIO_EXT = new Set(['.mp3', '.m4a', '.m4b', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus', '.webm', '.weba', '.aif', '.aiff', '.ape', '.dsf']);
// 识别但暂不支持解码的格式(播放时给出明确提示而非静默忽略)
export const UNSUPPORTED_EXT = new Set(['.dff']); // DFF(DIFF)暂不支持,.ape/.dsf 经转码播放

const tracks = new Map(); // id -> track
let watcher = null;
let mainWindow = null;
let scanning = false;
let scanGen = 0; // removeFolder 时递增:让在途扫描尽快停下
let purgeAfterScan = new Set(); // 扫描期间被移除的文件夹:收尾时清掉在途解析回填的曲目
let readyPromise = Promise.resolve(); // 首批全量索引就绪(lib:getAll 等启动期读取须等待)
const offline = new Set(); // 根目录暂不可达的曲库文件夹(pathKey):其下曲目保留不删

const pathKey = (p) => String(p).toLowerCase().replace(/\//g, '\\').replace(/[\\/]+$/, ''); // 统一分隔符:备份里的路径可能是正斜杠
const isUnder = (path, keys) => {
  const p = pathKey(path);
  for (const k of keys) if (p === k || p.startsWith(k + '\\')) return true;
  return false;
};

function trackIdOf(p) {
  return createHash('md5').update(p.toLowerCase()).digest('hex').slice(0, 16);
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

export function setMainWindow(w) {
  mainWindow = w;
}

function toTrack(path, meta) {
  let st = null;
  try { st = statSync(path); } catch { /* 读取失败时字段留空 */ }
  return {
    id: trackIdOf(path),
    path,
    ext: extname(path).slice(1).toLowerCase(),
    size: st?.size || 0,
    mtimeMs: st?.mtimeMs || 0,
    addedAt: Date.now(),
    folder: dirname(path),
    fileName: basename(path),
    ...meta,
  };
}

// mpro:// 协议白名单:精确匹配索引,或位于受监控的曲库文件夹内
// 先 normalize 消除 .. / . 段再做前缀校验,字面量 ".." 无法绕过
export function isAllowedMediaPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\u0000')) return false;
  let norm;
  try { norm = normalize(p).toLowerCase(); } catch { return false; }
  if (norm.split('\\').includes('..')) return false;
  if (tracks.has(trackIdOf(norm))) return true;
  const folders = getStore('library').data.folders || [];
  for (const f of folders) {
    const nf = normalize(f).toLowerCase().replace(/[\\/]+$/, '');
    if (norm.startsWith(nf + '\\')) return true;
  }
  return false;
}

async function indexFile(path, { silent = false } = {}) {
  if (!AUDIO_EXT.has(extname(path).toLowerCase())) return false;
  try {
    const meta = await readMetadata(path);
    const track = toTrack(path, meta);
    const existing = tracks.get(track.id);
    if (existing) track.addedAt = existing.addedAt;
    // 自定义封面覆盖必须先于 thumb 保留:thumb 属于"最终封面" —— 若先保留旧 thumb
    // 再把 cover 覆盖成自定义路径,列表缩略会显示旧内嵌封面的错图
    const ck = getStore('config').data;
    const cc = ck.customCovers || {};
    if (cc[track.album || '未知专辑']) track.cover = cc[track.album || '未知专辑'];
    // 封面未变时保留已生成的缩略引用(重索引重建对象会丢 thumb,列表退回全尺寸解码)
    if (existing && existing.thumb && existing.cover === track.cover) track.thumb = existing.thumb;
    tracks.set(track.id, track);
    getStore('library').data.tracks[track.id] = track;
    // 扫描期间只标脏不排定时写:大文件夹里文件间隔一旦超过防抖窗,就会每文件触发一次
    // 全量 stringify + fsync;扫描结束统一 flushAll 落盘
    if (scanning) getStore('library').markDirty();
    else getStore('library').scheduleSave();
    if (!silent) send('library:updated', { track });
    return true;
  } catch (e) {
    // 静默吞掉会让"扫不到新歌"无从排查;按文件给出原因(损坏/被占用/解析失败)
    console.warn('[library] index failed:', path, e?.code || e?.message);
    return false;
  }
}

function removeFile(path) {
  const id = trackIdOf(path);
  if (tracks.has(id)) {
    tracks.delete(id);
    delete getStore('library').data.tracks[id];
    getStore('library').scheduleSave();
    send('library:removed', { id, path });
  }
}

// 递归收集音频文件;unsupportedOut 收集"识别但暂不支持"的格式(如 .dff)。
// 异步遍历 + 定期让出:同步 readdirSync 递归在盘符根 / 用户目录 / 网络盘上会冻结主线程
// 数秒到数分钟(窗口拖不动、IPC 无响应)。gen 用于扫描中途被取消时尽快退出
async function walk(dir, out, unsupportedOut, gen, budget) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    console.warn('[library] readdir failed:', dir, e?.code || e?.message);
    return;
  }
  for (const e of entries) {
    if (gen !== scanGen) return;
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, out, unsupportedOut, gen, budget);
    else {
      const e2 = extname(e.name).toLowerCase();
      if (AUDIO_EXT.has(e2)) out.push(p);
      else if (unsupportedOut && UNSUPPORTED_EXT.has(e2)) unsupportedOut.push(p);
    }
    if (--budget.n <= 0) {
      budget.n = 500;
      await new Promise((r) => setImmediate(r));
    }
  }
}

// 扫描多个文件夹(批量导入);扫描期间新到的请求排入 pending,结束后自动接续
// (此前 busy 直接返回"失败",但 addFolder 已把文件夹入库 → 已加入未扫描的不一致态)
let pendingScan = [];

export async function scanFolders(folders) {
  if (scanning) {
    pendingScan.push(...folders);
    return { ok: true, queued: true, added: 0, unsupported: 0 }; // 已排队:调用方给"排队中"而非"失败"反馈
  }
  scanning = true;
  const gen = scanGen;
  let added = 0;
  let unsupported = 0;
  try {
    for (const folder of folders) {
      // 已被移除的文件夹不再扫描:排队等待期间被移除时,收尾清理先于接续扫描执行,
      // 不拦的话接续扫描会把刚清掉的曲目重新加回(备份恢复改写文件夹列表同理)
      if (!existsSync(folder) || !(getStore('library').data.folders || []).includes(folder)) continue;
      const files = [];
      const unsupportedFiles = [];
      await walk(folder, files, unsupportedFiles, gen, { n: 500 });
      console.log(`[scan] ${folder} → ${files.length} 个音频文件`);
      // 统计暂不支持的格式(如 DFF),扫描结束后提示
      unsupported += unsupportedFiles.length;
      const total = files.length;
      let done = 0;
      // 并发 4 解析
      const queue = [...files];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          if (gen !== scanGen) return; // 文件夹在扫描途中被移除:停止解析
          const p = queue.shift();
          const isNew = !tracks.has(trackIdOf(p));
          if (await indexFile(p, { silent: true })) {
            if (isNew) added++;
          }
          done++;
          if (done % 5 === 0 || done === total) {
            send('library:scan-progress', { done, total, added, folder });
          }
        }
      });
      await Promise.all(workers);
      // 扫描中途被移除而提前停止:也要发终态进度,否则渲染端的扫描浮条永远不收
      if (gen !== scanGen) send('library:scan-progress', { done: total, total, added, folder });
    }
    // 扫描途中被移除的文件夹:并发 worker 里在途的几次解析可能已把曲目写回,收尾再清一遍
    if (purgeAfterScan.size) {
      for (const f of purgeAfterScan) dropTracksUnder(f);
      purgeAfterScan.clear();
    }
    // 扫描完成统一落盘(扫描期间的高频防抖写合并为一次)
    getStore('library').flushAll();
    // 扫描完成补齐封面缩略(新解析曲目;分批让出事件循环,不再冻结主线程)
    try {
      const n = await ensureThumbs(allTracks());
      if (n > 0) { getStore('library').scheduleSave(); console.log('[thumbs] ensured after scan:', n); }
    } catch (e) { console.error('[thumbs]', e.message); }
  } finally {
    scanning = false;
  }
  send('library:changed', { tracks: tracksForUi() });
  // 接续扫描期间排入的文件夹(递归调用此时 scanning 已复位)
  if (pendingScan.length) {
    const next = pendingScan;
    pendingScan = [];
    const r = await scanFolders(next);
    added += r.added || 0;
    unsupported += r.unsupported || 0;
  }
  return { ok: true, added, unsupported };
}

// 启动:加载索引 + 同步缺失 + 恢复监控
// ---- 文件夹可达性 ----
// 根目录不可达(外置盘未挂载 / NAS 未就绪)≠ 文件被删。按根目录判定一次:其下曲目
// 原样保留(否则开机自启时该盘曲目被整库抹掉,歌单与收藏引用悬空),也避免对不可达的
// 网络路径逐文件 existsSync —— 同步调用会冻结主线程直到 SMB 超时。探测走线程池 + 超时
// 每个文件夹各自保留进行中的探测:主机离线时 OS 层的 stat 可能挂几十秒,期间复用同一个
// Promise,不反复发起新请求。此前是全局单飞标志 —— 挂死的 NAS 会让排在它后面的正常本地盘
// 也被直接判成"不可达",且 20 秒回探每次都撞上仍在挂起的标志,那个本地盘永远恢复不了
const probes = new Map(); // pathKey → 进行中的 stat
function probeFolder(dir) {
  const key = pathKey(dir);
  let p = probes.get(key);
  if (!p) {
    p = stat(dir).then(() => true, () => false).finally(() => probes.delete(key));
    probes.set(key, p);
  }
  return p;
}
async function isReachable(dir) {
  let timer;
  try {
    // 超时不宜长:探测排在索引加载之前,离线文件夹会让启动多等一个超时周期
    return await Promise.race([probeFolder(dir), new Promise((r) => { timer = setTimeout(() => r(false), 1500); })]);
  } finally { clearTimeout(timer); }
}
async function refreshOffline(folders) {
  offline.clear();
  const res = await Promise.all(folders.map(isReachable)); // 并行:多个文件夹的超时不叠加
  folders.forEach((f, i) => { if (!res[i]) offline.add(pathKey(f)); });
  return offline;
}

// 离线文件夹定期回探(20s):外置盘挂载 / NAS 就绪后自动恢复 watcher 与变更同步
let offlineTimer = null;
function watchOfflineRecovery() {
  clearInterval(offlineTimer);
  offlineTimer = null;
  if (!offline.size) return;
  offlineTimer = setInterval(async () => {
    const store = getStore('library');
    const folders = (store.data.folders || []).filter((f) => typeof f === 'string' && offline.has(pathKey(f)));
    let recovered = 0;
    for (const f of folders) {
      if (!(await isReachable(f))) continue;
      offline.delete(pathKey(f));
      recovered++;
      // 离线期间可能删过文件:按"根目录已可达"的正常规则清一遍
      const prefix = pathKey(f) + '\\';
      for (const [id, t] of [...tracks]) {
        if (t.path.toLowerCase().startsWith(prefix) && !existsSync(t.path)) { tracks.delete(id); delete store.data.tracks[id]; }
      }
    }
    if (!recovered) return;
    console.log('[library] folders back online:', recovered);
    store.scheduleSave();
    startWatcher(store.data.folders || []);
    syncChangedFiles();
    send('library:changed', { tracks: tracksForUi() });
    send('library:foldersOnline', { count: recovered });
    if (!offline.size) { clearInterval(offlineTimer); offlineTimer = null; }
  }, 20000);
}

export function initLibrary() {
  // 首批全量索引就绪前 lib:getAll 只会返回部分曲库(v3.19 分批 yield 窗口),
  // 启动期的会话恢复拿到截断队列后还会被定时器写回磁盘 → 启动期读取一律等待就绪
  readyPromise = initLibraryNow().catch((e) => console.error('[library] init failed:', e.message));
  return readyPromise;
}

export function libraryReady() {
  return readyPromise;
}

async function initLibraryNow() {
  initMetadata();
  const store = getStore('library');
  const cfg = getStore('config');
  const customCovers = cfg.data.customCovers || {};
  const folders = (store.data.folders || []).filter((f) => typeof f === 'string' && f);
  await refreshOffline(folders);
  if (offline.size) console.warn('[library] folders unreachable (tracks kept):', folders.filter((f) => offline.has(pathKey(f))));
  // 分批校验文件存在性:全量同步 existsSync 在网络盘/万首库会阻塞主线程数秒,
  // 每 200 条让出一次事件循环,窗口与 IPC 保持响应
  const entries = Object.entries(store.data.tracks || {});
  let removed = 0;
  let sinceYield = 0;
  for (const [id, t] of entries) {
    if (isUnder(t.path, offline)) {
      tracks.set(id, t); // 文件夹暂不可达:保留,不逐文件 stat
    } else if (existsSync(t.path)) {
      // 自定义封面覆盖(按专辑键):封面实际变化时旧 thumb 是错图,必须清掉
      const ck = t.album || '未知专辑';
      if (customCovers[ck]) {
        if (t.cover !== customCovers[ck]) { t.cover = customCovers[ck]; t.thumb = ''; }
      }
      tracks.set(id, t);
    } else {
      delete store.data.tracks[id];
      removed++;
    }
    if (++sinceYield >= 200) {
      sinceYield = 0;
      await new Promise((r) => setImmediate(r));
    }
  }
  // 有曲目消失才写盘:每次启动无条件 scheduleSave 是纯写放大
  if (removed > 0) store.scheduleSave();

  if (folders.length) {
    // 后台静默同步标签变更(mtime 变化的重新解析)
    syncChangedFiles();
    startWatcher(folders);
    watchOfflineRecovery();
  }
  if (offline.size) send('library:foldersOffline', { folders: folders.filter((f) => offline.has(pathKey(f))) });
  // 就绪广播:v3.19 的分批 yield 窗口内,渲染端启动早期的 lib:getAll 可能拿到
  // 部分曲库;此后只有 thumbs 补齐(n>0)才广播 —— 缩略齐全的库永远停在部分数据。
  // 无条件广播一次,渲染端 setTracks 纠偏。
  send('library:changed', { tracks: tracksForUi() });
  // 后台惰性补齐封面缩略(启动 4 秒后执行一次)
  setTimeout(async () => {
    try {
      const n = await ensureThumbs(allTracks());
      if (n > 0) {
        store.scheduleSave();
        send('library:changed', { tracks: tracksForUi() });
        console.log('[thumbs] ensured:', n);
      }
    } catch (e) { console.error('[thumbs]', e.message); }
  }, 4000);
}

// 从 store 重建内存索引 + 重启 watcher + 广播(备份恢复后调用)。
// 此前恢复只替换 store.data:library.js 的 tracks Map 与 chokidar 还是旧数据,
// 恢复与重启的窗口期内任何写盘事件都会把旧内存态写回新 JSON。
export async function reloadLibraryIndex() {
  const store = getStore('library');
  const cfg = getStore('config');
  const customCovers = cfg.data.customCovers || {};
  stopWatcher();
  tracks.clear();
  const folders = (store.data.folders || []).filter((f) => typeof f === 'string' && f);
  await refreshOffline(folders);
  for (const [id, t] of Object.entries(store.data.tracks || {})) {
    if (isUnder(t.path, offline)) { tracks.set(id, t); continue; } // 文件夹暂不可达:保留
    if (!existsSync(t.path)) { delete store.data.tracks[id]; continue; }
    const ck = t.album || '未知专辑';
    if (customCovers[ck] && t.cover !== customCovers[ck]) { t.cover = customCovers[ck]; t.thumb = ''; }
    tracks.set(id, t);
  }
  store.scheduleSave();
  startWatcher(folders);
  watchOfflineRecovery();
  send('library:changed', { tracks: tracksForUi() });
}

// 启动后后台同步标签变更(mtime 变化的重新解析),异步并发执行不阻塞启动
async function syncChangedFiles() {
  const CONC = 4;
  const pending = [];
  for (const [, t] of tracks) if (!isUnder(t.path, offline)) pending.push(t.path);
  let idx = 0;
  let changed = false;
  const workers = Array.from({ length: Math.min(CONC, pending.length) }, async () => {
    while (idx < pending.length) {
      const p = pending[idx++];
      try {
        const st = await stat(p);
        const known = tracks.get(trackIdOf(p));
        if (st.mtimeMs > (known?.mtimeMs || 0)) {
          await indexFile(p, { silent: true });
          changed = true;
        }
      } catch { /* 文件消失,由 watcher/unlink 处理 */ }
    }
  });
  await Promise.all(workers);
  if (changed) send('library:changed', { tracks: tracksForUi() });
}

// watcher 事件限流:批量拷入 N 个文件会触发 N 个并发元数据解析 + N 次全曲库广播。
// 改为并发 2 的串行队列 + 批尾一次 library:changed(删除仍逐条即时通知)
const watchQueue = [];
let watchActive = 0;
let watchDirty = false;
let watchBroadcastTimer = null;
function queueWatch(kind, p) {
  watchQueue.push([kind, p]);
  pumpWatchQueue();
}
function pumpWatchQueue() {
  while (watchActive < 2 && watchQueue.length) {
    const [kind, p] = watchQueue.shift();
    watchActive++;
    const task = kind === 'unlink' ? Promise.resolve(removeFile(p)) : indexFile(p, { silent: true });
    task.catch(() => {}).finally(() => { watchActive--; pumpWatchQueue(); });
  }
  if (watchActive || watchQueue.length) { watchDirty = true; return; }
  if (watchDirty) {
    watchDirty = false;
    clearTimeout(watchBroadcastTimer);
    watchBroadcastTimer = setTimeout(() => send('library:changed', { tracks: tracksForUi() }), 300);
  }
}

export function startWatcher(folders) {
  stopWatcher();
  // 离线文件夹不入监视(不可达路径只会刷 error);恢复可达后由回探重建
  const live = folders.filter((f) => typeof f === 'string' && f && !offline.has(pathKey(f)));
  if (!live.length) return;
  watcher = chokidar.watch(live, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 800, pollInterval: 120 },
    ignored: (p) => {
      const base = basename(p);
      return base.startsWith('.');
    },
  });
  watcher
    .on('add', (p) => queueWatch('add', p))
    .on('change', (p) => queueWatch('change', p))
    .on('unlink', (p) => queueWatch('unlink', p))
    .on('error', (err) => console.error('[watcher]', err.message))
    .on('addDir', () => {})
    .on('unlinkDir', () => {});
}

export function stopWatcher() {
  if (watcher) {
    watcher.close().catch(() => {});
    watcher = null;
  }
}

export function addFolder(folder) {
  // 入库前校验:不存在的目录(对话框返回后被移走 / 备份恢复来的失效路径)不得永久入册
  let okDir = false;
  try { okDir = typeof folder === 'string' && !!folder && statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true; } catch { okDir = false; }
  if (!okDir) return Promise.resolve({ ok: false, reason: 'notfound' });
  const store = getStore('library');
  const folders = store.data.folders || (store.data.folders = []);
  if (!folders.includes(folder)) folders.push(folder);
  store.scheduleSave();
  startWatcher(folders);
  return scanFolders([folder]);
}

// 移除文件夹下的曲目(带分隔符比较,避免误删 C:\MusicX 同前缀目录)
function dropTracksUnder(folder) {
  const store = getStore('library');
  const normFolder = pathKey(folder) + '\\';
  for (const [id, t] of [...tracks]) {
    if (t.path.toLowerCase().startsWith(normFolder)) {
      tracks.delete(id);
      delete store.data.tracks[id];
    }
  }
}

export function removeFolder(folder) {
  scanGen++; // 让在途扫描停下;worker 里仍在途的解析由扫描收尾的 purgeAfterScan 兜住
  if (scanning) purgeAfterScan.add(folder);
  const store = getStore('library');
  store.data.folders = (store.data.folders || []).filter((f) => f !== folder);
  store.scheduleSave();
  dropTracksUnder(folder);
  store.scheduleSave();
  startWatcher(store.data.folders);
  send('library:changed', { tracks: tracksForUi() });
  return { ok: true };
}

export async function addFiles(paths, { broadcast = true } = {}) {
  let added = 0;
  let unsupported = 0;
  for (const p of paths) {
    // 识别但暂不支持解码的格式(如 .dff):计入提示而非静默忽略
    if (UNSUPPORTED_EXT.has(extname(p).toLowerCase())) { unsupported++; continue; }
    const isNew = !tracks.has(trackIdOf(p));
    if (await indexFile(p, { silent: true }) && isNew) added++;
  }
  // broadcast=false 供批量导入路径(dropImport)使用:每文件一次全曲库广播
  // (结构化克隆数 MB + 渲染端全量重渲)在 200 个文件的拖入场景等于 200 次
  if (broadcast) send('library:changed', { tracks: tracksForUi() });
  return { ok: true, added, unsupported };
}

// 拖拽导入:路径混合文件与文件夹,按类型分发(文件夹走完整扫描+watcher)
export async function dropImport(paths) {
  const list = (Array.isArray(paths) ? paths : []).filter((p2) => typeof p2 === 'string' && p2);
  let added = 0;
  let unsupported = 0;
  let folders = 0;
  for (const p2 of list) {
    let st2 = null;
    try { st2 = statSync(p2); } catch { continue; }
    if (st2.isDirectory()) {
      const r = await addFolder(p2);
      if (r?.ok) { added += r.added || 0; unsupported += r.unsupported || 0; folders++; }
    } else if (st2.isFile()) {
      const r = await addFiles([p2], { broadcast: false });
      if (r?.ok) { added += r.added || 0; unsupported += r.unsupported || 0; }
    }
  }
  // 整批结束统一广播一次(渲染端一次 setTracks + 重渲,替代逐文件风暴)
  send('library:changed', { tracks: tracksForUi() });
  return { ok: true, added, unsupported, folders };
}

export function allTracks() {
  return [...tracks.values()];
}

// UI 载荷:剥离内嵌歌词全文(歌词经 lyrics:get 按需获取;万首库每次变更推送可省数十 MB 克隆)
export function tracksForUi() {
  return [...tracks.values()].map((t) => {
    if (!t.lyrics) return t;
    const { lyrics, ...rest } = t;
    return rest;
  });
}

// 重新解析单曲(自定义封面移除后恢复内嵌封面)
export async function reindexTrack(path) {
  return indexFile(path, { silent: true });
}

export function getTrack(id) {
  return tracks.get(id) || null;
}

export function isScanning() {
  return scanning;
}
