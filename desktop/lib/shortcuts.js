// 全局媒体键快捷键(MediaPlayPause / MediaNextTrack / MediaPreviousTrack)
import electron from 'electron';
const { globalShortcut, BrowserWindow } = electron;

let registered = false;

function broadcastCommand(cmd) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('player:command', { cmd });
  }
}

// register() 返回 false = 键位被其他程序占用:此前静默吞掉,用户以为生效了
function registerKey(accelerator) {
  try { return globalShortcut.register(accelerator, () => broadcastCommand(accelToCmd(accelerator))) === true; }
  catch { return false; }
}
function accelToCmd(accelerator) {
  return { MediaPlayPause: 'toggle', MediaNextTrack: 'next', MediaPreviousTrack: 'prev' }[accelerator];
}

export function applyMediaKeys(enabled) {
  try {
    if (enabled && !registered) {
      const results = {
        MediaPlayPause: registerKey('MediaPlayPause'),
        MediaNextTrack: registerKey('MediaNextTrack'),
        MediaPreviousTrack: registerKey('MediaPreviousTrack'),
      };
      registered = Object.values(results).some(Boolean);
      const failed = Object.entries(results).filter(([, ok]) => !ok).map(([k]) => k);
      if (failed.length) {
        console.warn('[shortcuts] register failed (occupied by other app):', failed.join(', '));
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send('shortcuts:failed', failed);
        }
      } else {
        console.log('[shortcuts] media keys registered');
      }
    } else if (!enabled && registered) {
      globalShortcut.unregister('MediaPlayPause');
      globalShortcut.unregister('MediaNextTrack');
      globalShortcut.unregister('MediaPreviousTrack');
      registered = false;
      console.log('[shortcuts] media keys unregistered');
    }
  } catch (e) {
    console.error('[shortcuts]', e.message);
  }
}

electron.app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
});
