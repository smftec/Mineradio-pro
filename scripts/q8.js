// v3.16.0 watcher E2E 第 1 步:add(扫描索引)
// 用法:node scripts/cdp-eval.mjs --file scripts/q8.js
(async () => {
  const out = {};
  const st = window.__state;
  const FOLDER = 'C:\\Users\\索末菲\\AppData\\Local\\Temp\\mineradio-watcher-test';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 清理上次误加的畸形文件夹
  const folders = await window.mpro.invoke('lib:getFolders');
  for (const f of folders) {
    if (f.includes('watcher-test') && f !== FOLDER) await window.mpro.invoke('lib:removeFolder', f);
  }

  const before = st.tracks.length;
  const added = await window.mpro.invoke('lib:addFolder', FOLDER);
  out.addFolderOk = added.ok === true && added.added === 1;
  await sleep(1800);
  const w = st.tracks.find((t) => (t.path || '').includes('watcher-e2e'));
  out.wavIndexed = !!w;
  out.totalGrew = st.tracks.length === before + 1;
  out.dur = w ? Math.round((w.duration || 0) * 10) / 10 : null; // 1 秒
  out.ext = w?.ext;
  return JSON.stringify(out);
})();
