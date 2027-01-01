// 主窗口入口:状态 + 路由 + 播放条 + 公共交互
import { api, appInfo, coverUrl, thumbUrl, fmtTime, esc, toast, confirmDialog } from './api.js';
import { player } from './player.js';
import { renderView, renderHome, renderRecordWall, bindTable, bindDragReorder, bindDragRows, EQ_BARS, trackTable, ACTIONS_PLAY_ALL, setupIncrementalList, registerIncrementalRows, PAGE_SIZE, invalidateSortCache, updateHomeHero } from './views.js';
import { setVisualParams } from './visual-modes.js';
import { registerSpectrum } from './visualizer.js';
import { applyDprCap } from './webgl-engine.js';
import { renderSettings, renderUpdateStatus, teardownSettingsNav } from './settings-view.js';
import { openLyricsView, closeLyricsView, isLyricsOpen } from './lyrics-view.js';

// ---------------- 全局状态 ----------------
const state = {
  tracks: [],
  trackMap: new Map(),
  config: null,
  stats: { tracks: {}, history: [] },
  playlists: [],
  libraryFolders: [],
  view: 'library',
  params: null,
  playingId: null,
  filteredTracks: null,
  updateState: { type: 'idle' },
  sinkId: 'default',

  trackById(id) { return this.trackMap.get(id) || null; },

  navigate(view, params = null) {
    if (view === '__playlists') return this.navigate('playlists');
    // 导航键 = 视图 + 参数。同键重入(歌单重命名后刷新等)不算切换:不重置滚动、不重放过渡
    const navKey = JSON.stringify([view, params]);
    const changed = navKey !== this._navKey;
    this._navKey = navKey;
    this.view = view;
    this.params = params;
    // 取消挂起的搜索防抖:键入后 150ms 内点击导航,防抖回调会把用户强行拽回曲库
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    document.querySelectorAll('.nav-item[data-view]').forEach((n) => {
      n.classList.toggle('active', n.dataset.view === view);
    });
    if (isLyricsOpen()) closeLyricsView();
    this.render(changed);
    if (!changed) return;
    // #content 是跨视图共用的滚动容器,不清零会把上一视图的滚动位置带过来
    // (曲库滚到底再进设置,设置页停在底部;从网格进详情会跳过头部大图)
    const content = document.getElementById('content');
    if (content) content.scrollTop = 0;
    // 切换过渡只在真正换视图/换参数时播放(此前每次 render() 都重放:搜索每敲一个
    // 字符整页淡入 + 模糊,连续输入时发黏)
    const root = document.getElementById('view-root');
    root.classList.remove('view-anim');
    void root.offsetWidth; // 重新触发动画
    root.classList.add('view-anim');
    // 最近播放 / 播放最多此前读的是启动快照:本次会话播过的歌要进这两个视图才看得到 → 进入时重拉
    if (view === 'recent-played' || view === 'most-played') {
      api.invoke('stats:all').then((s) => {
        if (!s || this.view !== view || JSON.stringify(s) === JSON.stringify(this.stats)) return;
        this.stats = s;
        this.render();
      }).catch(() => {});
    }
  },

  render(navChanged = false) {
    const root = document.getElementById('view-root');
    // 供增量列表使用:是否换视图、上一轮已渲染的行数(同视图重渲染时保留已加载行数)
    this._navChanged = !!navChanged;
    this._prevRows = root.querySelectorAll('.track-body tr[data-id]').length;
    // 频谱注册随视图切换(home 有专用 canvas)
    if (this._homeUnreg) { this._homeUnreg(); this._homeUnreg = null; }
    // 离开设置页:摘除 scroll-spy(闭包持有整棵分离 DOM,且在其他视图滚动时持续空转)
    if (this.view !== 'settings') teardownSettingsNav();
    if (this.view === 'settings') {
      renderSettings(root, this);
      $('pb-queue').classList.remove('active');
    } else if (this.view === 'playlists') {
      this.openPlaylistsView();
      $('pb-queue').classList.remove('active');
    } else if (this.view === 'queue') {
      renderQueueView(root);
      $('pb-queue').classList.add('active');
    } else if (this.view === 'favorites') {
      renderFavoritesView(root);
      $('pb-queue').classList.remove('active');
    } else if (this.view === 'home') {
      renderHome(root, this);
      setVisualParams(this.config.visualParams);
      this._homeUnreg = registerSpectrum(document.getElementById('home-spectrum'), { bars: 64 });
      $('pb-queue').classList.remove('active');
    } else if (this.view === 'wall') {
      renderRecordWall(root, this);
      $('pb-queue').classList.remove('active');
    } else {
      renderView(root, this);
      $('pb-queue').classList.remove('active');
    }
    kbdIndex = -1;
    // 过渡由 navigate() 只在切换视图时加回
    root.classList.remove('view-anim');
  },

  reloadStats: null,
  reloadLibrary: null,
  checkUpdate: null,
  addFolderFlow: null,
  addFilesFlow: null,
  openPlaylistsView: null,
  renamePlaylist: null,
  deletePlaylist: null,
  showTrackMenu: null,
  playAll: null,
  playFromList: null,
  enqueue: null,
  updateDlBadge: null,
  applyTheme: null,
  clearSearch: null,
  player, // 歌词视图等模块需要访问播放引擎
};
window.__state = state; // 调试用

// 搜索防抖定时器(模块级:navigate 需要在用户切走时取消挂起的过滤回调)
let searchDebounceTimer = null;

// ---------------- 播放控制 ----------------
function playTracks(tracks, startIndex) {
  player.setQueue(tracks, startIndex);
  updatePlaybarTrack(player.current);
}

state.playAll = (tracks) => playTracks(tracks, 0);
state.playFromList = (tracks, idx) => playTracks(tracks, idx);
// 随机播放:从任意一首开始并开启随机模式。此前只是"随机选一首起播",后面的歌仍按顺序播放
state.playShuffle = (tracks) => {
  if (!tracks?.length) return;
  playTracks(tracks, Math.floor(Math.random() * tracks.length));
  player.setShuffle(true);
};
state.enqueue = (t) => {
  player.enqueue(t);
  toast(`已加入队列:${t.title}`);
};

// ---------------- 播放条 ----------------
const $ = (id) => document.getElementById(id);
const PB_RATES = [1, 1.25, 1.5, 2, 0.75];
let pbRateIdx = 0;

function updatePlaybarTrack(t) {
  state.playingId = t?.id || null;
  $('pb-title').textContent = t?.title || '未在播放';
  $('pb-artist').textContent = t ? `${t.artist}${t.album ? ' · ' + t.album : ''}` : '—';
  // 播放条展示位 58px:用 96px 缩略,不再解码全尺寸内嵌封面(常见 1000×1000)
  const cover = $('pb-cover');
  // #pb-cover 是常驻节点:回退标记不随换曲重置的话,连续两首封面加载失败时第二首不再回退
  delete cover.dataset.fbDone;
  cover.src = thumbUrl(t) || './assets/default-cover.png';
  // 同步"喜欢"按钮状态
  const isFav = !!t && !!state.config && (state.config.favorites || []).includes(t.id);
  const favBtn = $('pb-fav');
  favBtn.classList.toggle('active', isFav);
  favBtn.style.color = isFav ? 'var(--danger)' : '';
  markPlayingRow();
  // 歌词视图内部监听 track 事件自行刷新,无需重建(避免闪烁)
}

function markPlayingRow() {
  document.querySelectorAll('tr[data-id]').forEach((tr) => {
    const isPlaying = tr.dataset.id === state.playingId;
    tr.classList.toggle('playing', isPlaying);
    // 序号列 ↔ 均衡器动画同步(渲染后仅切 class 不会重建内容)
    const num = tr.querySelector('.t-num');
    if (num && num.dataset.i !== undefined) {
      num.innerHTML = isPlaying ? EQ_BARS : String(+num.dataset.i + 1);
    }
  });
}

let lastPlayingState = null;
// 静音/零音量图标状态(此前波形图标恒定,调到 0 无视觉区分)
const VOL_ICON_ON = '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>';
const VOL_ICON_OFF = '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5"/>';
function updateMuteIcon() {
  const muted = player.volume <= 0.001;
  $('pb-icon-vol').innerHTML = muted ? VOL_ICON_OFF : VOL_ICON_ON;
  $('pb-mute').classList.toggle('muted', muted);
}

// 静音/恢复:恢复到静音前的音量(此前固定回 0.8),播放条按钮与快捷键 M 共用
let lastNonZeroVol = 0.8;
function toggleMute() {
  player.setVolume(player.volume > 0.001 ? 0 : (lastNonZeroVol || 0.8));
}

