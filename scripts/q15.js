// v3.22.0 回归探针:可视化像素级实测。
// 背景:此前对可视化的验证只有"切换 19 种模式零异常",从未验证画面是否真的画出来 ——
// Folia 界面因一条被吞掉的 CSS 规则从 v3.13 起一直不可见,三轮优化都没发现。
// 本探针直接读画布像素:每种模式必须有可见输出;频谱数据必须鲜活;引擎退役不得泄漏监听。
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q15.js   (窗口须可见)
(async () => {
  const st = window.__state;
  const p = st.player;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = { modes: [] };
  if (document.visibilityState !== 'visible') return JSON.stringify({ skip: true, why: '窗口不可见,rAF 被挂起', visibility: document.visibilityState });
  if (document.body.classList.contains('folia-interface-active')) { document.getElementById('btn-folia-switch').click(); await sleep(500); }

  st.playFromList(st.tracks.slice(0, 2), 0);
  await sleep(1500);
  out.playing = p.playing;
  // 1. 频谱鲜活度:播放中连续采样,峰值必须显著大于 0(数据链路:两个 audio 元素 → 限幅器 → 分析节点)
  let peak = 0;
  for (let i = 0; i < 12; i++) { const s = p.getSpectrum(); if (s) for (let j = 0; j < s.length; j++) if (s[j] > peak) peak = s[j]; await sleep(100); }
  out.spectrumPeak = peak;
  out.spectrumLive = peak > 100;

  if (!document.querySelector('.lyrics-view')) { document.getElementById('pb-lyrics').click(); await sleep(900); }
  const btn = document.getElementById('lv-mode');
  const startMode = st.config.visualMode;

  // 2. 整帧亮度统计:2D 读 ImageData,WebGL 在同一帧的 rAF 回调里 readPixels(缓冲在帧末才被交换)
  async function luma(cv) {
    const w = cv.width, h = cv.height;
    let c2d = null;
    try { c2d = cv.getContext('2d'); } catch { /* webgl canvas */ }
    const stat = (px, get) => {
      let lit = 0, sum = 0;
      // 1/7 抽样:每 7 个像素取 1 个
      for (let i = 0; i < px.length; i += 4 * 7) { const l = get(px, i); sum += l; if (l > 12) lit++; }
      const n = Math.ceil(px.length / (4 * 7));
      return { mean: +(sum / n).toFixed(1), litPct: +(lit / n * 100).toFixed(2) };
    };
    if (c2d) {
      const d = c2d.getImageData(0, 0, w, h).data;
      return { kind: '2d', ...stat(d, (px, i) => (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) * px[i + 3] / 255) };
    }
    const gl = cv.getContext('webgl2') || cv.getContext('webgl');
    if (!gl) return { kind: 'none' };
    return new Promise((res) => requestAnimationFrame(() => {
      try {
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        res({ kind: 'gl', lost: gl.isContextLost(), ...stat(px, (a, i) => 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2]) });
      } catch (e) { res({ kind: 'gl', err: String(e.message).slice(0, 80) }); }
    }));
  }

  // 3. 监听收支:画布上的 WebGL 上下文事件监听,加了几个就要摘几个(引擎退役时 dispose)
  let added = 0, removed = 0;
  const canvasSeen = new WeakSet();
  const origAdd = EventTarget.prototype.addEventListener, origRemove = EventTarget.prototype.removeEventListener;
  const track = (el, type) => { if (el instanceof HTMLCanvasElement && (type === 'webglcontextlost' || type === 'webglcontextrestored')) { canvasSeen.add(el); return true; } return false; };
  EventTarget.prototype.addEventListener = function (type, ...a) { if (track(this, type)) added++; return origAdd.call(this, type, ...a); };
  EventTarget.prototype.removeEventListener = function (type, ...a) { if (track(this, type)) removed++; return origRemove.call(this, type, ...a); };

  // 4. 逐模式:切换 → 等稳态 → 统计画面
  const FRAME = [];
  const t0 = performance.now();
  let prev = 0;
  const gap = (now) => { if (prev) FRAME.push(now - prev); prev = now; if (now - t0 < 16000) requestAnimationFrame(gap); };
  requestAnimationFrame(gap);

  for (let i = 0; i < 19; i++) {
    btn.click();
    await sleep(650);
    const cv = document.getElementById('lv-visual');
    const s = await luma(cv);
    out.modes.push({ mode: btn.textContent.replace(/[✦✧]/, '').trim(), ...s, px: cv.width + 'x' + cv.height, client: cv.clientWidth + 'x' + cv.clientHeight });
  }

  // 5. 画布分辨率跟随"渲染分辨率"档位(2D 与 WebGL 同一上限):auto → min(DPR, 1.5)
  const { effectiveDpr } = await import('./js/webgl-engine.js');
  out.dpr = { device: window.devicePixelRatio, effective: effectiveDpr(), mode: st.config.render?.dpr };
  // 背板尺寸 = CSS 尺寸 × 生效像素比(2D 与 WebGL 走同一档位)
  out.dprConsistent = out.modes.every((m) => {
    const [aw, ah] = m.px.split('x').map(Number), [cw, ch] = m.client.split('x').map(Number);
    return Math.abs(aw - Math.floor(cw * out.dpr.effective)) <= 1 && Math.abs(ah - Math.floor(ch * out.dpr.effective)) <= 1;
  });

  // 6. 帧健康:采样期间最长帧间隔(主线程被阻塞 / 编译卡顿会在这里现形)
  const gaps = FRAME.slice(2);
  out.frames = { n: gaps.length, maxMs: Math.round(Math.max(...gaps)), meanMs: +(gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(1) };


  // 8. 回到起始模式(19 次点击 = 一整圈)
  out.modeRestored = st.config.visualMode === startMode;

  // 9. Folia 界面:容器必须铺满标题栏以下的窗口(基础规则生效),返回原生后视觉循环必须恢复
  const modeBefore = localStorage.getItem('mineradio-player-interface-v1');
  document.querySelector('.lv-close')?.click();
  await sleep(300);
  // 7. 引擎退役不泄漏监听:每切一次着色器模式新建一个引擎,歌词视图关闭后加过的监听必须全部摘掉
  EventTarget.prototype.addEventListener = origAdd;
  EventTarget.prototype.removeEventListener = origRemove;
  out.canvasListeners = { added, removed };
  // 泄漏 = 加了没摘(added > removed)。起始模式本身是着色器模式时,它的引擎在计数开始前就已建好,
  // 关闭视图时被摘掉的 2 个监听没有对应的计数 —— 多摘不算泄漏,所以断言是"摘的不少于加的"
  out.listenersBalanced = added > 0 && removed >= added;
  document.getElementById('btn-folia-switch').click();
  let folia = null;
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    const wrap = document.getElementById('folia-interface');
    const frame = document.getElementById('folia-frame');
    const cs = getComputedStyle(wrap);
    if (wrap.classList.contains('folia-ready') && frame?.contentDocument?.readyState === 'complete' && cs.position === 'fixed') {
      folia = { position: cs.position, zIndex: cs.zIndex, h: wrap.clientHeight, winH: innerHeight, canvases: frame.contentDocument.querySelectorAll('canvas').length };
      break;
    }
    folia = { position: cs.position, ready: wrap.className, h: wrap.clientHeight, winH: innerHeight };
  }
  out.folia = folia;
  out.foliaSuspended = window.__suspendHomeVisual === true;
  document.getElementById('btn-folia-switch').click();
  await sleep(600);
  out.nativeResumed = window.__suspendHomeVisual === false;
  out.foliaLeft = !document.body.classList.contains('folia-interface-active');
  // 界面选择还原为探针运行前的值
  if ((modeBefore || 'mineradio') === 'folia') { document.getElementById('btn-folia-switch').click(); await sleep(400); }

  out.ok = out.spectrumLive && out.modes.every((m) => m.kind !== 'none' && !m.lost && !m.err && m.litPct >= 0.5)
    && out.listenersBalanced && out.modeRestored && out.nativeResumed && out.foliaLeft
    && !!folia && folia.position === 'fixed' && folia.h >= folia.winH - 60 && out.frames.maxMs < 400;
  return JSON.stringify(out, null, 1);
})();
