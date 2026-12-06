// 窗口管理:主窗口 / 迷你播放器 / 桌面歌词
import electron from 'electron';
const { BrowserWindow, app, screen } = electron;
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { getStore } from './store.js';
import { setMainWindow } from './library.js';
import { destroyWallpaperWindow } from './wallpaper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const windows = { main: null, mini: null, desktopLyrics: null };

const PRELOAD = join(__dirname, '..', 'preload.cjs');
const winOpts = {
  webPreferences: {
    preload: PRELOAD,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    spellcheck: false,
  },
};

// dev 模式窗口图标(build/ 不进 asar,打包后用 exe 内嵌图标即可)
const DEV_ICON = app.isPackaged ? null : (() => {
  const p = join(__dirname, '..', '..', 'build', 'icon.ico');
  return existsSync(p) ? p : undefined;
})();

function forwardConsole(win) {
  if (!app.isPackaged) {
    win.webContents.on('console-message', (_e, _level, message, line, sourceId) => {
      console.log(`[renderer] ${message} (${sourceId}:${line})`);
    });
    win.webContents.on('preload-error', (_e, path, err) => {
      console.error('[preload-error]', path, err?.message);
    });
  }
  // 渲染进程崩溃自动恢复(非正常退出时重载;60 秒内最多 3 次,防止崩溃风暴)
  let crashCount = 0;
  let crashWindowStart = 0;
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer-gone]', details.reason);
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    if (now - crashWindowStart > 60000) { crashWindowStart = now; crashCount = 0; }
    if (++crashCount > 3) {
      console.error('[renderer-gone] 崩溃超过 3 次/60s,停止自动重载');
      return;
    }
    setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.reload();
    }, 800);
  });
}

let creatingMain = null;
let quitting = false;
app.on('before-quit', () => { quitting = true; });

