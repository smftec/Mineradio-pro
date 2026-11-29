// 曲库:扫描 / 监控(chokidar)/ 索引
import chokidar from 'chokidar';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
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
let scanAbort = false;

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
    getStore('library').scheduleSave();
    if (!silent) send('library:updated', { track });
    return true;
  } catch {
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

// 递归收集音频文件;unsupportedOut 收集"识别但暂不支持"的格式(如 .dff)
function walk(dir, out, unsupportedOut) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out, unsupportedOut);
    else {
      const e2 = extname(e.name).toLowerCase();
      if (AUDIO_EXT.has(e2)) out.push(p);
      else if (unsupportedOut && UNSUPPORTED_EXT.has(e2)) unsupportedOut.push(p);
    }
  }
}

// 扫描多个文件夹(批量导入);扫描期间新到的请求排入 pending,结束后自动接续
// (此前 busy 直接返回"失败",但 addFolder 已把文件夹入库 → 已加入未扫描的不一致态)
let pendingScan = [];

export async function scanFolders(folders) {
  if (scanning) {
    pendingScan.push(...folders);
    return { ok: false, reason: 'busy' };
  }
  scanning = true;
  let added = 0;
  let unsupported = 0;
  try {
    for (const folder of folders) {
      if (!existsSync(folder)) continue;
      const files = [];
      const unsupportedFiles = [];
      walk(folder, files, unsupportedFiles);
      // 统计暂不支持的格式(如 DFF),扫描结束后提示
      unsupported += unsupportedFiles.length;
      const total = files.length;
      let done = 0;
      // 并发 4 解析
      const queue = [...files];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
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
export async function initLibrary() {
  initMetadata();
  const store = getStore('library');
  const cfg = getStore('config');
  const customCovers = cfg.data.customCovers || {};
  // 分批校验文件存在性:全量同步 existsSync 在网络盘/万首库会阻塞主线程数秒,
  // 每 200 条让出一次事件循环,窗口与 IPC 保持响应
  const entries = Object.entries(store.data.tracks || {});
  let removed = 0;
  let sinceYield = 0;
  for (const [id, t] of entries) {
    if (existsSync(t.path)) {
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

  const folders = store.data.folders || [];
  if (folders.length) {
    // 后台静默同步标签变更(mtime 变化的重新解析)
    syncChangedFiles();
    startWatcher(folders);
  }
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
  for (const [id, t] of Object.entries(store.data.tracks || {})) {
    if (!existsSync(t.path)) { delete store.data.tracks[id]; continue; }
    const ck = t.album || '未知专辑';
    if (customCovers[ck] && t.cover !== customCovers[ck]) { t.cover = customCovers[ck]; t.thumb = ''; }
    tracks.set(id, t);
  }
  store.scheduleSave();
  startWatcher(store.data.folders || []);
  send('library:changed', { tracks: tracksForUi() });
}

// 启动后后台同步标签变更(mtime 变化的重新解析),异步并发执行不阻塞启动
async function syncChangedFiles() {
  const CONC = 4;
  const pending = [];
  for (const [, t] of tracks) pending.push(t.path);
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

export function startWatcher(folders) {
  stopWatcher();
  if (!folders.length) return;
  watcher = chokidar.watch(folders, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 800, pollInterval: 120 },
    ignored: (p) => {
      const base = basename(p);
      return base.startsWith('.');
    },
  });
  watcher
    .on('add', (p) => indexFile(p))
    .on('change', (p) => indexFile(p))
    .on('unlink', (p) => removeFile(p))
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
  const store = getStore('library');
  const folders = store.data.folders || (store.data.folders = []);
  if (!folders.includes(folder)) folders.push(folder);
  store.scheduleSave();
  startWatcher(folders);
  return scanFolders([folder]);
}

export function removeFolder(folder) {
  const store = getStore('library');
  store.data.folders = (store.data.folders || []).filter((f) => f !== folder);
  store.scheduleSave();
  // 移除该文件夹下的曲目(带分隔符比较,避免误删 C:\MusicX 同前缀目录)
  const normFolder = folder.toLowerCase().replace(/[\\/]+$/, '') + '\\';
  for (const [id, t] of [...tracks]) {
    if (t.path.toLowerCase().startsWith(normFolder)) {
      tracks.delete(id);
      delete store.data.tracks[id];
    }
  }
  store.scheduleSave();
  startWatcher(store.data.folders);
  send('library:changed', { tracks: tracksForUi() });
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
