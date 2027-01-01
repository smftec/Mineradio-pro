// 通用 JSON 持久化:防抖写入,退出时 flush
import electron from 'electron';
const { app } = electron;
import { readFileSync, mkdirSync, existsSync, renameSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { join } from 'node:path';

export function deepMerge(defaults, src) {
  if (!src || typeof src !== 'object') return structuredClone(defaults);
  const out = Array.isArray(defaults) ? [...src] : { ...defaults };
  // 键取并集:默认值里的空对象(如 library.tracks / stats.tracks)承载动态数据,不能丢
  const keys = new Set([...Object.keys(defaults), ...Object.keys(src)]);
  for (const k of keys) {
    const d = defaults[k];
    const s = src[k];
    if (typeof d === 'object' && d !== null && !Array.isArray(d)
      && typeof s === 'object' && s !== null && !Array.isArray(s)) {
      out[k] = deepMerge(d, s);
    } else if (k in src) {
      out[k] = s;
    }
  }
  return out;
}

class Store {
  constructor(name, defaults = {}, { compact = false } = {}) {
    this.name = name;
    this.defaults = defaults;
    this.data = structuredClone(defaults);
    this.dir = join(app.getPath('userData'));
    this.file = join(this.dir, name);
    // compact:紧凑序列化。大 store(library/stats)的 1 空格缩进会让落盘体积近乎
    // 翻倍(1.4MB → ~2.5MB),每 3-15 秒一次的周期写都是主线程同步 stringify
    this.compact = compact;
    this._timer = null;
    this._dirty = false;
  }

  load() {
    try {
      if (existsSync(this.file)) {
        this.data = deepMerge(this.defaults, JSON.parse(readFileSync(this.file, 'utf-8')));
      }
    } catch (e) {
      console.error(`[store] load ${this.name} failed:`, e.message);
      // 损坏文件留档(抢救排查),而不是直接被下一次 save 覆盖丢失
      try { renameSync(this.file, this.file + '.corrupt-' + Date.now()); } catch { /* ignore */ }
      this.data = structuredClone(this.defaults);
    }
  }

  save() {
    try {
      mkdirSync(this.dir, { recursive: true });
      // 原子写:tmp 写入 + fsync 后才 rename 发布。仅 tmp+rename 时,rename 只保证
      // "名字"原子替换 —— tmp 内容若因进程硬杀/缓存丢失未落盘,会把全零文件发布出去
      // (v3.19→3.20 实锤发生过:config/stats 同时变全零)。fsync 后数据才允许见名。
      const tmp = this.file + '.tmp';
      const fd = openSync(tmp, 'w');
      try {
        writeSync(fd, this.compact ? JSON.stringify(this.data) : JSON.stringify(this.data, null, 1));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
      this._dirty = false;
    } catch (e) {
      console.error(`[store] save ${this.name} failed:`, e.message);
    }
  }

  // 防抖保存
  scheduleSave() {
    this._dirty = true;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.save(), 400);
  }

  // 仅标脏不排定时写:批量路径(扫描)自行在收尾 flushAll,避免每文件触发一次全量落盘
  markDirty() {
    this._dirty = true;
  }

  flushAll() {
    clearTimeout(this._timer);
    if (this._dirty) this.save();
  }
}

const stores = {};

export function initStores() {
  stores.config = new Store('config.json', {
    theme: 'dark',
    accentColor: 'galaxy',
    visualMode: 'particles',
    visualParams: { intensity: 1, speed: 1, c1: null, c2: null },
    visualPresets: [],
    render: { dpr: 'auto', antialias: true },
    wallEngine: { enabled: false },
    ffmpegPath: '',
    volume: 0.8,
    crossfade: 0,
    repeat: 'off', // off | all | one
    shuffle: false,
    sinkId: 'default', // 音频输出设备(设置页选择后持久化)
    sortBy: 'default', // 曲库排序偏好(默认/标题/时长/添加时间)
    eq: { enabled: false, preamp: 0, preset: 'flat', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    libraryFolders: [],
    session: { queue: [], index: -1, position: 0, name: '' },
    desktopLyrics: {
      visible: false, locked: false,
      x: 200, y: 700, w: 900, h: 170,
      fontSize: 34, color: '#7df9ff', stroke: true, dualLine: true, opacity: 0.92,
    },
    mini: { onTop: true },
    mainBounds: { x: null, y: null, width: null, height: null, maximized: false },
    favorites: [], // 收藏的曲目 id
    shortcuts: { mediaKeys: true },
    sleepTimer: { minutes: 0 },
    playbackRate: 1,
    customCovers: {},
    translation: { enabled: false, endpoint: '', model: '', keyEncrypted: '', targetLang: 'zh-CN' },
    update: { autoCheck: true, customUrl: '', skippedVersion: '', mirror: 'auto', preferredMirror: '' },
    serverPort: null, // 本地 HTTP 服务端口(固定以保持 origin 稳定,见 server.js)
  });
  stores.library = new Store('library.json', { tracks: {}, folders: [] }, { compact: true });
  stores.playlists = new Store('playlists.json', { lists: [] });
  stores.stats = new Store('stats.json', { tracks: {}, history: [] }, { compact: true });
  for (const s of Object.values(stores)) s.load();
  // 历史遗留清理:v3.18 前的窗口位置记忆键(mainBounds 的前身),mainBounds 已是唯一权威
  if ('mainWindow' in stores.config.data) {
    delete stores.config.data.mainWindow;
    stores.config.scheduleSave();
  }
}

export function getStore(name) {
  return stores[name];
}

export { stores };
