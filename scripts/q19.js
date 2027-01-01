// v3.24.0 回归探针:原生界面日常使用面
//   右键「播放」在列表上下文起播 / 歌单移除后视图一致 / 「随机播放」开启随机模式 /
//   纯文本歌词可跟随 / Folia 歌词即时送达 / 会话保存不再每 5 秒落盘 / 封面 URL 对撇号安全
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q19.js
(async () => {
  const out = {};
  const st = window.__state, p = st.player;
  const inv = (c, ...a) => window.mpro.invoke(c, ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cfg0 = await inv('config:get');
  const view0 = st.view, sh0 = p.shuffle, rep0 = p.repeat;
  const wasFolia = window.isFoliaInterfaceActive();
  let plId = null;
  const rows = () => document.querySelectorAll('#view-root .track-body tr[data-id]').length;
  const menuItem = (label) => [...document.querySelectorAll('#ctx-menu .ctx-item')].find((el) => el.textContent.trim().startsWith(label));
  try {
    // 0. 找测试素材:带时间戳歌词的曲目 / 纯文本歌词的曲目
    let timed = null, plain = null;
    for (const t of st.tracks.slice(0, 600)) {
      const r = await inv('lyrics:get', t.id);
      if (r.lines.length > 8) { if (r.plain) { plain ||= t; } else timed ||= t; }
      if (timed && plain) break;
    }
    out.timedTrackFound = !!timed;
    out.plainTrackFound = !!plain;

    // 1. 右键「播放」:在所在列表的上下文里起播(此前把整条队列替换成这一首,播完即停)
    st.clearSearch();
    st.navigate('library'); await sleep(250);
    const row = document.querySelector('#view-root .track-body tr:nth-child(5)');
    const rowId = row?.dataset.id;
    row.querySelector('.act-menu').click();
    await sleep(150);
    const playItem = menuItem('播放');
    out.menuOpensFromRow = !!playItem;
    playItem?.click();
    await sleep(350);
    out.menuPlayKeepsContext = p.queue.length === st.tracks.length && p.queue[p.index]?.id === rowId;
    p.pause?.();
    const el = p._els[p._active]; if (el && !el.paused) p.toggle();

    // 2. 歌单里「从歌单移除」后,页面行数立即与歌单实际一致(此前残留旧行,换视图再回来才消失)
    const picks = st.tracks.slice(0, 4).map((t) => t.id);
    plId = (await inv('pl:create', '__q19_probe__', picks))?.id;
    await sleep(300);
    st.navigate('playlist', { id: plId }); await sleep(300);
    out.playlistRowsBefore = rows();
    const row4 = [...document.querySelectorAll('#view-root .track-body tr[data-id]')].find((tr) => tr.dataset.id === picks[3]);
    row4.querySelector('.act-menu').click();
    await sleep(150);
    menuItem('从歌单移除')?.click();
    await sleep(700);
    out.playlistRowsAfterRemove = rows();
    out.playlistRemoveConsistent = rows() === 3;
    await inv('pl:remove', plId); plId = null;
    await sleep(300);

    // 3. 「随机播放」:开启随机模式(此前只是随机选一首起播,后面仍按顺序)
    const album = st.tracks.find((t) => t.album && t.duration > 60);
    const albumTracks = st.tracks.filter((t) => t.album === album.album);
    st.navigate('albums', { value: album.album }); await sleep(300);
    p.setShuffle(false);
    document.querySelector('#view-root #btn-shuffle-all')?.click();
    await sleep(400);
    out.shuffleButtonEnablesShuffle = p.shuffle === true && p.queue.length === albumTracks.length && p.index === 0;
    p.setShuffle(false);

    // 4. 纯文本歌词:主进程按时长铺开时间 → 原生歌词视图可跟随(此前整页静态;桌面歌词直接"暂无歌词")
    if (plain) {
      const r = await inv('lyrics:get', plain.id);
      const times = r.lines.map((l) => l.time);
      const last = times[times.length - 1];
      out.plainLyricsTimed = r.plain === true && times[0] === 0 && times.every((t, i) => i === 0 || t > times[i - 1])
        && (plain.duration > 0 ? last < plain.duration : last > 0);
      st.playFromList([plain], 0);
      for (let i = 0; i < 30 && !(p.playing && p.duration > 1); i++) await sleep(150);
      document.getElementById('pb-lyrics').click();
      let lines = 0;
      for (let i = 0; i < 30 && !lines; i++) { await sleep(100); lines = document.querySelectorAll('#lv-lyrics .lv-line').length; }
      out.plainLyricsRendered = lines === r.lines.length;
      p.seek(p.duration * 0.5);
      await sleep(250);
      const active = +document.querySelector('#lv-lyrics .lv-line.active')?.dataset.i;
      out.plainLyricsFollow = Number.isFinite(active) && Math.abs(active - Math.floor(r.lines.length / 2)) <= 2;
      document.querySelector('.lv-close')?.click();
      const el2 = p._els[p._active]; if (el2 && !el2.paused) p.toggle();
      await sleep(200);
    } else out.plainLyricsTimed = out.plainLyricsRendered = out.plainLyricsFollow = true; // 曲库里没有纯文本歌词:无从验证

    // 5. Folia 歌词:切歌后歌词事件即时送达(此前被宿主 700ms 节流拖到 175–617ms),且不夹带上一首的歌词
    if (timed) {
      window.MineradioFoliaHost.setInterface('folia');
      await sleep(1500);
      const fw = document.getElementById('folia-frame').contentWindow;
      // 宿主会丢弃空文本行:期望行数按非空文本计
      const expected = (await inv('lyrics:get', timed.id)).lines.filter((l) => l.text).length;
      const events = [];
      let t0 = 0;
      const onMsg = (e) => {
        const d = e.data;
        if (d && d.channel === 'mineradio-folia' && d.type === 'event' && d.event === 'lyrics') {
          events.push({ ms: Math.round(performance.now() - t0), id: d.data?.trackId, lines: d.data?.lines?.length });
        }
      };
      fw.addEventListener('message', onMsg);
      const samples = [];
      for (let i = 0; i < 3; i++) {
        events.length = 0; t0 = performance.now();
        st.playFromList([timed], 0);
        await sleep(1200);
        samples.push(events.map((e) => `${e.ms}ms/${e.lines}行`).join(' → '));
        await sleep(200);
        const el3 = p._els[p._active]; if (el3 && !el3.paused) p.toggle();
        await sleep(150);
      }
      fw.removeEventListener('message', onMsg);
      out.foliaLyricsEvents = samples.join(' | ');
      const firstFull = events.find((e) => e.lines > 0);
      out.foliaLyricsPrompt = !!firstFull && firstFull.ms < 150 && firstFull.lines === expected && firstFull.id === timed.id;
      out.foliaLyricsNoStale = events.every((e) => e.id !== timed.id || e.lines === 0 || e.lines === expected);
      window.MineradioFoliaHost.setInterface(wasFolia ? 'folia' : 'mineradio');
      await sleep(300);
    } else out.foliaLyricsPrompt = out.foliaLyricsNoStale = true;

    // 6. 会话保存:同一首曲子连续播放 20 秒,不再每 5 秒落盘一次(position 按 30 秒粒度参与变更检测)
    const long = st.tracks.find((t) => t.duration > 90) || st.tracks[0];
    st.playFromList([long], 0);
    await sleep(800);
    let sessionSaves = 0;
    const origSession = p.saveSession;
    p.saveSession = function () { sessionSaves++; return origSession.call(this); };
    await sleep(20000);
    p.saveSession = origSession;
    out.sessionSavesIn20s = sessionSaves;
    // 刚切歌的头 20 秒:曲目变化 1 次 + 跨一个 30 秒刻度 1 次;稳态每 30 秒 1 次(此前每 5 秒 1 次,20 秒 4 次)
    out.sessionSaveThrottled = p.playing && sessionSaves <= 2;
    const el4 = p._els[p._active]; if (el4 && !el4.paused) p.toggle();

    // 7. 封面 URL:撇号转义,写进 CSS url('...') 不再截断;协议侧解码还原
    const { mediaUrl } = await import('./js/api.js');
    const tricky = "C:\\Music\\Don't Stop\\01 - Rock 'n' Roll.flac";
    const u = mediaUrl(tricky);
    out.coverUrlCssSafe = !u.includes("'") && new URL(u).searchParams.get('path') === tricky;
  } catch (error) {
    out.error = String(error?.message || error);
  } finally {
    if (plId) await inv('pl:remove', plId);
    p.setShuffle(sh0); p.setRepeat(rep0);
    const el = p._els[p._active]; if (el && !el.paused) p.toggle();
    document.querySelector('.lv-close')?.click();
    window.MineradioFoliaHost.setInterface(wasFolia ? 'folia' : 'mineradio');
    st.navigate(view0 === 'playlist' ? 'library' : view0);
  }
  out.allPass = Object.entries(out).every(([k, v]) => ['allPass', 'playlistRowsBefore', 'playlistRowsAfterRemove', 'sessionSavesIn20s',
    'foliaLyricsEvents', 'error'].includes(k) ? !out.error : v === true);
  return JSON.stringify(out, null, 1);
})();
