/* Аудиограф микрофона: громкость, mute и уровень.

   Микрофонная дорожка из getUserMedia идёт через GainNode и AnalyserNode
   в MediaStreamAudioDestinationNode. Зрителям уходит уже обработанная
   дорожка, поэтому громкость и mute действуют без пересогласования.
   Обработка браузера (шумоподавление, эхоподавление, АРУ) остаётся на
   исходной дорожке.

   Если Web Audio недоступен или граф не создался, sender использует
   исходную дорожку: микрофон не пропадает. */

import { peakDb, rmsDb, isClipping } from '../shared/audio/levels.js';

export class MicMixer {
  constructor() {
    this.ctx = null;
    this.src = null;
    this.gain = null;
    this.analyser = null;
    this.analyserBuf = null;
    this.dest = null;
    this.outTrack = null;
    this.volume = 1;
    this.muted = false;
  }

  /* Подключить поток микрофона. Возвращает дорожку для отправки или null. */
  async mount(stream, { volume = 1, muted = false } = {}) {
    this.destroy();
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx || !stream) return null;
    let ctx = null;
    try {
      ctx = new Ctx({ latencyHint: 'interactive' });
      if (ctx.state === 'suspended') await ctx.resume();
      const src = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      const dest = ctx.createMediaStreamDestination();
      src.connect(gain);
      gain.connect(analyser);
      analyser.connect(dest);
      this.ctx = ctx;
      this.src = src;
      this.gain = gain;
      this.analyser = analyser;
      this.analyserBuf = new Float32Array(analyser.fftSize);
      this.dest = dest;
      this.outTrack = dest.stream.getAudioTracks()[0] || null;
      this.volume = 1;
      this.muted = false;
      this.setVolume(volume);
      this.setMuted(muted);
      return this.outTrack;
    } catch {
      try { if (ctx) await ctx.close(); } catch { /* уже */ }
      this.destroy();
      return null;
    }
  }

  setVolume(v) {
    const n = Number(v);
    this.volume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    this.apply();
    return this.volume;
  }

  setMuted(muted) {
    this.muted = muted === true;
    this.apply();
    return this.muted;
  }

  apply() {
    if (!this.gain) return;
    try { this.gain.gain.value = this.muted ? 0 : this.volume; } catch { /* контекст закрыт */ }
  }

  levels() {
    if (!this.analyser || !this.analyserBuf) return { levelDb: -120, rmsDb: -120, clipping: false };
    try {
      this.analyser.getFloatTimeDomainData(this.analyserBuf);
      return {
        levelDb: peakDb(this.analyserBuf),
        rmsDb: rmsDb(this.analyserBuf),
        clipping: isClipping(this.analyserBuf) && !this.muted && this.volume > 0,
      };
    } catch {
      return { levelDb: -120, rmsDb: -120, clipping: false };
    }
  }

  destroy() {
    const nodes = [this.src, this.gain, this.analyser];
    for (const node of nodes) {
      if (!node) continue;
      try { node.disconnect(); } catch { /* уже */ }
    }
    if (this.outTrack) { try { this.outTrack.stop(); } catch { /* уже */ } }
    if (this.ctx) { try { this.ctx.close(); } catch { /* уже */ } }
    this.ctx = null;
    this.src = null;
    this.gain = null;
    this.analyser = null;
    this.analyserBuf = null;
    this.dest = null;
    this.outTrack = null;
  }
}
