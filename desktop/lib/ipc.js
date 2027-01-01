// IPC 路由:所有 invoke/send 通道集中注册
import electron from 'electron';
const { ipcMain, dialog, app, shell, BrowserWindow } = electron;
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getStore, stores } from './store.js';
import * as library from './library.js';
import { getLyrics } from './lyrics.js';
import * as playlists from './playlists.js';
import * as stats from './stats.js';
import { mountWallpaper, unmountWallpaper, isMounted, diagWindows } from './wallpaper.js';
import * as updater from './updater.js';
import { applyMediaKeys } from './shortcuts.js';
import * as translation from './translation.js';
import { detectFfmpeg, resetFfmpegCache } from './audio/transcode.js';
import * as weBridge from './we-bridge.js';
import * as backup from './backup.js';
import { sanitizeUpdate, sanitizeFfmpegPath } from './safe-config.js';
import {
  createMainWindow, createMiniWindow, closeMiniWindow,
  createDesktopLyricsWindow, closeDesktopLyricsWindow, windows, setMiniCollapsed,
} from './windows.js';

// 读取打包配置中的发布仓库信息(打包后 package.json 在 asar 内,fs 可直接读)
function getPublishInfo() {
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf-8'));
    const pub = pkg.build?.publish || {};
    return { owner: pub.owner || 'your-github-name', repo: pub.repo || 'Mineradio-pro' };
  } catch {
    return { owner: 'your-github-name', repo: 'Mineradio-pro' };
  }
}

function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function broadcastExcept(sender, channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && w.webContents !== sender) w.webContents.send(channel, payload);
  }
}

