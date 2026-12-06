// 视图渲染:曲库 / 分类 / 歌单
import { api, coverUrl, thumbUrl, fmtTime, esc, toast, confirmDialog } from './api.js';

const DEFAULT_COVER = './assets/default-cover.png';

// 名称 hash → 占位渐变(0~5)
export function phClass(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return 'ph-' + (h % 6);
}

// 播放中均衡器动画图标
export const EQ_BARS = `<span class="eq-bars" aria-hidden="true"><span></span><span></span><span></span></span>`;

function trackRow(t, i, playingId) {
  const cover = thumbUrl(t) || DEFAULT_COVER;
  const isPlaying = t.id === playingId;
  return `<tr data-id="${t.id}" class="${isPlaying ? 'playing' : ''}">
    <td class="t-num" data-i="${i}">${isPlaying ? EQ_BARS : i + 1}</td>
    <td style="max-width:340px"><div class="t-title-cell">
      <img class="t-cover" src="${cover}" loading="lazy" alt="" data-fb>
      <div style="min-width:0"><div class="t-title">${esc(t.title)}</div></div>
    </div></td>
    <td class="t-artist" data-artist="${esc(t.artist)}">${esc(t.artist)}</td>
    <td class="t-album" data-album="${esc(t.album)}">${esc(t.album)}</td>
    <td class="t-dur">${fmtTime(t.duration)}</td>
    <td class="t-actions">
      <button class="pb-iconbtn act-queue" data-id="${t.id}" title="加入队列"><svg viewBox="0 0 24 24" class="ico"><path d="M3 6h13M3 12h13M3 18h9"/><path d="M18 9v9M14.5 13.5h7"/></svg></button>
      <button class="pb-iconbtn act-menu" data-id="${t.id}" title="更多"><svg viewBox="0 0 24 24" class="ico"><circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/></svg></button>
    </td>
  </tr>`;
}

export const PAGE_SIZE = 120; // 大曲库增量渲染:初始/每次追加 120 行(参考原版窗口化策略)
const GRID_PAGE = 60;         // 网格(艺术家/专辑/流派/年代/唱片墙)每页卡片数

// ---------- 排序(带引用缓存:搜索每个键入字符不再重排全量数组) ----------
// 多槽 WeakMap:ref → Map(key → 结果)。单槽版会被分组卡的 sortDefault(list) 覆写,
// 主列表缓存频繁 miss。就地改元素(library:updated)时由 invalidateSortCache(ref) 精确失效
const _sortCache = new WeakMap();
const CMP_DEFAULT = (a, b) =>
  (a.albumArtist || a.artist).localeCompare(b.albumArtist || b.artist, 'zh') ||
  (a.album || '').localeCompare(b.album || '', 'zh') ||
  (a.trackNo || 0) - (b.trackNo || 0);

function sortWithCache(tracks, key, cmp) {
  let slot = _sortCache.get(tracks);
  if (!slot) { slot = new Map(); _sortCache.set(tracks, slot); }
  const hit = slot.get(key);
  if (hit) return hit;
  const out = [...tracks].sort(cmp);
  slot.set(key, out);
  return out;
}

export function sortDefault(tracks) {
  return sortWithCache(tracks, 'default', CMP_DEFAULT);
}

