// 转码管道:.ape(系统 ffmpeg)/ .dsf(自研解码,worker 线程)→ WAV 缓存 → 协议流式播放
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, existsSync, statSync, readdirSync, unlinkSync, renameSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { app } from 'electron';
import { getStore } from '../store.js';
import { dsfToWav } from './dsf-decoder.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DSF_SIZE_LIMIT = 512 * 1024 * 1024;

const SUPPORTED_TRANSCODE = new Set(['.ape', '.dsf']);
let ffmpegPath = null;
let ffmpegChecked = false;
let ffmpegPromise = null;
let ffmpegGen = 0; // 探测代次:reset 后旧探测的 finally 不得写回新状态(否则拿到 reset 前的旧路径)

export function isTranscodable(filePath) {
  return SUPPORTED_TRANSCODE.has(filePath.slice(filePath.lastIndexOf('.')).toLowerCase());
}

export function resetFfmpegCache() {
  ffmpegGen++;
  ffmpegChecked = false;
  ffmpegPath = null;
  ffmpegPromise = null;
}

// 单个二进制可用性探测(异步):spawnSync 版本会冻结主进程最长 10 秒
function probeBin(bin) {
  return new Promise((resolve) => {
    try {
      const proc = spawn(bin, ['-version'], { windowsHide: true, timeout: 5000 });
      proc.on('exit', (code) => resolve(code === 0));
      proc.on('error', () => resolve(false));
    } catch { resolve(false); }
  });
}

// ffmpeg 探测(异步):设置中自定义路径优先;并发调用共享同一次探测
export async function detectFfmpeg() {
  if (ffmpegChecked) return ffmpegPath;
  const gen = ffmpegGen;
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      const custom = getStore('config').data.ffmpegPath;
      if (custom && await probeBin(custom)) return custom;
      if (await probeBin('ffmpeg')) return 'ffmpeg';
      return null;
    })().then((p) => {
      // 代次校验:reset 后旧探测作废,不写回(checkFfmpeg = reset + await,此窗口真实存在)
      if (gen === ffmpegGen) { ffmpegPath = p; ffmpegChecked = true; }
      return p;
    }).finally(() => {
      if (gen === ffmpegGen) ffmpegPromise = null;
    });
  }
  return ffmpegPromise;
}

let _cacheDir = null;
function cacheDir() {
  if (!_cacheDir) {
    _cacheDir = join(app.getPath('userData'), 'transcode-cache');
    mkdirSync(_cacheDir, { recursive: true });
  }
  return _cacheDir;
}

// 供协议白名单放行转码缓存 WAV
export function getTranscodeCacheDir() { return cacheDir(); }

function cachePath(filePath) {
  const hash = createHash('md5').update(filePath.toLowerCase()).digest('hex').slice(0, 16);
  return join(cacheDir(), hash + '.wav');
}

// 缓存上限(600MB),超出清最旧;节流:seek 高频触发时不必每次全目录扫描
let lastPrune = 0;
function pruneCache() {
  const now = Date.now();
  if (now - lastPrune < 30_000) return;
  lastPrune = now;
  try {
    const dir = cacheDir();
    // 先清理崩溃残留的 .tmp(转码中断孤儿文件)
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.tmp')) {
        try { unlinkSync(join(dir, f)); } catch { /* ignore */ }
      }
    }
    const files = readdirSync(dir).filter((f) => f.endsWith('.wav'))
      // 跳过 in-flight 正在生成的目标文件:rename 前被 prune 删掉会让 seek 后拿到旧句柄
      .filter((f) => !inflight.has(join(dir, f)))
      .map((f) => {
        const fp = join(dir, f);
        let st = null;
        try { st = statSync(fp); } catch { return null; }
        return { fp, mtime: st.mtimeMs, size: st.size };
      }).filter(Boolean);
    let total = files.reduce((a, f) => a + f.size, 0);
    const LIMIT = 600 * 1024 * 1024;
    if (total <= LIMIT) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files) {
      if (total <= LIMIT) break;
      unlinkSync(f.fp);
      total -= f.size;
    }
  } catch { /* ignore */ }
}

// DSF 解码跑在 worker 线程:解码期间主进程(所有窗口/IPC/watcher)保持响应
// worker 不可用(极端环境/asar 限制)时回退到主进程内联解码,功能不劣化
let dsfWorker = null;
let dsfJobSeq = 0;
// worker 加载失败 / 崩溃后的冷却截止时间:期间新请求直接走内联回退,过后重新尝试 worker。
// 不设成永久降级 —— 一次偶发崩溃不该让此后所有 DSF 都在主线程内联解码(大文件会冻结界面)
let dsfWorkerBrokenUntil = 0;
const dsfJobs = new Map(); // jobId → settle:worker 被 terminate 时把挂起任务全部结算

function killDsfWorker(reason = new Error('DSF 解码线程异常')) {
  const w = dsfWorker;
  dsfWorker = null;
  if (w) { try { w.terminate(); } catch { /* ignore */ } }
  // 挂起任务必须在此结算:此前只置空引用,任务级 onErr 见引用为空直接 return,
  // 每个请求都要干等到自己的 180s 超时;被 terminate 连带的其他任务更是永远无人 reject
  reason.workerFail = !reason.timeout;
  for (const job of [...dsfJobs.values()]) job.settle(false, reason);
}

