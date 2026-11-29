// v3.12.0 Folia 端到端探针:真实宿主 RPC 管道(经 frame 注入请求,覆盖 v3.10 修复的契约面)
(async () => {
  const out = {};
  const st = window.__state;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- 1. 切入 Folia 界面并等待就绪 ----
  window.MineradioFoliaHost.setInterface('folia');
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const mount = document.getElementById('folia-interface');
    const frame = document.getElementById('folia-frame');
    if (frame && mount && mount.classList.contains('folia-ready')) { ready = true; break; }
  }
  out.foliaReady = ready;
  if (!ready) return JSON.stringify({ ...out, note: 'folia not ready in 20s' });

  // ---- RPC 注入:在 frame 内发送请求并捕获宿主响应 ----
  const frame = document.getElementById('folia-frame');
  let evalOk = true;
  try { frame.contentWindow.eval('1+1'); } catch { evalOk = false; }
  out.evalPath = evalOk; // CSP 禁 eval 时走 DOM 点击路径(本探针仅用 RPC 路径,evalOk=false 直接报告)

  async function rpc(method, params = {}) {
    const w = frame.contentWindow;
    const id = 'probe-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
    w.eval(`(function () {
      var id = ${JSON.stringify(id)};
      window.__probeRpc = window.__probeRpc || {};
      window.__probeRpc[id] = { pending: true };
      function onMsg(ev) {
        var d = ev.data;
        if (d && d.type === 'response' && d.id === id) {
          window.__probeRpc[id] = d;
          window.removeEventListener('message', onMsg);
        }
      }
      window.addEventListener('message', onMsg);
      window.parent.postMessage({ channel: 'mineradio-folia', version: 1, type: 'request', id: id, method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)} }, window.location.origin);
      setTimeout(function () {
        var e = window.__probeRpc[id];
        if (e && e.pending) window.__probeRpc[id] = { pending: false, timeout: true };
        window.removeEventListener('message', onMsg);
      }, 12000);
    })()`);
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      const raw = w.eval(`(function(){ var r = window.__probeRpc && window.__probeRpc[${JSON.stringify(id)}]; return r ? JSON.stringify({ pending: r.pending, ok: r.ok, error: r.error && { code: r.error.code }, resultLen: r.result ? JSON.stringify(r.result).length : 0, result: r.result ? JSON.stringify(r.result).slice(0, 400) : null, timeout: !!r.timeout }) : 'null'; })()`);
      const r = JSON.parse(raw);
      if (!r.pending) return r;
    }
    return { pending: true, timeout: true };
  }

  // ---- 2. listPlaylists(歌单投影 + 前缀 id)----
  const pls = await rpc('listPlaylists');
  out.listPlaylists = pls.ok === true;
  out.playlistIdsPrefixed = (() => {
    try {
      const r = JSON.parse(pls.result || 'null');
      const arr = r && (r.playlists || r);
      return Array.isArray(arr) && arr.every((p) => !p.id || String(p.id).startsWith('local-playlist:') || p.id === 'special-liked' || p.id === 'library');
    } catch { return null; }
  })();

  // ---- 3. createPlaylist → pl:changed → 主窗歌单同步 ----
  const plCountBefore = st.playlists.length;
  const created = await rpc('createPlaylist', { name: 'q5-folia-E2E' });
  out.createPlaylistRpc = created.ok === true;
  await sleep(700);
  const newPl = st.playlists.find((p) => p.name === 'q5-folia-E2E');
  out.createPlaylistSynced = !!newPl && st.playlists.length === plCountBefore + 1;

  // ---- 4. play(经 byKey 查找 + cloneSong + playQueueAt)----
  const trackA = st.tracks[300], trackB = st.tracks[301];
  const playRes = await rpc('play', { id: trackA.id });
  await sleep(1200);
  out.playRpc = playRes.ok === true;
  out.playStarted = st.player.current?.id === trackA.id && st.player.playing;

  // ---- 5. addToQueue ----
  const qLenBefore = st.player.queue.length;
  const addRes = await rpc('addToQueue', { id: trackB.id });
  await sleep(500);
  out.addToQueueRpc = addRes.ok === true;
  out.queueGrew = st.player.queue.length === qLenBefore + 1 && st.player.queue.some((t) => t.id === trackB.id);

  // ---- 6. toggleLike(经 writeSpecialLikedSongRefs 走 revision 包装)----
  const favBefore = (st.config.favorites || []).includes(trackA.id);
  const likeRes = await rpc('toggleLike', { id: trackA.id });
  await sleep(700);
  out.toggleLikeRpc = likeRes.ok === true;
  const favAfter = (st.config.favorites || []).includes(trackA.id);
  out.likeToggled = favAfter !== favBefore;

  // ---- 7. addToPlaylist(local-playlist: 前缀全链路)----
  let addToPlRes = null;
  if (newPl) {
    addToPlRes = await rpc('addToPlaylist', { playlistId: 'local-playlist:' + newPl.id, trackIds: [trackB.id] });
    await sleep(700);
    out.addToPlaylistRpc = addToPlRes && addToPlRes.ok === true;
    out.playlistHasTrack = (newPl.trackIds || []).includes(trackB.id) ||
      (st.playlists.find((p) => p.id === newPl.id)?.trackIds || []).includes(trackB.id);
  }

  // ---- 8. switchPlaylist(歌单源切换)----
  let switchRes = null;
  if (newPl) {
    switchRes = await rpc('switchPlaylist', { playlistId: 'local-playlist:' + newPl.id });
    out.switchPlaylistRpc = switchRes && switchRes.ok === true;
  }

  // ---- 9. getLyrics / seek ----
  const lyr = await rpc('getLyrics');
  out.getLyricsRpc = lyr.ok === true;
  const seekRes = await rpc('seek', { seconds: 0.1 });
  await sleep(400);
  out.seekRpc = seekRes.ok === true;
  out.seekApplied = st.player.position < 1 && st.player.position >= 0;

  // ---- 10. 清理:移除测试歌单 / 回滚收藏 / 停播 / 切回 Mineradio ----
  if (newPl) await rpc('deletePlaylist', { id: 'local-playlist:' + newPl.id });
  if (favAfter !== favBefore) await rpc('toggleLike', { id: trackA.id });
  st.player.stop(); st.player.queue = [];
  window.MineradioFoliaHost.setInterface('mineradio');
  await sleep(600);
  out.backToMineradio = !document.body.classList.contains('folia-interface-active');
  await sleep(500);
  out.plDeleted = !st.playlists.some((p) => p.name === 'q5-folia-E2E');

  return JSON.stringify(out, null, 1);
})();
