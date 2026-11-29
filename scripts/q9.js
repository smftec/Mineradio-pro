// v3.18.0 拖拽导入 E2E:dropImport IPC(文件夹 + 文件)+ 遮罩显隐
(async () => {
  const out = {};
  const st = window.__state;
  const FOLDER = 'C:\\Users\\索末菲\\AppData\\Local\\Temp\\mineradio-drop-test';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 0. 清理历史误加的畸形文件夹
  const folders = await window.mpro.invoke('lib:getFolders');
  for (const f of folders) {
    if (f.includes('drop-test') && !f.includes('\\')) await window.mpro.invoke('lib:removeFolder', f);
    if (f === 'C:Users索末菲AppDataLocalTempmineradio-drop-test') await window.mpro.invoke('lib:removeFolder', f);
  }

  const before = st.tracks.length;
  // 1. 文件夹导入(自动加监视 + 扫描)
  const r = await window.mpro.invoke('lib:dropImport', [FOLDER]);
  out.folderImport = { ok: r.ok, added: r.added, folders: r.folders };
  await sleep(1500);
  out.wavIndexed = st.tracks.length === before + 1 && st.tracks.some((t) => (t.path || '').includes('drop-e2e'));
  // 2. 清理(移除文件夹)
  await window.mpro.invoke('lib:removeFolder', FOLDER);
  await sleep(600);
  out.cleaned = st.tracks.length === before;
  const foldersAfter = await window.mpro.invoke('lib:getFolders');
  out.foldersClean = !foldersAfter.some((f) => f.includes('drop-test'));
  // 3. 遮罩显隐(带 File 的 DataTransfer)
  const dt = new DataTransfer();
  dt.items.add(new File(['x'], 'a.mp3'));
  window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt }));
  await sleep(100);
  out.overlayShown = document.getElementById('drop-overlay').classList.contains('active');
  window.dispatchEvent(new DragEvent('dragleave', { dataTransfer: dt }));
  await sleep(100);
  out.overlayHidden = !document.getElementById('drop-overlay').classList.contains('active');
  return JSON.stringify(out);
})();
