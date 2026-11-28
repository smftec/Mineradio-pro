// 播放统计 + 最近播放历史
import { getStore } from './store.js';

// trackId 以渲染层输入作对象键:必须是 16 位十六进制(库内 id 格式),
// 拒绝 __proto__ / constructor 等危险键造成主进程原型污染
const TRACK_ID_RE = /^[0-9a-f]{16}$/;
function validId(trackId) {
  return typeof trackId === 'string' && TRACK_ID_RE.test(trackId);
}

export function recordPlay(trackId, { seconds = 0, completed = false } = {}) {
  if (!validId(trackId)) return null;
  const store = getStore('stats');
  const t = (store.data.tracks[trackId] ||= { plays: 0, seconds: 0, completed: 0, lastPlayed: 0 });
  t.plays += 1;
  t.seconds += Math.round(seconds);
  if (completed) t.completed += 1;
  t.lastPlayed = Date.now();
  store.data.history.unshift({ id: trackId, at: t.lastPlayed });
  if (store.data.history.length > 2000) store.data.history.length = 2000;
  store.scheduleSave();
  return t;
}

export function updateProgress(trackId, position) {
  if (!validId(trackId)) return;
  const store = getStore('stats');
  // 无条目也创建:首次播放(尚未切歌/播完)也要能断点续播
  const t = (store.data.tracks[trackId] ||= { plays: 0, seconds: 0, completed: 0, lastPlayed: 0 });
  t.lastPosition = Math.floor(Number(position) || 0);
  store.scheduleSave();
}

// 查询单曲上次播放位置(断点续播,避免全量传输)
export function getPosition(trackId) {
  if (!validId(trackId)) return { lastPosition: 0 };
  const t = getStore('stats').data.tracks[trackId];
  return { lastPosition: t?.lastPosition || 0 };
}

export function allStats() {
  return getStore('stats').data;
}

export function clearHistory() {
  const store = getStore('stats');
  store.data.history = [];
  store.scheduleSave();
  return true;
}

export function resetStats() {
  const store = getStore('stats');
  store.data = { tracks: {}, history: [] };
  store.scheduleSave();
  return true;
}
