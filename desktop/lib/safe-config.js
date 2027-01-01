// 设置值的入参校验。config:set / 备份恢复 / 翻译设置的写入方都是渲染端上下文
// (同源 iframe 也能经 window.parent 调到同一个桥),这里是不信任渲染端的唯一边界:
// URL / 路径 / 镜像类设置只接受合法形态,其余字段一律剥离并留痕
import { isAbsolute } from 'node:path';

// 国内镜像(代理 GitHub Releases 资产,含 latest.yml)
export const MIRRORS = ['https://ghfast.top/', 'https://gh-proxy.com/', 'https://gh.llkk.cc/'];
const MIRROR_MODES = new Set(['auto', 'direct', 'off']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// 允许的远端地址:https 任意主机;http 仅限本机回环(本地镜像 / mock 服务)
export function isSafeUrl(u) {
  if (typeof u !== 'string' || !u || u.length > 2048 || /\s/.test(u)) return false;
  let p;
  try { p = new URL(u); } catch { return false; }
  if (p.username || p.password) return false;
  if (p.protocol === 'https:') return true;
  return p.protocol === 'http:' && LOOPBACK.has(p.hostname);
}

// ffmpeg 路径:空(自动探测)或可执行文件的绝对路径。spawn 不经 shell,Windows 上只有 .exe 跑得起来
export function sanitizeFfmpegPath(p) {
  const ok = typeof p === 'string' && (p === '' || (isAbsolute(p) && /\.exe$/i.test(p) && !/[\0\r\n]/.test(p)));
  return ok ? p : null;
}

// 更新设置:只接受已知字段;更新源须为合法地址,镜像须是内置模式或内置镜像。
// 无效字段被剥离 —— 应用未做代码签名,安装包没有发布者校验,更新源等于任意代码执行入口
export function sanitizeUpdate(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  if (typeof patch.autoCheck === 'boolean') out.autoCheck = patch.autoCheck;
  if (typeof patch.skippedVersion === 'string' && patch.skippedVersion.length <= 32) out.skippedVersion = patch.skippedVersion;
  const custom = typeof patch.customUrl === 'string' ? patch.customUrl.trim() : null;
  if (custom !== null && (custom === '' || isSafeUrl(custom))) out.customUrl = custom;
  const mirror = typeof patch.mirror === 'string' ? patch.mirror : null;
  if (mirror !== null && (MIRROR_MODES.has(mirror) || MIRRORS.includes(mirror))) out.mirror = mirror;
  const pref = typeof patch.preferredMirror === 'string' ? patch.preferredMirror : null;
  if (pref !== null && (pref === '' || MIRRORS.includes(pref))) out.preferredMirror = pref;
  const dropped = Object.keys(patch).filter((k) => !has(out, k));
  if (dropped.length) console.warn('[config] update settings rejected:', dropped.join(', '));
  return out;
}