// 曲库排序切换:default=艺术家→专辑→曲目号
export function sortTracks(tracks, sortBy) {
  switch (sortBy) {
    case 'title': return sortWithCache(tracks, 'title', (a, b) => (a.title || '').localeCompare(b.title || '', 'zh'));
    case 'duration': return sortWithCache(tracks, 'duration', (a, b) => (b.duration || 0) - (a.duration || 0));
    case 'added': return sortWithCache(tracks, 'added', (a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    default: return sortDefault(tracks);
  }
}

export function invalidateSortCache(ref) {
  if (ref) _sortCache.delete(ref);
}

export function trackTable(tracks, playingId) {
  if (!tracks.length) return '';
  const limited = tracks.length > PAGE_SIZE;
  const shown = limited ? tracks.slice(0, PAGE_SIZE) : tracks;
  const more = limited ? `<div id="list-more" class="val" style="text-align:center;padding:12px;color:var(--faint)">滚动加载更多…</div>` : '';
  return `<table class="track-table"><tbody class="track-body">
    ${shown.map((t, i) => trackRow(t, i, playingId)).join('')}
  </tbody></table>${more}`;
}

// ---------- 事件委托 ----------
// 表格行/卡片的监听全部委托到持久的 #view-root(此前逐行绑 5-6 个监听器,
// 5000 曲滚动加载完 ≈ 2.5 万个监听器)。行上下文由 bindTable 注册。
const tableCtx = { state: null, tracks: [], playlistId: null };
let delegated = false;

function ensureDelegation() {
  if (delegated) return;
  delegated = true;
  const root = document.getElementById('view-root');

  // 卡片键盘可达:卡片是 div,Enter/空格不会原生触发 click。焦点在卡内的真实按钮上时交给按钮
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.card, .wall-card, .home-tile');
    if (!card || e.target !== card) return;
    e.preventDefault();
    card.click();
  });
  root.addEventListener('click', (e) => {
    const st = tableCtx.state;
    if (!st) return;
    // 组卡播放按钮(网格卡片 / 艺术家详情专辑分区:动态插入的行同样被委托覆盖)
    const playBtn = e.target.closest('.card-play');
    if (playBtn) {
      const holder = playBtn.closest('[data-nav]');
      if (holder) {
        const { nav, value } = holder.dataset;
        const kind = nav === 'artists' ? 'artist' : nav === 'albums' ? 'album' : nav === 'genres' ? 'genre' : 'year';
        const tracks = st.tracks.filter((t) => {
          if (kind === 'artist') return (t.albumArtist || t.artist || '未知艺术家') === value;
          if (kind === 'album') return (t.album || '未知专辑') === value;
          if (kind === 'genre') return genreKey(t) === value;
          return (t.year ? String(t.year) : '未知年代') === value;
        });
        if (tracks.length) st.playAll(sortDefault(tracks));
        return;
      }
    }
    // 组卡导航
    const card = e.target.closest('[data-nav]');
    if (card) { st.navigate(card.dataset.nav, { value: card.dataset.value }); return; }
    // 唱片墙卡 / 首页磁贴
    const wallCard = e.target.closest('.wall-card[data-album]');
    if (wallCard) { st.navigate('albums', { value: wallCard.dataset.album }); return; }
    const tile = e.target.closest('.home-tile[data-album]');
    if (tile) { st.navigate('albums', { value: tile.dataset.album }); return; }
    // 表格行
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.dataset.id;
    // 队列表:行点击 = 播放该索引;✕ = 移出(走队列语义,不是替换队列的 playFromList)
    if (st.view === 'queue') {
      const rmBtn = e.target.closest('.q-rm');
      if (rmBtn) {
        st.player?.removeAt(+rmBtn.dataset.i);
        return;
      }
      if (!e.target.closest('.t-actions')) {
        const qIdx = st.player?.queue.findIndex((t) => t.id === id) ?? -1;
        if (qIdx >= 0) st.player.playTrackAt(qIdx);
      }
      return;
    }
    if (e.target.closest('.act-queue')) {
      const t = tableCtx.tracks.find((x) => x.id === id);
      if (t) st.enqueue(t);
      return;
    }
    if (e.target.closest('.act-menu')) {
      // 必须阻止冒泡:document 上的 click 监听会在同一事件里把刚打开的菜单又关掉
      // (逐行绑定时代带 stopPropagation,改事件委托时丢失 → ⋯ 按钮点了菜单开又关)
      e.stopPropagation();
      const t = tableCtx.tracks.find((x) => x.id === id);
      if (t) st.showTrackMenu(e, t, tableCtx.playlistId);
      return;
    }
    if (e.target.closest('.t-actions')) return;
    const artistCell = e.target.closest('.t-artist');
    if (artistCell) { st.navigate('artists', { value: artistCell.dataset.artist }); return; }
    const albumCell = e.target.closest('.t-album');
    if (albumCell) { st.navigate('albums', { value: albumCell.dataset.album }); return; }
    const idx = tableCtx.tracks.findIndex((t) => t.id === id);
    if (idx >= 0) st.playFromList(tableCtx.tracks, idx);
  });

  root.addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr || !tableCtx.state) return;
    if (e.target.closest('.t-actions')) return;
    e.preventDefault();
    const st = tableCtx.state;
    if (st.view === 'queue') {
      const t = st.player?.queue.find((x) => x.id === tr.dataset.id);
      if (t) st.showQueueMenu?.(e, t);
      return;
    }
    const t = tableCtx.tracks.find((x) => x.id === tr.dataset.id);
    if (t) st.showTrackMenu(e, t, tableCtx.playlistId);
  });
}

// 行上下文注册:每个表格视图渲染后调用(签名保持不变,调用点零改动)
export function bindTable(root, state, tracks, playlistId = null) {
  ensureDelegation();
  tableCtx.state = state;
  tableCtx.tracks = tracks;
  tableCtx.playlistId = playlistId;
}

// ---------- 增量列表(行模板可注入:曲库表与队列表共用同一滚动追加机制) ----------
let activeIncScroll = null;

function detachIncScroll() {
  if (activeIncScroll) {
    document.getElementById('content').removeEventListener('scroll', activeIncScroll);
    activeIncScroll = null;
  }
}

const listCtx = { tracks: [], playlistId: null, state: null, offset: 0, tbody: null, sentinel: null, rowHtml: null };

function attachIncScroll() {
  const content = document.getElementById('content');
  const handler = () => {
    if (!listCtx.tbody || !listCtx.tbody.isConnected) { detachIncScroll(); return; }
    if (listCtx.offset >= listCtx.tracks.length) {
      detachIncScroll();
      listCtx.sentinel?.remove();
      return;
    }
    if (content.scrollTop + content.clientHeight < content.scrollHeight - 500) return;
    appendBatch();
  };
  content.addEventListener('scroll', handler);
  activeIncScroll = handler;
}

function appendBatch() {
  const start = listCtx.offset;
  const batch = listCtx.tracks.slice(start, start + PAGE_SIZE);
  const tpl = document.createElement('template');
  tpl.innerHTML = listCtx.rowHtml(start, batch.length);
  // 单次批量插入:120 次逐行 append 会逐次失效布局(实测一批 ~62ms,大库滚动有可感掉帧)
  const nodes = [...tpl.content.children];
  listCtx.tbody.appendChild(tpl.content);
  listCtx.offset = start + batch.length;
  listCtx.onAppend?.(nodes);
  if (listCtx.offset >= listCtx.tracks.length) {
    listCtx.sentinel?.remove();
    detachIncScroll();
  }
}

