// 动态桌面壁纸:WorkerW 技术(Windows 原生 FFI)
// 原理:SendMessage(Progman, 0x052C) 触发系统生成 WorkerW 桌面层 →
//       找到无 SHELLDLL_DefView 子窗口的那个 WorkerW → SetParent(我们的可视化窗口, WorkerW)
// 参考通用实现思路(Lively Wallpaper 等开源项目的公开做法),FFI 调用全部自研。
import { BrowserWindow, app } from 'electron';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

const require = createRequire(import.meta.url);

// FFI 惰性加载:模块导入链不再在顶层触碰原生依赖。koffi 加载失败(杀软拦截
// asarUnpack 产物 / VC++ 运行库缺失)只让壁纸功能不可用,不再拖垮整个主进程启动。
let _ffi = null;
function ffi() {
  if (_ffi) return _ffi;
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  _ffi = {
    FindWindowW: user32.func('FindWindowW', 'int', ['str16', 'str16']),
    FindWindowExW: user32.func('FindWindowExW', 'int', ['int', 'int', 'str16', 'str16']),
    SendMessageW: user32.func('SendMessageW', 'int', ['int', 'uint16', 'int', 'int']),
    SetParent: user32.func('SetParent', 'int', ['int', 'int']),
    SetWindowPos: user32.func('SetWindowPos', 'int', ['int', 'int', 'int', 'int', 'int', 'int', 'uint32']),
    GetLastError: koffi.load('kernel32.dll').func('GetLastError', 'uint32', []),
  };
  return _ffi;
}

let wallpaperWindow = null;
let mounted = false;
let wallpaperMode = 'nebula'; // 当前壁纸可视化模式(did-finish-load 后补发,防首挂载消息早于页面监听注册)

// 应用退出时卸载壁纸(窗口销毁自动解除 WorkerW 挂载,桌面恢复)
app.on('will-quit', () => {
  try { unmountWallpaper(); } catch { /* ignore */ }
});

// 诊断:枚举桌面窗口树
export function diagWindows() {
  const { FindWindowW, FindWindowExW } = ffi();
  const progman = FindWindowW('Progman', null);
  const list = [{ w: progman, cls: 'Progman', defView: !!FindWindowExW(progman, 0, 'SHELLDLL_DefView', null) }];
  let h = 0;
  for (;;) {
    h = FindWindowExW(0, h, 'WorkerW', null);
    if (!h) break;
    list.push({ w: h, cls: 'WorkerW', defView: !!FindWindowExW(h, 0, 'SHELLDLL_DefView', null) });
  }
  return list;
}

// 触发系统生成 WorkerW 并返回目标句柄(挂在图标层之后的那个)
function findWorkerW() {
  const { FindWindowW, FindWindowExW, SendMessageW } = ffi();
  const progman = FindWindowW('Progman', null);
  if (!progman) return null;
  SendMessageW(progman, 0x052C, 0, 0); // WM_SPAWN_WORKERW(部分系统需要两次)
  SendMessageW(progman, 0x052C, 0, 0);
  // 枚举:先找带 SHELLDLL_DefView 的 WorkerW,再取其后的下一个 WorkerW
  let h = 0;
  let defViewParent = null;
  for (;;) {
    h = FindWindowExW(0, h, 'WorkerW', null);
    if (!h) break;
    const dv = FindWindowExW(h, 0, 'SHELLDLL_DefView', null);
    if (dv) { defViewParent = h; continue; }
    if (defViewParent !== null) return h; // DefView 之后的第一个 WorkerW
  }
  // 兜底:任意 WorkerW(无 DefView 的)
  h = 0;
  for (;;) {
    h = FindWindowExW(0, h, 'WorkerW', null);
    if (!h) break;
    if (!FindWindowExW(h, 0, 'SHELLDLL_DefView', null)) return h;
  }
  return null;
}

function hwndOf(win) {
  // Electron 返回 8 字节指针,HWND 值本身 32 位有效
  const buf = win.getNativeWindowHandle();
  return buf.readUInt32LE(0);
}

