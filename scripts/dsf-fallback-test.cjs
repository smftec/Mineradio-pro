// DSF 解码 worker 崩溃 → 内联回退 的行为验证 —— 独立 Electron 进程,userData 指向临时目录。
// 用法:node scripts/gen-dsf-test.cjs && ./node_modules/electron/dist/electron.exe scripts/dsf-fallback-test.cjs
// 背景:v3.22 把"worker 崩一次即永久降级"改成"60 秒冷却后重试",但没有被验证过:
// 真实的 worker 崩溃(OOM / 线程异常)无法在运行中的应用里安全复现。
// 这里把 Worker 换成子类:被要求崩溃的那次消息投递后 emit('error'),走 transcode.js 的真实降级代码。
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const wt = require('node:worker_threads');
const { syncBuiltinESMExports } = require('node:module');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mpro-dsf-test-'));
app.setPath('userData', tmp);

const harness = { constructed: 0, crashOnNext: 0 };
const RealWorker = wt.Worker;
class HarnessWorker extends RealWorker {
  constructor(...args) {
    super(...args);
    harness.constructed++;
    const realPost = this.postMessage.bind(this);
    this.postMessage = (msg, ...rest) => {
      const ret = realPost(msg, ...rest);
      if (harness.crashOnNext > 0) {
        harness.crashOnNext--;
        setImmediate(() => this.emit('error', new Error('simulated crash')));
      }
      return ret;
    };
  }
}
wt.Worker = HarnessWorker;
syncBuiltinESMExports();

app.whenReady().then(async () => {
  const out = {};
  try {
    const store = await import('../desktop/lib/store.js');
    store.initStores();
    const { transcodeToWav } = await import('../desktop/lib/audio/transcode.js');
    const { dsfToWav } = await import('../desktop/lib/audio/dsf-decoder.js');

    const src = path.join(process.env.TEMP || 'C:\\Temp', 'mineradio-dsf-test', 'q4-test.dsf');
    if (!fs.existsSync(src)) throw new Error('fixture missing: run node scripts/gen-dsf-test.cjs first');
    const expected = dsfToWav(fs.readFileSync(src)).length;
    const files = [1, 2, 3, 4, 5, 6].map((i) => {
      const f = path.join(tmp, `tone-${i}.dsf`);
      fs.copyFileSync(src, f);
      return f;
    });
    const decode = async (f) => (await transcodeToWav(f, '.dsf'))?.size;

    // 1. 正常路径:worker 解码,产物与解码器直接输出一致
    const s1 = await decode(files[0]);
    out.workerPath = harness.constructed === 1 && s1 === expected;

    // 2. worker 在本次请求期间崩溃:该请求回退内联,照样得到完整产物
    harness.crashOnNext = 1;
    const s2 = await decode(files[1]);
    out.crashRequestStillDecoded = s2 === expected;

    // 3. 冷却期内:直接内联,不再新建 worker
    const s3 = await decode(files[2]);
    out.cooldownInline = harness.constructed === 1 && s3 === expected;

    // 4. 冷却结束(快进时钟 61 秒):重新尝试 worker
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    const s4 = await decode(files[3]);
    out.workerRetriedAfterCooldown = harness.constructed === 2 && s4 === expected;

    // 5. 并发:两个请求同时在途时 worker 崩溃 → 两个请求都要被结算(不得悬挂到 180s 超时),且都拿到产物
    harness.crashOnNext = 1;
    const t0 = Date.now();
    const [s5, s6] = await Promise.all([decode(files[4]), decode(files[5])]);
    Date.now = realNow;
    out.concurrentCrashSettled = s5 === expected && s6 === expected && (Date.now() - realNow()) < 5000 && harness.constructed === 2;
    out.workerCount = harness.constructed;
  } catch (e) {
    out.error = String(e?.stack || e).slice(0, 400);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  out.allPass = Object.entries(out).every(([k, v]) => k === 'allPass' || k === 'workerCount' || k === 'error' ? !out.error : v === true);
  console.log(JSON.stringify(out, null, 1));
  app.exit(out.allPass ? 0 : 1);
});
