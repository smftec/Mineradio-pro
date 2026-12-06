// CJS bootstrap:privileged scheme 必须在 app ready 前注册(Electron 43:
// 该 API 位于 protocol 模块上),完成后转入 ESM 主逻辑。
const { app, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

// GPU 崩溃自愈标记:上次 GPU 崩溃后禁用硬件加速启动。
// 文件内容 = 自上次崩溃以来的连续启动次数 —— 满 3 次自动清除并恢复硬件加速,
// 一次偶发崩溃(驱动瞬时故障/休眠恢复)不再造成永久软件渲染。再崩则回零重来。
let gpuDisabled = false;
try {
  const flag = path.join(app.getPath('userData'), 'gpu-disabled.flag');
  if (fs.existsSync(flag)) {
    let count = 0;
    // 读取失败(权限/文件锁)单独兜底:按"文件存在"禁用硬件加速,而非静默带崩溃标记开加速
    try { count = parseInt(fs.readFileSync(flag, 'utf-8').trim(), 10) || 0; } catch { count = 0; }
    if (count >= 3) {
      try { fs.unlinkSync(flag); } catch { /* ignore */ }
      console.log('[gpu] disabled-flag cleared after 3 stable boots — hardware acceleration restored');
    } else {
      gpuDisabled = true;
      app.disableHardwareAcceleration();
      try { fs.writeFileSync(flag, String(count + 1)); } catch { /* ignore */ }
    }
  }
  global.__gpuFlagPath = flag;
  // 本次启动是否处于"禁用硬件加速"状态:main.js 据此判断 GPU 崩溃是否发生在软件渲染下
  global.__gpuDisabledBoot = gpuDisabled;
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
