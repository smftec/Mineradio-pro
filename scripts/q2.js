(async () => {
  const out = {};
  const st = window.__state;
  // 边界测试
  // 1. 空队列播放
  st.player.clearQueue({ keepCurrent: false });
  st.player.toggle();
  out.emptyQueueToggle = st.player.playing;
  // 2. 越界索引
  st.player.playTrackAt(999);
  out.oobIndex = st.player.index;
  // 3. 零长度 seek
  st.player.seek(-999);
  out.seekNegative = st.player.position >= 0;
  st.player.seek(99999);
  out.seekBeyond = st.player.position <= (st.player.duration || 0);
  // 4. 重复 clearQueue
  st.player.clearQueue();
  st.player.clearQueue();
  out.doubleClearOk = true;
  // 5. 恢复正常播放(轮询至多 4s:曲库在冷缓存/慢盘时 FLAC 首次缓冲可超 700ms,
  //    固定窗口会把"缓冲慢"误判成"不能播")
  st.playFromList(st.tracks, 0);
  const recT0 = Date.now();
  let recovered = false;
  while (Date.now() - recT0 < 4000) {
    await new Promise(r => setTimeout(r, 200));
    const el = st.player._els[st.player._active];
    if (st.player.playing || st.player.position > 0 || (el && el.readyState >= 3 && !el.paused)) { recovered = true; break; }
    if (el && el.error) break; // 坏文件:由 error 路径判定,不干等
  }
  out.recovered = recovered;
  out.recoveredMs = Date.now() - recT0;
  // 6. 快速连续 next()(竞态检测)
  for (let i = 0; i < 5; i++) st.player.next();
  await new Promise(r => setTimeout(r, 500));
  out.rapidNextCurrent = st.player.current?.title?.slice(0, 8);
  return JSON.stringify(out, null, 1);
})();