export function registerIpc() {
  // ---- 应用 / 窗口 ----
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    packaged: app.isPackaged,
  }));
  ipcMain.on('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
  ipcMain.on('win:maximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w) return;
    w.isMaximized() ? w.unmaximize() : w.maximize();
  });
  ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());

  ipcMain.on('mini:open', () => {
    const main = windows.main;
    const bounds = main && !main.isDestroyed() ? main.getBounds() : null;
    createMiniWindow();
    if (bounds && main && !main.isDestroyed()) main.hide();
  });
  ipcMain.on('mini:setOnTop', (_e, onTop) => {
    getStore('config').data.mini.onTop = !!onTop;
    getStore('config').scheduleSave();
    if (windows.mini && !windows.mini.isDestroyed()) windows.mini.setAlwaysOnTop(!!onTop);
  });
  ipcMain.on('mini:restore', () => {
    closeMiniWindow();
    createMainWindow();
  });
  ipcMain.on('mini:collapse', () => setMiniCollapsed(true));
  ipcMain.on('mini:expand', () => setMiniCollapsed(false));

  // ---- 曲库 ----
  ipcMain.handle('lib:pickFolder', async () => {
    const r = await dialog.showOpenDialog(windows.main, { properties: ['openDirectory'], title: '选择音乐文件夹' });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('lib:pickFiles', async () => {
    const r = await dialog.showOpenDialog(windows.main, {
      properties: ['openFile', 'multiSelections'],
      title: '选择音乐文件',
    });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('lib:addFolder', async (_e, folder) => {
    if (typeof folder !== 'string' || !folder) return { ok: false };
    const r = await library.addFolder(folder);
    return { ok: true, ...r };
  });
  ipcMain.handle('lib:addFiles', async (_e, paths) =>
    library.addFiles(Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : []));
  // 等首批全量索引就绪:启动早期(initLibrary 分批 yield 的间隙)直接返回会只有部分曲库,
  // 渲染端会话恢复据此映射队列 → 截断的队列随后被定时器写回磁盘
  ipcMain.handle('lib:getAll', async () => {
    await library.libraryReady();
    return library.tracksForUi();
  });
  ipcMain.handle('lib:getFolders', () => getStore('library').data.folders || []);
  ipcMain.handle('lib:removeFolder', (_e, folder) => {
    if (typeof folder !== 'string' || !folder) return { ok: false };
    return library.removeFolder(folder);
  });
  ipcMain.handle('lib:rescan', async () => {
    const folders = getStore('library').data.folders || [];
    return library.scanFolders(folders);
  });
  ipcMain.handle('lib:dropImport', (_e, paths) => library.dropImport(paths));
  ipcMain.handle('lib:reveal', (_e, filePath) => {
    if (typeof filePath === 'string' && filePath) shell.showItemInFolder(filePath);
    return true;
  });

  // ---- 播放 / 歌词 ----
  ipcMain.handle('lyrics:get', (_e, trackId) => getLyrics(library.getTrack(trackId)));
  // 迷你播放器 / 桌面歌词窗口:取当前曲目信息
  ipcMain.handle('player:getState', () => lastPlayerState);
  ipcMain.on('player:state', (e, state) => {
    lastPlayerState = state;
    broadcastExcept(e.sender, 'player:state', state);
  });
  ipcMain.on('player:tick', (e, tick) => {
    broadcastExcept(e.sender, 'player:tick', tick);
  });
  ipcMain.on('player:spec', (e, bins) => {
    broadcastExcept(e.sender, 'player:spec', bins);
  });
  // koffi 惰性加载后 mountWallpaper 可能 reject(原生库加载失败):不包会让渲染端
  // 的 invoke 抛出且状态条永久停在"正在挂载到桌面…"
  ipcMain.handle('wallpaper:mount', async (_e, mode) => {
    try {
      const r = await mountWallpaper(mode);
      broadcast('wallpaper:state', { active: isMounted() });
      return r ?? { ok: isMounted() };
    } catch (e) {
      console.error('[wallpaper] mount failed:', e?.message);
      broadcast('wallpaper:state', { active: isMounted() });
      return { ok: false, reason: e?.message || String(e) };
    }
  });
  ipcMain.handle('wallpaper:unmount', () => {
    const r = unmountWallpaper();
    broadcast('wallpaper:state', { active: false });
    return r;
  });
  ipcMain.handle('wallpaper:isMounted', () => isMounted());
  ipcMain.handle('wallpaper:diag', () => diagWindows());
  ipcMain.handle('we:detect', () => weBridge.detectWallpaperEngine());
  // WE 项目目录常在 Program Files 下,无权限写盘会抛异常:包成结构化结果,渲染端可 toast
  ipcMain.handle('we:export', async (_e, mode, params) => {
    try {
      return await weBridge.exportToWallpaperEngine(mode, params || {});
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  });
  ipcMain.handle('we:openProjects', () => weBridge.openWallpaperEngineProjects());
  ipcMain.on('player:command', (e, cmd, arg) => {
    broadcastExcept(e.sender, 'player:command', { cmd, arg });
  });

  // ---- 歌单 ----
  // 变更后广播 pl:changed:主窗侧边栏与 Folia 适配层的歌单视图保持一致(Folia 增删歌单曲也回传主窗)
  ipcMain.handle('pl:list', () => playlists.listPlaylists());
  ipcMain.handle('pl:create', (_e, name, trackIds) => {
    const r = playlists.createPlaylist(name, trackIds);
    broadcast('pl:changed', {});
    return r;
  });
  ipcMain.handle('pl:rename', (_e, id, name) => {
    const r = playlists.renamePlaylist(id, name);
    broadcast('pl:changed', {});
    return r;
  });
  ipcMain.handle('pl:remove', (_e, id) => {
    const r = playlists.removePlaylist(id);
    broadcast('pl:changed', {});
    return r;
  });
  ipcMain.handle('pl:addTracks', (_e, id, trackIds) => {
    const r = playlists.addToPlaylist(id, trackIds);
    broadcast('pl:changed', {});
    return r;
  });
  ipcMain.handle('pl:removeTrack', (_e, id, trackId) => {
    const r = playlists.removeFromPlaylist(id, trackId);
    broadcast('pl:changed', {});
    return r;
  });
  ipcMain.handle('pl:reorder', (_e, id, trackIds) => {
    const r = playlists.reorderPlaylist(id, trackIds);
    broadcast('pl:changed', {});
    return r;
  });

  // ---- 统计 / 续播 ----
  ipcMain.handle('stats:record', (_e, trackId, info) => stats.recordPlay(trackId, info || {}));
  ipcMain.handle('stats:progress', (_e, trackId, pos) => stats.updateProgress(trackId, pos));
  ipcMain.handle('stats:position', (_e, trackId) => stats.getPosition(trackId));
  ipcMain.handle('stats:all', () => stats.allStats());
  ipcMain.handle('stats:clearHistory', () => stats.clearHistory());
  ipcMain.handle('stats:reset', () => stats.resetStats());

  // ---- 设置 ----
  ipcMain.handle('config:get', () => getStore('config').data);
  ipcMain.handle('config:set', (_e, patch) => {
    const store = getStore('config');
    deepAssign(store.data, sanitizeConfigPatch(patch, store.defaults));
    store.scheduleSave();
    return store.data;
  });
  ipcMain.handle('app:setLoginItem', (_e, openAtLogin) => {
    try {
      app.setLoginItemSettings({ openAtLogin: !!openAtLogin, path: process.execPath });
      return app.getLoginItemSettings().openAtLogin;
    } catch {
      return false;
    }
  });
  ipcMain.handle('app:getLoginItem', () => {
    try {
      return app.getLoginItemSettings().openAtLogin;
    } catch {
      return false;
    }
  });

  // ---- 收藏 ----
  ipcMain.handle('fav:toggle', (_e, trackId) => {
    const cfg = getStore('config').data;
    cfg.favorites ||= [];
    const i = cfg.favorites.indexOf(trackId);
    if (i >= 0) cfg.favorites.splice(i, 1);
    else cfg.favorites.push(trackId);
    getStore('config').scheduleSave();
    return { fav: i < 0, favorites: cfg.favorites };
  });

  // ---- 全局快捷键 ----
  ipcMain.handle('shortcuts:setMediaKeys', (_e, on) => {
    getStore('config').data.shortcuts.mediaKeys = !!on;
    getStore('config').scheduleSave();
    applyMediaKeys(!!on);
    return true;
  });

  // ---- 备份 / 恢复 ----
  ipcMain.handle('preset:save', async (_e, payload, defaultName) => {
    if (typeof payload !== 'string' || !payload) return { ok: false, reason: '无效的预设数据' };
    const r = await dialog.showSaveDialog(windows.main, {
      title: '导出视觉预设',
      defaultPath: defaultName || 'mineradio-preset.json',
      filters: [{ name: 'Mineradio 视觉预设', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, reason: 'canceled' };
    await writeFile(r.filePath, payload); // 异步写,不占主线程(预设虽小,统一治理同步 IO)
    return { ok: true, path: r.filePath };
  });
  ipcMain.handle('preset:load', async () => {
    const r = await dialog.showOpenDialog(windows.main, {
      title: '导入视觉预设',
      filters: [{ name: 'Mineradio 视觉预设', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, reason: 'canceled' };
    try {
      const data = JSON.parse(readFileSync(r.filePaths[0], 'utf-8'));
      if (data.app !== 'mineradio-pro-visual-preset') return { ok: false, reason: '不是有效的视觉预设文件' };
      return { ok: true, preset: data.preset };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });
  ipcMain.handle('export:saveVideo', async (_e, data, filename) => {
    try {
      // 支持 Uint8Array(结构化克隆,无 base64 的 33% 膨胀与多份字符串副本)与 base64 兼容
      let buf;
      if (data instanceof Uint8Array) buf = Buffer.from(data);
      else if (typeof data === 'string' && data) buf = Buffer.from(data, 'base64');
      else return { ok: false, reason: '录制内容为空' };
      if (!buf.length) return { ok: false, reason: '录制内容为空' };
      const safe = String(filename).replace(/[\\/:*?"<>|]/g, '_');
      const dir = app.getPath('downloads');
      const dot = safe.lastIndexOf('.');
      const stem = dot > 0 ? safe.slice(0, dot) : safe;
      const ext = dot > 0 ? safe.slice(dot) : '';
      // 同名不静默覆盖:existsSync→write 之间另一渲染端可抢占同一名字(主窗+迷你窗
      // 并发导出),wx 原子创建失败即递增序号重试
      let path;
      for (let n = 1; ; n++) {
        path = n === 1 ? join(dir, safe) : join(dir, `${stem}(${n})${ext}`);
        try {
          // 异步写:录屏可达数百 MB,同步 writeFileSync 会冻结主进程数秒到数十秒(所有窗口/IPC 停摆)
          await writeFile(path, buf, { flag: 'wx' });
          break;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
      }
      return { ok: true, path };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });
  ipcMain.handle('lib:pickCover', async () => {
    const r = await dialog.showOpenDialog(windows.main, {
      title: '选择封面图片',
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
      properties: ['openFile'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('cover:custom', async (_e, albumKey, srcPath) => {
    try {
      if (typeof albumKey !== 'string' || !albumKey
        || albumKey === '__proto__' || albumKey === 'constructor' || albumKey === 'prototype') {
        return { ok: false, reason: '无效的专辑名' };
      }
      if (typeof srcPath !== 'string' || !srcPath) return { ok: false, reason: '未选择图片' };
      const { openSync, readSync, closeSync } = await import('node:fs');
      // 魔数校验:cover 目录在 mpro:// 白名单内,任意文件复制进来即构成"受限任意文件读"
      const head = Buffer.alloc(12);
      let fd = -1;
      try {
        fd = openSync(srcPath, 'r');
        readSync(fd, head, 0, 12, 0);
      } catch (e) {
        return { ok: false, reason: '无法读取所选文件' };
      } finally {
        if (fd >= 0) closeSync(fd);
      }
      const isJpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
      const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
      const isWebp = head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP';
      if (!isJpeg && !isPng && !isWebp) {
        return { ok: false, reason: '所选文件不是有效的图片(JPEG/PNG/WEBP)' };
      }
      const { copyFileSync } = await import('node:fs');
      const { getCoverDir } = await import('./metadata.js');
      const dir = getCoverDir();
      if (!dir) return { ok: false, reason: 'cover dir not ready' };
      const hash = createHash('md5').update('custom-' + albumKey).digest('hex').slice(0, 16);
      // 无扩展名文件 slice(lastIndexOf('.')) 会取到末位字符当扩展名(如 ".v"),白名单校验后回退 .jpg
      const ext = /\.(jpg|jpeg|png|webp)$/i.test(srcPath) ? srcPath.slice(srcPath.lastIndexOf('.')).toLowerCase() : '.jpg';
      const dest = join(dir, 'custom_' + hash + ext);
      copyFileSync(srcPath, dest);
      const cfg = getStore('config').data;
      cfg.customCovers ||= {};
      cfg.customCovers[albumKey] = dest;
      getStore('config').scheduleSave();
      // 同步更新内存中的曲目 cover 字段(同专辑全部);旧 thumb 属于原封面,一并清掉,
      // 否则下一次 library:changed 广播会把"新 cover + 旧 thumb"的错图推回渲染端
      for (const [, t] of library.allTracks().entries()) {
        if ((t.album || '未知专辑') === albumKey) { t.cover = dest; t.thumb = ''; }
      }
      return { ok: true, path: dest };
    } catch (e) { return { ok: false, reason: e.message }; }
  });
  ipcMain.handle('cover:customRemove', async (_e, albumKey) => {
    try {
      if (typeof albumKey !== 'string' || !albumKey
        || albumKey === '__proto__' || albumKey === 'constructor' || albumKey === 'prototype') {
        return { ok: false, reason: '无效的专辑名' };
      }
      const cfg = getStore('config').data;
      if (!cfg.customCovers || !cfg.customCovers[albumKey]) return { ok: true, removed: false };
      delete cfg.customCovers[albumKey];
      getStore('config').scheduleSave();
      // 恢复原始封面:重新解析该专辑全部曲目(并发 4,串行 200 首专辑要等数十秒)
      const targets = library.allTracks().filter((t) => (t.album || '未知专辑') === albumKey);
      let idx = 0;
      const workers = Array.from({ length: Math.min(4, targets.length) }, async () => {
        while (idx < targets.length) {
          const t = targets[idx++];
          await library.reindexTrack(t.path);
        }
      });
      await Promise.all(workers);
      // 重解析后的曲目补齐缩略(ensureThumbs 已分批让出事件循环)
      const { ensureThumbs } = await import('./metadata.js');
      try { await ensureThumbs(library.allTracks()); } catch { /* ignore */ }
      broadcast('library:changed', { tracks: library.tracksForUi() });
      return { ok: true, removed: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });
  ipcMain.handle('app:checkFfmpeg', async () => {
    resetFfmpegCache();
    const path = await detectFfmpeg();
    return { found: !!path, path: path || '' };
  });
  ipcMain.handle('translation:getConfig', () => translation.getConfig());
  ipcMain.handle('translation:set', (_e, patch) => translation.setConfig(patch || {}));
  ipcMain.handle('translation:test', () => translation.testTranslation());
  ipcMain.handle('translation:translate', (_e, lines, targetLang) =>
    translation.translateLines(Array.isArray(lines) ? lines.map(String) : [], targetLang));
  ipcMain.handle('backup:export', async () => backup.exportBackup(windows.main));
  ipcMain.handle('backup:import', async () => backup.importBackup(windows.main));
  ipcMain.handle('backup:relaunch', () => backup.relaunchApp());

  // ---- 桌面歌词 ----
  // show/hide 统一持久化 visible 并广播:主窗徽章与歌词窗自关(dl:hide)后不再脱节
  ipcMain.on('dl:show', () => {
    getStore('config').data.desktopLyrics.visible = true;
    getStore('config').scheduleSave();
    createDesktopLyricsWindow();
    broadcast('dl:configChanged', getStore('config').data.desktopLyrics);
  });
  ipcMain.on('dl:hide', () => {
    getStore('config').data.desktopLyrics.visible = false;
    getStore('config').scheduleSave();
    closeDesktopLyricsWindow();
    broadcast('dl:configChanged', getStore('config').data.desktopLyrics);
  });
  ipcMain.on('dl:lock', (_e, locked) => {
    getStore('config').data.desktopLyrics.locked = !!locked;
    getStore('config').scheduleSave();
    const w = windows.desktopLyrics;
    if (w && !w.isDestroyed()) {
      w.setIgnoreMouseEvents(!!locked, { forward: true });
      w.webContents.send('dl:lockChanged', !!locked);
    }
  });
  ipcMain.on('dl:config', (_e, patch) => {
    const dl = getStore('config').data.desktopLyrics;
    // 键白名单 + 类型钳制:此前任意键任意类型写入持久配置(fontSize:'abc' → NaN 样式)
    const ALLOWED_DL = {
      visible: (v) => !!v,
      locked: (v) => !!v,
      fontSize: (v) => Math.max(16, Math.min(72, Math.round(Number(v) || 34))),
      dualLine: (v) => !!v,
      color: (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : undefined),
      opacity: (v) => Math.max(0.2, Math.min(1, Number(v) || 0.92)),
      x: (v) => Math.round(Number(v)) || 0,
      y: (v) => Math.round(Number(v)) || 0,
      w: (v) => Math.max(320, Math.round(Number(v)) || 900),
      h: (v) => Math.max(80, Math.round(Number(v)) || 170),
    };
    for (const [k, v] of Object.entries(patch || {})) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const clamp = ALLOWED_DL[k];
      if (!clamp) continue;
      const nv = clamp(v);
      if (nv !== undefined) dl[k] = nv;
    }
    getStore('config').scheduleSave();
    broadcast('dl:configChanged', dl);
  });

  // ---- 更新 ----
  ipcMain.handle('update:check', () => updater.checkForUpdates(true));
  ipcMain.handle('update:download', () => updater.downloadUpdate());
  ipcMain.handle('update:install', () => updater.installUpdate());
  // version 为空串 = 取消跳过(设置页"仍要更新到 vX"入口;此前跳过之后没有任何撤销途径)
  ipcMain.handle('update:skip', (_e, version) => {
    if (typeof version !== 'string' || version.length > 32) return;
    getStore('config').data.update.skippedVersion = version;
    getStore('config').scheduleSave();
  });
  ipcMain.handle('update:openReleases', () => {
    const pub = getPublishInfo();
    shell.openExternal(`https://github.com/${pub.owner}/${pub.repo}/releases`);
  });
}

let lastPlayerState = { trackId: null, playing: false, position: 0, duration: 0 };

// 仅主进程 / 专用通道可写的键:serverPort 由启动流程维护;translation(含加密密钥)只经 translation:set
const CONFIG_READONLY = new Set(['serverPort', 'translation']);

// config:set 的入参校验。此前任意键、任意值都会被深合并进配置 —— 同源的 Folia iframe
// 可经 window.parent 写入更新源 / ffmpeg 路径。键白名单 + 形态校验,无效项剥离并留痕
function sanitizeConfigPatch(patch, defaults) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (!Object.hasOwn(defaults, k) || CONFIG_READONLY.has(k)) {
      console.warn('[config] rejected key:', k);
      continue;
    }
    if (k === 'update') { out.update = sanitizeUpdate(v); continue; }
    if (k === 'ffmpegPath') {
      const p = sanitizeFfmpegPath(v);
      if (p === null) { console.warn('[config] rejected ffmpegPath'); continue; }
      out.ffmpegPath = p;
      continue;
    }
    // 形态校验:对象 / 数组字段不接受异类值;数值须有限(NaN 会让 audio.volume 赋值抛错)
    const d = defaults[k];
    const isObj = d && typeof d === 'object';
    if (isObj && !Array.isArray(d)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) { console.warn('[config] rejected (expected object):', k); continue; }
    } else if (Array.isArray(d)) {
      if (!Array.isArray(v)) { console.warn('[config] rejected (expected array):', k); continue; }
    } else if (d !== undefined && typeof v !== typeof d) {
      console.warn('[config] rejected (type mismatch):', k);
      continue;
    }
    if (typeof v === 'number' && !Number.isFinite(v)) { console.warn('[config] rejected (non-finite):', k); continue; }
    out[k] = v;
  }
  return out;
}

function deepAssign(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    // 防原型污染:__proto__ 等危险键直接跳过(歌词等第三方数据会进入渲染端)
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof target[k] === 'object' && target[k] !== null) {
      deepAssign(target[k], v);
    } else {
      target[k] = v;
    }
  }
}
