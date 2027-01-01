// v3.23.0 回归探针:Folia 宿主↔适配层 RPC 契约(播放模式 / 睡眠定时器 / 交叉淡化 / 输出设备 / 提示条 / 面板)
// 以 iframe 的身份向宿主发真实 postMessage(与 Folia bundle 走同一条通道),断言宿主回报与播放器实际状态一致。
// 前置:应用已启动;探针自行切到 Folia 并等待就绪,结束时还原界面选择与全部被改动的配置。
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q17.js
(async () => {
  const out = {};
  const st = window.__state, p = st.player;
  const inv = (c, ...a) => window.mpro.invoke(c, ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cfg0 = await inv('config:get');
  const wasFolia = window.isFoliaInterfaceActive();
  const frame = () => document.getElementById('folia-frame');

  // RPC:response 由宿主 postMessage 给 iframe 窗口,监听器挂在同一窗口上即可收到
  let seq = 0;
  const rpc = (method, params = {}, timeout = 8000) => new Promise((resolve, reject) => {
    const fw = frame()?.contentWindow;
    if (!fw) return reject(new Error('no frame'));
    const id = 'q17-' + (++seq);
    const onMsg = (e) => {
      const d = e.data;
      if (d && d.channel === 'mineradio-folia' && d.type === 'response' && d.id === id) { done(); resolve(d); }
    };
    const timer = setTimeout(() => { done(); reject(new Error('timeout ' + method)); }, timeout);
    const done = () => { clearTimeout(timer); fw.removeEventListener('message', onMsg); };
    fw.addEventListener('message', onMsg);
    window.dispatchEvent(new MessageEvent('message', {
      data: { channel: 'mineradio-folia', version: 1, type: 'request', id, method, params },
      origin: location.origin, source: fw,
    }));
  });
  const ok = async (method, params) => {
    const r = await rpc(method, params);
    if (!r.ok) throw new Error(method + ' → ' + (r.error?.code || '') + ' ' + (r.error?.message || ''));
    return r.result;
  };

  try {
    // 0. 激活 Folia 并等待宿主就绪(首个成功的 RPC)
    window.MineradioFoliaHost.setInterface('folia');
    let ready = false;
    for (let i = 0; i < 24 && !ready; i++) { try { ready = !!(await rpc('getState', {}, 1000)).ok; } catch { await sleep(200); } }
    out.foliaReady = ready;
    if (!ready) throw new Error('Folia not ready');

    // 1. Folia 模式下原生提示条可见(导入结果 / 定时器到点 / 错误提示都走它)
    const tw = getComputedStyle(document.getElementById('toast-wrap'));
    out.toastVisibleInFolia = tw.visibility === 'visible' && +tw.zIndex > 450;

    // 2. 播放模式:复现 Folia 快捷操作的循环 loop → shuffle → single → loop(每步按宿主回报决定下一态)。
    //    此前适配层从不回写 playMode:每步都算出"下一态 = 随机",单曲循环永远到不了,按钮也从不亮
    const rep0 = p.repeat, sh0 = p.shuffle;
    const seen = [];
    for (let i = 0; i < 3; i++) {
      const cur = (await ok('getState')).playMode;
      const next = cur === 'loop' ? 'shuffle' : cur === 'shuffle' ? 'single' : 'loop';
      const after = await ok('setPlayMode', { mode: next });
      seen.push(after.playMode + ':' + p.shuffle + ':' + p.repeat);
    }
    out.playModeCycle = seen.join(' > ');
    // 随机档不动循环设置(两者独立):只断言随机已开;单曲循环 = repeat one;列表循环 = repeat all 且随机关闭
    out.playModeCycleOk = seen[0].startsWith('shuffle:true:') && seen[1] === 'single:false:one' && seen[2] === 'loop:false:all';
    p.setShuffle(false); p.setRepeat('off');
    out.playModeEchoesNative = (await ok('getState')).playMode === 'loop';
    p.setShuffle(true);
    out.playModeEchoesShuffle = (await ok('getState')).playMode === 'shuffle';
    p.setShuffle(false); p.setRepeat('one');
    out.playModeEchoesOne = (await ok('getState')).playMode === 'single';
    // 随机开关要通知队列视图(此前只发 state,队列页停在旧顺序)
    let queueEvents = 0;
    const off = p.on('queue', () => { queueEvents++; });
    p.setShuffle(true); p.setShuffle(false);
    off();
    out.shuffleNotifiesQueue = queueEvents >= 1;
    p.setShuffle(sh0); p.setRepeat(rep0);

    // 3. 睡眠定时器:此前是空桩(点了弹回),原生设置页的定时器却是好的 —— 两侧共用同一机制与配置
    await ok('setSleepTimer', { mode: '30' });
    const s30 = (await ok('getState')).sleepTimer;
    out.sleepTimerArmed = s30.mode === '30' && !!p._sleepTimer && s30.dueAt - Date.now() > 29 * 60000;
    const cfgS = await inv('config:get');
    out.sleepTimerPersisted = cfgS.sleepTimer?.minutes === 30 && cfgS.sleepTimer?.endsAt > Date.now();
    await ok('setSleepTimer', { mode: 'track' });
    const sT = (await ok('getState')).sleepTimer;
    out.sleepTimerTrackMode = sT.mode === 'track' && !p._sleepTimer; // 播完本曲:不起倒计时
    window.__stopSleepTimer?.();
    window.__startSleepTimer?.(15);
    const sN = (await ok('getState')).sleepTimer;
    out.sleepTimerNativeVisible = sN.mode === '15' && sN.dueAt > Date.now(); // 原生页启动的定时器在 Folia 里同样可见
    out.nativeTimerClearsTrackMode = sN.mode === '15'; // 且优先于先前的"播完本曲"档
    await ok('setSleepTimer', { mode: 'off' });
    const sOff = (await ok('getState')).sleepTimer;
    out.sleepTimerOff = sOff.mode === 'off' && !p._sleepTimer;
    await inv('config:set', { sleepTimer: cfg0.sleepTimer || { minutes: 0 } });

    // 4. 交叉淡化:此前滑杆只改适配层内存里的对象,播放器用的是另一套 crossfade
    const cf0 = p.crossfade;
    const g1 = await ok('setGapless', { enabled: true, crossfadeSeconds: 3 });
    out.crossfadeApplied = p.crossfade === 3 && g1.gapless.crossfadeSeconds === 3;
    out.crossfadePersisted = (await inv('config:get')).crossfade === 3;
    const g2 = await ok('setGapless', { enabled: false });
    out.crossfadeOffMeansCut = p.crossfade === 0 && g2.gapless.enabled === false && g2.gapless.crossfadeSeconds === 3;
    const g3 = await ok('setGapless', { enabled: true });
    out.crossfadeRestored = p.crossfade === 3 && g3.gapless.enabled === true;
    p.crossfade = 1.5;
    out.crossfadeFollowsNative = (await ok('getState')).gapless.crossfadeSeconds === 1.5;
    p.crossfade = cf0;
    await inv('config:set', { crossfade: cfg0.crossfade || 0 });

    // 5. 输出设备:此前固定返回空列表,选择框里只剩"系统默认"
    const ao = await ok('getAudioOptions');
    out.outputDeviceCount = Array.isArray(ao.devices) ? ao.devices.length : -1;
    out.outputDevicesListed = Array.isArray(ao.devices) && ao.devices.length >= 1 && ao.devices.some((d) => d.deviceId === 'default');
    const dev = Array.isArray(ao.devices) ? ao.devices.find((d) => d.deviceId && d.deviceId !== 'default') : null;
    if (dev) {
      await ok('setOutputDevice', { deviceId: dev.deviceId });
      out.outputDeviceSwitch = st.sinkId === dev.deviceId && (await inv('config:get')).sinkId === dev.deviceId;
      await ok('setOutputDevice', { deviceId: cfg0.sinkId || 'default' });
    } else out.outputDeviceSwitch = true; // 只有默认设备的机器无从切换
    st.sinkId = cfg0.sinkId || 'default';
    await inv('config:set', { sinkId: cfg0.sinkId || 'default' });

    // 6. 曲目查找表:此前每次调用都重建整张表(队列/歌单 RPC 按曲目逐个调用 → O(n²))
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) window.getLocalPlaylistSongLookup();
    out.lookupMsPer200 = +(performance.now() - t0).toFixed(1);
    out.lookupFast = out.lookupMsPer200 < 60;

    // 7. 播放设置面板:ReplayGain 本构建不支持(不读标签),面板须隐藏;同一面板的睡眠定时按钮不得被误伤
    const fd = frame().contentDocument;
    const openBtn = fd.querySelector('[data-testid="local-open-playback"]');
    if (openBtn) {
      openBtn.click();
      // 面板首次打开要等 React 挂载:轮询至多 2.5s
      let sl = null;
      for (let i = 0; i < 25 && !sl; i++) { sl = fd.querySelector('[data-testid="local-sleep-off"]'); if (!sl) await sleep(100); }
      const rg = fd.querySelector('[data-testid="local-replaygain-enabled"]')?.closest('fieldset');
      sl = sl?.closest('fieldset');
      out.replayGainHidden = !!rg && getComputedStyle(rg).display === 'none';
      out.sleepPanelVisible = !!sl && getComputedStyle(sl).display !== 'none';
      if (openBtn.getAttribute('aria-expanded') === 'true') openBtn.click();
    } else out.replayGainHidden = out.sleepPanelVisible = false;

    // 8. 「翻译设置」入口:此前把被 Folia 盖住的原生视图导航到设置页,用户看不到任何反应
    await ok('openTranslationSettings');
    await sleep(300);
    out.translationSettingsVisible = window.isFoliaInterfaceActive() === false && st.view === 'settings';
  } catch (error) {
    out.error = String(error?.message || error);
  } finally {
    // 还原:界面选择(会写 localStorage 偏好)与播放模式
    p.setShuffle(false); p.setRepeat('off');
    window.MineradioFoliaHost.setInterface(wasFolia ? 'folia' : 'mineradio');
  }
  out.allPass = Object.entries(out).every(([k, v]) => k === 'allPass' || k === 'playModeCycle' || k === 'outputDeviceCount'
    || k === 'lookupMsPer200' || k === 'error' ? true : v === true) && !out.error;
  return JSON.stringify(out, null, 1);
})();
