// Mineradio pro — 主进程入口(由 bootstrap.cjs 转入;协议注册见 bootstrap.cjs)
import electron from 'electron';
const { app, BrowserWindow, dialog } = electron;
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 启动分阶段计时:每阶段输出耗时,末尾汇总(优化验证的度量基础)
const bootT0 = Date.now();
let stageT = bootT0;
const stage = (name) => {
  const now = Date.now();
  console.log(`[boot] ${name} +${now - stageT}ms`);
  stageT = now;
};

// GPU 进程崩溃自愈:写标记禁用硬件加速并重启(标记由 bootstrap 读取)
// 标记内容为计数控:每次带标记的启动 +1,连续 3 次稳定启动后 bootstrap 自动清除恢复
app.on('child-process-gone', (_e, details) => {
  if (details.type === 'GPUProcess' && details.reason === 'Crashed') {
    console.error('[gpu] crashed — disabling hardware acceleration and relaunching');
    try {
      const flag = global.__gpuFlagPath;
      // ESM 模块:必须用顶部导入的 writeFileSync(require 在此不可用);写 0 = 计数回零
      if (flag) writeFileSync(flag, '0');
      app.relaunch();
      app.exit(0);
    } catch { /* ignore */ }
  }
});

// 全局异常日志(便于排查用户反馈的问题)
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

// 单实例锁
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 核心模块导入容错:原生依赖(koffi/music-metadata)加载失败会让顶层 await reject
  // → ESM TLA 失败、进程静默退出,用户侧"双击无反应"。显式弹窗留下可见死因。
  const importCore = async (spec) => {
    try {
      return await import(spec);
    } catch (e) {
      console.error('[boot] import failed:', spec, e);
      try {
        dialog.showErrorBox('Mineradio pro 启动失败',
          `核心模块加载失败:${spec}\n\n常见原因:安全软件拦截、系统组件(VC++ 运行库)缺失。\n\n${e?.message || e}`);
      } catch { /* ignore */ }
      app.exit(1);
      throw e;
    }
  };
  const [{ registerProtocolHandler }, { initStores, stores }, { createMainWindow }, { initLibrary }, { initUpdater }, { registerIpc }] = await Promise.all([
    importCore('./lib/protocol.js'),
    importCore('./lib/store.js'),
    importCore('./lib/windows.js'),
    importCore('./lib/library.js'),
    importCore('./lib/updater.js'),
    importCore('./lib/ipc.js'),
  ]);

  // 二次启动:唤起主窗(可能在迷你模式下被隐藏)
  app.on('second-instance', () => {
    import('./lib/windows.js').then(({ windows }) => {
      if (windows.main && !windows.main.isDestroyed()) {
        if (windows.main.isMinimized()) windows.main.restore();
        windows.main.show();
        windows.main.focus();
      } else {
        createMainWindow().catch(() => {});
      }
    });
  });

  app.whenReady().then(async () => {
    try {
      stage('ready');
      registerProtocolHandler();
      // 本地 HTTP 服务(Folia 同源 iframe 集成)
      try {
        const { startServer } = await import('./lib/server.js');
        await startServer(join(__dirname, '..', 'public'));
        stage('server');
      } catch (e) { console.error('[boot] server failed:', e.message); }
      initStores();
      stage('stores');
      registerIpc();
      // 更新模块先于建窗初始化:update:check IPC 可能在渲染层启动后立刻到达,
      // 若 ready 尚未置位会被静默吞掉,设置页转圈卡死(emit 遍历窗口,提前初始化无副作用)
      initUpdater({ autoCheckDelayMs: 10_000 });
      stage('updater');
      // 先建窗再加载曲库:曲库存在性检查逐条 stat,
      // 大曲库/网络盘时放在建窗之前会让用户盯着白屏等数十秒
      await createMainWindow();
      stage('window');
      await initLibrary(); // 加载已有索引 + 恢复文件夹监控
      stage('library');
      // 测试钩子:MPRO_IMPORT=<文件夹> 启动后自动导入并播放(仅开发验证用;打包版禁用)
      if (process.env.MPRO_IMPORT && !app.isPackaged) {
        const folder = process.env.MPRO_IMPORT;
        setTimeout(async () => {
          try {
            const { addFolder } = await import('./lib/library.js');
            const r = await addFolder(folder);
            console.log('[test] imported:', JSON.stringify(r));
            const { windows } = await import('./lib/windows.js');
            await new Promise((res) => setTimeout(res, 1200));
            const out = await windows.main?.webContents.executeJavaScript(`
              (async () => {
                const st = window.__state;
                if (st && st.tracks.length) { st.playAll(st.tracks); return 'playing, tracks=' + st.tracks.length; }
                return 'no tracks: ' + (st ? st.tracks.length : 'no state');
              })()
            `);
            console.log('[test] play:', out);
          } catch (e) {
            console.error('[test] failed:', e);
          }
        }, 1500);
      }

      // 全局媒体键(可由设置关闭)
      const { applyMediaKeys } = await import('./lib/shortcuts.js');
      applyMediaKeys(stores.config.data.shortcuts?.mediaKeys !== false);
      console.log(`[boot] done total ${Date.now() - bootT0}ms`);
    } catch (e) {
      console.error('[boot] FAILED:', e);
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    try {
      stores.flushAll();
    } catch { /* ignore */ }
  });
}
