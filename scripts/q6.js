// v3.12.0 运行时探针:视觉模式循环(19 种)零异常 + 视频导出真实链路 + 壁纸诊断
(async () => {
  const out = {};
  const st = window.__state;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- 0. 前置:起播 + 打开歌词视图,捕获渲染循环错误 ----
  st.player.stop(); st.player.queue = []; st.player.current = null;
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.message).slice(0, 120)), true);
  const origConsoleError = console.error;
  console.error = new Proxy(console.error, { apply(t, c, a) { errors.push('console: ' + a.map(String).join(' ').slice(0, 120)); return Reflect.apply(t, c, a); } });

  st.playFromList(st.tracks.slice(600, 601), 0);
  await sleep(600);
  document.getElementById('pb-lyrics').click();
  await sleep(800);
  out.lyricsOpen = !!document.querySelector('.lyrics-view');

  // ---- 1. 19 种视觉模式循环(3 Canvas2D + 16 WebGL):切换零异常、canvas 活着 ----
  const modeBtn = document.getElementById('lv-mode');
  let switched = 0;
  for (let i = 0; i < 19; i++) {
    modeBtn.click();
    switched++;
    await sleep(280);
  }
  out.visualModesSwitched = switched;
  await sleep(600);
  const lvCanvas = document.getElementById('lv-visual');
  out.lvCanvasAlive = !!lvCanvas && lvCanvas.isConnected;
  out.visualErrors = errors.filter((e) => /visual|shader|webgl|spectrum/i.test(e)).slice(0, 5);
  out.anyErrors = errors.slice(0, 8);

  // ---- 2. 视频导出真实链路:录制 → 自动保存到下载目录 ----
  const exportBtn = document.getElementById('lv-export');
  out.exportBtnPresent = !!exportBtn;
  if (exportBtn) {
    exportBtn.click(); // 开始导出
    await sleep(400);
    out.exportStarted = !!document.getElementById('lv-export') && document.getElementById('lv-export').textContent.includes('停止');
    await sleep(3000);
    document.getElementById('lv-export').click(); // 停止并保存
    await sleep(3500); // blob→Uint8Array→IPC 写盘
    out.exportFinished = !window.__exportActive;
    // 记录导出文件名(由外部 node 侧校验下载目录)
    out.exportTrack = st.player.current?.title || '';
  }

  // ---- 3. 壁纸诊断(FFI 枚举,不挂载)----
  const diag = await window.mpro.invoke('wallpaper:diag').catch((e) => ({ err: String(e) }));
  out.wallpaperDiag = Array.isArray(diag) ? { entries: diag.length, hasProgman: diag.some((d) => d.cls === 'Progman') } : diag;

  // ---- 4. 关闭歌词视图,恢复现场 ----
  document.querySelector('.lv-close')?.click();
  await sleep(400);
  st.player.stop(); st.player.queue = [];
  console.error = origConsoleError;
  out.closed = !document.querySelector('.lyrics-view');
  return JSON.stringify(out, null, 1);
})();
