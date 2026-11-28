// window.mpro API 封装
export const api = window.mpro;

// preload 失效(路径/异常)时不再静默白屏:给出可见诊断后中止模块图
if (!api) {
  document.body.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100vh;color:#f0b5bb;font:600 15px sans-serif">预加载脚本(preload)未能初始化 — 应用无法启动。请检查安装完整性或重新安装。</div>';
  throw new Error('window.mpro is unavailable: preload failed to initialize');
}

export const appInfo = await api.invoke('app:info');

export function mediaUrl(path) {
  return `mpro://media/?path=${encodeURIComponent(path)}`;
}

// track.cover 由主进程保存为封面缓存的绝对路径
export function coverUrl(track) {
  return track && track.cover ? mediaUrl(track.cover) : null;
}

// 小尺寸展示用缩略(96px,列表/播放条);无缩略回退原图
export function thumbUrl(track) {
  if (track && track.thumb) return mediaUrl(track.thumb);
  return coverUrl(track);
}

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  // 超过 100 分钟(总时长统计场景):显示小时/分钟,避免 5350:31 这类可读性差的输出
  if (m >= 100) {
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return h > 0 ? `${h} 小时 ${mm} 分` : `${m} 分钟`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function toast(msg, ms = 2600, icon = null) {
  const wrap = document.getElementById('toast-wrap');
  const el = document.createElement('div');
  el.className = 'toast' + (icon === 'success' ? ' success' : '');
  el.innerHTML = icon
    ? `<svg viewBox="0 0 24 24" class="ico">${icon === 'success' ? '<path d="M20 6L9 17l-5-5"/>' : '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'}</svg><span></span>`
    : '<span></span>';
  el.querySelector('span').textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 320);
  }, ms);
}
