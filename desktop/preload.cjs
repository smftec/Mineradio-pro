// preload:安全的 IPC 桥(CommonJS)
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE_CHANNELS = new Set([
  'app:info',
  'lib:pickFolder', 'lib:pickFiles', 'lib:addFolder', 'lib:addFiles',
  'lib:getAll', 'lib:getFolders', 'lib:dropImport', 'lib:removeFolder', 'lib:rescan', 'lib:reveal', 'lib:pickCover',
  'lyrics:get', 'player:getState',
  'pl:list', 'pl:create', 'pl:rename', 'pl:remove', 'pl:addTracks', 'pl:removeTrack', 'pl:reorder',
  'stats:record', 'stats:progress', 'stats:position', 'stats:all', 'stats:clearHistory', 'stats:reset',
  'config:get', 'config:set', 'app:setLoginItem', 'app:getLoginItem',
  'fav:toggle', 'shortcuts:setMediaKeys', 'backup:export', 'backup:import', 'backup:relaunch',
  'wallpaper:mount', 'wallpaper:unmount', 'wallpaper:isMounted', 'wallpaper:diag',
  'we:detect', 'we:export', 'we:openProjects', 'preset:save', 'preset:load',
  'translation:getConfig', 'translation:set', 'translation:test', 'translation:translate', 'app:checkFfmpeg', 'export:saveVideo', 'cover:custom', 'cover:customRemove',
  'update:check', 'update:download', 'update:install', 'update:skip', 'update:openReleases',
]);

const ON_CHANNELS = new Set([
  'library:scan-progress', 'library:changed', 'library:updated', 'library:removed', 'library:foldersOffline', 'library:foldersOnline',
  'win:maximized', 'pl:changed',
  'update:event', 'dl:lockChanged', 'dl:configChanged', 'shortcuts:failed',
  'player:state', 'player:tick', 'player:command', 'mini:collapsed', 'player:spec', 'wallpaper:config', 'wallpaper:state',
]);

contextBridge.exposeInMainWorld('mpro', {
  invoke(channel, ...args) {
    if (!INVOKE_CHANNELS.has(channel)) return Promise.reject(new Error('channel not allowed: ' + channel));
    return ipcRenderer.invoke(channel, ...args);
  },
  send(channel, ...args) {
    if (!['player:state', 'player:tick', 'player:spec', 'player:command', 'win:minimize', 'win:maximize', 'win:close',
      'mini:open', 'mini:setOnTop', 'mini:restore', 'mini:collapse', 'mini:expand',
      'dl:show', 'dl:hide', 'dl:lock', 'dl:config'].includes(channel)) {
      throw new Error('channel not allowed: ' + channel);
    }
    ipcRenderer.send(channel, ...args);
  },
  on(channel, callback) {
    if (!ON_CHANNELS.has(channel)) return () => {};
    const handler = (_e, data) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  // File 对象 → 绝对路径(Folia 子界面的「导入音乐文件」走 <input type=file>)
  getPathForFile(file) {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
});
