// 动态桌面壁纸:WebGL 着色器可视化,频谱数据由主窗口经 IPC 推送
import { ShaderEngine, attachEngine } from './webgl-engine.js';

const canvas = document.getElementById('wp-canvas');
const engine = new ShaderEngine(canvas);
engine.specOverride = new Uint8Array(32);
engine.active = true;
attachEngine(engine); // 挂入全局渲染循环

let mode = 'nebula';
// 着色器模式兜底:传入 Canvas2D 模式 id(particles/ring/wave 等)或编译失败时
// use() 返回 false → current 为 null → render 每帧早退 = 壁纸纯黑。回退到 nebula。
function useMode(id) {
  mode = id || mode;
  if (!engine.use(mode)) {
    console.warn('[wallpaper] mode unavailable:', mode, '→ fallback nebula');
    mode = 'nebula';
    engine.use(mode);
  }
}
window.mpro?.on('wallpaper:config', (c) => {
  useMode(c.mode);
});
// 尺寸自适应
function resize() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
}
window.addEventListener('resize', resize);
resize();
// 立即注册常用效果(懒编译其余)
for (const id of ['nebula', 'cadenza', 'hanabi', 'machi', 'nebbia', 'fume']) engine.register(id);
useMode(mode);

// 频谱数据:主窗 30fps 推送,复用缓冲避免每条消息分配新数组
let specBuf = new Uint8Array(32);
window.mpro?.on('player:spec', (bins) => {
  if (bins && bins.length) {
    if (specBuf.length !== bins.length) specBuf = new Uint8Array(bins.length);
    specBuf.set(bins);
    engine.specOverride = specBuf;
  }
});
console.log('[wallpaper] ready, engine ok:', engine.ok, 'mode:', mode);
