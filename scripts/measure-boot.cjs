// 启动时间量化:进程启动 → CDP 就绪(主窗目标出现)
// 用法:node scripts/measure-boot.cjs(需先 npm install;端口可用 MPRO_DEBUG_PORT 覆盖)
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const CWD = path.resolve(__dirname, '..');
// 优先用项目 node_modules 的 electron(与 npm start 同源);退回 PATH 中的 electron
const localElectron = path.join(CWD, 'node_modules', 'electron', 'dist', 'electron.exe');
const EXE = fs.existsSync(localElectron) ? localElectron : 'electron';
const PORT = process.env.MPRO_DEBUG_PORT || '9223';

const t0 = Date.now();
const child = spawn(EXE, ['.'], {
  cwd: CWD,
  env: { ...process.env, MPRO_DEBUG: '1', MPRO_DEBUG_PORT: PORT },
  stdio: 'ignore',
  detached: true,
});
child.unref();

let booted = false;
const timer = setInterval(async () => {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json`);
    const targets = await res.json();
    if (!booted && targets.some((t) => t.title === 'Mineradio pro')) {
      booted = true;
      console.log('cdp-ready-ms:', Date.now() - t0);
      clearInterval(timer);
      process.exit(0);
    }
  } catch { /* not ready */ }
  if (Date.now() - t0 > 45000) {
    console.log('timeout 45s');
    process.exit(1);
  }
}, 150);
