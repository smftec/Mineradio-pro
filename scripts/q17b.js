// v3.23.0 回归探针(两阶段):Folia 曲库随主窗曲库实时刷新。
// 背景:适配层自己的 library:changed 监听先于 app.js 执行,拿到的是变更前的旧快照;此后再无人刷新 ——
// Folia 里导入文件看不到新歌,删掉的文件留下"幽灵行",直到下一次无关事件或重启。
// 用法:
//   阶段 add   :MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q17b.js   (之前 localStorage 设 mpro-q17-dir = 含 1 个 wav 的临时目录)
//   删除临时目录里的 wav(触发 watcher unlink)
//   阶段 remove:再执行一次本探针;探针结束时移除临时文件夹,曲库还原
// 实际目录与阶段由 localStorage 传入:mpro-q17-dir / mpro-q17-phase(add → remove → cleanup)
(async () => {
  const out = {};
  const st = window.__state;
  const inv = (c, ...a) => window.mpro.invoke(c, ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dir = localStorage.getItem('mpro-q17-dir');
  const phase = localStorage.getItem('mpro-q17-phase') || 'add';
  if (!dir) return JSON.stringify({ error: 'mpro-q17-dir not set' });
  // 主窗曲目对象字段是 path,Folia 包装对象(wrappers)上是 localPath
  const inDir = (list) => list.filter((t) => String(t.path || t.localPath || '').replace(/\\/g, '/').toLowerCase().startsWith(dir.replace(/\\/g, '/').toLowerCase()));
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(150); } return false; };
  try {
    if (phase === 'add') {
      const before = { folia: window.localLibrarySongs.length, app: st.tracks.length };
      const r = await inv('lib:addFolder', dir);
      out.added = r?.added;
      // 等主窗曲库拿到新曲,再给适配层一个刷新窗口
      const got = await waitFor(() => inDir(st.tracks).length === 1, 10000);
      await sleep(500);
      out.hostSawNewTrack = got && inDir(window.localLibrarySongs).length === 1;
      out.lengthsMatch = window.localLibrarySongs.length === st.tracks.length;
      out.lookupHasNewTrack = !!window.getLocalPlaylistSongLookup().byKey[inDir(st.tracks)[0]?.id];
      out.before = before.folia + '/' + before.app;
      out.afterAdd = window.localLibrarySongs.length + '/' + st.tracks.length;
    } else if (phase === 'remove') {
      const gone = await waitFor(() => inDir(st.tracks).length === 0, 10000);
      await sleep(500);
      out.hostSawRemoval = gone && inDir(window.localLibrarySongs).length === 0; // 不得留下幽灵行
      out.lengthsMatch = window.localLibrarySongs.length === st.tracks.length;
      out.afterRemove = window.localLibrarySongs.length + '/' + st.tracks.length;
      const rm = await inv('lib:removeFolder', dir);
      const folders = await inv('lib:getFolders');
      out.folderRemoved = rm?.ok === true && !folders.some((f) => String(f).replace(/\\/g, '/').toLowerCase() === dir.replace(/\\/g, '/').toLowerCase());
      localStorage.removeItem('mpro-q17-dir');
      localStorage.removeItem('mpro-q17-phase');
    }
  } catch (error) { out.error = String(error?.message || error); }
  out.allPass = Object.entries(out).every(([k, v]) => ['allPass', 'added', 'before', 'afterAdd', 'afterRemove', 'error'].includes(k) ? !out.error : v === true);
  return JSON.stringify(out, null, 1);
})();
