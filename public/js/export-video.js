// 视频导出:可视化 + 当前歌词行 + 音频 → WebM(MediaRecorder)
// 绑定 window.__exportVideo(lyricsViewInstance) 由歌词视图调用
import { player } from './player.js';
import { toast, api, coverUrl } from './api.js';

let exporting = false;

// 导出用全尺寸封面:#pb-cover 是 96px 缩略(展示位仅 58px),放大画到 120px 会糊
let expCover = null;
let expCoverFor = null;
function exportCover() {
  const id = player.current?.id || null;
  if (expCoverFor !== id) {
    expCoverFor = id;
    const src = player.current ? coverUrl(player.current) : '';
    expCover = src ? new Image() : null;
    if (expCover) expCover.src = src;
  }
  return expCover && expCover.complete && expCover.naturalWidth ? expCover : null;
}

function pickMime() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const m of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

export function startExport(lv) {
  if (exporting) { toast('已有导出任务进行中'); return; }
  if (!player.current) { toast('先播放一首歌,再导出视频'); return; }
  const W = 1280, H = 720;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const c2d = canvas.getContext('2d');

  const videoStream = canvas.captureStream(30);
  const audioStream = player.getAudioStream();
  const stream = new MediaStream([...videoStream.getVideoTracks(), ...audioStream.getAudioTracks()]);
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

  let raf = 0;
  const startedAt = performance.now();
  const track = player.current;
  const EMPTY_SPEC = new Uint8Array(256); // spec 为 null 时的复用空缓冲(此前每帧分配)
  // 主题色 250ms 缓存(与 visual-modes accentColors 同款;60fps getComputedStyle 是逐帧强制样式解析)
  let accentCache = { at: 0, ca: '124,92,255', cb: '53,224,255' };

  const drawFrame = () => {
    const spec = player.getSpectrum() || EMPTY_SPEC;
    // 背景
    const bg = c2d.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#141225');
    bg.addColorStop(1, '#0b0d14');
    c2d.fillStyle = bg;
    c2d.fillRect(0, 0, W, H);
    // 频谱柱(底部)
    const bars = 72;
    const bw = W / bars;
    const now = performance.now();
    if (now - accentCache.at > 250) {
      const cs = getComputedStyle(document.documentElement);
      accentCache = {
        at: now,
        ca: (cs.getPropertyValue('--accent-rgb') || '124,92,255').trim(),
        cb: (cs.getPropertyValue('--accent2-rgb') || '53,224,255').trim(),
      };
    }
    const ca = accentCache.ca, cb = accentCache.cb;
    for (let i = 0; i < bars; i++) {
      const idx = Math.floor(Math.pow(i / bars, 1.5) * spec.length * 0.7);
      const v = Math.pow(spec[idx] / 255, 1.15);
      const bh = v * H * 0.28;
      const GR = c2d.createLinearGradient(0, H - bh, 0, H);
      GR.addColorStop(0, `rgba(${cb}, .9)`);
      GR.addColorStop(1, `rgba(${ca}, .5)`);
      c2d.fillStyle = GR;
      c2d.fillRect(i * bw + 1, H - bh, bw - 2, bh);
    }
    // 封面(左下角圆角):全尺寸封面优先,尚未加载完成时退回播放条缩略
    const coverImg = exportCover() || document.getElementById('pb-cover');
    if (coverImg && coverImg.complete && coverImg.naturalWidth) {
      const s = 120, x = 40, y = H - s - 40;
      c2d.save();
      c2d.beginPath();
      const r = 14;
      c2d.moveTo(x + r, y);
      c2d.arcTo(x + s, y, x + s, y + s, r);
      c2d.arcTo(x + s, y + s, x, y + s, r);
      c2d.arcTo(x, y + s, x, y, r);
      c2d.arcTo(x, y, x + s, y, r);
      c2d.closePath();
      c2d.clip();
      c2d.drawImage(coverImg, x, y, s, s);
      c2d.restore();
    }
    // 当前歌词行(居中大字,逐字进度)
    const ls = lv.getLyricState();
    const pos = player.position;
    if (ls.text) {
      c2d.font = '700 52px "Segoe UI", "Microsoft YaHei", sans-serif';
      c2d.textAlign = 'center';
      c2d.textBaseline = 'middle';
      const cy = H * 0.42;
      if (ls.words && ls.words.length) {
        // 逐字渐变
        let cx = W / 2 - (c2d.measureText(ls.words.map(w => w.text).join('')).width / 2);
        c2d.textAlign = 'left';
        for (const w of ls.words) {
          const done = pos >= w.t0;
          c2d.fillStyle = done ? '#ffffff' : 'rgba(255,255,255,.38)';
          c2d.shadowColor = 'rgba(124,92,255,.6)';
          c2d.shadowBlur = done ? 18 : 0;
          c2d.fillText(w.text, cx, cy);
          cx += c2d.measureText(w.text).width;
        }
        c2d.shadowBlur = 0;
      } else {
        c2d.shadowColor = 'rgba(53,224,255,.55)';
        c2d.shadowBlur = 22;
        c2d.fillStyle = '#ffffff';
        c2d.fillText(ls.text, W / 2, cy);
        c2d.shadowBlur = 0;
      }
      // 曲目信息
      c2d.font = '600 20px "Segoe UI", "Microsoft YaHei", sans-serif';
      c2d.fillStyle = 'rgba(255,255,255,.62)';
      c2d.textAlign = 'center';
      c2d.fillText(`${track.title} — ${track.artist}`, W / 2, cy + 64);
    }
    // 录制指示
    const secs = Math.floor((performance.now() - startedAt) / 1000);
    c2d.fillStyle = '#ff5d7a';
    c2d.beginPath();
    c2d.arc(W - 36, 34, 7, 0, Math.PI * 2);
    c2d.fill();
    c2d.font = '600 14px sans-serif';
    c2d.fillStyle = 'rgba(255,255,255,.8)';
    c2d.textAlign = 'left';
    c2d.fillText(`REC ${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`, W - 26, 39);
    raf = requestAnimationFrame(drawFrame);
  };

  // 导出按钮(歌词视图工具栏)复位:按钮点击行为统一由歌词视图的单入口 onclick 管理
  // (按 __exportActive 分流启动/停止),本模块只切换文案,不再叠加 onclick 造成双触发
  const restoreBtn = () => {
    const btn = document.getElementById('lv-export');
    if (btn && btn.isConnected) btn.textContent = '▣ 导出视频';
  };

  const stop = (auto) => {
    cancelAnimationFrame(raf);
    clearInterval(checkEnd);
    unregTrack?.(); unregQueueEnd?.();
    try { if (rec.state !== 'inactive') rec.stop(); }
    catch { finish(); } // stop 抛错时 onstop 不会触发,不兜底 finish 会永久卡死导出状态
  };

  exporting = true;
  window.__exportActive = true; // 歌词视图关闭时据此先停止导出,避免停止按钮随视图销毁
  // 按钮进入"停止导出"态(点击行为由歌词视图单入口按 __exportActive 分流)
  const startBtn = document.getElementById('lv-export');
  if (startBtn) startBtn.textContent = '■ 停止导出';

  // 曲目结束/切歌/队列自然结束自动停止
  let unregTrack = null;
  let unregQueueEnd = null;
  const onTrackChange = () => setTimeout(() => stop(true), 300);
  unregTrack = player.on('track', onTrackChange);
  unregQueueEnd = player.on('queueend', onTrackChange);

  // 兜底巡检:暂停在曲尾、repeat one 循环回绕等没有专一事件的结束形态
  let lastPos = 0;
  const checkEnd = setInterval(() => {
    if (!exporting) { clearInterval(checkEnd); return; }
    if (!player.playing && player.position >= (player.duration || 0) - 0.2 && player.duration > 0) {
      clearInterval(checkEnd);
      stop(true);
      return;
    }
    // repeat one:曲目回绕(位置突然倒退且上一位置已过半)视为一轮结束
    if (player.repeat === 'one' && lastPos > (player.duration || 0) * 0.5 && player.position + 1.5 < lastPos) {
      clearInterval(checkEnd);
      stop(true);
      return;
    }
    lastPos = player.position;
  }, 500);

  const finish = () => {
    exporting = false;
    window.__exportActive = false;
    restoreBtn();
  };

  let recErrSeen = null;
  rec.onerror = (e) => {
    recErrSeen = String(e.error?.message || e.error).slice(0, 200);
    console.error('[export] recorder error:', recErrSeen);
    cancelAnimationFrame(raf);
    clearInterval(checkEnd);
    unregTrack?.(); unregQueueEnd?.();
    finish();
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    toast('录制出错,导出中止', 4000);
  };

  rec.onstop = async () => {
    finish();
    unregTrack?.(); unregQueueEnd?.();
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    const blob = new Blob(chunks, { type: mime || 'video/webm' });
    console.log('[export] stopped. chunks:', chunks.length, 'bytes:', blob.size, 'mime:', mime || 'default', 'recErrorSeen:', recErrSeen);
    chunks.length = 0; // 尽早释放:blob 已持有数据,不再叠加一份
    // 最小尺寸哨兵:几字节的"成品"(窗口被遮挡时仅采集到极少量数据)不再写出损坏文件
    if (blob.size < 1024) { toast('录制内容过短,导出失败(窗口被遮挡时视频帧不采集,请在可见窗口录制)', 6000); return; }
    // blob → Uint8Array(结构化克隆过 IPC,无 base64 的 33% 膨胀与 dataURL 字符串副本)
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const filename = `Mineradio-${track.title || 'video'}-${new Date().toISOString().slice(0, 10)}.webm`;
    try {
      const r = await api.invoke('export:saveVideo', bytes, filename);
      toast(r.ok ? `视频已保存:${r.path}` : `导出失败:${r.reason}`, 6000, r.ok ? 'success' : null);
    } catch (err) {
      toast('导出失败:' + (err?.message || err), 6000);
    }
  };

  try {
    rec.start(1000);
  } catch (e) {
    // start 抛错(格式/流异常)时 exporting 永久为 true,后续导出全被"已有任务"拦截
    cancelAnimationFrame(raf);
    clearInterval(checkEnd);
    unregTrack?.(); unregQueueEnd?.();
    finish();
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    restoreBtn();
    toast('录制启动失败:' + (e?.message || e), 5000);
    return;
  }
  drawFrame();
  toast(`开始导出视频(录制中,曲目结束自动保存)…`, 4500);

  // 手动停止入口(歌词视图「■ 停止导出」/ 视图关闭时调用)
  window.__stopExport = () => stop(false);
}
window.__exportVideo = startExport;
