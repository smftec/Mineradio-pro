// 播放引擎:双 <audio> 交叉淡入淡出 + Web Audio(预增益/十段EQ/限幅)
import { mediaUrl } from './api.js';

const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const player = {
  queue: [],
  index: -1,
  repeat: 'off', // off | all | one
  shuffle: false,
  crossfade: 0,
  volume: 0.8,
  eq: { enabled: false, preamp: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'flat' },

  current: null, // 当前 track 对象
  playing: false,
  position: 0,
  duration: 0,

  // 内部
  _ctx: null,
  _preampGain: null,
  _filters: [],
  _limiter: null,
  _active: 'A',
  _els: {},
  _fadeTimer: null,
  _listeners: {},
  _playStartPos: 0,   // 本次播放起始秒(统计累计时长)
  _settled: false,    // 当前曲目是否已结算(防止 ended + 切歌双计)
  _sinkId: 'default',
  _rate: 1,
  _sleepTimer: null,
  _errorSkips: 0,     // 连续错误跳过计数(防死循环)

  on(evt, cb) {
    (this._listeners[evt] ||= []).push(cb);
    return () => { this._listeners[evt] = this._listeners[evt].filter((f) => f !== cb); };
  },
  _emit(evt, data) {
    for (const f of this._listeners[evt] || []) f(data);
    // 状态推送给迷你播放器/桌面歌词窗口
    if (evt === 'state' || evt === 'track') {
      window.mpro.send('player:state', this.stateSnapshot());
    }
  },

  stateSnapshot() {
    // 迷你窗口/桌面歌词只消费曲目元信息与进度。
    // 队列数组已从载荷移除(全库 grep 确认零消费):否则每次音量拖动都会把整条队列克隆过 IPC
    return {
      trackId: this.current?.id || null,
      title: this.current?.title || '',
      artist: this.current?.artist || '',
      cover: this.current?.cover || null,
      thumb: this.current?.thumb || null,
      playing: this.playing,
      position: this.position,
      duration: this.duration,
    };
  },

  init() {
    this._els.A = document.getElementById('audioA');
    this._els.B = document.getElementById('audioB');
    for (const key of ['A', 'B']) {
      const el = this._els[key];
      // 关键:MediaElementAudioSource 要求 CORS 模式,否则输出全零(静音)
      el.crossOrigin = 'anonymous';
      el.addEventListener('timeupdate', () => {
        if (this._active !== key) return;
        this.position = el.currentTime;
        this._emit('tick', { position: this.position, duration: el.duration || 0 });
        window.mpro.send('player:tick', { position: this.position, playing: this.playing, trackId: this.current?.id || null });
      });
      el.addEventListener('durationchange', () => {
        if (this._active === key) { this.duration = el.duration || 0; this._emit('state', {}); }
      });
      el.addEventListener('play', () => { if (this._active === key) { this.playing = true; this._errorSkips = 0; this._emit('state', {}); } });
      el.addEventListener('pause', () => {
        if (this._active === key) {
          this.playing = false;
          this._emit('state', {});
          // 暂停即落盘续播点:周期保存粒度是 15s,暂停后直接关窗会回退最多 15s
          this.saveResumePoint();
        }
      });
      el.addEventListener('ended', () => {
        if (this._active !== key) return;
        this._settled = true; // 已结算,避免 _load 再次记录
        this._recordPlay(true);
        if (this.repeat === 'one') {
          this._settled = false;
          el.currentTime = 0;
          el.play().catch(() => {});
        } else {
          this.next(true);
        }
      });
      el.addEventListener('error', () => {
        if (this._active !== key || !this.current) return;
        const badTrack = this.current;
        this._emit('error', { track: badTrack });
        // 自动跳过坏文件:连跳上限 8(成功播放会清零恢复)。取整条队列长度时,
        // 大队列遇到一片损坏文件会以 ~1.2s/首的节奏连跳数千次并刷屏 toast
        if (this._errorSkips < Math.min(this.queue.length, 8)) {
          this._errorSkips++;
          this._settled = true;
          // 校验曲目身份:1.2s 窗口内用户手动切歌时,不得误跳新曲目
          setTimeout(() => { if (this.current === badTrack && !this.playing) this.next(true); }, 1200);
        }
      });
    }
  },

  _ensureCtx() {
    if (this._ctx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this._ctx = new Ctx();
    const srcA = this._ctx.createMediaElementSource(this._els.A);
    const srcB = this._ctx.createMediaElementSource(this._els.B);
    this._preampGain = this._ctx.createGain();
    this._limiter = this._ctx.createDynamicsCompressor();
    this._limiter.threshold.value = -3;
    this._limiter.knee.value = 0;
    this._limiter.ratio.value = 12;
    this._limiter.attack.value = 0.003;
    this._limiter.release.value = 0.25;
    this._filters = EQ_FREQS.map((f, i) => {
      const bq = this._ctx.createBiquadFilter();
      bq.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      bq.frequency.value = f;
      bq.Q.value = 1.1;
      bq.gain.value = 0;
      return bq;
    });
    const chain = (src) => {
      let node = src;
      for (const f of this._filters) { node.connect(f); node = f; }
      node.connect(this._preampGain);
      this._preampGain.connect(this._limiter);
      this._limiter.connect(this._ctx.destination);
    };
    chain(srcA);
    chain(srcB);
    // 频谱分析(tap,不影响输出链路)
    this._analyser = this._ctx.createAnalyser();
    this._analyser.fftSize = 512;
    this._analyser.smoothingTimeConstant = 0.82;
    this._limiter.connect(this._analyser);
    this._applyEq();
    this._els.A.volume = this.volume;
    this._els.B.volume = this.volume;
  },

  // 播放速度
  setRate(rate) {
    this._rate = Math.max(0.25, Math.min(4, rate || 1));
    for (const el of Object.values(this._els)) { if (el) el.playbackRate = this._rate; }
  },
  getRate() { return this._rate || 1; },

  // 睡眠定时器:倒计时结束渐出暂停
  startSleepTimer(minutes, onEnd) {
    this.stopSleepTimer();
    if (!minutes || minutes <= 0) return;
    const ms = minutes * 60 * 1000;
    const start = performance.now();
    // 对外可见的定时信息(分钟档 / 截止时刻):Folia 面板据此显示当前档位与剩余时间,stopSleepTimer 会清掉
    this._sleepTimerInfo = { minutes, startedAt: Date.now(), endsAt: Date.now() + ms };
    this._sleepTimer = setInterval(() => {
      if (performance.now() - start >= ms) {
        this.stopSleepTimer();
        const el = this._els[this._active];
        if (el && !el.paused) {
          const steps = 20; let step = 0;
          this._sleepFade = setInterval(() => {
            step++;
            const t = 1 - step / steps;
            this._els.A.volume = this.volume * t;
            this._els.B.volume = this.volume * t;
            if (step >= steps) {
              clearInterval(this._sleepFade);
              this._sleepFade = null;
              // 暂停"此刻"的活跃元素:淡出期间切歌时,旧元素早已被暂停,不能漏掉新曲目
              this._els[this._active]?.pause();
              this._els.A.volume = this.volume;
              this._els.B.volume = this.volume;
              if (onEnd) onEnd();
            }
          }, 150);
        } else if (onEnd) onEnd();
      }
    }, 500);
  },
  stopSleepTimer() {
    clearInterval(this._sleepTimer); this._sleepTimer = null;
    this._sleepTimerInfo = null;
    // 取消进行中的渐出:用户主动关闭定时器后音乐不应再被淡出暂停
    if (this._sleepFade) { clearInterval(this._sleepFade); this._sleepFade = null; this._els.A.volume = this.volume; this._els.B.volume = this.volume; }
  },

  // 音频流(视频导出录制用;tap 不影响扬声器输出)
  getAudioStream() {
    this._ensureCtx();
    if (!this._msDest) {
      this._msDest = this._ctx.createMediaStreamDestination();
      this._limiter.connect(this._msDest);
    }
    return this._msDest.stream;
  },

  // 实时频谱(Uint8Array 0~255,无 ctx 或未播放时为低幅值)
  // 复用同一缓冲:每帧最多 3 个渲染循环调用,避免 60Hz 分配带来的 GC 抖动
  _specBuf: null,
  getSpectrum() {
    if (!this._analyser) return null;
    if (!this._specBuf || this._specBuf.length !== this._analyser.frequencyBinCount) {
      this._specBuf = new Uint8Array(this._analyser.frequencyBinCount);
    }
    this._analyser.getByteFrequencyData(this._specBuf);
    return this._specBuf;
  },

  _applyEq() {
    if (!this._ctx) return;
    const on = this.eq.enabled;
    this._preampGain.gain.value = on ? Math.pow(10, this.eq.preamp / 20) : 1;
    this._filters.forEach((f, i) => { f.gain.value = on ? this.eq.bands[i] || 0 : 0; });
  },

  setEq(eq) {
    this.eq = { ...this.eq, ...eq };
    this._applyEq();
    this._emit('state', {});
  },

  async setSinkId(deviceId) {
    this._sinkId = deviceId || 'default';
    for (const el of Object.values(this._els)) {
      if (el.setSinkId) {
        try { await el.setSinkId(this._sinkId); } catch { /* 设备可能已断开 */ }
      }
    }
  },

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    this._els.A.volume = this.volume;
    this._els.B.volume = this.volume;
    this._emit('state', {});
  },

  // auto=true 只由自动续播(播完 / 坏文件跳过)传入:交叉淡化仅作用于自动续播,手动切歌立即切换
  playTrackAt(index, auto = false) {
    if (index < 0 || index >= this.queue.length) return;
    this.index = index;
    this._load(this.queue[index], auto);
  },

  async _load(track, auto = false) {
    // 重入保护:快速连续切歌时,旧协程在每个 await 之后发现 token 过期即退出,
    // 不再污染 position/_playStartPos/_fadeTimer(否则统计错乱 + 孤儿淡出定时器)
    const seq = (this._loadSeq = (this._loadSeq || 0) + 1);
    this._ensureCtx();
    if (this._ctx.state === 'suspended') await this._ctx.resume();
    if (seq !== this._loadSeq) return;

    // 结算上一首的播放时长(ended 已结算过则跳过)
    if (this.current && !this._settled) this._recordPlay(false);
    this._settled = false;

    // 终止进行中的淡入淡出并复位音量
    clearInterval(this._fadeTimer);
    this._fadeTimer = null;
    this._els.A.volume = this.volume;
    this._els.B.volume = this.volume;

    const prevKey = this._active;
    const nextKey = prevKey === 'A' ? 'B' : 'A';
    const prevEl = this._els[prevKey];
    const nextEl = this._els[nextKey];

    this.current = track;
    this.position = 0;
    this.duration = track.duration || 0;
    nextEl.src = mediaUrl(track.path);

    // 断点续播:专用接口查该曲目的上次进度
    const st = await window.mpro.invoke('stats:position', track.id).catch(() => null);
    if (seq !== this._loadSeq) return;
    const lastPos = st?.lastPosition || 0;
    let startPos = 0;
    if (lastPos > 5 && track.duration && lastPos < track.duration - 10) {
      startPos = lastPos;
    }
    const cf = Math.max(0, this.crossfade || 0);
    // 手动切歌不淡化:按了"下一首"旧曲还在渐出,像是没反应;自动续播才交叉淡化
    const crossfading = auto && cf > 0 && !prevEl.paused && !!prevEl.src;

    try {
      nextEl.currentTime = startPos;
    } catch { /* loadedmetadata 前 seek 可能抛错,忽略 */ }
    nextEl.volume = crossfading ? 0 : this.volume;
    this._active = nextKey;
    try {
      await nextEl.play();
    } catch { /* 由 error 事件处理 */ }
    if (seq !== this._loadSeq) return;
    this._playStartPos = startPos;
    this.position = startPos;

    if (crossfading) {
      const steps = 40;
      let step = 0;
      this._fadeTimer = setInterval(() => {
        step++;
        const t = Math.min(1, step / steps);
        nextEl.volume = this.volume * t;
        prevEl.volume = this.volume * (1 - t);
        if (t >= 1) {
          clearInterval(this._fadeTimer);
          this._fadeTimer = null;
          try { prevEl.pause(); prevEl.removeAttribute('src'); prevEl.load(); } catch { /* ignore */ }
          prevEl.volume = this.volume;
        }
      }, (cf * 1000) / steps);
    } else {
      try { prevEl.pause(); prevEl.removeAttribute('src'); prevEl.load(); } catch { /* ignore */ }
    }

    this._emit('track', { track });
    this._emit('state', {});
  },

  async toggle() {
    if (!this.current) {
      if (this.queue.length) this.playTrackAt(Math.max(0, this.index));
      return;
    }
    const el = this._els[this._active];
    // 会话恢复的队列只设置了 current,未加载 src:按播放键应从当前曲目真正开始播放
    if (!el.src) {
      this.playTrackAt(Math.max(0, this.index));
      return;
    }
    if (el.paused) {
      this._ensureCtx();
      if (this._ctx.state === 'suspended') await this._ctx.resume();
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  },

  _nextIndex(auto = false) {
    if (!this.queue.length) return -1;
    // 当前曲目已被移出队列(删除文件/队列移除):index 槽位即接替曲,自然播完从它继续(不得跳过)
    if (this.index >= 0 && this.current && this.queue[this.index] !== this.current) {
      return Math.min(this.index, this.queue.length - 1);
    }
    if (this.shuffle) {
      if (this.queue.length === 1) return this.index;
      let i;
      do { i = Math.floor(Math.random() * this.queue.length); } while (i === this.index);
      return i;
    }
    if (this.index + 1 < this.queue.length) return this.index + 1;
    if (auto && this.repeat === 'off') return -1; // 列表自然结束
    return 0;
  },

  next(auto = false) {
    const i = this._nextIndex(auto);
    if (i === -1) {
      this.playing = false;
      this.position = 0;
      this._emit('queueend', {}); // 队列自然结束(视频导出等依赖此信号收尾)
      this._emit('state', {});
      return;
    }
    this.playTrackAt(i, auto);
  },

  prev() {
    if (this.position > 3) { this.seek(0); return; }
    if (!this.queue.length) return;
    const i = this.index - 1 >= 0 ? this.index - 1 : this.queue.length - 1;
    this.playTrackAt(i);
  },

  seek(t) {
    const el = this._els[this._active];
    if (!el || !el.src || !isFinite(t)) return;
    el.currentTime = Math.max(0, Math.min(t, el.duration || t));
    this.position = el.currentTime;
    this._emit('tick', { position: this.position, duration: this.duration });
    // 广播给迷你播放器/桌面歌词窗口:对端进度条立即跟随,不等下一次 timeupdate
    window.mpro.send('player:tick', { position: this.position, playing: this.playing, trackId: this.current?.id || null });
  },

  seekBy(delta) {
    this.seek((this._els[this._active]?.currentTime || 0) + delta);
  },

  setQueue(tracks, startIndex = -1) {
    this.queue = [...tracks];
    this._errorSkips = 0;
    if (startIndex >= 0) {
      this.playTrackAt(startIndex);
    } else {
      this.index = -1;
      this._emit('queue', {});
    }
  },

  enqueue(tracks, { playNow = false } = {}) {
    const list = Array.isArray(tracks) ? tracks : [tracks];
    const start = this.queue.length;
    this.queue.push(...list);
    if (playNow) this.playTrackAt(start);
    else this._emit('queue', {});
  },

  // 下一首播放:插入到当前曲目之后(已在队列中则先移除原位置再插队)
  addNext(track) {
    if (!track) return;
    if (this.current) {
      const existing = this.queue.findIndex((t) => t.id === track.id);
      if (existing >= 0 && existing !== this.index) {
        this.queue.splice(existing, 1);
        if (existing < this.index) this.index--;
      }
      this.queue.splice(this.index + 1, 0, track);
    } else {
      // 未在播放:直接入队但不自动起播
      if (!this.queue.some((t) => t.id === track.id)) this.queue.push(track);
      this.index = this.queue.length > 1 ? -1 : Math.max(this.index, 0);
    }
    this._emit('queue', {});
  },

  removeAt(index) {
    if (index < 0 || index >= this.queue.length) return;
    const wasCurrent = index === this.index;
    this.queue.splice(index, 1);
    if (index < this.index) {
      this.index--;
    } else if (wasCurrent) {
      this.index = Math.min(this.index, this.queue.length - 1);
      if (this.queue.length === 0) this.stop();
    }
    this._emit('queue', {});
  },

  // 队列内拖拽移动(fromId 移动到 toId 前/后),同步修正当前播放索引
  moveInQueue(fromId, toId, below) {
    const from = this.queue.findIndex((t) => t.id === fromId);
    if (from < 0 || fromId === toId) return;
    const [moved] = this.queue.splice(from, 1);
    let idx = this.queue.findIndex((t) => t.id === toId);
    if (idx < 0) { this.queue.splice(from, 0, moved); return; }
    this.queue.splice(below ? idx + 1 : idx, 0, moved);
    if (this.current) this.index = this.queue.findIndex((t) => t.id === this.current.id);
    this._emit('queue', {});
  },

  clearQueue({ keepCurrent = true } = {}) {
    if (keepCurrent && this.current) {
      this.queue = [this.current];
      this.index = 0;
    } else {
      this.queue = [];
      this.index = -1;
      this.stop();
    }
    this._emit('queue', {});
  },

  stop() {
    const el = this._els[this._active];
    try { el.pause(); el.removeAttribute('src'); el.load(); } catch { /* ignore */ }
    this.playing = false;
    this.position = 0;
    this._emit('state', {});
  },

  setRepeat(mode) {
    this.repeat = mode;
    this._emit('state', {});
  },

  setShuffle(on) {
    this.shuffle = !!on;
    if (on && this.current) {
      // 保持当前曲目在首位,其余洗牌
      const rest = this.queue.filter((_, i) => i !== this.index);
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      this.queue = [this.current, ...rest];
      this.index = 0;
      this._emit('queue', {}); // 队列顺序已重排:队列视图须跟随(此前只发 state,页面停在旧顺序)
    }
    this._emit('state', {});
  },

  _recordPlay(completed) {
    if (!this.current) return;
    const seconds = Math.max(0, Math.round(this.position - this._playStartPos));
    if (!completed && seconds < 1) return; // 无意义切换不记录
    // 主进程繁忙/窗口重启窗口期 invoke 会 reject:静默兜底,不堆积 unhandled rejection
    window.mpro.invoke('stats:record', this.current.id, { seconds, completed: !!completed }).catch(() => {});
  },

  // 周期性保存进度(断点续播)
  // 3s → 15s:每次 invoke 都会让主进程防抖落盘整个 stats.json,15s 粒度对
  // 断点续播足够(切歌/暂停/退出时另有 recordPlay 与 flush 兜底)
  startProgressSaver() {
    let lastSavedPos = -1;
    setInterval(() => {
      if (this.current && this.playing) {
        const pos = Math.floor(this.position);
        if (pos === lastSavedPos) return; // 暂停/停在同一秒:不重复写
        lastSavedPos = pos;
        window.mpro.invoke('stats:progress', this.current.id, pos).catch(() => {});
      }
    }, 15000);
  },

  // 暂停时的即时兜底:续播位置 + 会话(周期保存在暂停期间不工作,关窗前最后一次状态须已落盘)
  saveResumePoint() {
    if (!this.current) return;
    const pos = Math.floor(this.position);
    if (pos > 0) window.mpro.invoke('stats:progress', this.current.id, pos).catch(() => {});
    this.saveSession();
  },

  // 会话保存/恢复(断点续播队列)
  saveSession() {
    window.mpro.invoke('config:set', {
      session: {
        queue: this.queue.map((t) => t.id),
        index: this.index,
        position: Math.floor(this.position),
        name: this.current?.title || '',
      },
    }).catch(() => {});
  },
  startSessionSaver() {
    // 变更检测:暂停/无变化周期不再每 5 秒写一次盘(config.json 的 scheduleSave 会真正落盘)。
    // 进度只按 30 秒粒度参与签名:会话的 position 字段没有任何消费方(续播位置来自统计模块),
    // 按秒参与签名等于播放期间每 5 秒落盘一次 config.json(实测 20 秒内 4 次)
    let lastSig = '';
    setInterval(() => {
      if (!this.current) return;
      const sig = `${this.current.id}|${this.queue.length}|${this.index}|${Math.floor(this.position / 30)}`;
      if (sig === lastSig) return;
      lastSig = sig;
      this.saveSession();
    }, 5000);
  },
};
