// q10 — v3.19.0 优化迭代回归探针(事件委托/排序/防抖/队列语义/确认弹窗/菜单防溢出/图标状态)
// 运行:node scripts/cdp-eval.mjs --file scripts/q10.js(需已启动应用且有曲目)
(async () => {
  const out = {};
  const ok = (name, cond) => { out[name] = cond ? 'PASS' : 'FAIL'; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const st = window.__state;
  // 注意:getElementById 不接受选择器 —— 容忍 '#' 前缀写法(探针自身的历史 bug:
  // $('#x') 传 '#x' 会永远返回 null,应用行为被误判为失败)
  const $ = (sel) => document.getElementById(sel.startsWith('#') ? sel.slice(1) : sel);
  const player = st.player;
  // 分段容错:任一节抛错只记录现场,不中断后续断言
  const domSnap = () => JSON.stringify({
    view: st.view,
    rows: document.querySelectorAll('#view-root tr[data-id]').length,
    appKids: document.getElementById('app')?.children.length,
    ctxMenu: !!document.getElementById('ctx-menu'),
    toastWrap: !!document.getElementById('toast-wrap'),
    pbVol: !!document.getElementById('pb-icon-vol'),
    searchVal: document.getElementById('search')?.value ?? '',
    filtered: st.filteredTracks === null || st.filteredTracks === undefined ? 'all' : st.filteredTracks.length,
  });
  const section = async (name, fn) => {
    try { await fn(); } catch (e) {
      out[name + '_ERROR'] = String(e?.message || e).slice(0, 160);
      out[name + '_DOM'] = domSnap();
    }
  };

  await section('s1', async () => {
    // 排序缓存:两次进入曲库视图首行一致(同引用缓存命中)
    st.navigate('library');
    await sleep(120);
    const firstRowBefore = document.querySelector('#view-root tr[data-id]')?.dataset.id;
    st.navigate('home'); await sleep(80);
    st.navigate('library'); await sleep(80);
    const firstRowAfter = document.querySelector('#view-root tr[data-id]')?.dataset.id;
    ok('sortCacheStable', firstRowBefore === firstRowAfter);
  });

  const search = $('search');

  await section('s2', async () => {
    // 搜索防抖:输入后 50ms 未过滤(防抖窗口),300ms 后已过滤
    search.value = 'a';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(50);
    const notYet = st.filteredTracks === null || st.filteredTracks === undefined;
    await sleep(350);
    const filteredNow = st.filteredTracks !== null && st.filteredTracks !== undefined;
    ok('searchDebounce', notYet && filteredNow);
  });

  await section('s3', async () => {
    // 搜索无结果空态 + 清空按钮
    search.value = 'zzz__no_such_track__';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(350);
    const clearBtn = $('#empty-clear-search');
    if (!clearBtn) {
      const vr = document.getElementById('view-root');
      const btnEl = vr?.querySelector('.empty-actions button');
      out.s3_DOM = domSnap()
        + ' vrBtn=' + (btnEl ? btnEl.outerHTML.slice(0, 120) : 'none')
        + ' byIdDirect=' + !!document.getElementById('empty-clear-search');
      await sleep(400); // 再等 400ms 看是否只是渲染迟到
      out.s3_afterExtraWait = {
        btn: !!$('#empty-clear-search'),
        filtered: st.filteredTracks === null ? 'null' : st.filteredTracks.length,
      };
      const clearBtn2 = $('#empty-clear-search');
      ok('searchEmptyState', !!clearBtn2);
      clearBtn2?.click();
      await sleep(150);
      ok('searchClear', st.filteredTracks === null);
      return;
    }
    ok('searchEmptyState', !!clearBtn);
    clearBtn?.click();
    await sleep(150);
    ok('searchClear', st.filteredTracks === null);
  });

  await section('s4', async () => {
    // 排序切换 + 内存回写
    st.navigate('library'); await sleep(120);
    const sortSel = $('#lib-sort');
    if (!sortSel) { out.s4_DOM = domSnap(); }
    ok('sortSelectExists', !!sortSel);
    if (sortSel) {
      sortSel.value = 'duration';
      sortSel.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(150);
      ok('sortApplyAndMemory', st.config.sortBy === 'duration');
      const rows = [...document.querySelectorAll('#view-root tr[data-id]')].slice(0, 10);
      const durs = rows.map((tr) => st.trackById(tr.dataset.id)?.duration || 0);
      const sortedDesc = durs.every((d, i) => i === 0 || durs[i - 1] >= d);
      ok('sortDurationOrder', sortedDesc);
      st.config.sortBy = 'default';
      const sel2 = $('#lib-sort');
      if (sel2) { sel2.value = 'default'; sel2.dispatchEvent(new Event('change', { bubbles: true })); await sleep(150); }
    }
  });

  await section('s5', async () => {
    // 委托·行点击播放
    st.navigate('library'); await sleep(120);
    const row = document.querySelector('#view-root tr[data-id]');
    const rowId = row?.dataset.id;
    row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(200);
    if (!rowId) out.s5_DOM = domSnap();
    ok('delegateRowPlay', rowId && player.current?.id === rowId && player.queue.length >= 1);
  });

  await section('s6', async () => {
    // 委托·入队按钮
    const secondRow = document.querySelectorAll('#view-root tr[data-id]')[1];
    const secondId = secondRow?.dataset.id;
    const beforeQ = player.queue.length;
    secondRow?.querySelector('.act-queue')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(150);
    ok('delegateEnqueue', player.queue.length === beforeQ + 1 && player.queue.some((t) => t.id === secondId));
  });

  await section('s7', async () => {
    // 委托·右键菜单 + 防溢出定位
    const targetRow = document.querySelector('#view-root tr[data-id]');
    targetRow?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: window.innerHeight - 4 }));
    await sleep(80);
    const menu = $('#ctx-menu');
    const menuVisible = menu && !menu.classList.contains('hidden');
    const mh = menuVisible ? menu.offsetHeight : 0;
    const top = menuVisible ? parseInt(menu.style.top, 10) : -1;
    if (!menuVisible) out.s7_DOM = domSnap();
    ok('delegateCtxMenu', menuVisible && menu.querySelectorAll('.ctx-item').length >= 5);
    ok('menuNoOverflow', menuVisible && menu.style.maxHeight !== '' && top >= 0 && (top + mh) <= window.innerHeight + 1);
    menu?.classList.add('hidden');
  });

  await section('s8', async () => {
    // 队列视图:行点击 = playTrackAt;右键 = 队列菜单;菜单项移出
    st.navigate('queue'); await sleep(120);
    const qRows = [...document.querySelectorAll('#view-root tr[data-id]')];
    const pick = qRows.find((tr) => tr.dataset.id !== player.current?.id);
    const pickId = pick?.dataset.id;
    pick?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(180);
    const newIdx = player.queue.findIndex((t) => t.id === pickId);
    ok('queueRowPlayTrackAt', pickId && player.index === newIdx && newIdx >= 0);
    // 队列视图随切歌重渲染:旧节点已脱离文档,事件不再冒泡到 #view-root 委托层 —— 重新取行
    const pick2 = [...document.querySelectorAll('#view-root tr[data-id]')].find((tr) => tr.dataset.id === pickId);
    pick2?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }));
    await sleep(80);
    const qMenu = $('#ctx-menu');
    const removeItem = [...(qMenu?.querySelectorAll('.ctx-item') || [])].find((el) => el.textContent.includes('移出队列'));
    if (!removeItem) out.s8_DOM = domSnap();
    ok('queueCtxMenu', !!removeItem);
    const qLenBefore = player.queue.length;
    removeItem?.click();
    await sleep(180);
    ok('queueRemoveViaMenu', player.queue.length === qLenBefore - 1);
  });

  await section('s9', async () => {
    // 删除歌单确认弹窗
    await window.mpro.invoke('pl:create', 'q10-temp-playlist', []);
    const pls1 = await window.mpro.invoke('pl:list');
    const pl = pls1.find((p) => p.name === 'q10-temp-playlist');
    if (pl) {
      st.deletePlaylist(pl);
      await sleep(100);
      const mask = document.querySelector('.modal-mask');
      ok('deleteConfirmShown', !!mask && mask.textContent.includes('删除歌单'));
      mask?.querySelector('#dl-cancel')?.click();
      await sleep(100);
      const pls2 = await window.mpro.invoke('pl:list');
      ok('deleteConfirmCancelKeeps', pls2.some((p) => p.id === pl.id));
      st.deletePlaylist(pl);
      await sleep(100);
      document.querySelector('.modal-mask #dl-ok')?.click();
      await sleep(200);
      const pls3 = await window.mpro.invoke('pl:list');
      ok('deleteConfirmOkRemoves', !pls3.some((p) => p.id === pl.id));
    } else {
      ok('deleteConfirmShown', 'SKIP(pl:create failed)');
      ok('deleteConfirmCancelKeeps', 'SKIP');
      ok('deleteConfirmOkRemoves', 'SKIP');
    }
  });

  await section('s10', async () => {
    // 静音图标状态
    player.setVolume(0);
    await sleep(80);
    const offIcon = $('#pb-icon-vol')?.innerHTML.includes('M16.5');
    player.setVolume(0.8);
    await sleep(80);
    const onIcon = $('#pb-icon-vol')?.innerHTML.includes('M15.5');
    if (!offIcon || !onIcon) out.s10_DOM = domSnap() + ' vol=' + $('#pb-icon-vol')?.innerHTML.slice(0, 60);
    ok('muteIconState', !!offIcon && !!onIcon);
  });

  await section('s11', async () => {
    // 快捷键 M 切静音
    const volBefore = player.volume;
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
    await sleep(100);
    const afterM = player.volume;
    ok('shortcutMute', (volBefore > 0 && afterM === 0) || (volBefore === 0 && afterM > 0));
    if (afterM !== volBefore) player.setVolume(volBefore);
  });

  await section('s12', async () => {
    // toast 去重(同文案 500ms 内只弹一条:连续两次 enqueue 同一首)
    const wrap = $('#toast-wrap');
    if (!wrap) { out.s12_DOM = domSnap(); ok('toastDedup', false); return; }
    const beforeToasts = wrap.children.length;
    const dupTrack = st.tracks[0];
    st.enqueue(dupTrack);
    st.enqueue(dupTrack);
    await sleep(80);
    ok('toastDedup', wrap.children.length === beforeToasts + 1);
  });

  // 恢复现场
  search.value = '';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(200);
  st.navigate('library');
  return JSON.stringify(out, null, 1);
})();
