// worker 线程:DSF 全量解码(DSD → PCM WAV)
// 放到主进程之外:5 分钟 DSD64 立体声 ≈ 210MB 文件,同步位循环解码在主进程会冻结
// 所有窗口与 IPC 数秒;DSD128/256 或长曲更会直接 OOM
import { parentPort } from 'node:worker_threads';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dsfToWav } from './dsf-decoder.js';

parentPort.on('message', ({ jobId, filePath, tmpPath, sizeLimit }) => {
  try {
    const st = statSync(filePath);
    if (st.size > sizeLimit) throw new Error(`DSD 文件过大(${Math.round(st.size / 1048576)}MB),暂不支持转码播放`);
    const wav = dsfToWav(readFileSync(filePath));
    writeFileSync(tmpPath, wav);
    parentPort.postMessage({ jobId, ok: true, size: wav.length });
  } catch (e) {
    parentPort.postMessage({ jobId, ok: false, error: e.message });
  }
});
