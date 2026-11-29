// 生成 1 秒 440Hz 正弦 WAV(watcher E2E 用:合法音频文件,music-metadata 可解析)
const fs = require('fs');
const path = require('path');

function makeWav(outPath, seconds = 1, freq = 440, rate = 44100) {
  const samples = Math.floor(rate * seconds);
  const dataSize = samples * 2; // 16-bit mono
  const b = Buffer.alloc(44 + dataSize);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + dataSize, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);  // PCM
  b.writeUInt16LE(1, 22);  // mono
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) {
    b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 20000), 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, b);
  console.log('wav written:', outPath, b.length, 'bytes');
}

if (require.main === module) {
  const [,, outPath, seconds] = process.argv;
  makeWav(outPath || path.join(process.env.TEMP || 'C:\\Temp', 'mineradio-watcher-test', 'watcher-e2e.wav'), seconds ? Number(seconds) : 1);
}
module.exports = makeWav;
