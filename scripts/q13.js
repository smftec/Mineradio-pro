// v3.21.0 曲库 E2E:异步扫描 / watcher 限流 + 批尾广播 / 删除同步到列表 / 搜索中新增可见 / 移除文件夹
// 分步执行,步骤由 localStorage 的 q13step 指定(a/b/c/d);测试文件的增删在步骤之间由外部命令完成。
// 用法:
//   node scripts/gen-wav.cjs                                   (建 %TEMP%\mineradio-watcher-test + 1 个 wav)
//   MPRO_CDP=... node scripts/cdp-eval.mjs "localStorage.setItem('q13step','a')" && node scripts/cdp-eval.mjs --file scripts/q13.js
//   (向该文件夹再拷入 3 个 wav) → step b → (删掉其中 1 个) → step c → step d
(async () => {
  const st = window.__state;
  const FOLDER = 'C:\\Users\\索末菲\\AppData\\Local\\Temp\\mineradio-watcher-test';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const step = localStorage.getItem('q13step') || 'a';
  const out = { step };
  const base = Number(localStorage.getItem('q13base') || 0);
  const mine = () => st.tracks.filter((t) => (t.path || '').includes('watcher-e2e'));
  const poll = async (fn, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(200); }
    return false;
  };
  const setSearch = async (q) => {
    const s = document.getElementById('search');
    s.value = q;
    s.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(450);
  };
  const domIds = () => new Set([...document.querySelectorAll('#view-root tr[data-id]')].map((tr) => tr.dataset.id));

  if (step === 'a') {
    const before = st.tracks.length;
    const r = await window.mpro.invoke('lib:addFolder', FOLDER);
    out.ok = r.ok === true;
    out.added1 = r.added === 1;
    out.indexed1 = mine().length === 1;
    out.totalPlus1 = st.tracks.length === base + 1 || st.tracks.length === before + 1;
    localStorage.setItem('q13base', String(before));
  } else if (step === 'b') {
    // 搜索进行中时批量拷入 3 个文件:watcher 限流入队 + 批尾一次广播,搜索结果里也要能看到
    st.navigate('library');
    await setSearch('watcher-e2e');
    out.got4 = await poll(() => mine().length === 4);
    await sleep(600);
    out.totalPlus4 = st.tracks.length === base + 4;
    out.searchSeesNew = (st.filteredTracks || []).filter((t) => (t.path || '').includes('watcher-e2e')).length === 4;
    out.domShows4 = [...mine()].every((t) => domIds().has(t.id));
    out.searchResultCount = domIds().size;
  } else if (step === 'c') {
    st.navigate('library');
    await setSearch('watcher-e2e');
    out.left3 = await poll(() => mine().length === 3);
    await sleep(600);
    out.totalPlus3 = st.tracks.length === base + 3;
    out.domDropped = domIds().size === 3;
    await setSearch('');
  } else if (step === 'd') {
    const r = await window.mpro.invoke('lib:removeFolder', FOLDER);
    await sleep(600);
    out.removedAll = st.tracks.length === base && mine().length === 0;
    const folders = await window.mpro.invoke('lib:getFolders');
    out.foldersClean = !folders.some((f) => f.includes('watcher-test'));
    out.removeOk = r && r.ok !== false;
    // 不存在的目录不得入册
    const bad = await window.mpro.invoke('lib:addFolder', 'C:\\__mpro_not_here__\\nope');
    out.notfoundRejected = bad && bad.ok === false && bad.reason === 'notfound';
    localStorage.removeItem('q13base');
    localStorage.removeItem('q13step');
  }
  out.allPass = Object.entries(out).every(([k, v]) => k === 'allPass' || k === 'step' || k === 'searchResultCount' || v === true);
  return JSON.stringify(out, null, 1);
})();
