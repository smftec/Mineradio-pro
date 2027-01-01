// v3.11.0 行为矩阵探针:state 载荷瘦身 / 交叉淡入 / 均衡器 / 随机 / 队列操作 / DSF 全链路(worker 解码→协议→播放)
(async () => {
  const out = {};
  const st = window.__state;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- 0. 前置:停止一切播放 ----
  st.player.stop(); st.player.queue = []; st.player.current = null; st.player.index = -1;
  await sleep(150);

  // ---- 1. player:state 载荷不含 queue/index ----
  st.playFromList(st.tracks.slice(10, 12), 0);
  await sleep(400);
  const snap = await window.mpro.invoke('player:getState');
  out.snapshotKeys = Object.keys(snap).sort().join(',');
  out.snapshotSlim = !('queue' in snap) && !('index' in snap) && !!snap.trackId;
  st.player.stop();

  // ---- 2. 交叉淡入淡出:手动切歌立即切换(不起淡化);自动续播才淡化 → _fadeTimer 建立→结束→旧源清理 ----
  st.player.crossfade = 2;
  st.player.setQueue(st.tracks.slice(20, 23), 0);
  await sleep(400);
  st.player.next(false);
  await sleep(300);
  out.manualSkipInstant = st.player._fadeTimer == null && [st.player._els.A, st.player._els.B].filter((el) => !el.paused).length === 1;
  st.player.next(true);
  await sleep(300);
  out.crossfadeTimerActive = st.player._fadeTimer != null;
  await sleep(2200);
  out.crossfadeTimerDone = st.player._fadeTimer == null && st.player.playing;
  st.player.crossfade = 0;

  // ---- 3. 均衡器:增益落到 BiquadFilter ----
  st.player.setEq({ enabled: true, preamp: 2, bands: [3, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'custom' });
  await sleep(100);
  out.eqApplied = st.player._filters?.[0]?.gain.value === 3 && Math.abs(st.player._preampGain.gain.value - Math.pow(10, 0.1)) < 0.01;
  st.player.setEq({ enabled: false, preamp: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'flat' });

  // ---- 4. 随机播放:当前曲保持在队首 ----
  const five = st.tracks.slice(30, 35);
  st.player.setQueue(five, 0);
  await sleep(300);
  st.player.setShuffle(true);
  await sleep(100);
  out.shuffleKeepsCurrent = st.player.queue[0]?.id === five[0].id && st.player.index === 0 && st.player.queue.length === 5;
  st.player.setShuffle(false);

  // ---- 5. 队列操作:enqueue / moveInQueue / clearQueue(保留当前) ----
  const q5 = st.tracks.slice(40, 43); // [A,B,C]
  st.player.setQueue(q5, 0);
  await sleep(250);
  st.player.enqueue(st.tracks[50]);
  out.enqueueAppended = st.player.queue.length === 4 && st.player.queue[3].id === st.tracks[50].id;
  st.player.moveInQueue(q5[2].id, q5[0].id, false); // C 移到 A 前 → [C,A,B,extra]
  out.moveReordered = st.player.queue[0].id === q5[2].id && st.player.index === 1; // 当前 A 挪到 1
  st.player.clearQueue({ keepCurrent: true });
  out.clearKeepsCurrent = st.player.queue.length === 1 && st.player.queue[0].id === q5[0].id;
  st.player.stop(); st.player.queue = [];

  // ---- 6. DSF 全链路:导入文件夹 → worker 解码转码 → 协议流式 → 播放 ----
  const folder = 'C:\\Users\\索末菲\\AppData\\Local\\Temp\\mineradio-dsf-test';
  const before = st.tracks.length;
  const added = await window.mpro.invoke('lib:addFolder', folder);
  await sleep(600); // 等 library:changed 广播
  // 只认测试文件夹里的 DSF:用户曲库自带的 .dsf(如 3 秒的测试音轨)不是本步的产物
  const isMine = (t) => t.ext === 'dsf' && (t.path || '').includes('mineradio-dsf-test');
  const dsfTrack = st.tracks.find(isMine);
  out.dsfIndexed = !!dsfTrack && added.ok;
  if (dsfTrack) {
    st.playFromList([dsfTrack], 0);
    // 测试文件只有 1 秒:等到 1.8s 再看早已播完。轮询记录"是否真正进入播放态"与当时的时长
    let played = false, dur = 0;
    for (let i = 0; i < 30; i++) {
      await sleep(100); // 转码(worker)→ WAV → 播放
      if (st.player.current?.id === dsfTrack.id && st.player.playing) { played = true; dur = st.player.duration || dur; }
    }
    out.dsfPlaying = played;
    out.dsfDuration = Math.round(dur * 100) / 100;
    out.dsfDurationCorrect = Math.abs(dur - 1) < 0.05; // 1 秒
    st.player.stop();
  }
  // 清理测试文件夹与索引
  await window.mpro.invoke('lib:removeFolder', folder);
  await sleep(400);
  out.dsfCleaned = !st.tracks.some(isMine) && st.tracks.length === before;

  return JSON.stringify(out, null, 1);
})();
