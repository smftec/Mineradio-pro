// CJS bootstrap:privileged scheme 必须在 app ready 前注册(Electron 43:
// 该 API 位于 protocol 模块上),完成后转入 ESM 主逻辑。
const { app, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

// GPU 崩溃自愈标记:上次 GPU 崩溃后禁用硬件加速启动
let gpuDisabled = false;
try {
  const flag = path.join(app.getPath('userData'), 'gpu-disabled.flag');
  if (fs.existsSync(flag)) { gpuDisabled = true; }
  if (gpuDisabled) app.disableHardwareAcceleration();
  global.__gpuFlagPath = flag;
} catch { /* ignore */ }

// 开发模式(未打包)下,项目可能位于网络/虚拟盘(T: 等),
// Windows 沙箱进程无法读取其上的 Electron 安装目录 → 禁用沙箱。
// 打包安装到本地盘后不受影响。
if (!app.isPackaged) {
  app.commandLine.appendSwitch('no-sandbox');
  // 桌面播放器允许无手势自动播放
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
}
// 自动化验证:显式设置 MPRO_DEBUG=1 时开启 CDP 端口(dev 与安装版均可)
if (process.env.MPRO_DEBUG) {
  // 端口可配置:9222 可能被本机其他调试目标占用
  const debugPort = Number(process.env.MPRO_DEBUG_PORT) || 9222;
  app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'mpro', privileges: { stream: true, supportFetchAPI: true, corsEnabled: true } },
]);
import('./main.js');
