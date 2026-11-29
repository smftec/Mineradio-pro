// q11 — v3.20.0 优化迭代回归探针
// (Folia 歌单 RPC 契约 / 封面回退委托 / 协议越界 403 / dl:config 钳制)
// 运行:node scripts/cdp-eval.mjs --file scripts/q11.js(需已启动应用且有曲目)
(async () => {
  const out = {};
  const ok = (name, cond) => { out[name] = cond ? 'PASS' : 'FAIL'; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const st = window.__state;
  const $ = (sel) => document.getElementById(sel.startsWith('#') ? sel.slice(1) : sel);

  // ---------- 1. Folia 歌单 RPC 契约(适配层 async 返回值) ----------
  await section('s1', async () => {
    const create = await window.createLocalPlaylist('', []); // 空名 → null(宿主 INVALID_NAME)
    ok('foliaCreateEmptyNameNull', create === null);
    const created = await window.createLocalPlaylist('q11-folia-pl', st.tracks.slice(0, 2));
    ok('foliaCreateReturnsRealId', !!created && typeof created.id === 'string' && created.id.startsWith('local-playlist:'));
    if (created) {
      const renamed = await window.renameLocalPlaylist(created.id, 'q11-folia-pl-2');
      ok('foliaRenameReturnsTrue', renamed === true); // 此前返回 undefined → 宿主恒判失败弹错
      const pls = await window.mpro.invoke('pl:list');
      ok('foliaRenamePersisted', pls.some((p) => p.id === created.id.slice('local-playlist:'.length) && p.name === 'q11-folia-pl-2'));
      const deleted = await window.deleteLocalPlaylist(created.id);
      ok('foliaDeleteReturnsTrue', deleted === true);
      const pls2 = await window.mpro.invoke('pl:list');
      ok('foliaDeletePersisted', !pls2.some((p) => p.id === created.id.slice('local-playlist:'.length)));
    }
  });

  // ---------- 2. 封面加载失败统一回退(捕获阶段委托) ----------
  await section('s2', async () => {
    // data-fb:错误后回退默认封面
    const img = document.createElement('img');
    img.dataset.fb = '1';
    img.src = 'mpro://media/?path=%00nonexistent-' + Date.now();
    document.body.appendChild(img);
    await sleep(400);
    ok('coverFallbackDefault', img.dataset.fbDone === '1' && img.src.endsWith('default-cover.png'));
    img.remove();
    // data-fb="hero":错误后替换为占位符 div
    const hero = document.createElement('img');
    hero.dataset.fb = 'hero';
    hero.src = 'mpro://media/?path=%00nonexistent-' + Date.now();
    document.body.appendChild(hero);
    await sleep(400);
    const replaced = hero.isConnected === false || hero.parentElement === null; // replaceWith 后脱离文档
    ok('coverFallbackHero', replaced);
    hero.remove();
  });

  // ---------- 3. mpro:// 越界路径拒绝(白名单校验先于转码) ----------
  await section('s3', async () => {
    const badPath = 'C:' + String.fromCharCode(92) + 'Windows' + String.fromCharCode(92) + 'System32' + String.fromCharCode(92) + 'cmd.exe';
    const result = await new Promise((resolve) => {
      const probe = document.createElement('img');
      probe.src = 'mpro://media/?path=' + encodeURIComponent(badPath);
      probe.onload = () => resolve('loaded');
      probe.onerror = () => resolve('error');
      document.body.appendChild(probe);
      setTimeout(() => resolve('timeout'), 2500);
      probe.remove();
    });
    ok('protocolOutsideDenied', result === 'error');
  });

  // ---------- 4. dl:config fontSize 钳制 ----------
  await section('s4', async () => {
    const before = (await window.mpro.invoke('config:get')).desktopLyrics.fontSize;
    window.mpro.send('dl:config', { fontSize: 999 }); // 此前任意值直接入持久配置
    await sleep(250);
    const after = (await window.mpro.invoke('config:get')).desktopLyrics.fontSize;
    ok('dlConfigFontSizeClamped', after === 72);
    window.mpro.send('dl:config', { fontSize: before }); // 恢复
    await sleep(150);
    const restored = (await window.mpro.invoke('config:get')).desktopLyrics.fontSize;
    ok('dlConfigRestored', restored === before);
  });

  return JSON.stringify(out, null, 1);

  async function section(name, fn) {
    try { await fn(); } catch (e) { out[name + '_ERROR'] = String(e?.message || e).slice(0, 140); }
  }
})();
