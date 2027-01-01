// v3.23.0 回归探针:Folia 界面层表现 + 内核行为(播放模式按钮 / 定时器面板 / 淡化滑杆 / 播完本曲暂停 / 手动切歌不淡化)
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q18.js
// 前置:Folia 已激活过(帧已存在);结束时还原界面选择、播放模式、淡化与定时器配置
(async () => {
  const out = {};
  const st = window.__state, p = st.player;
  const inv = (c, ...a) => window.mpro.invoke(c, ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cfg0 = await inv('config:get');
  const wasFolia = window.isFoliaInterfaceActive();
  const rep0 = p.repeat, sh0 = p.shuffle, cf0 = p.crossfade;
  const frame = () => document.getElementById('folia-frame');
  const fd = () => frame()?.contentDocument;
  let seq = 0;
  const rpc = (method, params = {}, timeout = 8000) => new Promise((resolve, reject) => {
    const fw = frame()?.contentWindow;
    if (!fw) return reject(new Error('no frame'));
    const id = 'q18-' + (++seq);
    const onMsg = (e) => { const d = e.data; if (d && d.channel === 'mineradio-folia' && d.type === 'response' && d.id === id) { done(); resolve(d); } };
    const timer = setTimeout(() => { done(); reject(new Error('timeout ' + method)); }, timeout);
    const done = () => { clearTimeout(timer); fw.removeEventListener('message', onMsg); };
    fw.addEventListener('message', onMsg);
    window.dispatchEvent(new MessageEvent('message', {
      data: { channel: 'mineradio-folia', version: 1, type: 'request', id, method, params }, origin: location.origin, source: fw,
    }));
  });
  const ok = async (method, params) => {
    const r = await rpc(method, params);
    if (!r.ok) throw new Error(method + ' → ' + (r.error?.code || '') + ' ' + (r.error?.message || ''));
    return r.result;
  };
  const pressed = (id) => fd()?.querySelector(`[data-testid="${id}"]`)?.getAttribute('aria-pressed');

  try {
    // 0. 激活 Folia 并等待宿主就绪
    window.MineradioFoliaHost.setInterface('folia');
    let ready = false;
    for (let i = 0; i < 24 && !ready; i++) { try { ready = !!(await rpc('getState', {}, 1000)).ok; } catch { await sleep(200); } }
    out.foliaReady = ready;
    if (!ready) throw new Error('Folia not ready');
    await sleep(500);

    // 1. 播放模式按钮(真实点击 Folia 自己的按钮):文案随模式变化(列表循环/随机播放/单曲循环),
    //    非列表循环时亮起(class is-liked 是它的点亮样式),三击回到列表循环
    p.setShuffle(false); p.setRepeat('off');
    await sleep(500);
    const modeBtn = fd().querySelector('[data-testid="local-play-mode"]');
    out.modeButtonFound = !!modeBtn;
    const modeView = () => ({ label: modeBtn?.getAttribute('aria-label') || '', lit: !!modeBtn?.classList.contains('is-liked') });
    const trail = [];
    if (modeBtn) {
      for (let i = 0; i < 3; i++) {
        modeBtn.click();
        await sleep(500);
        const v = modeView();
        trail.push({ mode: (await ok('getState')).playMode, label: v.label, lit: v.lit,
          flags: (p.shuffle ? 'S' : '-') + (p.repeat === 'one' ? '1' : p.repeat === 'all' ? 'A' : '-') });
      }
    }
    out.modeTrail = trail.map((t) => `${t.mode}/${t.lit ? 'lit' : 'dim'}/${t.label}/${t.flags}`).join(' > ');
    out.modeButtonOk = trail.length === 3 && trail[0].mode === 'shuffle' && trail[0].lit && trail[0].flags === 'S-'
      && trail[1].mode === 'single' && trail[1].lit && trail[1].flags === '-1'
      && trail[2].mode === 'loop' && !trail[2].lit && trail[2].flags === '-A'
      && new Set(trail.map((t) => t.label)).size === 3;
    // 原生播放条改循环 → Folia 按钮跟随(经 state 事件):亮起且文案回到"单曲循环"
    p.setRepeat('one');
    await sleep(600);
    const echo = modeView();
    out.modeEchoesNative = echo.lit && echo.label === trail[1]?.label && (await ok('getState')).playMode === 'single';
    p.setShuffle(false); p.setRepeat('off');

    // 2. 播放设置面板:定时器档位亮起 + 剩余时间文案;淡化滑杆与播放器一致
    const openBtn = fd().querySelector('[data-testid="local-open-playback"]');
    let sleepBtn = null;
    if (openBtn) {
      if (openBtn.getAttribute('aria-expanded') !== 'true') openBtn.click();
      for (let i = 0; i < 25 && !sleepBtn; i++) { sleepBtn = fd().querySelector('[data-testid="local-sleep-off"]'); if (!sleepBtn) await sleep(100); }
    }
    out.playbackPanelOpens = !!sleepBtn;
    if (sleepBtn) {
      await ok('setSleepTimer', { mode: '30' });
      await sleep(600);
      const status = sleepBtn.closest('fieldset')?.querySelector('p[role="status"]')?.textContent || '';
      out.sleepButtonLit = pressed('local-sleep-30') === 'true' && pressed('local-sleep-off') !== 'true';
      out.sleepStatusText = status.slice(0, 40);
      await ok('setSleepTimer', { mode: 'track' });
      await sleep(600);
      out.sleepTrackLit = pressed('local-sleep-track') === 'true';
      await ok('setSleepTimer', { mode: 'off' });
      await sleep(600);
      out.sleepOffLit = pressed('local-sleep-off') === 'true' && pressed('local-sleep-track') !== 'true';

      await ok('setGapless', { enabled: true, crossfadeSeconds: 2.5 });
      await sleep(600);
      const slider = fd().querySelector('[data-testid="local-crossfade"]');
      out.crossfadeSliderFollows = slider?.value === '2.5' && p.crossfade === 2.5;
      await ok('setGapless', { enabled: false });
      await sleep(600);
      out.gaplessSwitchCuts = p.crossfade === 0 && fd().querySelector('[data-testid="local-gapless-enabled"]')?.checked === false;
      p.crossfade = 0.5; // 原生设置页改动 → 滑杆与开关跟随
      await sleep(600);
      out.crossfadeFollowsNative = fd().querySelector('[data-testid="local-crossfade"]')?.value === '0.5'
        && fd().querySelector('[data-testid="local-gapless-enabled"]')?.checked === true;
      p.crossfade = cf0;
      if (openBtn.getAttribute('aria-expanded') === 'true') openBtn.click();
    }

    // 3. 播完本曲:到曲末前暂停,不进入下一首,档位随即复位
    st.playFromList(st.tracks, 0);
    for (let i = 0; i < 30 && !(p.current && p._els[p._active]?.src && p.playing && p.duration > 5); i++) await sleep(200);
    const curId0 = p.current?.id, idx0 = p.index;
    await ok('setSleepTimer', { mode: 'track' });
    p.seek(Math.max(0, p.duration - 1.2));
    let paused = false;
    for (let i = 0; i < 40 && !paused; i++) { await sleep(150); paused = p.current?.id === curId0 && !p.playing && !p._sleepFade; }
    out.pauseAtTrackEnd = paused;
    out.noNextTrackStarted = p.current?.id === curId0 && p.index === idx0;
    out.trackModeReset = window.sleepTimerState.mode === 'off';
    // 已暂停时再按播放:定时档已复位,不会在本曲再次暂停
    p.toggle();
    await sleep(700);
    out.resumeNotRepaused = p.playing === true;
    await ok('setSleepTimer', { mode: 'off' });
    p.pause?.();
    const el = p._els[p._active]; if (el && !el.paused) p.toggle();
    await sleep(200);

    // 4. 交叉淡化只跟随自动续播:手动切歌旧 deck 立即停、不起淡化定时器;自动续播才起
    p.crossfade = 3;
    const decks = () => [p._els.A, p._els.B];
    st.playFromList(st.tracks, 1);
    for (let i = 0; i < 30 && !(p.current && p.playing && p.duration > 5); i++) await sleep(200);
    p.next(false); // 手动
    await sleep(350);
    out.manualSkipIsInstant = p._fadeTimer === null && decks().filter((d) => !d.paused).length <= 1;
    await sleep(300);
    p.next(true); // 自动
    await sleep(350);
    out.autoAdvanceCrossfades = p._fadeTimer !== null && decks().filter((d) => !d.paused).length === 2;
    p.crossfade = 0; // 触发下一次 _load 时复位;先让本次淡化立即结束
    clearInterval(p._fadeTimer); p._fadeTimer = null;
    for (const d of decks()) { if (d !== p._els[p._active]) { try { d.pause(); d.removeAttribute('src'); d.load(); } catch { /* ignore */ } } }
    p._els.A.volume = p.volume; p._els.B.volume = p.volume;
    const el2 = p._els[p._active]; if (el2 && !el2.paused) p.toggle();
    await sleep(200);

    // 5. Folia 模式下原生提示条真的画在 Folia 之上(注入一条提示,量它的可见性与层叠)
    const wrap = document.getElementById('toast-wrap');
    const t = document.createElement('div'); t.className = 'toast'; t.innerHTML = '<span>q18 提示条可见性</span>';
    wrap.appendChild(t);
    const r = t.getBoundingClientRect();
    out.toastOnTop = getComputedStyle(t).visibility === 'visible' && r.width > 0 && +getComputedStyle(wrap).zIndex > +getComputedStyle(document.getElementById('folia-interface')).zIndex;
    out.toastOnScreen = r.top >= 0 && r.bottom <= innerHeight;
    t.remove();
  } catch (error) {
    out.error = String(error?.message || error);
  } finally {
    p.crossfade = cf0;
    p.setShuffle(sh0); p.setRepeat(rep0);
    window.__stopSleepTimer?.();
    await inv('config:set', { crossfade: cfg0.crossfade || 0, sleepTimer: cfg0.sleepTimer || { minutes: 0 } });
    window.MineradioFoliaHost.setInterface(wasFolia ? 'folia' : 'mineradio');
  }
  out.allPass = Object.entries(out).every(([k, v]) => ['allPass', 'modeTrail', 'sleepStatusText', 'error'].includes(k) ? !out.error : v === true);
  return JSON.stringify(out, null, 1);
})();