// 增量列表注册:渲染后调用;滚动近底部自动追加下一页(行点击走事件委托,无需逐行绑定)
// 无论本次是否走增量路径,都先摘除上一个监听:换到非增量视图(设置/首页等)时旧监听不得滞留在持久的 #content 上
// onAppend(nodes):追加行补绑行级监听(如歌单拖拽)。
// 同一视图内的重渲染(歌单重排 / 库变更)保留已加载行数(state._prevRows):否则滚到第 300 行
// 拖一下就回到第一页、滚动位置被钳回去
export function setupIncrementalList(root, state, tracks, playlistId = null, onAppend = null) {
  detachIncScroll();
  if (tracks.length <= PAGE_SIZE) return;
  const tbody = root.querySelector('.track-body');
  const sentinel = root.querySelector('#list-more');
  if (!tbody || !sentinel) return;
  // onAppend 必须显式重置:上一个视图是队列时残留的 moveInQueue 回调会让本视图追加的行
  // 拖放时去重排播放队列(v3.20 引入)
  Object.assign(listCtx, {
    tracks, playlistId, state, offset: PAGE_SIZE, tbody, sentinel, onAppend,
    rowHtml: (start, count) => listCtx.tracks.slice(start, start + count)
      .map((t, i) => trackRow(t, start + i, listCtx.state?.playingId)).join(''),
  });
  attachIncScroll();
  restoreLoadedRows(state);
}

// 按上一次渲染已加载的行数补齐(仅同一视图内的重渲染)
function restoreLoadedRows(state) {
  const target = Math.min(listCtx.tracks.length, Math.max(PAGE_SIZE, !state._navChanged ? (state._prevRows || 0) : 0));
  while (listCtx.offset < target) appendBatch();
}

// 队列等自定义行模板的增量注册(行 HTML 由调用方按 (start, count) 提供;
// onAppend(nodes) 供追加行补绑行级监听,如队列拖拽)
export function registerIncrementalRows(root, state, tracks, rowHtml, onAppend = null) {
  detachIncScroll();
  if (tracks.length <= PAGE_SIZE) return;
  const tbody = root.querySelector('.track-body');
  const sentinel = root.querySelector('#list-more');
  if (!tbody || !sentinel) return;
  Object.assign(listCtx, { tracks, playlistId: null, state, offset: PAGE_SIZE, tbody, sentinel, rowHtml, onAppend });
  attachIncScroll();
  restoreLoadedRows(state);
}

// ---------- 网格增量(艺术家/专辑/流派/年代分组卡与唱片墙:此前一次性渲染全部卡片) ----------
function setupIncrementalGrid(root, items, cardHtml, gridSel) {
  detachIncScroll();
  if (items.length <= GRID_PAGE) return;
  const grid = root.querySelector(gridSel);
  if (!grid) return;
  const sentinel = document.createElement('div');
  sentinel.id = 'grid-more';
  sentinel.className = 'val';
  sentinel.style.cssText = 'text-align:center;padding:12px;color:var(--faint)';
  sentinel.textContent = '滚动加载更多…';
  grid.after(sentinel);
  let offset = GRID_PAGE;
  const content = document.getElementById('content');
  const handler = () => {
    if (!grid.isConnected) { detachIncScroll(); sentinel.remove(); return; }
    if (offset >= items.length) { detachIncScroll(); sentinel.remove(); return; }
    if (content.scrollTop + content.clientHeight < content.scrollHeight - 500) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = items.slice(offset, offset + GRID_PAGE).map(cardHtml).join('');
    grid.appendChild(tpl.content);
    offset += GRID_PAGE;
    if (offset >= items.length) { detachIncScroll(); sentinel.remove(); }
  };
  content.addEventListener('scroll', handler);
  activeIncScroll = handler;
}

// 占位首字符:跳过书名号/引号/括号等前导标点,取首个字母/汉字
function initialOf(name) {
  const m = String(name || '').match(/[0-9A-Za-z\u3040-\u30ff\u3400-\u9fff\uff41-\uff5a\uff21-\uff3a]/);
  return (m ? m[0] : (name || '♪')[0]).toUpperCase();
}

function card(art, isPlaceholder, name, sub, onclickAttr, withPlay) {
  const ph = esc(initialOf(name));
  const phc = phClass(name);
  const artEl = isPlaceholder
    ? `<div class="card-art placeholder ${phc}">${ph}</div>`
    : `<img class="card-art" src="${art}" loading="lazy" data-ph="${ph}" data-phc="${phc}">`;
  return `<div class="card" tabindex="0" role="button" aria-label="${esc(name)}" ${onclickAttr}>
    ${artEl}
    ${withPlay ? `<button class="card-play" ${onclickAttr}><svg viewBox="0 0 24 24" class="ico" style="width:17px;height:17px"><path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/></svg></button>` : ''}
    <div class="card-name" title="${esc(name)}">${esc(name)}</div>
    <div class="card-sub">${esc(sub)}</div>
  </div>`;
}

function groupCard(name, sub, artTracks, view, withPlay = true) {
  const withArt = artTracks.find((t) => t.cover);
  const attr = `data-nav="${view}" data-value="${esc(name)}"`;
  return card(withArt ? coverUrl(withArt) : null, !withArt, name, sub, attr, withPlay);
}

