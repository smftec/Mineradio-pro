// Folia 宿主适配层:把 Mineradio pro 的播放器状态映射为 folia-host.js 要求的全局表面
// 必须在 folia-host.js 之前以 classic script 加载(index.html 直接 <script src>)
(function () {
  'use strict';

  // ---------- 基础访问(等 app.js 的模块世界就绪后通过 window.__minerdadioBridge 访问) ----------
  var bridge = null; // 由 app.js 设置:{ player, state, st() 等 }
  window.__setFoliaBridge = function (b) { bridge = b; refreshLibrary(); pushLyrics(); };

  // 曲库变更(导入/删除/重扫/缩略补齐)→ 重建宿主全局并 bump libraryRevision,
  // 否则 Folia 曲库页永远看不到新导入的歌曲
  window.mpro.on('library:changed', function () { refreshLibrary(); });
  window.mpro.on('library:removed', function () { refreshLibrary(); });

  var songWrappers = new Map();   // trackId → 稳定的 song 包装对象
  var favorites = [];             // trackId 列表(缓存)
  var libraryRevision = 0;
  var queueRevision = 0;

  function P() { return bridge ? bridge.player : null; }
  function S() { return bridge ? bridge.state : null; }

  // ---------- song 包装(稳定对象身份;宿主按对象缓存) ----------
  function toSong(track) {
    if (!track) return null;
    var id = track.id;
    var w = songWrappers.get(id);
    if (!w) {
      w = { __trackId: id };
      songWrappers.set(id, w);
    }
    // 字段同步(浅更新,保持身份)
    w.type = 'local'; // 宿主 findSong/queueTrackChange 等校验 song.type === 'local',缺失即 TRACK_NOT_FOUND
    w.name = track.title; w.title = track.title;
    w.artist = track.artist; w.albumArtist = track.albumArtist || track.artist;
    w.album = track.album;
    w.localPath = track.path; w.localFilePathAbsolute = track.path;
    w.localFormat = track.ext; w.format = track.ext;
    w.duration = track.duration || 0;
    w.cover = track.cover || '';
    w.thumb = track.thumb || '';
    w.genre = track.genre; w.year = track.year; w.trackNo = track.trackNo;
    return w;
  }
  function songId(song) { return song ? String(song.__trackId || song.id || '') : ''; }

  // ---------- 库/队列 全局(宿主直读) ----------
  function refreshLibrary() {
    if (!S()) return;
    var songs = (S().tracks || []).map(toSong);
    window.localLibrarySongs = songs;
    libraryRevision++;
    rebuildQueueGlobals();
    favorites = (S().config && S().config.favorites ? S().config.favorites : []).slice();
  }
  var lastBuiltQueueIds = []; // 最近一次由真实播放器重建的队列快照(识别宿主的主动编辑,避免覆盖 shuffle 等播放器侧动作)

  function rebuildQueueGlobals() {
    var p = P(); if (!p) return;
    window.playQueue = (p.queue || []).map(function (t) { return toSong(t); });
    window.currentIdx = p.index;
    window.currentLocalSong = p.current ? toSong(p.current) : null;
    lastBuiltQueueIds = (p.queue || []).map(function (t) { return t.id; });
    queueRevision++;
  }

  // 宿主把 global.playQueue 当作权威可编辑队列(追加/整队替换后经 markQueueContentChanged 通知)。
  // 对比快照:确有宿主编辑才回灌真实播放器(与播放器侧 shuffle 等动作不冲突),否则仅按播放器重建。
  function syncHostQueueIfEdited() {
    var p = P(), s = S();
    if (!p || !s) return;
    var hostIds = (window.playQueue || []).map(function (ref) { return ref && ref.__trackId; });
    var edited = hostIds.length !== lastBuiltQueueIds.length
      || hostIds.some(function (id, i) { return id !== lastBuiltQueueIds[i]; });
    if (!edited) { rebuildQueueGlobals(); return; }
    var tracks = hostIds.map(function (id) { return id ? s.trackById(id) : null; }).filter(Boolean);
    if (tracks.length) {
      p.queue = tracks;
      var curIdx = typeof window.currentIdx === 'number' ? window.currentIdx : -1;
      if (p.current) {
        var ci = tracks.findIndex(function (t) { return t.id === p.current.id; });
        p.index = ci >= 0 ? ci : Math.min(Math.max(curIdx, 0), tracks.length - 1);
      } else {
        p.index = Math.min(Math.max(curIdx, -1), tracks.length - 1);
      }
      p._emit('queue', {}); // 主窗队列视图同步刷新
    }
    rebuildQueueGlobals();
  }

  // ---------- 播放状态函数 ----------
  window.getPlaybackCurrentSeconds = function () { var p = P(); return p ? p.position || 0 : 0; };
  window.getPlaybackDurationSeconds = function () {
    var p = P(); if (!p) return 0;
    return p.duration || (p.current && p.current.duration) || 0;
  };
  window.playbackDurationFromSong = function (song) { return song ? (song.duration || 0) : 0; };
  window.togglePlay = function () { var p = P(); if (p) p.toggle(); };
  window.nextTrack = function () { var p = P(); if (p) p.next(false); };
  window.prevTrack = function () { var p = P(); if (p) p.prev(); };
  // 宿主编辑已由 markQueueContentChanged 回灌真实队列,这里直接在真实队列上起播
  window.playQueueAt = function (index) { var p = P(); if (p && index >= 0 && index < p.queue.length) p.playTrackAt(index); };
  window.setVolume = function (v) {
    v = Math.max(0, Math.min(1, Number(v) || 0));
    window.targetVolume = v;
    var p = P(); if (p) p.setVolume(v);
  };
  window.targetVolume = 0.8;
  window.lastNonZeroVolume = 0.8;
  // 音量/静音回显随主窗同步:targetVolume 此前只在 Folia 自己 setVolume 时更新,
  // 主窗播放条改音量后 Folia 滑条仍显示旧值;取消静音也固定回静态 0.8。
  // 注意:适配层运行在主窗,而主进程对 player:state 是 broadcastExcept(sender) ——
  // 主窗自己发的状态自己收不到,只监听 mpro.on('player:state') 是死代码。直接订阅播放器实例
  function syncVolumeFromPlayer() {
    var p = P(); if (!p) return;
    var v = typeof p.volume === 'number' ? p.volume : 0.8;
    window.targetVolume = v;
    if (v > 0) window.lastNonZeroVolume = v;
  }
  syncVolumeFromPlayer();
  (function () {
    var p = P();
    if (p && typeof p.on === 'function') p.on('state', syncVolumeFromPlayer);
  })();
  window.mpro.on('player:state', syncVolumeFromPlayer); // 非主窗宿主(桥转发)场景的兜底
  window.setPlayMode = function (mode) {
    var p = P(); if (!p) return;
    var m = String(mode || '');
    if (m.indexOf('shuffle') >= 0) { p.setShuffle(true); return; }
    if (m.indexOf('one') >= 0) { p.setShuffle(false); p.setRepeat('one'); return; }
    if (m.indexOf('all') >= 0 || m.indexOf('repeat') >= 0) { p.setShuffle(false); p.setRepeat('all'); return; }
    p.setShuffle(false); p.setRepeat('off');
  };
  window.setPlaybackRate = function (rate) {
    // 走 player.setRate:同步内部状态,避免切歌后被 player 速率覆盖回去
    var p = P();
    if (p && p.setRate) { p.setRate(rate); return; }
    var els = [document.getElementById('audioA'), document.getElementById('audioB')];
    els.forEach(function (el) { if (el) el.playbackRate = Math.max(0.25, Math.min(4, Number(rate) || 1)); });
  };
  window.shufflePlayQueueOnce = function () { var p = P(); if (p) p.setShuffle(true); };
  // 宿主每次队列编辑后必经此入口(queueEdited → markQueueContentChanged):条件回灌
  window.markQueueContentChanged = function () { syncHostQueueIfEdited(); };
  window.savePlaybackSession = function () { var p = P(); if (p && p.saveSession) p.saveSession(); };
  window.schedulePlaybackProgressUi = function () { /* 无独立进度 UI */ };
  window.selectLocalPlaybackPlaylistSource = function (id) { window.localLibraryPlaybackSelection = id || 'library'; };
  window.setLocalPlaybackPlaylistSelection = function (id) { window.selectLocalPlaybackPlaylistSource(id); };
  window.localLibraryPlaybackSelection = 'library';
  window.localPlaybackPlaylistSourceName = function (id) {
    if (id === 'special-liked') return '特别喜欢';
    if (id === 'library' || !id) return '全部音乐';
    var pl = findPlaylist(id); return pl ? pl.name : '全部音乐';
  };
  window.normalizeLocalPlaylistKind = function (id) { return id || 'library'; };

  // ---------- 音频/分析器 ----------
  Object.defineProperty(window, 'audio', {
    get: function () {
      var p = P(); if (!p) return null;
      return p._els ? p._els[p._active] : null;
    },
  });
  Object.defineProperty(window, 'analyser', {
    get: function () { var p = P(); return p ? p._analyser || null : null; },
  });
  Object.defineProperty(window, 'audioCtx', {
    get: function () { var p = P(); return p ? p._ctx || null : null; },
  });

  // ---------- 封面 ----------
  window.songCoverSrc = function (song, size) {
    if (!song) return '';
    var track = S() && S().trackById ? S().trackById(song.__trackId) : null;
    var src = track && (track.thumb || track.cover) ? track.thumb || track.cover : '';
    if (!src) return '';
    // 走本地 HTTP 封面端点(同源、可缓存);HTTP 服务未起时回退 mpro://
    var origin = location.origin && location.origin.indexOf('http') === 0 ? location.origin : '';
    if (origin && src) return origin + '/api/cover?path=' + encodeURIComponent(src);
    return 'mpro://media/?path=' + encodeURIComponent(src);
  };
  window.customCoverMap = {};

  // ---------- 喜欢 ----------
  // 收藏以 state.config.favorites 为唯一真源(主窗 pb-fav 与 Folia 两侧共用),本地 favorites 仅作兜底缓存
  function favList() {
    var s = S();
    if (s && s.config && Array.isArray(s.config.favorites)) return s.config.favorites;
    return favorites;
  }
  window.specialLikedSongKey = function (song) { return songId(song); };
  window.isSpecialLikedSong = function (song) {
    var id = songId(song); return !!id && favList().indexOf(id) >= 0;
  };
  window.specialLikedSongRef = function (song) { return songId(song); };
  window.getSpecialLikedSongs = function () {
    return favList().map(function (id) { return songWrappers.get(id); }).filter(Boolean);
  };
  window.readSpecialLikedSongRefs = function () { return favList().slice(); };
  window.writeSpecialLikedSongRefs = function (refs) {
    favorites = (refs || []).slice();
    if (S() && S().config) S().config.favorites = favorites.slice();
    if (bridge) window.mpro.invoke('config:set', { favorites: favorites.slice() }).catch(function () {});
  };
  window.toggleLikeSong = function (song) {
    var id = songId(song); if (!id) return false;
    var list = favList();
    var i = list.indexOf(id);
    if (i >= 0) list.splice(i, 1); else list.push(id);
    if (S() && S().config) S().config.favorites = list.slice();
    if (bridge) {
      window.mpro.invoke('fav:toggle', id).catch(function () {});
      // 必须走 writeSpecialLikedSongRefs(被宿主 observeMutation 包装):
      // 只有它会递增 favoritesRevision,否则宿主的 state 缓存永不失效,Folia 红心会回弹
      if (typeof window.writeSpecialLikedSongRefs === 'function') window.writeSpecialLikedSongRefs(list.slice());
    }
    return i < 0;
  };
  window.updateLikeButtons = function () { /* 主窗按钮由 player track 事件同步 */ };
  window.syncLocalLibraryDbFavorite = function () { /* 收藏已即时持久化 */ };

  // ---------- 歌单 ----------
  // 宿主侧歌单 id 约定:'local-playlist:' + 本体 id(switchPlaylist/editablePlaylist 校验此前缀)。
  // 对外一律带前缀输出,对内查找一律剥离前缀,两侧约定才不会错位。
  function rawPlaylistId(id) { return String(id || '').replace(/^local-playlist:/, ''); }
  function findPlaylist(id) {
    var s = S(); if (!s) return null;
    var rid = rawPlaylistId(id);
    return (s.playlists || []).find(function (p) { return p.id === rid; }) || null;
  }
  window.readLocalPlaylists = function () {
    var s = S(); if (!s) return [];
    return (s.playlists || []).map(function (pl) {
      return { id: 'local-playlist:' + pl.id, name: pl.name, songRefs: pl.trackIds.map(function (id) { return songWrappers.get(id); }).filter(Boolean) };
    });
  };
  window.writeLocalPlaylists = function () { /* 各操作已即时持久化 */ };
  // async 返回真实结果:此前 create 返回 id:null 占位(宿主对它的重命名/删除/添加全失败,
  // pl:create 失败还静默)、rename 返回 undefined(宿主 907 行判返回值恒假 → 每次弹
  // "请输入歌单名称"错误,而主进程实际已改名)。宿主侧调用点已同步 await。
  window.createLocalPlaylist = async function (name, songs) {
    if (!bridge) return null;
    // 空名校验前置:pl:create 对空名会静默建"未命名歌单",宿主契约要求返回 null → INVALID_NAME
    if (!String(name || '').trim()) return null;
    var ids = (songs || []).map(function (s2) { return s2.__trackId; }).filter(Boolean);
    try {
      var created = await window.mpro.invoke('pl:create', name, ids);
      if (!created || !created.id) return null;
      return { id: 'local-playlist:' + created.id, name: created.name || name, songRefs: songs || [] };
    } catch (e) { return null; }
  };
  window.renameLocalPlaylist = async function (id, name) {
    if (!bridge) return false;
    try { await window.mpro.invoke('pl:rename', rawPlaylistId(id), name); return true; } catch (e) { return false; }
  };
  window.deleteLocalPlaylist = async function (id) {
    if (!bridge) return false;
    try { await window.mpro.invoke('pl:remove', rawPlaylistId(id)); return true; } catch (e) { return false; }
  };
  window.localPlaylistById = function (id) {
    var pl = findPlaylist(id);
    if (!pl) return null;
    return { id: 'local-playlist:' + pl.id, name: pl.name, songRefs: pl.trackIds.map(function (tid) { return songWrappers.get(tid); }).filter(Boolean) };
  };
  window.localPlaylistSongs = function (id) {
    var pl = window.localPlaylistById(id);
    return pl ? pl.songRefs : [];
  };
  // 宿主契约:返回 { byKey: {...} }(folia-host 以 lookup.byKey[id] 取曲;扁平 map 会让 findSong 全部降级)
  window.getLocalPlaylistSongLookup = function () {
    var s = S();
    var lookup = {};
    if (s && s.tracks) {
      s.tracks.forEach(function (t) { lookup[t.id] = toSong(t); });
    }
    if (s && s.playlists) {
      s.playlists.forEach(function (pl) { lookup['local-playlist:' + pl.id] = pl; });
    }
    return { byKey: lookup };
  };
  // ---------- 宿主队列/歌单 RPC 的表面函数(folia-host 直接 call,缺失即 HOST_NOT_READY) ----------
  window.cloneSong = function (song) {
    var t = S() && S().trackById ? S().trackById(songId(song)) : null;
    var base = t ? toSong(t) : song;
    return base ? Object.assign({}, base) : null; // 浅拷贝:宿主把返回值推进自己的 playQueue
  };
  window.cloneSongList = function (list) {
    return (list || []).map(function (s2) { return window.cloneSong(s2); }).filter(Boolean);
  };
  window.addSongToLocalPlaylist = function (playlistId, song) {
    var id = songId(song);
    if (!id || !bridge) return false;
    window.mpro.invoke('pl:addTracks', rawPlaylistId(playlistId), [id]).catch(function () {});
    return true; // IPC 异步,宿主按乐观计数;变更经 pl:changed 广播同步两侧
  };
  window.removeSongFromLocalPlaylist = function (playlistId, song) {
    var id = songId(song);
    if (!id || !bridge) return false;
    window.mpro.invoke('pl:removeTrack', rawPlaylistId(playlistId), id).catch(function () {});
    return true;
  };
  window.refreshLocalPlaylistSurfaces = function () { /* Folia 自行拉取 */ };
  window.clearLocalLibraryPassiveQueue = function () { /* 无被动队列 */ };
  window.safeRenderQueuePanel = function () { /* 无独立队列面板 */ };
  window.safeShelfRebuild = function () { /* 无 shelf */ };
  window.backupPersistentUiState = function () { /* Folia 自管 localStorage */ };
  window.suspendMainRenderLoop = function () { window.__suspendHomeVisual = true; };
  window.resumeMainRenderLoop = function () { window.__suspendHomeVisual = false; };

  // ---------- 歌词 ----------
  // 宿主格式:{ t, duration, text, translation, words: [{t, d, text}], fallback }
  function pushLyrics() {
    var p = P(), s = S();
    if (!p || !s || !p.current) { window.lyricsLines = []; return; }
    var tid = p.current.id;
    window.mpro.invoke('lyrics:get', tid).then(function (res) {
      // 竞态守卫:响应返回时可能已切歌,旧歌词不得覆盖新曲目
      var cur = P() && P().current;
      if (!cur || cur.id !== tid) return;
      if (!res || !res.lines) return;
      var src = res.lines;
      var mapped = [];
      for (var i = 0; i < src.length; i++) {
        var line = src[i];
        var next = src[i + 1];
        var t = (line.time != null && line.time >= 0) ? line.time : (i === 0 ? 0 : -1);
        if (t < 0) { // 纯文本:顺序排布
          t = mapped.length ? mapped[mapped.length - 1].t + (mapped[mapped.length - 1].duration || 4) : 0;
        }
        var dur = next && next.time > t ? next.time - t : 4.8;
        var words = (line.words || []).map(function (w) {
          return { t: w.t0, d: Math.max(0.05, (w.t1 || w.t0 + 0.24) - w.t0), text: w.text };
        });
        mapped.push({ t: t, duration: dur, text: line.text || '', words: words, fallback: false });
      }
      window.lyricsLines = mapped;
      window.lyricRowTranslationRevision = (window.lyricRowTranslationRevision || 0) + 1;
    }).catch(function () {
      var cur = P() && P().current;
      if (cur && cur.id === tid) window.lyricsLines = []; // 只清自己发起的失败,不清已到的新歌词
    });
  }

  // ---------- 功能性 stub(优雅降级,不影响核心) ----------
  window.setSleepTimerMode = function () { return null; };
  window.commitGaplessSettings = function () {};
  window.commitReplayGainSettings = function () {};
  window.gaplessSettings = { enabled: false };
  window.setUiLanguage = function () {};
  window.openLocalFolderImport = function () {
    if (bridge && bridge.addFolderFlow) bridge.addFolderFlow();
  };
  window.openTranslationSourceSettings = function () {
    if (bridge && bridge.state) bridge.state.navigate('settings');
  };
  window.syncBeatMapPlaybackCursor = function () {};
  window.beatMapCache = {}; window.djBeatMapCache = {};
  window.getLocalBeatEntry = function () { return null; };
  window.localBeatDiskKey = 'mineradio-beatmap';
  // 宿主启动期即调用 create():必须提供完整表面
  window.MineradioFoliaAudioSettings = {
    create: function (globalObj) {
      var current = { rate: 1, output: 'default', muted: false };
      return {
        options: function () { return { devices: [], rate: current.rate, output: current.output, muted: current.muted }; },
        snapshot: function () { return { rate: current.rate, output: current.output, muted: current.muted }; },
        update: function (patch) { if (patch) Object.assign(current, patch); return this.snapshot(); },
        selectOutput: function (deviceId) { current.output = deviceId || 'default'; if (bridge && bridge.player) bridge.player.setSinkId(current.output); return this.snapshot(); },
      };
    },
  };
  window.MineradioSonicWorkshop = {
    clear: function () {},
    onPresetChange: function () { return null; },
  };
  window.MineradioVideoExport = {
    create: function (globalObj, deps) {
      // 视频导出在 Folia 内不可用(主窗歌词视图提供);返回可用的空会话避免宿主崩溃
      var busy = false;
      return {
        start: function () { return Promise.reject(new Error('请在 Mineradio 界面的歌词视图中使用视频导出')); },
        stop: function () {},
        cancel: function () {},
        getState: function () { return { busy: busy, progress: 0 }; },
      };
    },
  };
  window.MineradioVideoExportSession = null;
  window.isFoliaInterfaceActive = false;
  // getAnalysis(音频分析摘要):返回基线结构,Folia 据此调整视觉
  window.getAnalysis = function () {
    var p = P();
    return { bass: 0, mid: 0, high: 0, beat: 0, playing: !!(p && p.playing) };
  };
  window.getAudioOptions = function () {
    return { devices: [], replayGain: {}, gapless: { enabled: false }, rate: 1 };
  };
  window.setAudioChain = function () { return window.getAudioOptions(); };
  window.setOutputDevice = function () { return window.getAudioOptions(); };
  window.setReplayGain = function () {};
  window.setGapless = function () {};
  window.getVideoExportState = function () { return { busy: false }; };
  window.startVideoExport = function () { throw new Error('请在 Mineradio 界面的歌词视图中使用视频导出'); };
  window.stopVideoExport = function () {};
  window.cancelVideoExport = function () {};
  window.switchInterface = function () { /* Folia → Mineradio 由宿主按钮处理 */ };

  // ---------- 跟踪播放器事件 ----------
  var startAttempts = 0;
  function startTracking() {
    var p = P();
    // 轮询上限 50 次(10s):player 永远不就绪时不再无限轮询
    if (!p) { if (++startAttempts < 50) setTimeout(startTracking, 200); return; }
    p.on('queue', rebuildQueueGlobals);
    p.on('track', function () {
      rebuildQueueGlobals();
      pushLyrics();
      if (window.MineradioFoliaHost && window.MineradioFoliaHost.noteTrackChanged) {
        window.MineradioFoliaHost.noteTrackChanged();
      }
    });
    rebuildQueueGlobals();
    refreshLibrary();
  }
  // app.js boot 后调用 __setFoliaBridge 时启动跟踪
  var origSet = window.__setFoliaBridge;
  window.__setFoliaBridge = function (b) {
    origSet(b);
    startTracking();
  };
})();
