// mpro:// 自定义协议:安全的本地音频/图片流(支持 Range,供 audio seek)
import electron from 'electron';
const { protocol } = electron;
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { normalize } from 'node:path';
import { isAllowedMediaPath } from './library.js';
import { getCoverDir } from './metadata.js';
import { transcodeToWav, isTranscodable, getTranscodeCacheDir } from './audio/transcode.js';

// 路径白名单:封面缓存目录 / 转码缓存目录 / 曲库文件夹 / 已索引文件,其余一律拒绝
// 先 normalize 消除 .. / . 段,字面量 ".." 无法借前缀检查穿越
function inAllowedScope(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\u0000')) return false;
  let clean;
  try { clean = normalize(filePath); } catch { return false; }
  if (clean.split(/[\\/]/).includes('..')) return false;
  const norm = clean.toLowerCase().replace(/[\\/]+$/, '');
  const coverDir = (getCoverDir() || '').toLowerCase();
  if (coverDir && norm.startsWith(coverDir.toLowerCase() + '\\')) return true;
  try {
    const cacheDir = (getTranscodeCacheDir() || '').toLowerCase();
    if (cacheDir && norm.startsWith(cacheDir + '\\')) return true;
  } catch { /* app not ready */ }
  return isAllowedMediaPath(clean);
}

const AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/ogg', '.webm': 'audio/webm', '.weba': 'audio/webm',
  '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
};
const IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const ALLOWED = new Set([...Object.keys(AUDIO_MIME), ...Object.keys(IMAGE_MIME)]);

export function registerProtocolHandler() {
  try {
    protocol.handle('mpro', async (request) => {
      let filePath = '';
      try {
        const u = new URL(request.url);
        // searchParams.get 已解码一次,不能再 decode(含 % 的路径会被二次解码或抛 URI malformed)
        const qp = u.searchParams.get('path');
        const raw = qp != null ? qp : decodeURIComponent(u.pathname.replace(/^\/+/, ''));
        filePath = raw.replace(/\//g, '\\');

        let ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
        // 越界校验必须先于转码:isTranscodable 只看扩展名,若先转码,曲库外任意
        // .ape/.dsf 都会被 ffmpeg 处理并把产物写进缓存目录(转码后 filePath 指向
        // 缓存、必然通过校验)→ 白名单承诺被绕过。注意 .ape/.dsf 不在 ALLOWED 里
        // (原设计靠转码成 .wav 再过白名单),扩展名门只拦"既不认识也不可转码"的格式
        if (!ALLOWED.has(ext) && !isTranscodable(filePath)) {
          return new Response('forbidden ext: ' + ext, { status: 403 });
        }
        if (!inAllowedScope(filePath)) {
          return new Response('path outside library scope', { status: 403 });
        }
        // APE/DSD:转码为缓存 WAV 后流式播放(失败给出可读错误,由渲染端 toast)
        if (isTranscodable(filePath)) {
          try {
            const r = await transcodeToWav(filePath, ext);
            if (!r) return new Response('transcode unsupported', { status: 415 });
            filePath = r.wavPath;
            ext = '.wav';
          } catch (e) {
            return new Response(JSON.stringify({ transcodeError: e.message }), { status: 422, headers: { 'Content-Type': 'application/json' } });
          }
        }

        const info = await stat(filePath).catch(() => null);
        if (!info || !info.isFile()) {
          return new Response('not found: ' + filePath, { status: 404 });
        }

        const mime = AUDIO_MIME[ext] || IMAGE_MIME[ext];
        const range = request.headers.get('range');
        if (range) {
          const m = /bytes=(\d*)-(\d*)/.exec(range);
          let start = m && m[1] ? parseInt(m[1], 10) : 0;
          let end = m && m[2] ? parseInt(m[2], 10) : info.size - 1;
          // 后缀 Range(bytes=-N):最后 N 字节(此前被解释成 0-N,语义错误)
          if (m && !m[1] && m[2]) {
            const suffix = parseInt(m[2], 10);
            start = Math.max(0, info.size - suffix);
            end = info.size - 1;
          }
          if (start >= info.size) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
          }
          end = Math.min(end, info.size - 1);
          // 畸形 Range(end < start):按规范返回 416,避免 Content-Length 为负
          if (end < start) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
          }
          const stream = createReadStream(filePath, { start, end });
          // 文件在 stat 与流打开之间被删/占用:吞掉异常避免 uncaughtException,但要留痕便于排障
          stream.on('error', (e2) => console.warn('[protocol] stream error:', e2.code || e2.message, filePath));
          return new Response(Readable.toWeb(stream), {
            status: 206,
            headers: {
              'Content-Type': mime,
              'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${info.size}`,
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
            },
          });
        }
        const stream = createReadStream(filePath);
        stream.on('error', (e2) => console.warn('[protocol] stream error:', e2.code || e2.message, filePath));
        return new Response(Readable.toWeb(stream), {
          status: 200,
          headers: {
            'Content-Type': mime, 'Content-Length': String(info.size),
            'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*',
          },
        });
      } catch (e) {
        console.error('[protocol] handler error:', e.message, filePath);
        return new Response('error: ' + e.message, { status: 500 });
      }
    });
    console.log('[protocol] mpro handler registered, handled =', protocol.isProtocolHandled ? protocol.isProtocolHandled('mpro') : 'n/a');
  } catch (e) {
    console.error('[protocol] register failed:', e);
  }
}

export function mediaUrl(filePath) {
  return `mpro://media/?path=${encodeURIComponent(filePath)}`;
}