function updatePlayState() {
  const wasPlaying = lastPlayingState;
  lastPlayingState = player.playing;
  if (player.volume > 0.001) lastNonZeroVol = player.volume;
  // 音量条统一在此跟随:静音按钮 / 快捷键 / 迷你窗口 / Folia 改音量都经 state 事件到达,
  // 此前只有拖动条与滚轮两条路径会写填充宽度(点静音后音量条停在原处)
  $('pb-volfill').style.width = player.volume * 100 + '%';
  if (wasPlaying !== null && wasPlaying !== player.playing) {
    const btn = document.querySelector('.pb-playbtn');
    btn.classList.remove('pop');
    void btn.offsetWidth;
    btn.classList.add('pop');
    setTimeout(() => btn.classList.remove('pop'), 450);
  }
  $('pb-icon-play').classList.toggle('hidden', player.playing);
  $('pb-icon-pause').classList.toggle('hidden', !player.playing);
  $('pb-shuffle').classList.toggle('active', player.shuffle);
  $('pb-repeat').classList.toggle('active', player.repeat !== 'off');
  $('pb-repeat-one').classList.toggle('hidden', player.repeat !== 'one');
  $('pb-cover').classList.toggle('spin', player.playing);
  updateMuteIcon();
}

function updateProgressUI() {
  const dur = player.duration || player.current?.duration || 0;
  const pct = dur ? (player.position / dur) * 100 : 0;
  $('pb-fill').style.width = pct + '%';
  $('pb-cur').textContent = fmtTime(player.position);
  $('pb-dur').textContent = fmtTime(dur);
}

function bindPlaybar() {
  $('pb-play').addEventListener('click', () => player.toggle());
  $('pb-next').addEventListener('click', () => player.next(false));
  $('pb-prev').addEventListener('click', () => player.prev());
  const popBtn = (btn) => {
    const ico = btn.querySelector('svg');
    if (!ico) return;
    ico.classList.remove('pop');
    void ico.offsetWidth;
    ico.classList.add('pop');
    setTimeout(() => ico.classList.remove('pop'), 450);
  };
  $('pb-shuffle').addEventListener('click', () => { popBtn($('pb-shuffle')); player.setShuffle(!player.shuffle); });
  $('pb-repeat').addEventListener('click', () => {
    popBtn($('pb-repeat'));
    const order = ['off', 'all', 'one'];
    player.setRepeat(order[(order.indexOf(player.repeat) + 1) % 3]);
  });

  const seekbar = $('pb-seekbar');
  let seekRect = null; // 拖动期间 rect 不变:mousemove 逐事件 getBoundingClientRect 是反复读布局
  const seekFromEvent = (e) => {
    const rect = seekRect || seekbar.getBoundingClientRect();
    const dur = player.duration || player.current?.duration || 0;
    if (dur) player.seek(((e.clientX - rect.left) / rect.width) * dur);
  };
  seekbar.addEventListener('click', seekFromEvent);
  // 进度条拖动
  let seekDrag = false;
  seekbar.addEventListener('mousedown', () => { seekDrag = true; seekRect = seekbar.getBoundingClientRect(); seekbar.classList.add('dragging'); });
  let lastParticle = 0;
  window.addEventListener('mousemove', (e) => {
    if (!seekDrag) return;
    seekFromEvent(e);
    // 拖动粒子尾迹(节流 45ms,参考原版 progress-particle)
    const now = performance.now();
    if (now - lastParticle > 45) {
      lastParticle = now;
      const p = document.createElement('span');
      p.className = 'progress-particle';
      const dx = (Math.random() * 2 - 1) * 34;
      const dy = -Math.random() * 26 - 6;
      p.style.setProperty('--px', e.clientX + 'px');
      p.style.setProperty('--py', e.clientY + 'px');
      p.style.setProperty('--dx', dx + 'px');
      p.style.setProperty('--dy', dy + 'px');
      document.body.appendChild(p);
      setTimeout(() => p.remove(), 620);
    }
  });
  window.addEventListener('mouseup', () => { seekDrag = false; seekRect = null; seekbar.classList.remove('dragging'); });

  $('pb-queue').addEventListener('click', () => {
    if (state.view === 'queue') state.navigate('library');
    else state.navigate('queue');
  });

  $('pb-mute').addEventListener('click', toggleMute);
  const volbar = $('pb-volbar');
  let volRect = null;
  const setVol = (e) => {
    const rect = volRect || volbar.getBoundingClientRect();
    const v = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    player.setVolume(v);
    $('pb-volfill').style.width = v * 100 + '%';
  };
  volbar.addEventListener('click', setVol);
  // 播放条任意位置滚轮 = 音量微调(常用播放器习惯)
  $('playerbar').addEventListener('wheel', (e) => {
    e.preventDefault();
    const v = Math.max(0, Math.min(1, player.volume + (e.deltaY < 0 ? 0.05 : -0.05)));
    player.setVolume(v);
    $('pb-volfill').style.width = v * 100 + '%';
  }, { passive: false });
  let volDrag = false;
  volbar.addEventListener('mousedown', () => { volDrag = true; volRect = volbar.getBoundingClientRect(); });
  window.addEventListener('mousemove', (e) => { if (volDrag) setVol(e); });
  window.addEventListener('mouseup', () => { volDrag = false; volRect = null; });

  $('pb-lyrics').addEventListener('click', () => {
    if (isLyricsOpen()) closeLyricsView();
    else if (player.current) openLyricsView(state);
    else toast('先播放一首歌,再打开歌词视图');
  });
  $('pb-mini').addEventListener('click', () => api.send('mini:open'));
  // 播放速度循环(1.0 → 1.25 → 1.5 → 2.0 → 0.75 → 1.0)
  // rates/rateIdx 提升为模块级:启动时恢复上次速度需要同步修正索引
  $('pb-rate').addEventListener('click', () => {
    pbRateIdx = (pbRateIdx + 1) % PB_RATES.length;
    player.setRate(PB_RATES[pbRateIdx]);
    $('pb-rate-text').textContent = PB_RATES[pbRateIdx] + 'x';
    toast('播放速度 ' + PB_RATES[pbRateIdx] + 'x', 1500);
  });
  // 喜欢:真实存储(config.favorites)
  $('pb-fav').addEventListener('click', async (e) => {
    if (!player.current) { toast('先播放一首歌,再点喜欢'); return; }
    const track = player.current; // await 之后 current 可能已切歌,先捕获
    const btn = e.currentTarget; // await 之后 currentTarget 会被置空,先存引用
    const r = await api.invoke('fav:toggle', track.id);
    state.config.favorites = r.favorites;
    btn.classList.toggle('active', r.fav);
    btn.style.color = r.fav ? 'var(--danger)' : '';
    toast(r.fav ? `已收藏「${track.title}」` : `已取消收藏「${track.title}」`);
    if (state.view === 'favorites') state.render();
  });

  // 首页 hero 随播放就地刷新(此前只在进入首页时求值一次,切歌后标题/封面/按钮全是旧的)
  player.on('track', ({ track }) => { updatePlaybarTrack(track); if (state.view === 'home') updateHomeHero(state); });
  player.on('state', () => { updatePlayState(); updateProgressUI(); if (state.view === 'home') updateHomeHero(state); });
  player.on('tick', () => updateProgressUI());
  player.on('queue', () => { if (state.view === 'queue') rerenderQueueView(); });
  // 队列视图跟随播放:切歌后重渲染并让正在播放行滚入视野(nearest 只在不可见时滚动)
  player.on('track', () => {
    if (state.view !== 'queue') return;
    rerenderQueueView();
    const row = [...document.querySelectorAll('#view-root tr[data-id]')].find((tr) => tr.dataset.id === state.playingId);
    row?.scrollIntoView({ block: 'nearest' });
  });
  player.on('error', ({ track }) => toast(`无法播放:${track?.title || '未知曲目'}(格式可能不受支持),将自动跳过`));
}

