// v3.10.0 回归探针:增量列表 / removeAt 接替 / 会话恢复播放键 / __proto__ 防护 / Folia 契约 / pl:changed / dl:hide
(async () => {
  const out = {};
  const st = window.__state;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- 1. 增量列表:第 121 行起可见且可点击 ----
  st.navigate('library');
  await sleep(200);
  const content = document.getElementById('content');
  const rowsBefore = document.querySelectorAll('#view-root tr[data-id]').length;
  // 滚到底部触发追加
  for (let i = 0; i < 8 && document.querySelectorAll('#view-root tr[data-id]').length < 500; i++) {
    content.scrollTop = content.scrollHeight;
    await sleep(120);
  }
  const rowsAfter = document.querySelectorAll('#view-root tr[data-id]').length;
  out.incremental = { rowsBefore, rowsAfter, sentinelGone: !document.getElementById('list-more') };
  // 追加行事件绑定:直接 click 第 200 行,应开始播放
  const rows = [...document.querySelectorAll('#view-root tr[data-id]')];
  const row200 = rows[199];
  const id200 = row200?.dataset.id;
  if (row200 && !st.player.playing) {
    row200.querySelector('div.t-title-cell')?.click();
    await sleep(600);
  }
  out.appendedRowPlayable = st.player.current?.id === id200 && st.player.playing;
  st.player.stop();
  await sleep(150);

  // ---- 2. removeAt 删除"正在播放":自然播完后从接替曲继续,不得跳过 ----
  const q = st.tracks.slice(120, 123); // [A, B, C]
  st.player.setQueue(q, 1); // 播 B(index=1)
  await sleep(400);
  const successor = q[2]; // C
  st.player.removeAt(1);  // 删 B → queue=[A,C], index=1 指向 C
  out.removeCurrent = {
    queueLen: st.player.queue.length,
    index: st.player.index,
    indexSlotIsSuccessor: st.player.queue[st.player.index]?.id === successor.id,
  };
  // 模拟 B 自然播完:直接调 next(true)
  st.player.next(true);
  await sleep(350);
  out.nextAfterRemovePlaysSuccessor = st.player.current?.id === successor.id && st.player.index === 1;
  st.player.stop();

  // ---- 3. 会话恢复(无 src)后按播放键:应真正开始播放 ----
  const t0 = st.tracks[50];
  st.player.setQueue([t0], -1); // 不自动播
  st.player.index = 0;
  st.player.current = t0; // 模拟断点续播恢复:current 已设,el.src 为空
  await st.player.toggle();
  await sleep(500);
  out.sessionRestoreTogglePlays = st.player.playing;
  st.player.stop();

  // ---- 4. stats 原型污染防护 ----
  await window.mpro.invoke('stats:record', '__proto__', { seconds: 5, completed: true });
  await window.mpro.invoke('stats:progress', '__proto__', 123);
  await window.mpro.invoke('stats:position', 'constructor');
  out.protoSafe = Object.prototype.plays === undefined && Object.prototype.lastPosition === undefined
    && !({}).plays && !({}).lastPosition;

  // ---- 5. Folia 适配层契约 ----
  const lookup = window.getLocalPlaylistSongLookup?.();
  out.foliaLookupHasKey = !!lookup && !!lookup.byKey;
  out.foliaLookupHits = lookup?.byKey ? Object.keys(lookup.byKey).length : 0;
  const song = lookup?.byKey?.[st.tracks[0].id];
  out.foliaCloneSong = (() => {
    if (!window.cloneSong || !song) return false;
    const c = window.cloneSong(song);
    return c && c !== song && c.__trackId === song.__trackId && c.name === song.name;
  })();
  out.foliaCloneList = (() => {
    if (!window.cloneSongList) return false;
    const l = window.cloneSongList([song]);
    return Array.isArray(l) && l.length === 1 && l[0] !== song;
  })();

  // ---- 6. pl:changed 广播:主窗侧边栏随 Folia 侧歌单创建同步 ----
  const plBefore = st.playlists.length;
  await window.mpro.invoke('pl:create', 'q3-临时歌单', []);
  await sleep(400); // 等广播 → reloadPlaylists
  out.plChangedSynced = st.playlists.length === plBefore + 1;
  const navItems = document.querySelectorAll('#nav-playlists .nav-playlist-item').length;
  out.plNavRendered = navItems === st.playlists.length;
  // 清理
  const tmp = st.playlists.find((p) => p.name === 'q3-临时歌单');
  if (tmp) await window.mpro.invoke('pl:remove', tmp.id);
  await sleep(300);

  // ---- 7. dl:hide 持久化 + 徽章同步 ----
  window.mpro.send('dl:show');
  await sleep(500);
  window.mpro.send('dl:hide');
  await sleep(500);
  const cfg = await window.mpro.invoke('config:get');
  out.dlHidePersisted = cfg.desktopLyrics.visible === false;
  out.dlBadgeSynced = document.getElementById('dl-state').classList.contains('off');

  // ---- 8. lib:addFiles 无效文件不再 ReferenceError ----
  const r = await window.mpro.invoke('lib:addFiles', ['C:\\definitely\\not\\audio.xyz']);
  out.addFilesOk = r && r.ok === true && typeof r.added === 'number' && typeof r.unsupported === 'number';

  return JSON.stringify(out, null, 1);
})();