// 导航防护:窗口只允许停留在自身页面。一旦出现外链跳转或被注入导航,新页面会继承
// preload 暴露的 mpro 桥(sandbox:false)。window.open 一律拒绝(外链统一走 shell.openExternal)
function lockNavigation(win, allowed) {
  try { win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch { /* ignore */ }
  win.webContents.on('will-navigate', (e, url) => {
    if (!allowed(url)) e.preventDefault();
  });
}
const filePrefixOf = (...segs) => pathToFileURL(join(__dirname, '..', '..', 'public', ...segs)).href;
const under = (prefix) => (url) => url === prefix || url.startsWith(prefix + '/');

export function createMainWindow() {
  if (windows.main && !windows.main.isDestroyed()) {
    windows.main.show();
    return Promise.resolve(windows.main);
  }
  // 创建中的请求复用同一个 Promise:加载期间再次调用(second-instance / win:* IPC)不得建出第二个主窗
  if (creatingMain) return creatingMain;
  creatingMain = loadMainWindow().finally(() => { creatingMain = null; });
  return creatingMain;
}

async function loadMainWindow() {
  // 恢复记忆的窗口位置/尺寸(越界校验:显示器热插拔后位置可能落在屏幕外)
  const saved = getStore('config').data.mainBounds || {};
  const opts = {
    width: saved.width || 1280, height: saved.height || 820,
    minWidth: 1020, minHeight: 660,
    frame: false,
    backgroundColor: '#0b0d14',
    show: false,
    icon: DEV_ICON,
    title: 'Mineradio pro',
    webPreferences: { ...winOpts.webPreferences },
  };
  if (typeof saved.x === 'number' && typeof saved.y === 'number') {
    const onScreen = screen.getAllDisplays().some((d) => (
      saved.x >= d.workArea.x - 8 && saved.y >= d.workArea.y - 8
      && saved.x < d.workArea.x + d.workArea.width && saved.y < d.workArea.y + d.workArea.height
    ));
    if (onScreen) { opts.x = saved.x; opts.y = saved.y; }
  }
  const win = new BrowserWindow(opts);
  // 建窗即登记:加载期间 second-instance 与 win:* IPC 就能找到主窗(此前排在两个 await 之后)
  windows.main = win;
  setMainWindow(win);
  forwardConsole(win);
  if (saved.maximized) win.maximize();
  // 主窗经本地 HTTP 服务加载(Folia 同源 iframe 集成前提);服务未就绪时回退 loadFile。
  // 加载失败必须兜底 show:ready-to-show 不触发时窗口永久隐藏(show:false)
  const fileAllowed = under(filePrefixOf());
  let allowed = fileAllowed;
  lockNavigation(win, (url) => allowed(url));
  let loaded = false;
  try {
    const { getServerOrigin } = await import('./server.js');
    const origin = getServerOrigin();
    if (origin) { allowed = under(origin); await win.loadURL(origin + '/index.html'); loaded = true; }
  } catch { allowed = fileAllowed; /* fallback below */ }
  const forceShow = setTimeout(() => { try { if (!win.isVisible()) win.show(); } catch { /* ignore */ } }, 5000);
  // 先挂监听再加载:ready-to-show 早于 load 结算到达时也不漏
  win.once('ready-to-show', () => { clearTimeout(forceShow); win.show(); });
  if (!loaded) {
    try { await win.loadFile(join(__dirname, '..', '..', 'public', 'index.html')); }
    catch (e) {
      console.error('[window] loadFile failed:', e.message);
      clearTimeout(forceShow);
      try { win.show(); } catch { /* ignore */ }
    }
  }
  // 记忆主窗 bounds(防抖;最大化时只记 flag,普通态记实际 bounds)
  let boundsTimer = null;
  const saveBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (win.isDestroyed()) return;
      const cfgStore = getStore('config');
      const b = cfgStore.data.mainBounds ||= { x: null, y: null, width: null, height: null, maximized: false };
      b.maximized = win.isMaximized();
      if (!win.isMaximized() && !win.isMinimized()) {
        const [x, y] = win.getPosition();
        const [w, h] = win.getSize();
        b.x = x; b.y = y; b.width = w; b.height = h;
      }
      cfgStore.scheduleSave();
    }, 300);
  };
  win.on('move', saveBounds);
  win.on('resize', saveBounds);
  win.on('maximize', saveBounds);
  win.on('unmaximize', saveBounds);
  win.on('maximize', () => win.webContents.send('win:maximized', true));
  win.on('unmaximize', () => win.webContents.send('win:maximized', false));
  win.on('closed', () => {
    windows.main = null;
    // 主窗关闭 = 退出整个应用(关闭可能残留的迷你/桌面歌词窗口)
    for (const w of [windows.mini, windows.desktopLyrics]) {
      if (w && !w.isDestroyed()) w.destroy();
    }
    // 壁纸窗口不在注册表里:不清掉它 window-all-closed 永不触发,进程无法退出
    destroyWallpaperWindow();
  });
  return win;
}

const MINI_FULL = { width: 440, height: 164 };
const MINI_COLLAPSED = { width: 76, height: 76 };

export function createMiniWindow() {
  if (windows.mini && !windows.mini.isDestroyed()) {
    windows.mini.show();
    return windows.mini;
  }
  const cfg = getStore('config').data;
  const collapsed = !!cfg.mini?.collapsed;
  const size = collapsed ? MINI_COLLAPSED : MINI_FULL;
  const opts = {
    width: size.width, height: size.height,
    frame: false, resizable: false,
    alwaysOnTop: !!cfg.mini?.onTop || collapsed,
    // 主窗隐藏时用户需要能从任务栏找回,不能跳过任务栏
    skipTaskbar: false,
    backgroundColor: '#101322',
    show: false,
    title: 'Mineradio pro — 迷你播放器',
    icon: DEV_ICON,
    webPreferences: { ...winOpts.webPreferences },
  };
  // 记忆上次位置
  if (cfg.mini?.x != null && cfg.mini?.y != null) {
    opts.x = cfg.mini.x;
    opts.y = cfg.mini.y;
  }
  const win = new BrowserWindow(opts);
  lockNavigation(win, under(filePrefixOf('mini.html')));
  win.loadFile(join(__dirname, '..', '..', 'public', 'mini.html'));
  forwardConsole(win);
  win.once('ready-to-show', () => win.show());
  win.on('move', () => {
    const [x, y] = win.getPosition();
    getStore('config').data.mini.x = x;
    getStore('config').data.mini.y = y;
    getStore('config').scheduleSave();
  });
  win.on('closed', () => {
    windows.mini = null;
    // 迷你模式下主窗是隐藏的:mini 被关掉(Alt+F4 / 任务栏关闭)后若不找回主窗,
    // 应用就成了没有任务栏入口、也没有托盘图标的纯后台进程
    const main = windows.main;
    if (!main || main.isDestroyed()) { app.quit(); return; }
    if (!main.isVisible()) { main.show(); main.focus(); }
  });
  windows.mini = win;
  return win;
}