function getDsfWorker() {
  if (Date.now() < dsfWorkerBrokenUntil) return null;
  if (dsfWorker) return dsfWorker;
  try {
    const w = new Worker(join(__dirname, 'dsf-worker.js'));
    dsfWorker = w;
    w.on('error', (e) => killDsfWorker(new Error('DSF 解码线程异常: ' + (e?.message || 'unknown'))));
    w.on('exit', (code) => { if (dsfWorker === w) killDsfWorker(new Error('DSF 解码线程已退出: ' + code)); });
    return w;
  } catch {
    dsfWorker = null;
    return null;
  }
}

function decodeDsf(filePath, tmpPath) {
  return new Promise((resolve, reject) => {
    // 回退:主进程内联(功能不劣化,大文件会有短暂冻结)
    const inline = () => {
      try {
        if (statSync(filePath).size > DSF_SIZE_LIMIT) throw new Error('DSD 文件过大(超过 512MB),暂不支持转码播放');
        const wav = dsfToWav(readFileSync(filePath));
        writeFileSync(tmpPath, wav);
        resolve(wav.length);
      } catch (e) { reject(e); }
    };
    const w = getDsfWorker();
    if (!w) { inline(); return; }
    // jobId 配对:worker 协议无序,超时/出错 terminate 后残留响应不得被下一个请求消费
    const jobId = ++dsfJobSeq;
    let done = false;
    const finish = (ok, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dsfJobs.delete(jobId);
      w.removeListener('message', onMsg);
      // worker 加载失败/崩溃(非超时、非解码本身报错):本次回退内联,之后不再尝试 worker
      if (!ok && val?.workerFail) { dsfWorkerBrokenUntil = Date.now() + 60_000; inline(); return; }
      ok ? resolve(val) : reject(val);
    };
    const timer = setTimeout(() => {
      // 超时的 worker 继续解码会占用线程与数百 MB 内存,且 FIFO 配对会让下一个请求错配
      const e = new Error('DSF 解码超时');
      e.timeout = true;
      killDsfWorker(e);
    }, 180000);
    const onMsg = (m) => {
      if (m?.jobId !== jobId) return; // 旧任务迟到响应:丢弃
      finish(!!m.ok, m.ok ? m.size : new Error(m.error));
    };
    dsfJobs.set(jobId, { settle: finish });
    w.on('message', onMsg);
    try {
      w.postMessage({ jobId, filePath, tmpPath, sizeLimit: DSF_SIZE_LIMIT });
    } catch (e) {
      finish(false, e); // 残留定时器若不清理,180s 后会误杀将来新建的 worker
    }
  });
}

// 同一文件的 in-flight 去重:播放后立即 seek / 快速切歌再切回会产生同一缓存的
// 并发请求 —— 无去重时两个 ffmpeg/解码进程同时写同一 .tmp,交错损坏还会被
// rename 永久缓存,此后每次播放/seek 都拿到坏文件
const inflight = new Map(); // cachePath → Promise

// 转码到缓存 WAV;返回 { wavPath, size } 或 null(无需转码/失败)
export async function transcodeToWav(filePath, ext) {
  const ext2 = ext.toLowerCase();
  if (!SUPPORTED_TRANSCODE.has(ext2)) return null;
  const out = cachePath(filePath);
  try {
    const st = existsSync(out) ? statSync(out) : null;
    if (st && st.size > 44) {
      pruneCache();
      return { wavPath: out, size: st.size };
    }
  } catch { /* 缓存文件被并发清理:走转码 */ }
  let p = inflight.get(out);
  if (!p) {
    p = runTranscode(filePath, ext2, out).finally(() => inflight.delete(out));
    inflight.set(out, p);
  }
  return p;
}

async function runTranscode(filePath, ext2, out) {
  const tmp = out + '.tmp';
  try {
    if (ext2 === '.dsf') {
      // 自研 DSF 解码(DSD → PCM WAV),worker 线程执行
      await decodeDsf(filePath, tmp);
    } else if (ext2 === '.ape') {
      const ff = await detectFfmpeg();
      if (!ff) throw Object.assign(new Error('未检测到系统 ffmpeg,无法播放 APE 文件。请安装 ffmpeg 后重启应用。'), { code: 'NO_FFMPEG' });
      await new Promise((resolve, reject) => {
        const proc = spawn(ff, ['-y', '-i', filePath, '-f', 'wav', '-c:a', 'pcm_s16le', tmp], { windowsHide: true });
        let stderr = '';
        // 损坏 APE 可让 ffmpeg 挂起不退出 → 协议请求永久悬挂,120s 强杀
        const killer = setTimeout(() => {
          try { proc.kill(); } catch { /* ignore */ }
          reject(new Error('ffmpeg 转码超时(120s)'));
        }, 120000);
        proc.stderr.on('data', (d) => { stderr += d; });
        proc.on('exit', (code) => {
          clearTimeout(killer);
          if (code === 0 && existsSync(tmp) && statSync(tmp).size > 44) resolve();
          else reject(new Error('ffmpeg 转码失败(' + code + '):' + stderr.slice(-200)));
        });
        proc.on('error', (e) => { clearTimeout(killer); reject(e); });
      });
    }
    // WAV 头修正(流式文件大小已知后统一重写?ffmpeg 输出文件完整,头正确)
    renameSafe(tmp, out);
    pruneCache();
    return { wavPath: out, size: statSync(out).size };
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function renameSafe(a, b) {
  try { if (existsSync(b)) unlinkSync(b); } catch { /* ignore */ }
  renameSync(a, b);
}

export function transcodeKindOf(filePath) {
  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  return SUPPORTED_TRANSCODE.has(ext) ? ext : null;
}


