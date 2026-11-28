// 歌单 CRUD(入参均来自渲染层,统一做类型守卫)
import { randomUUID } from 'node:crypto';
import { getStore } from './store.js';

const strIds = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === 'string') : []);

export function listPlaylists() {
  return getStore('playlists').data.lists || [];
}

export function createPlaylist(name, trackIds = []) {
  const store = getStore('playlists');
  const list = {
    id: randomUUID().slice(0, 8),
    name: String(name || '').trim().slice(0, 200) || '未命名歌单',
    trackIds: strIds(trackIds),
    createdAt: Date.now(),
  };
  (store.data.lists = store.data.lists || []).push(list);
  store.scheduleSave();
  return list;
}

export function renamePlaylist(id, name) {
  const list = getStore('playlists').data.lists.find((l) => l.id === id);
  if (list) { list.name = String(name || '').trim().slice(0, 200) || list.name; getStore('playlists').scheduleSave(); }
  return list || null;
}

export function removePlaylist(id) {
  const store = getStore('playlists');
  store.data.lists = (store.data.lists || []).filter((l) => l.id !== id);
  store.scheduleSave();
  return true;
}

export function addToPlaylist(id, trackIds) {
  const list = getStore('playlists').data.lists.find((l) => l.id === id);
  if (!list) return null;
  for (const tid of strIds(trackIds)) if (!list.trackIds.includes(tid)) list.trackIds.push(tid);
  getStore('playlists').scheduleSave();
  return list;
}

export function removeFromPlaylist(id, trackId) {
  const list = getStore('playlists').data.lists.find((l) => l.id === id);
  if (!list) return null;
  list.trackIds = list.trackIds.filter((t) => t !== trackId);
  getStore('playlists').scheduleSave();
  return list;
}

export function reorderPlaylist(id, trackIds) {
  const list = getStore('playlists').data.lists.find((l) => l.id === id);
  if (!list) return null;
  const ids = strIds(trackIds);
  if (ids.length) list.trackIds = ids;
  getStore('playlists').scheduleSave();
  return list;
}
