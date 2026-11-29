// 生成 1 秒 2ch 1-bit DSF 测试文件(q4 全链路探针用)
const fs = require('fs');
const path = require('path');
const BS = 4096, CH = 2, FREQ = 2822400;
const sampleCount = FREQ; // 1 秒
const blocks = Math.ceil(sampleCount / 8 / BS);
const dataBytes = blocks * CH * BS;
const b = Buffer.alloc(100 + dataBytes);
b.write('DSD ', 0); b.writeBigUInt64LE(28n, 4);
b.write('fmt ', 28); b.writeBigUInt64LE(52n, 32);
b.writeUInt32LE(1, 40); b.writeUInt32LE(0, 44); b.writeUInt32LE(2, 48);
b.writeUInt32LE(CH, 52); b.writeUInt32LE(FREQ, 56); b.writeUInt32LE(1, 60);
b.writeBigUInt64LE(BigInt(sampleCount), 64); b.writeUInt32LE(BS, 72);
b.write('data', 88); b.writeBigUInt64LE(BigInt(12 + dataBytes), 92);
for (let blk = 0; blk < blocks; blk++) {
  for (let ch = 0; ch < CH; ch++) {
    const start = 100 + (blk * CH + ch) * BS;
    b.fill(ch === 0 ? 0xff : 0x00, start, start + BS);
  }
}
const dir = path.join(process.env.TEMP || 'C:\\Temp', 'mineradio-dsf-test');
fs.mkdirSync(dir, { recursive: true });
const out = path.join(dir, 'q4-test.dsf');
fs.writeFileSync(out, b);
console.log('dsf written:', out, dataBytes, 'bytes,', blocks, 'blocks/ch');