// ---------------- 标题栏 / 导航 ----------------
function bindChrome() {
  // 标题栏空白处双击 = 最大化/还原(交互控件内不触发)
  $('titlebar').addEventListener('dblclick', (e) => {
    if (e.target.closest('input, button, .tb-search, .tb-actions, .tb-brand')) return;
    api.send('win:maximize');
  });
  $('btn-min').addEventListener('click', () => api.send('win:minimize'));
  $('btn-max').addEventListener('click', () => api.send('win:maximize'));
  $('btn-close').addEventListener('click', () => api.send('win:close'));
  // 最大化/还原图标随窗口状态切换(事件已广播但此前监听为空)
  api.on('win:maximized', (on) => {
    const btn = $('btn-max');
    btn.innerHTML = on
      ? '<svg viewBox="0 0 24 24" class="ico"><rect x="8" y="8" width="11" height="11" rx="1.5"/><path d="M5 16V6a1 1 0 0 1 1-1h10"/></svg>'
      : '<svg viewBox="0 0 24 24" class="ico"><rect x="5" y="5" width="14" height="14" rx="1.5"/></svg>';
    btn.title = on ? '还原' : '最大化';
  });

  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => state.navigate(btn.dataset.view));
  });

  $('btn-new-playlist').addEventListener('click', () => createPlaylistModal());
  $('nav-desktop-lyrics').addEventListener('click', () => {
    const on = !state.config.desktopLyrics.visible;
    api.send('dl:' + (on ? 'show' : 'hide'));
    state.updateDlBadge(on);
    // 回写快照:state.config 只在启动时赋值,不回写则再点一次算出的仍是 on,歌词关不掉
    state.config.desktopLyrics.visible = on;
    api.invoke('config:set', { desktopLyrics: { visible: on } }).catch(() => {});
  });
  // 桌面歌词窗自关(dl:hide)/设置页开关等由主进程广播回来:徽章与快照一起同步
  api.on('dl:configChanged', (dl) => {
    if (!dl || typeof dl.visible !== 'boolean') return;
    state.updateDlBadge(dl.visible);
    Object.assign(state.config.desktopLyrics, dl);
  });
  $('nav-mini').addEventListener('click', () => api.send('mini:open'));

  // 更新徽标 → 设置页
  $('btn-update-badge').addEventListener('click', () => state.navigate('settings'));

  // 搜索(150ms 防抖:每个键入字符触发全量过滤+重渲,连续输入时防抖消掉中间态)
  const search = $('search');
  const searchWrap = document.querySelector('.tb-search');
  search.addEventListener('input', () => {
    searchWrap.classList.toggle('has-value', search.value.length > 0);
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      const q = search.value.trim().toLowerCase();
      if (!q) {
        state.filteredTracks = null;
        if (state.view === 'library') state.render();
        return;
      }
      state.filteredTracks = state.tracks.filter((t) => searchMatch(t, q));
      if (state.view !== 'library') {
        state.view = 'library';
        document.querySelectorAll('.nav-item[data-view]').forEach((n) => n.classList.toggle('active', n.dataset.view === 'library'));
      }
      state.render();
    }, 150);
  });
  // 供"搜索无结果"空态的清空按钮调用
  state.clearSearch = () => {
    search.value = '';
    searchWrap.classList.remove('has-value');
    state.filteredTracks = null;
    state.render();
  };
  $('search-clear').addEventListener('click', () => { state.clearSearch(); search.focus(); });
  window.addEventListener('keydown', (e) => {
    const el = document.activeElement;
    const tag = el?.tagName;
    // 文本输入上下文:按键归控件自己。select 的空格/方向键、role=textbox/combobox/listbox
    // 的自定义控件此前不在守卫里 —— 焦点落在下拉框上按空格会切换播放、方向键被劫持
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable
      || !!el?.closest?.('[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"], [role="listbox"]');
    // 可被按键原生激活的控件(含自带 Enter/空格处理的 role=button,如侧栏歌单项):
    // 空格/Enter 本来就是"点击",全局处理不得二次触发
    const activatable = tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY'
      || !!el?.closest?.('button, a, summary, [role="button"], [role="menuitem"], [role="tab"], [role="link"], [role="option"], [role="checkbox"], [role="radio"], [role="slider"], [role="switch"]');
    // Folia 界面激活时:全局快捷键让位给 Folia 自有处理(避免双触发)
    if (document.body.classList.contains('folia-interface-active')) return;
    // 已被内层处理过的按键(弹窗输入框的 Esc 等)不再走全局
    if (e.defaultPrevented) return;
    // 右键菜单键盘导航:焦点在菜单项上时 ↑↓ 在项间循环、Enter/空格激活
    if (el?.classList?.contains('ctx-item')) {
      const its = [...$('ctx-menu').querySelectorAll('.ctx-item')];
      const i = its.indexOf(el);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        its[(i + (e.key === 'ArrowDown' ? 1 : its.length - 1)) % its.length]?.focus();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); return; }
    }
    // 菜单键 / Shift+F10:对当前键盘高亮(或焦点所在)的行打开右键菜单
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      const rows = [...document.querySelectorAll('#view-root tr[data-id]')];
      const row = (kbdIndex >= 0 && rows[kbdIndex]) || el?.closest?.('tr[data-id]');
      if (row) {
        e.preventDefault();
        ctxMenuAnchor = row;
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCmdK();
      return;
    }
    if (e.key === 'Escape') {
      const menuOpen = !$('ctx-menu').classList.contains('hidden');
      if (menuOpen) { closeCtxMenu(true); return; }
      if (cmdkEl) { closeCmdK(); return; }
      // 仅搜索框:弹窗(新建/重命名歌单)的输入框里按 Esc 只关弹窗,不顺手清空曲库搜索
      if (el && el.id === 'search') {
        search.value = '';
        search.dispatchEvent(new Event('input'));
        search.blur();
        return;
      }
      if (isLyricsOpen()) { closeLyricsView(); return; }
      if (document.querySelector('.modal-mask')) { document.querySelector('.modal-mask').remove(); return; }
    }
    if (typing) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      search.focus();
      search.select();
      return;
    }
    switch (e.key) {
      case ' ':
        // 焦点在可激活控件上时空格本来就是点击,避免双重触发
        if (!activatable) {
          e.preventDefault();
          player.toggle();
        }
        break;
      case 'Enter':
        // 同空格:焦点在可激活控件上时 Enter 本来就是点击,再触发行播放会双触发
        if (!activatable) kbdPlay();
        break;
      case 'm': case 'M':
        e.preventDefault();
        toggleMute();
        break;
      case 'n': case 'N':
        e.preventDefault();
        player.next();
        break;
      case 'p': case 'P':
        e.preventDefault();
        player.prev();
        break;
      case 'l': case 'L':
        e.preventDefault();
        $('pb-lyrics').click();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        player.seekBy(-5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        player.seekBy(5);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (e.ctrlKey) {
          player.setVolume(player.volume + 0.05);
          $('pb-volfill').style.width = player.volume * 100 + '%';
        } else {
          kbdMove(-1);
        }
        break;
      case 'ArrowDown':
        e.preventDefault();
        if (e.ctrlKey) {
          player.setVolume(player.volume - 0.05);
          $('pb-volfill').style.width = player.volume * 100 + '%';
        } else {
          kbdMove(1);
        }
        break;
      default:
        return;
    }
  });
}

// ---------------- 歌单 ----------------
state.openPlaylistsView = function () {
  const root = document.getElementById('view-root');
  root.innerHTML = `<div class="view-head"><h1>歌单</h1><span class="count">${state.playlists.length} 个</span>
    <div class="view-actions"><button class="btn primary" id="pl-new">新建歌单</button></div></div>
    ${state.playlists.length ? `<div class="grid">${state.playlists.map((p) => `
      <div class="card" data-pl="${p.id}">
        <div class="card-art placeholder" style="font-size:30px">🎼</div>
        <div class="card-name">${esc(p.name)}</div>
        <div class="card-sub">${p.trackIds.length} 首</div>
        <button class="card-play" data-pl="${p.id}"><svg viewBox="0 0 24 24" class="ico" style="width:17px;height:17px"><path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/></svg></button>
      </div>`).join('')}</div>`
      : `<div class="empty"><div class="big-ico">🎼</div><div>还没有歌单<br><span style="font-size:12.5px">右键歌曲 → 添加到歌单</span></div></div>`}`;
  root.querySelector('#pl-new')?.addEventListener('click', () => createPlaylistModal());
  root.querySelectorAll('[data-pl]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.card-play')) {
        const pl = state.playlists.find((p) => p.id === el.dataset.pl);
        const tracks = pl.trackIds.map((id) => state.trackById(id)).filter(Boolean);
        if (tracks.length) state.playAll(tracks);
        return;
      }
      if (el.classList.contains('card')) state.navigate('playlist', { id: el.dataset.pl });
    });
  });
};

function createPlaylistModal(_name = '', cb) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal">
    <h3>新建歌单</h3>
    <input type="text" id="pl-name-input" placeholder="歌单名称">
    <div class="modal-actions">
      <button class="btn" id="pl-cancel">取消</button>
      <button class="btn primary" id="pl-ok">确定</button>
    </div></div>`;
  document.body.appendChild(mask);
  const input = mask.querySelector('#pl-name-input');
  input.focus();
  input.select();
  const ok = async () => {
    const v = input.value.trim();
    if (!v) return;
    try {
      await api.invoke('pl:create', v, []);
      mask.remove();
      await reloadPlaylists();
      cb?.(v);
    } catch (err) { toast('创建失败:' + (err?.message || err), 4000); mask.remove(); }
  };
  mask.querySelector('#pl-ok').addEventListener('click', ok);
  mask.querySelector('#pl-cancel').addEventListener('click', () => mask.remove());
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') mask.remove(); });
}

state.renamePlaylist = function (pl) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal"><h3>重命名歌单</h3>
    <input type="text" id="rn-input" value="${esc(pl.name)}">
    <div class="modal-actions"><button class="btn" id="rn-cancel">取消</button><button class="btn primary" id="rn-ok">确定</button></div></div>`;
  document.body.appendChild(mask);
  const input = mask.querySelector('#rn-input');
  input.focus();
  input.select();
  const ok = async () => {
    const v = input.value.trim();
    if (v) {
      try {
        await api.invoke('pl:rename', pl.id, v);
        await reloadPlaylists();
        state.render();
      } catch (err) { toast('重命名失败:' + (err?.message || err), 4000); }
    }
    mask.remove();
  };
  mask.querySelector('#rn-ok').addEventListener('click', ok);
  mask.querySelector('#rn-cancel').addEventListener('click', () => mask.remove());
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') mask.remove(); });
};

