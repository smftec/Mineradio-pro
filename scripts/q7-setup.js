// q7 第一步(主窗):起播 + 打开桌面歌词窗 + 迷你窗
(async () => {
  const st = window.__state;
  st.player.stop(); st.player.queue = []; st.player.current = null;
  st.playFromList(st.tracks.slice(700, 702), 0);
  await new Promise((r) => setTimeout(r, 700));
  window.mpro.send('dl:show');
  await new Promise((r) => setTimeout(r, 1200));
  window.mpro.send('mini:open');
  await new Promise((r) => setTimeout(r, 1200));
  return JSON.stringify({
    playing: st.player.playing,
    title: st.player.current?.title,
    pos: Math.round(st.player.position),
  });
})();