// ---------- 各视图 ----------
export function renderView(root, state) {
  const { view, params } = state;
  switch (view) {
    case 'library': return viewLibrary(root, state, null, '全部歌曲');
    case 'artists': return params?.value ? viewGroupDetail(root, state, 'artist', params.value) : viewGroups(root, state, 'artist', '艺术家');
    case 'albums': return params?.value ? viewGroupDetail(root, state, 'album', params.value) : viewGroups(root, state, 'album', '专辑');
    case 'genres': return params?.value ? viewGroupDetail(root, state, 'genre', params.value) : viewGroups(root, state, 'genre', '流派');
    case 'years': return params?.value ? viewGroupDetail(root, state, 'year', params.value) : viewGroups(root, state, 'year', '年代');
    case 'recent-added': return viewRecentAdded(root, state);
    case 'recent-played': return viewRecentPlayed(root, state);
    case 'most-played': return viewMostPlayed(root, state);
    case 'playlist': return viewPlaylistDetail(root, state, params.id);
    default: return viewLibrary(root, state, null, '全部歌曲');
  }
}

function head(title, count, actions = '') {
  return `<div class="view-head"><h1>${esc(title)}</h1><span class="count">${count}</span><div class="view-actions">${actions}</div></div>`;
}

export const ACTIONS_PLAY_ALL = `<button class="btn primary" id="btn-play-all"><svg viewBox="0 0 24 24" class="ico"><path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/></svg>播放全部</button>`;

const SORT_OPTIONS = [
  ['default', '默认排序'],
  ['title', '按标题'],
  ['duration', '按时长'],
  ['added', '按添加时间'],
];

function viewLibrary(root, state, filterTracks, title) {
  const filtering = state.filteredTracks !== null && state.filteredTracks !== undefined;
  const sortBy = state.config.sortBy || 'default';
  // 排序切换仅对"全部歌曲"主列表生效;搜索结果保持同排序
  const tracks = filterTracks || sortTracks(state.filteredTracks || state.tracks, sortBy);
  if (!state.tracks.length) return renderEmptyLibrary(root, state);
  // 搜索无结果:给出明确提示与清除入口(而非空白列表)
  if (filtering && !tracks.length) {
    root.innerHTML = `<div class="empty">
      <img class="empty-art" src="./assets/empty-music.png" alt="" draggable="false">
      <div class="empty-title">没有找到匹配的歌曲</div>
      <div class="empty-sub">换个关键词试试,或按 Esc 清空搜索</div>
      <div class="empty-actions"><button class="btn" id="empty-clear-search">清空搜索</button></div>
    </div>`;
    root.querySelector('#empty-clear-search')?.addEventListener('click', () => state.clearSearch());
    return;
  }
  const sortSel = filtering ? '' : `<select id="lib-sort" class="sort-select" title="排序方式">${
    SORT_OPTIONS.map(([v, n]) => `<option value="${v}" ${sortBy === v ? 'selected' : ''}>${n}</option>`).join('')
  }</select>`;
  root.innerHTML = head(title, `${tracks.length} 首`, ACTIONS_PLAY_ALL + sortSel) + trackTable(tracks, state.playingId);
  bindTable(root, state, tracks);
  setupIncrementalList(root, state, tracks);
  root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(tracks));
  root.querySelector('#lib-sort')?.addEventListener('change', (e) => {
    state.config.sortBy = e.target.value;
    api.invoke('config:set', { sortBy: e.target.value });
    state.render();
  });
}

function renderEmptyLibrary(root, state) {
  root.innerHTML = `<div class="empty">
    <img class="empty-art" src="./assets/empty-music.png" alt="" draggable="false">
    <div class="empty-title">曲库还是空的</div>
    <div class="empty-sub">导入音乐文件夹开始使用<br>支持 MP3 / FLAC / WAV / OGG / Opus / M4A / AAC</div>
    <div class="empty-actions">
      <button class="btn primary" id="empty-add-folder">导入文件夹</button>
      <button class="btn" id="empty-add-files">导入文件</button>
    </div>
  </div>`;
  root.querySelector('#empty-add-folder')?.addEventListener('click', () => state.addFolderFlow());
  root.querySelector('#empty-add-files')?.addEventListener('click', () => state.addFilesFlow());
}

// 流派归一:标签器常写入"未定义/Unknown"等占位值,统一并入"未知流派"
const GENRE_PLACEHOLDER = /^\s*(未定义|未知|无|unknown|undefined|unset|other|其他|none|genre)\s*$/i;
function genreKey(t) {
  const g = String(t.genre || '').trim();
  return !g || GENRE_PLACEHOLDER.test(g) ? '未知流派' : g;
}