state.deletePlaylist = function (pl) {
  // 确认弹窗:侧边栏 ✕ 与详情页按钮此前都是一击即删,误触即永久丢失歌单
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal">
    <h3>删除歌单</h3>
    <p style="margin:0 0 14px;color:var(--faint);font-size:13px">确定删除歌单「${esc(pl.name)}」?歌单内的 ${pl.trackIds.length} 首歌曲仍会保留在曲库中,但此操作不可撤销。</p>
    <div class="modal-actions">
      <button class="btn" id="dl-cancel">取消</button>
      <button class="btn danger" id="dl-ok">删除</button>
    </div></div>`;
  document.body.appendChild(mask);
  mask.querySelector('#dl-cancel').addEventListener('click', () => mask.remove());
  mask.querySelector('#dl-ok').addEventListener('click', async () => {
    const plId = pl.id;
    mask.remove();
    await api.invoke('pl:remove', plId);
    toast(`已删除歌单「${pl.name}」`);
    await reloadPlaylists();
    // 删除后只在"正看着这个歌单"时才跳走(侧边栏删除不该把用户从当前视图拽走)
    if (state.view === 'playlist' && state.params?.id === plId) state.navigate('__playlists');
  });
};

async function reloadPlaylists() {
  state.playlists = await api.invoke('pl:list');
  renderNavPlaylists();
  // 正在显示的歌单视图要跟着重绘:此前只刷新侧栏 —— "从歌单移除"后那一行留在页面上,
  // 换个视图再回来才消失(pl:changed 触发的重载与菜单里的 render() 存在竞态,render 先于新数据到达)
  if (state.view === 'playlist' || state.view === 'playlists') state.render();
}

function renderNavPlaylists() {
  const box = $('nav-playlists');
  // 外层不能用 <button>:HTML 禁止按钮嵌套,解析器会把内层 pl-del 提前弹出,
  // 导致删除按钮游离(常显、hover 失效、点击死路)。用 div + role=button。
  box.innerHTML = state.playlists.map((p) => `
    <div class="nav-item nav-playlist-item" role="button" tabindex="0" data-plid="${p.id}">
      <svg viewBox="0 0 24 24" class="ico"><path d="M3 6h13M3 12h13M3 18h9"/><circle cx="19" cy="16" r="2.5"/><path d="M21.5 16V8l-4 1"/></svg>
      <span class="pl-name">${esc(p.name)}</span>
      <button class="pl-del" title="删除">✕</button>
    </div>`).join('');
  box.querySelectorAll('.nav-playlist-item').forEach((el) => {
    const activate = (e) => {
      if (e.target.closest('.pl-del')) {
        const pl = state.playlists.find((p) => p.id === el.dataset.plid);
        if (pl) state.deletePlaylist(pl);
        return;
      }
      state.navigate('playlist', { id: el.dataset.plid });
    };
    el.addEventListener('click', activate);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(e); }
    });
  });
}

// ---------------- 命令面板(Ctrl+K) ----------------
const CMDK_ICONS = {
  play: '<path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/>',
  next: '<path d="M5 5l9 7-9 7V5z" fill="currentColor" stroke="none"/><rect x="16" y="5" width="2.6" height="14" fill="currentColor" stroke="none"/>',
  prev: '<path d="M19 5l-9 7 9 7V5z" fill="currentColor" stroke="none"/><rect x="5.4" y="5" width="2.6" height="14" fill="currentColor" stroke="none"/>',
  queue: '<path d="M3 6h13M3 12h13M3 18h9"/><path d="M18 9v9M14.5 13.5h7"/>',
  heart: '<path d="M12 21s-7.5-4.6-10-9.3C.4 8.4 2.4 4.5 6 4.5c2.2 0 3.6 1.2 6 3.8 2.4-2.6 3.8-3.8 6-3.8 3.6 0 5.6 3.9 4 7.2C19.5 16.4 12 21 12 21z"/>',
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  library: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  lyrics: '<path d="M4 5h16M4 10h16M4 15h10M4 20h7"/>',
  shuffle: '<path d="M16 3h5v5M21 3l-7.5 7.5M8 21H3v-5M3 21l7.5-7.5M16 21h5v-5M21 21l-6-6"/>',
  theme: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/>',
  mini: '<rect x="3" y="3" width="18" height="18" rx="3"/><rect x="10" y="12" width="8" height="6" rx="1"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83"/>',
};

let cmdkEl = null;

function cmdkCommands(q) {
  const q2 = q.toLowerCase();
  const all = [
    { group: '播放控制', label: player.playing ? '暂停播放' : '继续播放', icon: 'play', act: () => player.toggle() },
    { group: '播放控制', label: '下一首', icon: 'next', act: () => player.next() },
    { group: '播放控制', label: '上一首', icon: 'prev', act: () => player.prev() },
    { group: '播放控制', label: '随机播放一首', icon: 'shuffle', act: () => { if (state.tracks.length) state.playFromList(state.tracks, Math.floor(Math.random() * state.tracks.length)); } },
    { group: '导航', label: '打开首页', icon: 'home', act: () => state.navigate('home') },
    { group: '导航', label: '打开曲库', icon: 'library', act: () => state.navigate('library') },
    { group: '导航', label: '打开最近播放', icon: 'library', act: () => state.navigate('recent-played') },
    { group: '导航', label: '打开播放队列', icon: 'queue', act: () => state.navigate('queue') },
    { group: '导航', label: '打开我喜欢的音乐', icon: 'heart', act: () => state.navigate('favorites') },
    { group: '视图', label: isLyricsOpen() ? '关闭歌词视图' : '打开歌词视图', icon: 'lyrics', act: () => $('pb-lyrics').click() },
    { group: '视图', label: player.shuffle ? '关闭随机播放' : '开启随机播放', icon: 'shuffle', act: () => player.setShuffle(!player.shuffle) },
    { group: '视图', label: '打开设置', icon: 'settings', act: () => state.navigate('settings') },
    ...state.playlists.map((pl) => ({ group: '歌单', label: pl.name, icon: 'queue', sub: pl.trackIds.length + ' 首', act: () => state.navigate('playlist', { id: pl.id }) })),
  ];
  const cmds = all.filter((c) => !q || c.label.toLowerCase().includes(q2));
  const songs = q ? state.tracks.filter((t) =>
    (t.title || '').toLowerCase().includes(q2) ||
    (t.artist || '').toLowerCase().includes(q2)).slice(0, 8)
    .map((t) => ({ group: '歌曲', label: t.title, icon: 'library', sub: t.artist, act: () => state.playFromList([t], 0) }))
  : [];
  return [...cmds, ...songs];
}

function openCmdK() {
  if (cmdkEl) return;
  const mask = document.createElement('div');
  mask.className = 'cmdk-mask';
  const panel = document.createElement('div');
  panel.className = 'cmdk';
  panel.innerHTML = `
    <div class="cmdk-input-wrap">
      <svg viewBox="0 0 24 24" class="ico"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
      <input id="cmdk-input" type="text" placeholder="搜索歌曲或输入命令…">
      <span class="sub" style="font-size:11px;color:var(--faint)">ESC 关闭</span>
    </div>
    <div class="cmdk-list" id="cmdk-list"></div>`;
  mask.appendChild(panel);
  document.body.appendChild(mask);
  cmdkEl = { mask, panel, input: panel.querySelector('#cmdk-input'), list: panel.querySelector('#cmdk-list'), sel: 0, items: [] };

  const renderList = (q) => {
    const items = cmdkCommands(q);
    cmdkEl.items = items;
    cmdkEl.sel = Math.min(cmdkEl.sel, Math.max(0, items.length - 1));
    if (!items.length) {
      cmdkEl.list.innerHTML = '<div class="cmdk-empty">没有匹配的结果</div>';
      return;
    }
    let html = '';
    let lastGroup = '';
    items.forEach((it, i) => {
      if (it.group !== lastGroup) { html += `<div class="cmdk-group-label">${esc(it.group)}</div>`; lastGroup = it.group; }
      html += `<div class="cmdk-item ${i === cmdkEl.sel ? 'selected' : ''}" data-i="${i}">
        <svg viewBox="0 0 24 24" class="ico">${CMDK_ICONS[it.icon] || ''}</svg>
        <span>${esc(it.label)}</span>
        ${it.sub ? `<span class="sub">${esc(it.sub)}</span>` : ''}
      </div>`;
    });
    cmdkEl.list.innerHTML = html;
    cmdkEl.list.querySelectorAll('.cmdk-item').forEach((el) => {
      el.addEventListener('click', () => runCmd(+el.dataset.i));
      el.addEventListener('mousemove', () => { cmdkEl.sel = +el.dataset.i; highlightSel(); });
    });
    const selEl = cmdkEl.list.querySelector('.cmdk-item.selected');
    selEl?.scrollIntoView({ block: 'nearest' });
  };
  const highlightSel = () => {
    cmdkEl.list.querySelectorAll('.cmdk-item').forEach((el, i) => el.classList.toggle('selected', i === cmdkEl.sel));
  };
  const runCmd = (i) => {
    const it = cmdkEl.items[i];
    closeCmdK();
    it?.act?.();
  };
  const onInput = () => { cmdkEl.sel = 0; renderList(cmdkEl.input.value.trim()); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeCmdK(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); cmdkEl.sel = Math.min(cmdkEl.items.length - 1, cmdkEl.sel + 1); highlightSel(); cmdkEl.list.querySelector('.cmdk-item.selected')?.scrollIntoView({ block: 'nearest' }); }
    if (e.key === 'ArrowUp') { e.preventDefault(); cmdkEl.sel = Math.max(0, cmdkEl.sel - 1); highlightSel(); cmdkEl.list.querySelector('.cmdk-item.selected')?.scrollIntoView({ block: 'nearest' }); }
    if (e.key === 'Enter') { e.preventDefault(); runCmd(cmdkEl.sel); }
  };
  cmdkEl._onInput = onInput;
  cmdkEl._onKey = onKey;
  cmdkEl.input.addEventListener('input', onInput);
  cmdkEl.input.addEventListener('keydown', onKey);
  mask.addEventListener('click', (e) => { if (e.target === mask) closeCmdK(); });
  cmdkEl.input.focus();
  renderList('');
}

function closeCmdK() {
  if (!cmdkEl) return;
  cmdkEl.mask.remove();
  cmdkEl = null;
}
window.__openCmdK = openCmdK;

// ---------------- 列表键盘导航(↑↓ 移动,Enter 播放) ----------------
let kbdIndex = -1;
function kbdMove(dir) {
  const rows = [...document.querySelectorAll('#view-root tr[data-id]')];
  if (!rows.length) return;
  if (kbdIndex < 0 || kbdIndex >= rows.length) kbdIndex = dir > 0 ? -1 : rows.length;
  kbdIndex = Math.max(0, Math.min(rows.length - 1, kbdIndex + dir));
  rows.forEach((r, i) => r.classList.toggle('kbd-active', i === kbdIndex));
  rows[kbdIndex].scrollIntoView({ block: 'nearest' });
}
function kbdPlay() {
  const rows = [...document.querySelectorAll('#view-root tr[data-id]')];
  if (kbdIndex < 0 || kbdIndex >= rows.length) { kbdMove(1); return; }
  rows[kbdIndex].click();
}

// ---------------- 播放队列视图 ----------------
// 行点击/右键/移除走 #view-root 事件委托(state.view==='queue' 分支);
// 大队列接入增量渲染(此前一次性渲染全部行并逐行绑定)
// 队列视图的就地重渲染(队列变更 / 切歌)。这条路径不经过 state.render():必须在这里声明
// "同一视图内的重渲染"并记录已加载行数,否则增量列表读到的是上一次导航留下的旧状态,
// 已加载的行会被丢回第一页(v3.21 的保留逻辑此前只对经过 state.render() 的路径生效)
function rerenderQueueView() {
  const root = document.getElementById('view-root');
  state._prevRows = root.querySelectorAll('.track-body tr[data-id]').length;
  state._navChanged = false;
  renderQueueView(root);
}

function renderQueueView(root) {
  if (!player.queue.length) {
    root.innerHTML = `<div class="view-head"><h1>播放队列</h1></div>
      <div class="empty"><img class="empty-art small" src="./assets/empty-music.png" alt="" draggable="false"><div class="empty-title">队列是空的</div><div class="empty-sub">播放歌曲,或在歌曲上右键「加入队列」</div></div>`;
    return;
  }
  const curIdx = player.queue.findIndex((t) => t.id === state.playingId);
  const nowT = curIdx >= 0 ? player.queue[curIdx] : null;
  const upcoming = player.queue.map((t, i) => ({ t, i })).filter(({ i }) => i !== curIdx);
  const qRow = ({ t, i }, isNow) => `<tr data-id="${t.id}" class="${isNow ? 'playing' : ''}">
        <td class="t-num" data-i="${i}">${isNow ? EQ_BARS : i + 1}</td>
        <td style="max-width:340px"><div class="t-title-cell">
          <img class="t-cover" src="${thumbUrl(t) || './assets/default-cover.png'}" loading="lazy" alt="" data-fb>
          <div style="min-width:0"><div class="t-title">${esc(t.title)}</div></div>
        </div></td>
        <td class="t-artist">${esc(t.artist)}</td>
        <td class="t-dur">${fmtTime(t.duration)}</td>
        <td class="t-actions"><button class="pb-iconbtn q-rm" data-i="${i}" title="从队列移除">✕</button></td>
      </tr>`;
  const upcomingHtml = (start, count) => upcoming.slice(start, start + count).map(({ t, i }) => qRow({ t, i }, false)).join('');
  root.innerHTML = `<div class="view-head"><h1>播放队列</h1><span class="count">${player.queue.length} 首</span>
    <div class="view-actions"><button class="btn" id="q-clear">清空(保留当前)</button></div></div>
    ${nowT ? `<div class="q-now-label">现在播放</div>
    <table class="track-table"><tbody>${qRow({ t: nowT, i: curIdx }, true)}</tbody></table>
    <div class="q-now-label next">接下来</div>` : ''}
    <table class="track-table"><tbody class="track-body">
      ${upcomingHtml(0, PAGE_SIZE)}
    </tbody></table>
    ${upcoming.length > PAGE_SIZE ? '<div id="list-more" class="val" style="text-align:center;padding:12px;color:var(--faint)">滚动加载更多…</div>' : ''}`;
  const clearBtn = root.querySelector('#q-clear');
  if (clearBtn) clearBtn.addEventListener('click', async () => {
    // 待播 ≥ 2 首时先确认:一击清空几百首的队列不可撤销
    if (upcoming.length >= 2) {
      const ok = await confirmDialog({
        title: '清空播放队列',
        message: `确定移除队列中的 ${upcoming.length} 首待播曲目?正在播放的曲目会保留。`,
        okText: '清空',
      });
      if (!ok || state.view !== 'queue') return;
    }
    player.clearQueue({ keepCurrent: true });
    toast('已清空队列(保留当前曲目)');
  });
  // 队列变更/切歌都会整表重建:按上一轮已加载的行数补齐,滚到第 250 行时移除一首或自动切歌
  // 不会把已加载的行丢掉、滚动被钳回第一页末尾
  registerIncrementalRows(root, state, upcoming, upcomingHtml,
    (nodes) => bindDragRows(nodes, (f, t, b) => player.moveInQueue(f, t, b)));
  if (player.queue.length > 1) bindDragReorder(root, (f, t, b) => player.moveInQueue(f, t, b));
}

// ---------------- 我喜欢的音乐 ----------------
function renderFavoritesView(root) {
  const ids = state.config.favorites || [];
  const tracks = ids.map((id) => state.trackById(id)).filter(Boolean);
  root.innerHTML = `<div class="view-head"><h1>我喜欢的音乐</h1><span class="count">${tracks.length} 首</span>
    <div class="view-actions">${tracks.length ? ACTIONS_PLAY_ALL : ''}</div></div>
    ${tracks.length ? trackTable(tracks, state.playingId) : `<div class="empty">
      <img class="empty-art small" src="./assets/empty-music.png" alt="" draggable="false">
      <div class="empty-title">还没有收藏的歌曲</div>
      <div class="empty-sub">播放时点击播放条上的 ♥ 收藏喜欢的音乐</div>
    </div>`}`;
  if (tracks.length) {
    bindTable(root, state, tracks);
    // 收藏超过一页时同样接入增量渲染(trackTable 会截断到 120 行)
    setupIncrementalList(root, state, tracks);
    root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(tracks));
  }
}

// 歌单内拖拽重排
state.reorderPlaylist = (pl, fromId, toId, below) => {
  const arr = [...pl.trackIds];
  const from = arr.indexOf(fromId);
  if (from < 0 || fromId === toId) return;
  arr.splice(from, 1);
  const idx = arr.indexOf(toId);
  if (idx < 0) return;
  arr.splice(below ? idx + 1 : idx, 0, fromId);
  pl.trackIds = arr;
  api.invoke('pl:reorder', pl.id, arr);
  state.render();
};

// ---------------- 右键菜单 ----------------
const MENU_ICONS = {
  play: '<path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/>',
  next: '<path d="M5 5l9 7-9 7V5z" fill="currentColor" stroke="none"/><rect x="16" y="5" width="2.6" height="14" fill="currentColor" stroke="none"/>',
  queue: '<path d="M3 6h13M3 12h13M3 18h9"/><path d="M18 9v9M14.5 13.5h7"/>',
  artist: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>',
  album: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="12" cy="12" r="4.5"/>',
  playlistAdd: '<path d="M3 6h11M3 12h11M3 18h7"/><path d="M18 9v9M14.5 13.5h7"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  remove: '<path d="M6 6l12 12M18 6L6 18"/>',
  heart: '<path d="M12 21s-7.5-4.6-10-9.3C.4 8.4 2.4 4.5 6 4.5c2.2 0 3.6 1.2 6 3.8 2.4-2.6 3.8-3.8 6-3.8 3.6 0 5.6 3.9 4 7.2C19.5 16.4 12 21 12 21z"/>',
};

// 菜单渲染 + 定位(防溢出:几十个歌单时按项数估算的高度会把 top 推成负值,
// 且菜单无高度上限,底部歌单项永远点不到)
// 右键菜单的打开者:键盘关闭(Esc / 选中项)时把焦点归还给它
let ctxMenuOpener = null;
let ctxMenuAnchor = null; // 键盘触发(菜单键 / Shift+F10)时的定位锚点:事件坐标为 0,0
function closeCtxMenu(restoreFocus = false) {
  $('ctx-menu').classList.add('hidden');
  if (restoreFocus && ctxMenuOpener && ctxMenuOpener.isConnected && typeof ctxMenuOpener.focus === 'function') ctxMenuOpener.focus();
  ctxMenuOpener = null;
  ctxMenuAnchor = null;
}

function openCtxMenu(e, items) {
  const menu = $('ctx-menu');
  menu.innerHTML = items.map((it, i) =>
    it.sep ? '<div class="ctx-sep"></div>' : `<div class="ctx-item" role="menuitem" tabindex="-1" data-i="${i}"><svg viewBox="0 0 24 24" class="ico">${MENU_ICONS[it.icon] || ''}</svg>${esc(it.label)}</div>`).join('');
  const mw = 200;
  // 键盘触发(⋯ 按钮回车 / 菜单键)时事件坐标是 (0,0):改按锚点元素定位到它的右下角
  let px = e.clientX;
  let py = e.clientY;
  const anchor = ctxMenuAnchor || document.activeElement;
  if (px === 0 && py === 0 && anchor && typeof anchor.getBoundingClientRect === 'function') {
    const r = anchor.getBoundingClientRect();
    px = Math.max(8, r.right - mw);
    py = r.bottom;
  }
  ctxMenuAnchor = null;
  ctxMenuOpener = document.activeElement;
  menu.style.left = Math.min(px, window.innerWidth - mw - 8) + 'px';
  menu.style.top = py + 'px';
  menu.classList.remove('hidden');
  // 高度上限 + 内部滚动,放不下则向上翻转
  menu.style.maxHeight = (window.innerHeight - 16) + 'px';
  menu.style.overflowY = 'auto';
  const mh = menu.offsetHeight;
  let top = py;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, window.innerHeight - mh - 8);
  menu.style.top = top + 'px';
  menu.querySelectorAll('.ctx-item').forEach((el) => {
    el.addEventListener('click', () => {
      const it = items[+el.dataset.i];
      closeCtxMenu(true);
      it.act?.();
    });
  });
  // 键盘可达:菜单项是 div,此前 Tab 进不去、方向键无效。焦点移入首项,↑↓ 在项间移动,
  // Enter 激活,Esc 关闭并归还焦点(导航逻辑在全局 keydown 里)
  menu.querySelector('.ctx-item')?.focus({ preventScroll: true });
}

state.showTrackMenu = function (e, track, playlistId, list) {
  if (!track) return;
  // 与点击行一致:在所在列表的上下文里起播。此前把整条队列替换成这一首,播完即停
  const at = Array.isArray(list) ? list.findIndex((t) => t.id === track.id) : -1;
  const items = [
    { label: '播放', icon: 'play', act: () => state.playFromList(at >= 0 ? list : [track], Math.max(0, at)) },
    { label: '下一首播放', icon: 'next', act: () => { player.addNext(track); toast(`已排到下一首:${track.title}`); } },
    { label: '加入队列', icon: 'queue', act: () => state.enqueue(track) },
    { sep: true },
    { label: '查看艺术家', icon: 'artist', act: () => state.navigate('artists', { value: track.albumArtist || track.artist }) },
    { label: '查看专辑', icon: 'album', act: () => state.navigate('albums', { value: track.album }) },
    { sep: true },
  ];
  // 歌单子项
  if (state.playlists.length) {
    for (const pl of state.playlists) {
      items.push({
        label: `添加到「${pl.name}」`,
        icon: 'playlistAdd',
        act: async () => {
          await api.invoke('pl:addTracks', pl.id, [track.id]);
          await reloadPlaylists();
          toast(`已添加到「${pl.name}」`);
          if (state.view === 'playlist' && state.params?.id === pl.id) state.render();
        },
      });
    }
  } else {
    // 按回调传回的名字定位歌单:此前猜"最后一个歌单",并发创建/顺序变化时会加错
    items.push({ label: '新建歌单并加入…', icon: 'playlistAdd', act: () => createPlaylistModal('', async (name) => {
      const pl = state.playlists.find((p) => p.name === name);
      if (pl) { await api.invoke('pl:addTracks', pl.id, [track.id]); toast(`已添加到「${pl.name}」`); }
    }) });
  }
  if (playlistId) {
    items.push({ sep: true }, {
      label: '从歌单移除',
      icon: 'remove',
      act: async () => {
        await api.invoke('pl:removeTrack', playlistId, track.id);
        await reloadPlaylists(); // 数据到达后再重绘歌单视图(直接 render 会画出去掉的那一行)
      },
    });
  }
  items.push({ sep: true },
    { label: '设置专辑封面…', icon: 'folder', act: () => {
      api.invoke('lib:pickCover').then((srcPath) => {
        if (!srcPath) return;
        const albumKey = track.album || '未知专辑';
        api.invoke('cover:custom', albumKey, srcPath).then((r) => {
          if (r.ok) {
            toast(`封面已设置(按专辑「${albumKey}」生效)`, 5000, 'success');
            // 更新所有同专辑曲目的封面引用
            for (const t of state.tracks) {
              if ((t.album || '未知专辑') === albumKey) { t.cover = r.path; t.thumb = ''; }
            }
            state.config.customCovers ||= {};
            state.config.customCovers[albumKey] = r.path; // 镜像主进程状态:移除入口立即出现在右键菜单
            state.render();
          } else if (r.reason) toast('设置失败:' + r.reason, 4000);
        }).catch((err) => toast('设置失败:' + (err?.message || err), 4000));
      });
    } });
  // 自定义封面存在时提供移除入口(此前只能设置不能撤销;主进程重解析恢复内嵌封面并广播)
  const albumKeyForMenu = track.album || '未知专辑';
  if (state.config.customCovers && state.config.customCovers[albumKeyForMenu]) {
    items.push({
      label: '移除自定义封面', icon: 'remove', act: async () => {
        const r = await api.invoke('cover:customRemove', albumKeyForMenu);
        if (r.ok) toast(`已移除专辑「${albumKeyForMenu}」的自定义封面`);
        else if (r.reason) toast('移除失败:' + r.reason, 4000);
      },
    });
  }
  items.push(
    { label: '打开文件位置', icon: 'folder', act: () => api.invoke('lib:reveal', track.path) });

  openCtxMenu(e, items);
};

// 队列行右键菜单(此前队列视图右键毫无反应,与曲库行不一致)
state.showQueueMenu = function (e, track) {
  if (!track) return;
  const items = [
    { label: '播放', icon: 'play', act: () => {
      const idx = player.queue.findIndex((t) => t.id === track.id);
      if (idx >= 0) player.playTrackAt(idx);
    } },
    { label: '移出队列', icon: 'remove', act: () => {
      const idx = player.queue.findIndex((t) => t.id === track.id);
      if (idx >= 0) player.removeAt(idx);
    } },
    { sep: true },
    { label: '查看艺术家', icon: 'artist', act: () => state.navigate('artists', { value: track.albumArtist || track.artist }) },
    { label: '查看专辑', icon: 'album', act: () => state.navigate('albums', { value: track.album }) },
    { sep: true },
    { label: '打开文件位置', icon: 'folder', act: () => api.invoke('lib:reveal', track.path) },
  ];
  openCtxMenu(e, items);
};

document.addEventListener('click', (e) => {
  if (!e.target.closest('#ctx-menu')) closeCtxMenu(false);
});

// ---------------- 导入流程 ----------------
state.addFolderFlow = async function () {
  const folder = await api.invoke('lib:pickFolder');
  if (!folder) return;
  toast('正在扫描文件夹…');
  const r = await api.invoke('lib:addFolder', folder);
  if (r.queued) toast('已有扫描在进行,该文件夹已加入队列,稍后自动开始', 4000);
  else if (r.ok) toast(`导入完成,新增 ${r.added} 首${r.unsupported ? `,${r.unsupported} 个暂不支持的文件` : ''}`);
  else if (r.reason === 'notfound') toast('文件夹不存在或无法访问', 4000);
  state.libraryFolders = await api.invoke('lib:getFolders');
  if (state.view === 'settings') state.render();
};

state.addFilesFlow = async function () {
  const files = await api.invoke('lib:pickFiles');
  if (!files.length) return;
  toast(`正在导入 ${files.length} 个文件…`); // 进行中反馈(此前只有完成提示,批量导入像没反应)
  const r = await api.invoke('lib:addFiles', files);
  toast(`导入完成,新增 ${r.added} 首`);
};

state.reloadLibrary = async function () {
  state.libraryFolders = await api.invoke('lib:getFolders');
  const tracks = await api.invoke('lib:getAll');
  setTracks(tracks);
  state.render();
};

// 搜索匹配(标题 / 艺术家 / 专辑 子串,不区分大小写)
const searchMatch = (t, q) =>
  (t.title || '').toLowerCase().includes(q) ||
  (t.artist || '').toLowerCase().includes(q) ||
  (t.album || '').toLowerCase().includes(q);

function setTracks(tracks) {
  state.tracks = tracks;
  state.trackMap = new Map(tracks.map((t) => [t.id, t]));
  invalidateSortCache(tracks); // 排序缓存按数组引用判定:新引用无槽,old ref 随 GC 回收
  if (state.filteredTracks) {
    // 搜索进行中:按当前关键词对全量重算。此前只在旧结果里剔除已删除的,
    // 搜索期间新索引进来的曲目要等重新输入关键词才会出现
    const q = ($('search')?.value || '').trim().toLowerCase();
    state.filteredTracks = q ? tracks.filter((t) => searchMatch(t, q)) : null;
    invalidateSortCache(state.filteredTracks);
  }
  // Folia 适配层的曲库镜像在 state.tracks 更新之后刷新(适配层自己监听事件拿到的是旧快照)
  window.__refreshFoliaLibrary?.();
}

// ---------------- 主题 ----------------
state.applyTheme = async function (theme) {
  state.config.theme = theme;
  document.documentElement.dataset.theme = theme;
  await api.invoke('config:set', { theme });
};

// 定位到设置页的某个分组(Folia 的「翻译设置」入口切回原生界面后使用;双 rAF 等布局与滚动复位完成)
state.revealSetting = function (selector) {
  if (this.view !== 'settings') return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelector(selector)?.scrollIntoView({ block: 'start' });
  }));
};

state.applyAccent = async function (accent) {
  state.config.accentColor = accent;
  if (accent === 'galaxy') delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = accent;
  document.body.classList.add('accent-pulse');
  setTimeout(() => document.body.classList.remove('accent-pulse'), 740);
  await api.invoke('config:set', { accentColor: accent });
};

// ---------------- 桌面歌词徽标 ----------------
state.updateDlBadge = function (on) {
  const el = $('dl-state');
  el.textContent = on ? '开' : '关';
  el.classList.toggle('on', on);
  el.classList.toggle('off', !on);
};

// ---------------- 曲库事件 ----------------
function bindLibraryEvents() {
  // Folia 子界面「导入音乐文件」(folia-host importFiles → #file-input)
  const fileInput = document.getElementById('file-input');
  fileInput?.addEventListener('change', async () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    if (!files.length) return;
    const paths = files.map((f) => window.mpro.getPathForFile(f)).filter(Boolean);
    if (!paths.length) { toast('无法读取所选文件的路径'); return; }
    toast(`正在导入 ${paths.length} 个文件…`);
    const r = await api.invoke('lib:addFiles', paths);
    toast(`导入完成,新增 ${r.added} 首${r.unsupported ? `,${r.unsupported} 个暂不支持的文件` : ''}`);
  });
  // 拖拽文件/文件夹到窗口导入
  let dragDepth = 0;
  const dropOverlay = document.createElement('div');
  dropOverlay.id = 'drop-overlay';
  dropOverlay.innerHTML = '<div>松开以导入音乐</div>';
  document.body.appendChild(dropOverlay);
  window.addEventListener('dragenter', (e) => {
    if (![...e.dataTransfer.types].includes('Files')) return;
    dragDepth++;
    dropOverlay.classList.add('active');
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropOverlay.classList.remove('active');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove('active');
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    const paths = files.map((f) => window.mpro.getPathForFile(f)).filter(Boolean);
    if (!paths.length) { toast('无法读取拖入内容的路径'); return; }
    toast(`正在导入 ${paths.length} 项…`);
    const r = await api.invoke('lib:dropImport', paths);
    toast(`导入完成,新增 ${r.added} 首${r.unsupported ? `,${r.unsupported} 个暂不支持的文件` : ''}${r.folders ? `,监视文件夹 +${r.folders}` : ''}`);
  });
  // 歌单变更广播(Folia 增删歌单/歌曲后主窗侧边栏与视图同步)
  api.on('pl:changed', () => { reloadPlaylists(); });
  // 库变更的重渲染合并(变更风暴时不逐条整页重渲);弹窗打开期间也不打断输入
  // 单曲更新/删除同时刷新 Folia 的曲库镜像(标题、封面、幽灵行),与重渲染合并到同一拍
  let libRenderTimer = 0;
  const scheduleLibRender = () => {
    clearTimeout(libRenderTimer);
    libRenderTimer = setTimeout(() => { state.render(); window.__refreshFoliaLibrary?.(); }, 120);
  };
  api.on('library:changed', ({ tracks }) => {
    setTracks(tracks);
    state.render();
  });
  api.on('library:foldersOffline', ({ folders }) => {
    toast(`有 ${folders.length} 个曲库文件夹暂不可用(外置盘 / NAS 未就绪),其中曲目已保留,恢复后自动连接`, 6000);
  });
  api.on('library:foldersOnline', ({ count }) => {
    toast(`曲库文件夹已恢复连接(${count} 个),正在同步变更`, 4000);
  });
  api.on('library:updated', ({ track }) => {
    if (state.trackMap.has(track.id)) {
      const idx = state.tracks.findIndex((t) => t.id === track.id);
      if (idx >= 0) state.tracks[idx] = track;
      state.trackMap.set(track.id, track);
      invalidateSortCache(state.tracks); // 就地替换元素:排序键可能已变
    } else {
      // 未知 id = 新曲目:此前被直接丢弃且不重渲,新歌要等到下一次别的渲染才出现
      state.tracks.push(track);
      state.trackMap.set(track.id, track);
      invalidateSortCache(state.tracks);
    }
    scheduleLibRender();
  });
  api.on('library:removed', ({ id }) => {
    state.tracks = state.tracks.filter((t) => t.id !== id);
    state.trackMap.delete(id);
    invalidateSortCache(state.tracks);
    // 同步清理播放队列,队列视图/迷你窗口不再显示已删除的曲目
    const qi = player.queue.findIndex((t) => t.id === id);
    if (qi >= 0) player.removeAt(qi);
    if (state.playingId === id) state.playingId = null;
    // 此前只改内存不重渲:被删文件的那一行留在列表里,点击报错
    scheduleLibRender();
  });

  // 扫描进度浮条
  let scanEl = null;
  api.on('library:scan-progress', ({ done, total, added, folder }) => {
    if (!scanEl) {
      scanEl = document.createElement('div');
      scanEl.className = 'scan-float';
      document.body.appendChild(scanEl);
    }
    scanEl.innerHTML = `<div>正在扫描 ${esc(folder.split('\\').pop() || folder)}</div>
      <div class="progress-track"><div class="progress-fill" style="width:${total ? (done / total) * 100 : 0}%"></div></div>
      <div style="color:var(--faint)">${done} / ${total} · 新增 ${added}</div>`;
    if (done >= total && total > 0) {
      // 代次校验:1200ms 内新扫描开始时,不得摘除正在显示的浮条
      const my = scanEl;
      setTimeout(() => { if (scanEl === my) { my.remove(); scanEl = null; } }, 1200);
    }
  });
}

// ---------------- 迷你播放器命令 ----------------
function bindPlayerCommands() {
  api.on('player:command', ({ cmd, arg }) => {
    switch (cmd) {
      case 'toggle': player.toggle(); break;
      case 'next': player.next(false); break;
      case 'prev': player.prev(); break;
      case 'seek': player.seek(arg); break;
      case 'volume': player.setVolume(arg); break;
      case 'like': $('pb-fav').click(); break;
    }
  });
}

// ---------------- 更新事件 ----------------
function bindUpdateEvents() {
  const badge = $('btn-update-badge');
  const setBadgeState = (cls) => {
    badge.className = 'tb-btn update-badge ' + cls;
    badge.classList.toggle('hidden', cls === 'idle' || cls === 'not-available');
    // 上一轮下载中途失败后进度环停在半截:新一轮检查/发现更新时归零,转圈时不带残缺的弧
    if (cls === 'checking' || cls === 'has-update') {
      const ring = badge.querySelector('.ring-progress');
      if (ring) ring.style.strokeDashoffset = '100';
    }
  };
  api.on('update:event', (ev) => {
    state.updateState = ev;
    switch (ev.type) {
      case 'checking': setBadgeState('checking'); break;
      case 'dev-mode': setBadgeState('idle'); break; // 开发模式:检查立即结束,徽标不能停在转圈
      case 'available':
        setBadgeState('has-update');
        toast(`发现新版本 v${ev.version},可到设置中下载更新`, 5000);
        break;
      case 'not-available': setBadgeState('idle'); break;
      case 'skipped': setBadgeState('idle'); break; // 最新版本已被跳过:同样是终态
      case 'progress':
        setBadgeState('downloading');
        // 进度环:percent → stroke-dashoffset(周长 100)
        const ring = badge.querySelector('.ring-progress');
        if (ring) ring.style.strokeDashoffset = String(100 - (ev.percent || 0));
        break;
      case 'downloaded':
        setBadgeState('ready');
        toast('更新下载完成,重启后安装', 4000);
        break;
      case 'error': setBadgeState('idle'); break;
    }
    if (state.view === 'settings') {
      renderUpdateStatus(document.getElementById('view-root'), ev);
    }
  });
  state.checkUpdate = async () => {
    state.updateState = { type: 'checking' };
    setBadgeState('checking');
    renderUpdateStatus(document.getElementById('view-root'), state.updateState);
    await api.invoke('update:check');
  };
}

  // ---------------- 壁纸挂载状态(全局跟踪,推送节流用) ----------------
function bindWallpaperState() {
  api.on('wallpaper:state', (s2) => { state.wallpaperActive = !!s2.active; });
  // 媒体键注册失败(键位被其他程序占用):此前完全静默,用户以为生效了
  api.on('shortcuts:failed', (failed) => {
    if (Array.isArray(failed) && failed.length) {
      toast('媒体键注册失败(可能被其他程序占用):' + failed.join(', '), 6000);
    }
  });
}

// Folia 界面切换:宿主自管按钮文字/标题(updateButtons),此处无需额外同步

// ---------------- 启动 ----------------
async function boot() {
  player.init();
  bindPlaybar();
  bindChrome();
  bindLibraryEvents();
  bindPlayerCommands();
  bindUpdateEvents();
  bindWallpaperState();

  // 加载配置
  state.config = await api.invoke('config:get');
  document.documentElement.dataset.theme = state.config.theme || 'dark';
  if (state.config.accentColor && state.config.accentColor !== 'galaxy') {
    document.documentElement.dataset.accent = state.config.accentColor;
  }
  player.volume = state.config.volume ?? 0.8;
  player.crossfade = state.config.crossfade || 0;
  player.repeat = state.config.repeat || 'off';
  player.shuffle = !!state.config.shuffle;
  player.setEq(state.config.eq || {});
  $('pb-volfill').style.width = player.volume * 100 + '%';
  state.updateDlBadge(!!state.config.desktopLyrics?.visible);
  // 恢复上次播放速度(必须在 config:get 之后;此前写在 bindPlaybar 里读不到 config,永远不生效)
  const savedRate = state.config.playbackRate;
  if (savedRate && savedRate !== 1) {
    player.setRate(savedRate);
    pbRateIdx = Math.max(0, PB_RATES.indexOf(savedRate));
    $('pb-rate-text').textContent = savedRate + 'x';
  }
  // 渲染档位 + 输出设备恢复(此前 config.render.dpr 无消费方、sinkId 不持久)
  if (state.config.render?.dpr) applyDprCap(state.config.render.dpr);
  if (state.config.sinkId && state.config.sinkId !== 'default') {
    player.setSinkId(state.config.sinkId).catch(() => {});
    state.sinkId = state.config.sinkId;
  }

  // 曲库 / 歌单 / 统计
  await Promise.all([state.reloadLibrary(), reloadPlaylists()]);
  state.stats = await api.invoke('stats:all');
  state.reloadStats = async () => { state.stats = await api.invoke('stats:all'); state.render(); };

  // 断点续播:恢复上次队列(不自动播放)
  const sess = state.config.session;
  if (sess && sess.queue?.length) {
    const tracks = sess.queue.map((id) => state.trackById(id)).filter(Boolean);
    if (tracks.length) {
      // 按 sess.queue[sess.index] 的 id 重定位:队列中段曲目被删后,
      // 直接 Math.min(sess.index, len-1) 会恢复到错位的"当前曲"
      const savedCur = sess.queue[sess.index] != null ? state.trackById(sess.queue[sess.index]) : null;
      let idx = savedCur ? tracks.findIndex((t) => t.id === savedCur.id) : -1;
      if (idx < 0) idx = Math.min(sess.index ?? 0, tracks.length - 1);
      player.queue = tracks;
      player.index = idx;
      const cur = tracks[idx];
      if (cur) {
        player.current = cur;
        player.duration = cur.duration || 0;
        updatePlaybarTrack(cur);
        $('pb-dur').textContent = fmtTime(cur.duration || 0);
        // 推送初始状态:迷你播放器/桌面歌词窗口打开时即显示恢复的曲目
        window.mpro.send('player:state', player.stateSnapshot());
      }
    }
  }

  state.navigate('home');
  registerSpectrum(document.getElementById('pb-spectrum'), { bars: 22 });

  // Folia 宿主桥(适配器在此拿到播放器/状态引用)
  window.__setFoliaBridge({
    player, state,
    addFolderFlow: state.addFolderFlow,
  });
  // 睡眠定时器全局入口(设置页调用)
  window.__startSleepTimer = (minutes) => player.startSleepTimer(minutes, () => toast('睡眠定时器时间到,播放已暂停', 5000));
  window.__stopSleepTimer = () => player.stopSleepTimer();
  // 跨重启恢复:config.sleepTimer.endsAt 仍在未来则续跑
  // 提前 3 秒启动定时器,让 3 秒渐出恰好落在承诺时刻(endsAt)上,不多不少
  const savedSleep = state.config.sleepTimer;
  if (savedSleep?.endsAt && savedSleep.endsAt > Date.now() && savedSleep.minutes > 0) {
    const remainMs = savedSleep.endsAt - Date.now();
    setTimeout(() => {
      player.startSleepTimer(3 / 60, () => toast('睡眠定时器时间到,播放已暂停', 5000));
    }, Math.max(0, remainMs - 3000));
  }
  // Folia 偏好:恢复上次界面选择
  try {
    const lastMode = localStorage.getItem('mineradio-player-interface-v1');
    if (lastMode === 'folia' && window.MineradioFoliaHost) {
      setTimeout(() => window.MineradioFoliaHost.setInterface('folia'), 600);
    }
  } catch { /* ignore */ }

  // 周期保存
  player.startProgressSaver();
  player.startSessionSaver();

  // 频谱数据推送(桌面壁纸联动,30fps 节流;仅在壁纸挂载时推送)
  let lastSpecPush = 0;
  setInterval(() => {
    if (!state.wallpaperActive) return;
    const now = performance.now();
    if (now - lastSpecPush < 33) return;
    lastSpecPush = now;
    const spec = player.getSpectrum();
    if (spec) window.mpro.send('player:spec', Array.from(spec));
  }, 33);
  // 音频偏好持久化(音量/循环/随机/速度/输出设备的唯一落盘路径):变更检测,静止时不写盘
  let lastAudioCfg = '';
  setInterval(() => {
    const sig = [player.volume, player.crossfade, player.repeat, player.shuffle, player.getRate(), state.sinkId || 'default'].join('|');
    if (sig === lastAudioCfg) return;
    lastAudioCfg = sig;
    api.invoke('config:set', {
      volume: player.volume, crossfade: player.crossfade,
      repeat: player.repeat, shuffle: player.shuffle,
      playbackRate: player.getRate(),
      sinkId: state.sinkId || 'default',
    });
  }, 8000);
}

boot().catch((err) => {
  console.error('[boot]', err);
  try { toast('启动出现问题:' + (err?.message || err), 8000); } catch { /* ignore */ }
});