// 创建/获取壁纸可视化窗口(全屏、无边框、跳过任务栏)
export function getWallpaperWindow() {
  if (wallpaperWindow && !wallpaperWindow.isDestroyed()) return wallpaperWindow;
  const { screen } = require('electron');
  const primary = screen.getPrimaryDisplay();
  const { width, height } = primary.size;
  wallpaperWindow = new BrowserWindow({
    x: 0, y: 0, width, height,
    frame: false, resizable: false, movable: false,
    show: false,
    skipTaskbar: true,
    backgroundColor: '#000000',
    focusable: false,
    webPreferences: {
      preload: join(__dirname, '..', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  wallpaperWindow.setIgnoreMouseEvents(true);
  wallpaperWindow.once('ready-to-show', () => { try { wallpaperWindow.showInactive(); } catch {} });
  wallpaperWindow.loadFile(join(__dirname, '..', '..', 'public', 'wallpaper.html'));
  // 页面加载完成后补发当前模式:挂载消息可能早于渲染端监听注册到达
  wallpaperWindow.webContents.on('did-finish-load', () => {
    if (mounted) wallpaperWindow.webContents.send('wallpaper:config', { mode: wallpaperMode });
  });
  // 静默崩溃恢复
  wallpaperWindow.webContents.on('render-process-gone', (_e, d) => {
    if (d.reason !== 'clean-exit' && wallpaperWindow && !wallpaperWindow.isDestroyed()) {
      wallpaperWindow.webContents.reload();
    }
  });
  return wallpaperWindow;
}



// 挂载动态壁纸
// 顺序关键:先探测 WorkerW 再建窗口 —— 系统不支持时不再遗留一个隐藏的
// 全屏 WebGL 渲染窗口(backgroundThrottling:false,常驻烧 GPU 且阻止应用退出)
export async function mountWallpaper(mode) {
  const { SetParent, FindWindowW, GetLastError, SetWindowPos } = ffi();
  const workerW = findWorkerW();
  if (!workerW) return { ok: false, reason: '未找到桌面 WorkerW 层(系统不支持)' };
  const win = getWallpaperWindow();
  win.showInactive();
  const child = hwndOf(win);
  // 复用模块级 koffi 句柄:每次挂载重复 LoadLibrary 会累积 DLL 引用计数
  let target = workerW;
  let ok = target ? SetParent(child, target) : 0;
  if (!ok) {
    // 回退:直接挂 Progman + HWND_BOTTOM(置于图标层之下)
    target = FindWindowW('Progman', null);
    ok = target ? SetParent(child, target) : 0;
    console.error('[wallpaper] worker fallback to progman, ok:', !!ok);
  }
  if (!ok) {
    const err = GetLastError();
    console.error('[wallpaper] SetParent failed, lastError:', err, 'child:', child);
    // 回滚:两条挂载路都失败时销毁窗口,不留一个可见的未挂载黑窗钉在桌面上
    destroyWallpaperWindow();
    return { ok: false, hwnd: workerW, lastError: err };
  }
  // 置于 Z 序最底(图标层之下),不移动不改变大小
  SetWindowPos(child, 1 /*HWND_BOTTOM*/, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
  mounted = true;
  // 通知渲染端设置可视化模式
  wallpaperMode = mode || 'nebula';
  win.webContents.send('wallpaper:config', { mode: wallpaperMode });
  return { ok: true, hwnd: target };
}

// 解除壁纸(恢复桌面)
export function unmountWallpaper() {
  if (wallpaperWindow && !wallpaperWindow.isDestroyed()) {
    wallpaperWindow.destroy();
  }
  wallpaperWindow = null;
  mounted = false;
  return { ok: true };
}

export function isMounted() {
  return mounted;
}

// 无条件销毁壁纸窗口(挂载态与否均可):供主窗关闭/应用退出调用。
// 壁纸窗口不在 windows 注册表里,若不清掉,window-all-closed 永不触发,
// 主窗 X 关闭后应用会变成无 UI 的后台进程(媒体键仍生效)。
export function destroyWallpaperWindow() {
  if (wallpaperWindow && !wallpaperWindow.isDestroyed()) {
    try { wallpaperWindow.destroy(); } catch { /* ignore */ }
  }
  wallpaperWindow = null;
  mounted = false;
}