function viewGroups(root, state, kind, title) {
  const groups = new Map();
  for (const t of state.tracks) {
    let key;
    if (kind === 'artist') key = t.albumArtist || t.artist || '未知艺术家';
    else if (kind === 'album') key = t.album || '未知专辑';
    else if (kind === 'genre') key = genreKey(t);
    else key = t.year ? String(t.year) : '未知年代';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
  if (!keys.length) return renderEmptyLibrary(root, state);
  bindTable(root, state, []); // 卡片点击走事件委托,注册空表上下文即可
  const navView = kind === 'artist' ? 'artists' : kind === 'album' ? 'albums' : kind === 'genre' ? 'genres' : 'years';
  const cardHtml = (k) => {
    const list = groups.get(k);
    const sub = kind === 'album'
      ? (list[0].albumArtist || list[0].artist || '') + (list[0].year ? ` · ${list[0].year}` : '')
      : `${list.length} 首`;
    return groupCard(k, sub, sortDefault(list), navView);
  };
  root.innerHTML = head(title, `${keys.length} 组`) +
    `<div class="grid">${keys.slice(0, GRID_PAGE).map(cardHtml).join('')}</div>`;
  // 大库分组卡增量渲染:2000 专辑不再一次性建 2000 卡(点击已委托,追加无需绑定)
  setupIncrementalGrid(root, keys, cardHtml, '.grid');
}

function viewGroupDetail(root, state, kind, value) {
  const tracks = state.tracks.filter((t) => {
    if (kind === 'artist') return (t.albumArtist || t.artist || '未知艺术家') === value;
    if (kind === 'album') return (t.album || '未知专辑') === value;
    if (kind === 'genre') return genreKey(t) === value;
    return (t.year ? String(t.year) : '未知年代') === value;
  });
  const sorted = kind === 'album' ? sortDefault(tracks) : [...tracks].sort((a, b) => (a.album || '').localeCompare(b.album || '', 'zh') || (a.trackNo || 0) - (b.trackNo || 0));
  const backView = kind === 'artist' ? 'artists' : kind === 'album' ? 'albums' : kind === 'genre' ? 'genres' : 'years';
  // hero 头部(专辑/艺术家/流派/年代通用)
  const withArt = sorted.find((t) => t.cover);
  const totalSec = Math.round(sorted.reduce((a, t) => a + (t.duration || 0), 0));
  const metaBits = [];
  if (kind !== 'artist') {
    const artists = [...new Set(sorted.map((t) => t.albumArtist || t.artist).filter(Boolean))];
    // 大合辑可能有数百位艺术家:只展示前 4 位,其余计数
    metaBits.push(artists.length > 4
      ? `${artists.slice(0, 4).join(' / ')} 等 ${artists.length} 位艺术家`
      : artists.join(' / '));
  } else {
    const albums = [...new Set(sorted.map((t) => t.album).filter(Boolean))];
    if (albums.length > 1) metaBits.push(albums.length + ' 张专辑');
  }
  metaBits.push(sorted.length + ' 首');
  if (totalSec > 0) metaBits.push('总时长 ' + fmtTime(totalSec));
  const heroLabel = { artist: '艺术家', album: '专辑', genre: '流派', year: '年代' }[kind] || '';
  // 艺术家详情:专辑分区(信息架构对标原版)
  const albumSection = kind === 'artist' ? (() => {
    const seen = new Map();
    for (const t of sorted) {
      const key = t.album || '未知专辑';
      if (!seen.has(key)) seen.set(key, t);
    }
    const albums = [...seen.entries()];
    if (albums.length < 2) return ''; // 单专辑不需要分区
    return `<div class="dh-albums-head">专辑 <span class="count">${albums.length}</span></div>
      <div class="grid">${albums.map(([name, t]) => {
        const attr = `data-nav="albums" data-value="${esc(name)}"`;
        return groupCard(name, `${sorted.filter((x) => (x.album || '未知专辑') === name).length} 首`,
          [t], 'albums');
      }).join('')}</div>
      <div class="dh-albums-head songs">歌曲 <span class="count">${sorted.length}</span></div>`;
  })() : '';
  root.innerHTML = `<button class="back-link" data-nav="${backView}">← 返回${heroLabel}</button>
    <div class="detail-hero">
      <div class="dh-blur" style="background-image:url('${withArt ? coverUrl(withArt) : ''}')"></div>
      <div class="dh-veil"></div>
      <div class="dh-art ${withArt ? '' : phClass(value)}">${withArt
        ? `<img src="${coverUrl(withArt)}" data-fb="hero">`
        : esc(initialOf(value))}</div>
      <div class="dh-meta">
        <div class="dh-kind">${heroLabel}</div>
        <h1 class="dh-title">${esc(value)}</h1>
        <div class="dh-sub">${esc(metaBits.join(' · '))}</div>
        <div class="dh-actions">
          <button class="btn primary" id="btn-play-all"><svg viewBox="0 0 24 24" class="ico"><path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/></svg>播放全部</button>
          <button class="btn" id="btn-shuffle-all"><svg viewBox="0 0 24 24" class="ico"><path d="M16 3h5v5M21 3l-7.5 7.5M8 21H3v-5M3 21l7.5-7.5M16 21h5v-5M21 21l-6-6M3 3l6 6"/></svg>随机播放</button>
        </div>
      </div>
    </div>
    ${albumSection}
    ${trackTable(sorted, state.playingId)}`;
  bindTable(root, state, sorted);
  setupIncrementalList(root, state, sorted);
  bindBack(root, state);
  root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(sorted));
  root.querySelector('#btn-shuffle-all')?.addEventListener('click', () => {
    if (sorted.length) state.playFromList(sorted, Math.floor(Math.random() * sorted.length));
  });
  // 艺术家页专辑卡导航 + 播放:走 #view-root 事件委托(card-play/[data-nav]),动态插入同样覆盖
}

function viewRecentAdded(root, state) {
  const tracks = [...state.tracks].sort((a, b) => b.addedAt - a.addedAt).slice(0, 500);
  if (!state.tracks.length) return renderEmptyLibrary(root, state);
  root.innerHTML = head('最近添加', `${tracks.length} 首`, ACTIONS_PLAY_ALL) + trackTable(tracks, state.playingId);
  bindTable(root, state, tracks);
  setupIncrementalList(root, state, tracks);
  root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(tracks));
}

