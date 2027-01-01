// 整机备份导出/恢复(曲库索引 + 歌单 + 统计 + 设置,不含音频文件)
import electron from 'electron';
const { dialog, app } = electron;
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { getStore, stores, deepMerge } from './store.js';
import { reloadLibraryIndex } from './library.js';
import { isSafeUrl, sanitizeFfmpegPath } from './safe-config.js';

const SCHEMA = 1;

export async function exportBackup(parentWin) {
  const r = await dialog.showSaveDialog(parentWin, {
    title: '导出整机备份',
    defaultPath: `mineradio-backup-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: 'Mineradio pro 备份', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePath) return null;

  const config = { ...getStore('config').data };
  delete config.session; // 会话状态不入备份
  const payload = {
    app: 'mineradio-pro',
    schema: SCHEMA,
    exportedAt: new Date().toISOString(),
    config,
    library: stores.library.data,
    playlists: stores.playlists.data,
    stats: stores.stats.data,
  };
  // 异步写:大曲库含歌词全文可达数十 MB,同步写冻结主进程(设置页调用链无 catch)
  await writeFile(r.filePath, JSON.stringify(payload));
  return r.filePath;
}

// 恢复:整体替换数据并重启应用生效
export async function importBackup(parentWin) {
  const r = await dialog.showOpenDialog(parentWin, {
    title: '恢复整机备份',
    filters: [{ name: 'Mineradio pro 备份', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, reason: 'canceled' };

  let payload;
  try {
    payload = JSON.parse(readFileSync(r.filePaths[0], 'utf-8'));
  } catch {
    return { ok: false, reason: '文件不是有效的 JSON 备份' };
  }
  if (payload.app !== 'mineradio-pro' || !Number.isInteger(payload.schema) || payload.schema < 1) {
    return { ok: false, reason: '这不是 Mineradio pro 的备份文件' };
  }
  if (payload.schema > SCHEMA) {
    return { ok: false, reason: '备份来自更新版本的应用,请先升级' };
  }

  // 以当前版本的 defaults 打底,再覆盖备份值:旧版本备份缺新键时保证结构完整
  // 结构白名单校验:畸形/恶意备份不得把任意 JSON 塞进索引
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (payload.library && isObj(payload.library.tracks)) {
    const lib = Object.assign(structuredClone(stores.library.defaults), payload.library);
    lib.tracks = Object.fromEntries(Object.entries(payload.library.tracks)
      .filter(([, t]) => isObj(t) && typeof t.path === 'string'));
    lib.folders = Array.isArray(payload.library.folders)
      ? payload.library.folders.filter((f) => typeof f === 'string') : [];
    stores.library.data = lib;
  }
  if (payload.playlists && Array.isArray(payload.playlists.lists)) {
    const pls = Object.assign(structuredClone(stores.playlists.defaults), payload.playlists);
    pls.lists = pls.lists.filter((l) => isObj(l) && Array.isArray(l.trackIds));
    stores.playlists.data = pls;
  }
  if (payload.stats && isObj(payload.stats.tracks)) {
    const st = Object.assign(structuredClone(stores.stats.defaults), payload.stats);
    st.tracks = Object.fromEntries(Object.entries(payload.stats.tracks).filter(([, v]) => isObj(v)));
    st.history = Array.isArray(payload.stats.history) ? payload.stats.history.filter((h) => isObj(h) && typeof h.id === 'string') : [];
    stores.stats.data = st;
  }
  if (payload.config && isObj(payload.config)) {
    // 以下设置不取自备份文件(备份可能来自别人的机器或被改过),从传入副本里摘掉,
    // 再由深合并用当前值补齐 —— 旧备份缺的键(含嵌套)则由默认值补齐(与 Store.load 同一套合并):
    // · 更新设置整体保留当前值 —— 此前只保留 customUrl / skippedVersion,镜像策略却直接
    //   采用备份值,与注释"保留当前更新源配置"的意图相反
    // · serverPort / session 属于本机运行态(导出时就不写入 session,恢复时同样不采用)
    // · ffmpeg 路径须是绝对 .exe 路径;翻译端点不安全时整段回默认
    // 合法的翻译设置此前被原样采用,旧备份缺的新键(如 targetLang)不会补齐 —— 现在一并走深合并
    const live = stores.config.data;
    const incoming = { ...payload.config };
    delete incoming.update; delete incoming.serverPort; delete incoming.session;
    if (!isObj(incoming.translation) || (incoming.translation.endpoint && !isSafeUrl(incoming.translation.endpoint))) delete incoming.translation;
    incoming.ffmpegPath = sanitizeFfmpegPath(payload.config.ffmpegPath) ?? '';
    const merged = deepMerge(structuredClone(stores.config.defaults), incoming);
    merged.update = { ...(live.update || {}) };
    merged.serverPort = live.serverPort ?? null;
    merged.session = live.session ?? merged.session;
    stores.config.data = merged;
  }
  // 整体替换了 .data 引用,_dirty 仍为 false,flushAll 不会写盘 → 必须显式落盘,
  // 否则 1.5s 后的 relaunch 会带着旧 JSON 重启,恢复内容静默回滚
  for (const s of Object.values(stores)) s.save();
  // 内存态即时重建:library.js 的 tracks Map 与 watcher 此前仍是恢复前的数据,
  // 恢复与重启窗口期内任何写盘事件都会把旧内存态写回新 JSON(relaunch 仅作 UI 兜底)
  try { await reloadLibraryIndex(); } catch (e) { console.error('[backup] reload failed:', e.message); }

  return { ok: true, restart: true };
}

export function relaunchApp() {
  app.relaunch();
  app.exit(0);
}
