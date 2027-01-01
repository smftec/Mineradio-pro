// window.mpro API 封装
export const api = window.mpro;

// preload 失效(路径/异常)时不再静默白屏:给出可见诊断后中止模块图
if (!api) {
  document.body.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100vh;color:#f0b5bb;font:600 15px sans-serif">预加载脚本(preload)未能初始化 — 应用无法启动。请检查安装完整性或重新安装。</div>';
  throw new Error('window.mpro is unavailable: preload failed to initialize');
}

// app:info 顶层 await 兜底:handler reject 会让整个模块图加载失败 → 静默白屏,
// 连 preload 诊断文案都没有。降级继续运行,版本号显示为未知。
export let appInfo;
try {
  appInfo = await api.invoke('app:info');
} catch (e) {
  console.error('[api] app:info failed:', e);
  appInfo = { version: '?', platform: 'unknown', packaged: false, degraded: true };
}

export function mediaUrl(path) {
  // 单引号一并转成 %27:这个 URL 还会被写进 CSS 的 url('...')(详情页与歌词视图的背景模糊),
  // 路径里的撇号会提前结束 CSS 字符串,整条声明失效;协议侧 searchParams 解码时 %27 还原为撇号
  return `mpro://media/?path=${encodeURIComponent(path).replace(/'/g, '%27')}`;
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
  const now = Date.now();
  // 同文案 500ms 内去重:批量坏文件逐首跳过时不再堆叠重复提示
  if (msg === toast._lastMsg && now - toast._lastAt < 500) { toast._lastAt = now; return; }
  toast._lastMsg = msg;
  toast._lastAt = now;
  // 上限 4 条:更早的立即移除,不无限堆叠
  while (wrap.children.length >= 4) wrap.firstElementChild.remove();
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

// 通用确认弹窗:返回 Promise<boolean>。用于不可撤销的批量操作(清空队列 / 清空记录 / 移除文件夹),
// 这些此前都是一击即执行。Esc 与点击遮罩 = 取消;关闭后焦点归还触发元素
export function confirmDialog({ title, message, okText = '确定', danger = true }) {
  return new Promise((resolve) => {
    const prev = document.activeElement;
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = `<div class="modal" role="alertdialog" aria-modal="true">
      <h3>${esc(title)}</h3>
      <p style="margin:0 0 14px;color:var(--faint);font-size:13px">${message}</p>
      <div class="modal-actions">
        <button class="btn" data-act="cancel">取消</button>
        <button class="btn ${danger ? 'danger' : 'primary'}" data-act="ok">${esc(okText)}</button>
      </div></div>`;
    document.body.appendChild(mask);
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      if (prev && typeof prev.focus === 'function' && prev.isConnected) prev.focus();
      resolve(v);
    };
    // 捕获阶段截获 Esc:全局快捷键里的"移除 .modal-mask"只会摘 DOM,不会结算本 Promise
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      done(false);
    };
    document.addEventListener('keydown', onKey, true);
    mask.addEventListener('click', (e) => {
      if (e.target === mask) { done(false); return; }
      const act = e.target.closest('button')?.dataset.act;
      if (act) done(act === 'ok');
    });
    // 危险操作默认聚焦"取消":顺手按 Enter 不会直接执行
    (mask.querySelector(danger ? '[data-act="cancel"]' : '[data-act="ok"]') || mask.querySelector('button'))?.focus();
  });
}