function viewRecentPlayed(root, state) {
  const hist = state.stats.history || [];
  const seen = new Set();
  const tracks = [];
  for (const h of hist) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    const t = state.trackById(h.id);
    if (t) tracks.push(t);
    if (tracks.length >= 300) break;
  }
  if (!tracks.length) {
    return void (root.innerHTML = head('最近播放', '0 首') + `<div class="empty"><img class="empty-art small" src="./assets/empty-music.png" alt="" draggable="false"><div class="empty-title">还没有播放记录</div><div class="empty-sub">播放的歌曲会出现在这里</div></div>`);
  }
  root.innerHTML = head('最近播放', `${tracks.length} 首`,
    `${ACTIONS_PLAY_ALL}<button class="btn" id="btn-clear-history">清空记录</button>`) +
    trackTable(tracks, state.playingId);
  bindTable(root, state, tracks);
  setupIncrementalList(root, state, tracks);
  root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(tracks));
  root.querySelector('#btn-clear-history')?.addEventListener('click', async () => {
    // 清空不可撤销:先确认
    if (!(await confirmDialog({ title: '清空播放记录', message: '确定清空最近播放记录?播放次数统计会保留。', okText: '清空' }))) return;
    await api.invoke('stats:clearHistory');
    toast('已清空最近播放记录');
    state.reloadStats();
  });
}

function viewMostPlayed(root, state) {
  const entries = Object.entries(state.stats.tracks || {})
    .filter(([, s]) => s.plays > 0)
    .sort((a, b) => b[1].plays - a[1].plays)
    .slice(0, 300);
  const tracks = entries.map(([id]) => state.trackById(id)).filter(Boolean);
  if (!tracks.length) {
    return void (root.innerHTML = head('播放最多', '0 首') + `<div class="empty"><img class="empty-art small" src="./assets/empty-music.png" alt="" draggable="false"><div class="empty-title">还没有统计数据</div><div class="empty-sub">播放次数最多的歌曲会出现在这里</div></div>`);
  }
  root.innerHTML = head('播放最多', `${tracks.length} 首`, ACTIONS_PLAY_ALL) + trackTable(tracks, state.playingId);
  bindTable(root, state, tracks);
  setupIncrementalList(root, state, tracks);
  root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(tracks));
}

// 拖拽排序通用绑定:行可拖动,drop 时回调 onMove(fromId, toId, below)
export function bindDragReorder(root, onMove) {
  bindDragRows([...root.querySelectorAll('tr[data-id]')], onMove);
}
// 指定行集合的拖拽绑定(增量追加行复用;dragId 闭包每批独立,跨批拖拽由重渲染兜底)
export function bindDragRows(rows, onMove) {
  let dragId = null;
  rows.forEach((tr) => {
    tr.draggable = true;
    tr.addEventListener('dragstart', (e) => {
      dragId = tr.dataset.id;
      tr.classList.add('drag-src');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragId); } catch { /* ignore */ }
    });
    tr.addEventListener('dragend', () => tr.classList.remove('drag-src'));
    tr.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (tr.dataset.id === dragId) return;
      const rect = tr.getBoundingClientRect();
      const below = e.clientY > rect.top + rect.height / 2;
      tr.classList.toggle('drag-over', !below);
      tr.classList.toggle('drag-over-below', below);
    });
    tr.addEventListener('dragleave', () => tr.classList.remove('drag-over', 'drag-over-below'));
    tr.addEventListener('drop', (e) => {
      e.preventDefault();
      const below = tr.classList.contains('drag-over-below');
      tr.classList.remove('drag-over', 'drag-over-below');
      // 拖拽源可能来自另一批增量追加的行(每批 bindDragRows 的 dragId 闭包相互独立):
      // drop 侧回读 dataTransfer 里的源 id,跨批拖放才有效
      let src = dragId;
      if (!src) { try { src = e.dataTransfer.getData('text/plain'); } catch { src = ''; } }
      if (src && tr.dataset.id !== src) onMove(src, tr.dataset.id, below);
      dragId = null;
    });
  });
}

function viewPlaylistDetail(root, state, plId) {
  const pl = state.playlists.find((p) => p.id === plId);
  if (!pl) { root.innerHTML = head('歌单', ''); return; }
  const tracks = pl.trackIds.map((id) => state.trackById(id)).filter(Boolean);
  root.innerHTML = `<button class="back-link" data-nav="__playlists">← 返回歌单</button>
    <div class="view-head">
      <h1>🎵 ${esc(pl.name)}</h1><span class="count">${tracks.length} 首</span>
      <div class="view-actions">
        ${ACTIONS_PLAY_ALL}
        <button class="btn" id="btn-rename-pl">重命名</button>
        <button class="btn danger" id="btn-del-pl">删除歌单</button>
      </div>
    </div>
    ${tracks.length ? trackTable(tracks, state.playingId) : `<div class="empty"><img class="empty-art small" src="./assets/empty-music.png" alt="" draggable="false"><div class="empty-title">歌单还是空的</div><div class="empty-sub">在歌曲上右键 → 添加到歌单</div></div>`}`;
  bindTable(root, state, tracks, plId);
  const onMove = (f, t, b) => state.reorderPlaylist(pl, f, t, b);
  // 增量追加的第二页起同样可拖拽重排(此前只有首屏 120 行绑了拖拽)
  setupIncrementalList(root, state, tracks, plId, tracks.length > 1 ? (nodes) => bindDragRows(nodes, onMove) : null);
  if (tracks.length > 1) bindDragReorder(root, onMove);
  bindBack(root, state);
  root.querySelector('#btn-play-all')?.addEventListener('click', () => state.playAll(tracks));
  root.querySelector('#btn-rename-pl')?.addEventListener('click', () => state.renamePlaylist(pl));
  root.querySelector('#btn-del-pl')?.addEventListener('click', () => state.deletePlaylist(pl));
}