// 悬浮封面模式:收起为 76x76 可拖动封面,双击展开
export function setMiniCollapsed(collapsed) {
  const win = windows.mini;
  if (!win || win.isDestroyed()) return;
  const cfgStore = getStore('config');
  cfgStore.data.mini.collapsed = !!collapsed;
  cfgStore.scheduleSave();
  const keep = win.getPosition(); // 保持左上角位置
  const size = collapsed ? MINI_COLLAPSED : MINI_FULL;
  win.setMinimumSize(collapsed ? 76 : 320, collapsed ? 76 : 140);
  win.setSize(size.width, size.height);
  win.setPosition(keep[0], keep[1]);
  win.setAlwaysOnTop(!!cfgStore.data.mini.onTop || collapsed);
  win.webContents.send('mini:collapsed', !!collapsed);
}

export function createDesktopLyricsWindow() {
  if (windows.desktopLyrics && !windows.desktopLyrics.isDestroyed()) {
    windows.desktopLyrics.show();
    return windows.desktopLyrics;
  }
  const cfg = getStore('config').data.desktopLyrics;
  const win = new BrowserWindow({
    width: cfg.w, height: cfg.h,
    x: cfg.x, y: cfg.y,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'Mineradio pro — 桌面歌词',
    webPreferences: { ...winOpts.webPreferences },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  lockNavigation(win, under(filePrefixOf('lyrics.html')));
  win.loadFile(join(__dirname, '..', '..', 'public', 'lyrics.html'));
  forwardConsole(win);
  win.once('ready-to-show', () => win.show());
  const applyLock = () => {
    const locked = getStore('config').data.desktopLyrics.locked;
    win.setIgnoreMouseEvents(locked, { forward: true });
    win.webContents.send('dl:lockChanged', !!locked);
  };
  win.webContents.on('did-finish-load', applyLock);
  win.on('resize', () => {
    const [w, h] = win.getSize();
    getStore('config').data.desktopLyrics.w = w;
    getStore('config').data.desktopLyrics.h = h;
    getStore('config').scheduleSave();
  });
  win.on('move', () => {
    const [x, y] = win.getPosition();
    getStore('config').data.desktopLyrics.x = x;
    getStore('config').data.desktopLyrics.y = y;
    getStore('config').scheduleSave();
  });
  win.on('closed', () => {
    windows.desktopLyrics = null;
    // 退出 / 关主窗时的连带销毁不算"用户关掉了歌词":保留 visible,下次启动照常恢复。
    // (退出 flush 修好后这条写回会真的落盘,否则每次退出都把桌面歌词关掉)
    if (quitting || !windows.main || windows.main.isDestroyed()) return;
    getStore('config').data.desktopLyrics.visible = false;
    getStore('config').scheduleSave();
  });
  windows.desktopLyrics = win;
  return win;
}

export function closeDesktopLyricsWindow() {
  if (windows.desktopLyrics && !windows.desktopLyrics.isDestroyed()) {
    windows.desktopLyrics.close();
  }
}

export function closeMiniWindow() {
  if (windows.mini && !windows.mini.isDestroyed()) windows.mini.close();
}

app.on('quit', () => {
  for (const w of Object.values(windows)) {
    if (w && !w.isDestroyed()) w.destroy();
  }
  destroyWallpaperWindow();
});
