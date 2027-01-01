// v3.21.0 回归探针:第三轮优化(壳层交互 / 增量列表 / 键盘可达 / 队列 / 播放条)
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q12.js
(async () => {
  const out = {};
  const st = window.__state;
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const content = $('content');
  const rowsLoaded = () => document.querySelectorAll('#view-root .track-body tr[data-id]').length;
  const vol0 = st.player.volume;
  // 滚到底加载下一页(轮询至多 3s:窗口被遮挡时渲染帧被节流,scroll 事件会迟到)
  const loadMore = async () => {
    const n0 = rowsLoaded();
    for (let i = 0; i < 30 && rowsLoaded() === n0; i++) { content.scrollTop = content.scrollHeight; await sleep(100); }
    await sleep(60);
  };

  // 1. 行内 ⋯ 按钮:菜单开了不再被同一次 click 关掉
  st.navigate('library'); await sleep(150);
  const menuBtn = document.querySelector('#view-root tr[data-id] .act-menu');
  out.menuBtnFound = !!menuBtn;
  if (menuBtn) {
    menuBtn.focus();
    menuBtn.click();
    out.menuStaysOpen = !$('ctx-menu').classList.contains('hidden');
    out.menuItems = $('ctx-menu').querySelectorAll('.ctx-item').length;
    // 键盘可达:焦点已移入首项,↓ 移到下一项,Esc 关闭并归还焦点
    out.menuFocusFirst = document.activeElement?.classList.contains('ctx-item') && document.activeElement.dataset.i === '0';
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    out.menuArrowMovesFocus = document.activeElement?.dataset?.i === '1';
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    out.menuEscClosed = $('ctx-menu').classList.contains('hidden');
    out.menuFocusReturned = document.activeElement === menuBtn;
  }

  // 2. 切换视图滚动位置归零;同视图重渲染保留滚动
  content.scrollTop = 600; await sleep(80);
  out.scrollSetInLibrary = content.scrollTop > 300;
  st.navigate('settings'); await sleep(120);
  out.scrollResetOnNavigate = content.scrollTop === 0;
  st.navigate('library'); await sleep(120);
  out.scrollResetOnBack = content.scrollTop === 0;

  // 3. 快捷键守卫:焦点在 select / role=button 上时空格不切换播放
  st.navigate('settings'); await sleep(120);
  const sel = document.querySelector('#view-root select');
  out.selectFound = !!sel;
  if (sel) {
    sel.focus();
    const playing0 = st.player.playing;
    sel.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    await sleep(120);
    out.spaceOnSelectIgnored = st.player.playing === playing0;
    sel.blur();
  }

  // 4. 首页 hero 随切歌就地刷新(先铺满队列:前面的探针可能留下单曲队列,next() 就换不了歌)
  st.playFromList(st.tracks, 0);
  st.navigate('home'); await sleep(150);
  const hero0 = document.querySelector('#view-root .home-title')?.textContent;
  st.player.next(); await sleep(450);
  out.heroTitleFollowsTrack = document.querySelector('#view-root .home-title')?.textContent === (st.player.current?.title || '欢迎回来');
  out.heroTitleChanged = document.querySelector('#view-root .home-title')?.textContent !== hero0;
  // 碟片封面:就地刷新的结果须与整页重渲染(renderHome)的结果一致。
  // 模板在暂停态写作 class="home-disc ",就地更新得到 class="home-disc":画面上没有差别,比对时归一
  const discInPlace = document.getElementById('hm-disc')?.getAttribute('src');
  const heroHtml = () => document.querySelector('#view-root .home-hero')?.innerHTML.replace(/<canvas[^>]*>.*?<\/canvas>/s, '').replace(/\s+"/g, '"');
  const heroHtmlInPlace = heroHtml();
  st.render(); await sleep(120);
  out.heroDiscFollowsTrack = discInPlace === document.getElementById('hm-disc')?.getAttribute('src') && heroHtmlInPlace === heroHtml();
  // 播放/暂停文案与状态同步
  const wasPlaying = st.player.playing;
  st.player.toggle(); await sleep(200);
  out.heroToggleLabelFollows = document.querySelector('#view-root #hm-toggle')?.textContent.includes(st.player.playing ? '暂停' : '继续播放');
  if (st.player.playing !== wasPlaying) { st.player.toggle(); await sleep(150); }

  // 5. onAppend 不再跨视图残留:队列视图加载过第二页后,曲库追加行不得变成可拖拽(重排队列)
  st.playFromList(st.tracks, 0);
  st.navigate('queue'); await sleep(120);
  const qFirst = rowsLoaded();
  await loadMore();
  const qSecond = rowsLoaded();
  out.queueIncremental = qFirst > 100 && qSecond > qFirst;
  const qLast = document.querySelector('#view-root .track-body tr[data-id]:last-of-type');
  out.queueAppendedRowDraggable = qLast?.draggable === true;
  st.navigate('library'); await sleep(120);
  const libFirst = rowsLoaded();
  await loadMore();
  const libSecond = rowsLoaded();
  out.libraryIncremental = libFirst > 100 && libSecond > libFirst;
  const libLast = document.querySelector('#view-root .track-body tr[data-id]:last-of-type');
  out.libraryAppendedRowNotDraggable = libLast?.draggable === false;

  // 6. 队列变更保留已加载行数(整表重建不再把滚动钳回第一页)
  st.navigate('queue'); await sleep(120);
  await loadMore();
  const before = rowsLoaded();
  // 播放事件走的是直接重渲染路径(不经过 state.render()):移除一首后应恰好多出的一行消失(240 → 239),
  // 随后切歌也不得把已加载的行丢回第一页。v3.21 的保留逻辑只在经过 state.render() 的路径上生效,
  // 这一步当时靠时序巧合通过;v3.22 改为在这条真实路径上做精确断言
  st.player.removeAt(st.player.queue.length - 1); await sleep(200);
  const afterRemove = rowsLoaded();
  st.player.next(); await sleep(450);
  // 移除后列表从下一页补一行进来:已加载行数应保持不变(240),而不是掉回第一页的 120
  out.queueRowsPreserved = afterRemove === before && before > 120 && rowsLoaded() === afterRemove;

  // 7. 清空队列需要确认;Esc 取消后队列完好
  const qn0 = st.player.queue.length;
  $('q-clear').click(); await sleep(100);
  out.clearQueueAsksConfirm = !!document.querySelector('.modal-mask');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(100);
  out.confirmEscCancels = !document.querySelector('.modal-mask') && st.player.queue.length === qn0;

  // 8. 播放条按钮不再被压扁(默认窗口宽度下 ≥ 30px)
  out.pbBtnWidths = ['pb-queue', 'pb-lyrics', 'pb-mute', 'pb-mini'].map((id) => Math.round($(id).getBoundingClientRect().width));
  out.pbBtnsNotSqueezed = out.pbBtnWidths.every((w) => w >= 30);
  out.winWidth = innerWidth;

  // 9. 音量条跟随静音 / 恢复到静音前音量
  st.player.setVolume(0.5); await sleep(60);
  const fill = () => parseFloat($('pb-volfill').style.width) || 0;
  out.volFillTracksSet = Math.abs(fill() - 50) < 1;
  $('pb-mute').click(); await sleep(80);
  out.volFillZeroWhenMuted = fill() < 1 && st.player.volume === 0;
  $('pb-mute').click(); await sleep(80);
  out.unmuteRestoresPrevVol = Math.abs(st.player.volume - 0.5) < 0.001 && Math.abs(fill() - 50) < 1;

  // 10. 侧栏桌面歌词开关:第二次点击必须是"关"(状态回写),结束态与初始一致
  const dl0 = st.config.desktopLyrics.visible;
  $('nav-desktop-lyrics').click(); await sleep(700);
  const dl1 = st.config.desktopLyrics.visible;
  $('nav-desktop-lyrics').click(); await sleep(700);
  const dl2 = st.config.desktopLyrics.visible;
  out.dlToggleOn = dl1 === !dl0;
  out.dlToggleOffAgain = dl2 === dl0;

  // 11. 卡片可聚焦 + 返回链接不再双重导航
  st.navigate('albums'); await sleep(150);
  const card = document.querySelector('#view-root .card');
  out.cardFocusable = card?.tabIndex === 0 && card?.getAttribute('role') === 'button';
  if (card) {
    card.focus();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(150);
    out.cardEnterOpensDetail = st.view === 'albums' && !!st.params?.value;
    const origRender = st.render;
    let renders = 0;
    st.render = function (...a) { renders++; return origRender.apply(this, a); };
    const back = document.querySelector('#view-root .back-link');
    if (back) back.click();
    await sleep(150);
    st.render = origRender;
    out.backLinkRendersOnce = renders === 1;
  }

  // 12. localStorage 持久化前提:origin 端口稳定(非随机端口)
  out.origin = location.origin;
  out.visibility = document.visibilityState;
  out.stablePort = /:47803$/.test(location.origin) || /127\.0\.0\.1:\d+/.test(location.origin);
  try { localStorage.setItem('mpro-q12-probe', '1'); out.lsWritable = true; localStorage.removeItem('mpro-q12-probe'); } catch (e) { out.lsWritable = false; }

  // 还原
  st.player.setVolume(vol0);
  st.playFromList(st.tracks, 0);
  st.navigate('library');
  out.allPass = Object.entries(out).every(([k, v]) => k === 'allPass' || k === 'pbBtnWidths' || k === 'winWidth' || k === 'origin' || k === 'menuItems' || k === 'visibility' || v === true);
  return JSON.stringify(out, null, 1);
})();