// ---------------- 唱片墙(CSS 3D 封面墙) ----------------
export function renderRecordWall(root, state) {
  const seen = new Map();
  for (const t of state.tracks) {
    const key = t.album || '未知专辑';
    if (!seen.has(key)) seen.set(key, t);
  }
  const albums = [...seen.values()];
  if (!albums.length) {
    root.innerHTML = `<div class="empty"><img class="empty-art small" src="./assets/empty-music.png" alt="" draggable="false"><div class="empty-title">唱片墙是空的</div><div class="empty-sub">导入音乐后,专辑封面将以 3D 墙面呈现</div></div>`;
    return;
  }
  bindTable(root, state, []); // 卡点击走事件委托
  const cardHtml = (t) => {
    // 卡片展示位用 96px 缩略:全尺寸内嵌封面(常见 1000×1000)逐张解码是首帧卡顿主因
    const cover = thumbUrl(t) || './assets/default-cover.png';
    return `<div class="wall-card" tabindex="0" role="button" data-album="${esc(t.album)}" title="${esc(t.album)}">
      <img src="${cover}" loading="lazy" alt="" draggable="false" data-fb>
      <div class="wall-sub">${esc(t.artist)}</div>
      <div class="wall-label">${esc(t.album)}</div>
    </div>`;
  };
  root.innerHTML = `<div class="view-head"><h1>唱片墙</h1><span class="count">${albums.length} 张专辑</span>
    <div class="view-actions"><button class="btn primary" id="wall-play-all">随机播放</button></div></div>
    <div class="wall-stage"><div class="wall-grid">
      ${albums.slice(0, GRID_PAGE).map(cardHtml).join('')}
    </div></div>`;
  root.querySelector('#wall-play-all')?.addEventListener('click', () => {
    if (albums.length) state.playFromList(albums, Math.floor(Math.random() * albums.length));
  });
  setupIncrementalGrid(root, albums, cardHtml, '.wall-grid');
}

// ---------- 绑定 ----------
function bindBack(root, state) {
  root.querySelector('.back-link')?.addEventListener('click', (e) => {
    // 阻止冒泡:.back-link 自带 data-nav,事件继续冒泡到 #view-root 会再次命中 [data-nav] 委托
    // → 每次点"返回"渲染两次(分组视图整库重算两遍)
    e.stopPropagation();
    const nav = e.currentTarget.dataset.nav;
    if (nav === '__playlists') state.navigate('__playlists');
    else state.navigate(nav);
  });
}

function bindCards(root, state) {
  // 已由 #view-root 事件委托接管([data-nav]/.card-play/.wall-card/.home-tile):保留空实现兼容旧调用
}

// 封面加载失败统一回退(error 事件不冒泡,捕获阶段委托)。
// 此前靠内联 onerror 属性,但 CSP script-src 'self' 使其全部静默失效;
// data-fb:回退默认封面;data-fb="hero":详情页大图 → 占位符 div;
// .card-art(网格卡):按名称着色的占位卡。
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG') return;
  if (img.classList.contains('card-art') && img.dataset.ph) {
    const div = document.createElement('div');
    div.className = 'card-art placeholder ' + (img.dataset.phc || 'ph-0');
    div.textContent = img.dataset.ph;
    img.replaceWith(div);
    return;
  }
  if (!img.dataset.fb) return;
  if (img.dataset.fb === 'hero') {
    const div = document.createElement('div');
    div.className = 'dh-art-fallback';
    div.textContent = '♪';
    img.replaceWith(div);
    return;
  }
  if (img.dataset.fbDone) return; // 默认封面本身缺失时不无限重试
  img.dataset.fbDone = '1';
  img.src = './assets/default-cover.png';
}, true);

// 首页 hero 随播放就地刷新。此前 hero 只在进入首页时求值一次:停在首页按空格、点"随机一首"
// 或自动切歌后,标题、封面、按钮文案全是旧的;整页重渲又会重建频谱 canvas 与磁贴,故就地改
export function updateHomeHero(state) {
  const hero = document.getElementById('view-root')?.querySelector('.home-hero');
  if (!hero) return false;
  const player = state.player;
  const cur = player.current;
  const playing = player.playing;
  const cover = cur ? coverUrl(cur) || './assets/default-cover.png' : './assets/default-cover.png';
  hero.querySelector('.home-kicker').textContent = `MINERADIO PRO · ${playing ? 'NOW PLAYING' : 'MUSIC LIBRARY'}`;
  const title = hero.querySelector('.home-title');
  title.textContent = cur?.title || '欢迎回来';
  title.title = cur?.title || '';
  hero.querySelector('.home-sub').textContent = cur
    ? `${cur.artist} · ${cur.album}`
    : `曲库共 ${state.tracks.length} 首 · 从下面开始你的音乐`;
  const toggle = hero.querySelector('#hm-toggle');
  if (toggle) {
    const svg = toggle.querySelector('svg');
    if (svg) svg.innerHTML = playing
      ? '<rect x="6" y="4" width="4.5" height="16" rx="1.2"/><rect x="13.5" y="4" width="4.5" height="16" rx="1.2"/>'
      : '<path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/>';
    const label = toggle.lastChild;
    if (label && label.nodeType === 3) label.textContent = label.textContent.replace(/暂停|继续播放/, playing ? '暂停' : '继续播放');
  }
  const disc = hero.querySelector('#hm-disc');
  if (disc && disc.getAttribute('src') !== cover) { delete disc.dataset.fbDone; disc.src = cover; }
  disc?.classList.toggle('spinning', playing);
  hero.querySelector('.home-visual')?.classList.toggle('drift', !playing);
  hero.querySelector('.home-eq')?.classList.toggle('live', playing);
  return true;
}

