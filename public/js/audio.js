// 用 Web Audio 合成的音效：落子、提示、胜负……无需任何音频文件
export class Sound {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.muted = false;
    try {
      this.muted = localStorage.getItem('wzq.muted') === '1';
    } catch {
      /* 忽略隐私模式下的存储异常 */
    }
  }

  get ready() {
    return !!this.ctx && !this.muted;
  }

  /** 必须在用户手势（点击等）中调用一次，浏览器才允许发声 */
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.7;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  setMuted(muted) {
    this.muted = muted;
    try {
      localStorage.setItem('wzq.muted', muted ? '1' : '0');
    } catch {
      /* ignore */
    }
    if (this.master) this.master.gain.setTargetAtTime(muted ? 0 : 0.7, this.ctx.currentTime, 0.02);
  }

  _tone({ freq, endFreq, type = 'sine', start = 0, duration = 0.2, gain = 0.1, attack = 0.004 }) {
    const ctx = this.ctx;
    const t = ctx.currentTime + start;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + duration + 0.03);
  }

  _noise(duration) {
    const n = Math.max(1, Math.floor(this.ctx.sampleRate * duration));
    const buf = this.ctx.createBuffer(1, n, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < n; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }

  /** 落子：木石相击的清脆“嗒”声，黑白音高略有区别 */
  stone(color) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const f = color === 1 ? 1650 : 1980;

    this._tone({ freq: f, endFreq: f * 0.55, duration: 0.1, gain: 0.5, attack: 0.002 });
    this._tone({ freq: 190, endFreq: 118, duration: 0.14, gain: 0.2, attack: 0.003 });

    const src = ctx.createBufferSource();
    src.buffer = this._noise(0.05);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3300;
    bp.Q.value = 1.1;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.32, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    src.connect(bp).connect(g).connect(this.master);
    src.start(t);
  }

  ui() {
    if (!this.ready) return;
    this._tone({ freq: 1760, duration: 0.05, gain: 0.045 });
  }

  undo() {
    if (!this.ready) return;
    this._tone({ freq: 1200, endFreq: 420, duration: 0.18, gain: 0.07 });
  }

  notify() {
    if (!this.ready) return;
    this._tone({ freq: 1318.5, type: 'triangle', duration: 0.22, gain: 0.11 });
    this._tone({ freq: 1975.5, type: 'triangle', start: 0.11, duration: 0.32, gain: 0.1 });
  }

  request() {
    if (!this.ready) return;
    this._tone({ freq: 784, type: 'sine', duration: 0.2, gain: 0.1 });
    this._tone({ freq: 659.3, type: 'sine', start: 0.14, duration: 0.28, gain: 0.1 });
  }

  message() {
    if (!this.ready) return;
    this._tone({ freq: 520, endFreq: 820, duration: 0.08, gain: 0.07 });
  }

  win() {
    if (!this.ready) return;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      this._tone({ freq, type: 'triangle', start: i * 0.11, duration: 0.5, gain: 0.12, attack: 0.01 });
      this._tone({ freq: freq * 2, type: 'sine', start: i * 0.11, duration: 0.35, gain: 0.035, attack: 0.01 });
    });
  }

  lose() {
    if (!this.ready) return;
    this._tone({ freq: 329.6, type: 'sine', duration: 0.32, gain: 0.09, attack: 0.02 });
    this._tone({ freq: 261.6, type: 'sine', start: 0.22, duration: 0.5, gain: 0.09, attack: 0.02 });
  }
}