// ---------------- Home 大屏首页(原版 hero 语言) ----------------
export function renderHome(root, state) {
  const player = state.player;
  const cur = player.current;
  const playing = player.playing;
  const cover = cur ? coverUrl(cur) || './assets/default-cover.png' : './assets/default-cover.png';
  // 单趟 Set 去重(此前 filter 内嵌 findIndex:5000 曲 ≈ 1250 万次比较,每次回首页都执行)
  const albumTiles = [];
  const seenAlbums = new Set();
  for (const t of [...state.tracks].sort((a, b) => b.addedAt - a.addedAt)) {
    const key = t.album || '未知专辑';
    if (seenAlbums.has(key)) continue;
    seenAlbums.add(key);
    albumTiles.push(t);
    if (albumTiles.length >= 4) break;
  }
  bindTable(root, state, []); // 首页磁贴点击走事件委托

  root.innerHTML = `
    <div class="home-hero">
      <div class="home-hero-inner">
        <div class="home-kicker">MINERADIO PRO · ${playing ? 'NOW PLAYING' : 'MUSIC LIBRARY'}</div>
        <div class="home-title" title="${esc(cur?.title || '')}">${esc(cur?.title || '欢迎回来')}</div>
        <div class="home-sub">${cur
          ? `${esc(cur.artist)} · ${esc(cur.album)}`
          : `曲库共 ${state.tracks.length} 首 · 从下面开始你的音乐`}</div>
        <div class="home-quick-row">
          <button class="home-quick" id="hm-toggle">
            <svg viewBox="0 0 24 24" class="ico">${playing
              ? '<rect x="6" y="4" width="4.5" height="16" rx="1.2"/><rect x="13.5" y="4" width="4.5" height="16" rx="1.2"/>'
              : '<path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/>'}</svg>
            ${playing ? '暂停' : '继续播放'}
          </button>
          <button class="home-quick" id="hm-random">
            <svg viewBox="0 0 24 24" class="ico"><path d="M16 3h5v5M21 3l-7.5 7.5M8 21H3v-5M3 21l-7.5-7.5M16 21h5v-5M21 21l-6-6M3 3l6 6"/></svg>
            随机一首
          </button>
          <button class="home-quick" id="hm-recent">
            <svg viewBox="0 0 24 24" class="ico"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>
            最近播放
          </button>
          <button class="home-quick" id="hm-lyrics">
            <svg viewBox="0 0 24 24" class="ico"><path d="M4 5h16M4 10h16M4 15h10M4 20h7"/></svg>
            歌词
          </button>
          <button class="home-quick" id="hm-cmdk">
            <svg viewBox="0 0 24 24" class="ico"><path d="M4 17l6-6-6-6M12 19h8"/></svg>
            命令面板 Ctrl+K
          </button>
        </div>
        ${state.tracks.length ? '' : `
        <div class="home-empty-actions">
          <button class="btn primary" id="hm-add-folder">导入文件夹</button>
          <button class="btn" id="hm-add-files">导入文件</button>
          <span style="color:var(--faint);font-size:12.5px">也可以直接把文件/文件夹拖进窗口</span>
        </div>`}
        <div class="home-visual ${playing ? "" : "drift"}">
          <img class="home-disc ${playing ? 'spinning' : ''}" id="hm-disc" src="${cover}" data-fb draggable="false">
          <div class="home-eq ${playing ? 'live' : ''}" aria-hidden="true">
            <span></span><span></span><span></span><span></span><span></span><span></span>
          </div>
          <canvas class="home-wave" id="home-spectrum" width="480" height="128" aria-hidden="true"></canvas>
        </div>
      </div>
    </div>
    ${albumTiles.length ? `
    <div class="home-section-head"><h2>最近添加的专辑</h2><span class="count">${albumTiles.length}</span>
      <button class="link" id="hm-more">查看全部 →</button></div>
    <div class="home-mosaic">
      ${albumTiles.map((t, i) => {
        // 磁贴展示位用 96px 缩略(原全尺寸封面逐张解码集中在这几帧)
        const cover2 = thumbUrl(t) || './assets/default-cover.png';
        const big = i < 2;
        return `<div class="home-tile float" tabindex="0" role="button" data-album="${esc(t.album)}">
          <img src="${cover2}" loading="lazy" alt="" draggable="false" data-fb>
          ${big ? `<div class="tile-sub">${esc(t.artist)}</div><div class="tile-label">${esc(t.album)}</div>` : ''}
        </div>`;
      }).join('')}
    </div>` : ''}`;

  root.querySelector('#hm-toggle')?.addEventListener('click', () => player.toggle());
  root.querySelector('#hm-random')?.addEventListener('click', () => {
    if (state.tracks.length) {
      const i = Math.floor(Math.random() * state.tracks.length);
      state.playFromList(state.tracks, i);
    }
  });
  root.querySelector('#hm-recent')?.addEventListener('click', () => state.navigate('recent-played'));
  root.querySelector('#hm-lyrics')?.addEventListener('click', () => {
    document.getElementById('pb-lyrics').click();
  });
  root.querySelector('#hm-cmdk')?.addEventListener('click', () => window.__openCmdK?.());
  root.querySelector('#hm-more')?.addEventListener('click', () => state.navigate('albums'));
  // 空曲库导入引导(首页是启动落地页,空库时原本只有静默无效的快捷按钮)
  root.querySelector('#hm-add-folder')?.addEventListener('click', () => state.addFolderFlow());
  root.querySelector('#hm-add-files')?.addEventListener('click', () => state.addFilesFlow());
}

