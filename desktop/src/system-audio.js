/* Системный звук Desktop: WASAPI process loopback в Rust (исключает
   процесс браузера WebView2 и его дочерние процессы, включая AudioService,
   который рендерит весь звук Kadr) → PCM-блоки через Tauri Channel →
   AudioWorklet → MediaStreamTrack.

   getDisplayMedia с audio:false больше не используется для звука системы,
   поэтому звук самого Kadr (включая голос зрителя) в трансляцию не попадает. */

import { invoke, isTauri } from './tauri.js';

export const SYSTEM_AUDIO_FORMAT = 'PCM 16 бит, 48 кГц, стерео';
export const SYSTEM_AUDIO_SOURCE = 'WASAPI process loopback (весь ПК, кроме Kadr)';
// Предбуфер AudioWorklet: накапливаем не меньше 80 мс, прежде чем отдавать
// звук в MediaStreamTrack (защита от «дёрганья» на старте и после пауз).
export const SYSTEM_AUDIO_PREBUFFER_MS = 80;
export const SYSTEM_AUDIO_RING_MS = 200;
export const SYSTEM_AUDIO_FADE_MS = 3;

export async function systemAudioStatus() {
  if (!isTauri()) {
    return {
      supported: false,
      build: 0,
      minBuild: 19041,
      active: false,
      format: SYSTEM_AUDIO_FORMAT,
      source: '',
      reconnects: 0,
      error: '',
      tauri: false,
    };
  }
  try {
    const st = await invoke('system_audio_status');
    if (!st || typeof st !== 'object') throw new Error('нет ответа');
    return {
      supported: !!st.supported,
      build: Number(st.build) || 0,
      minBuild: Number(st.minBuild) || 19041,
      active: !!st.active,
      format: String(st.format || SYSTEM_AUDIO_FORMAT),
      source: String(st.source || ''),
      reconnects: Number(st.reconnects) || 0,
      error: String(st.error || ''),
      tauri: true,
    };
  } catch (e) {
    return {
      supported: false,
      build: 0,
      minBuild: 19041,
      active: false,
      format: SYSTEM_AUDIO_FORMAT,
      source: '',
      reconnects: 0,
      error: String((e && e.message) || e || ''),
      tauri: true,
    };
  }
}

export class NativeSystemAudio {
  constructor({ onStats } = {}) {
    this.onStats = typeof onStats === 'function' ? onStats : () => {};
    this.ctx = null;
    this.node = null;
    this.dest = null;
    this.track = null;
    this.channel = null;
    this.active = false;
    this.startStatus = null;
    this.stats = {
      levelDb: -120, underruns: 0, overruns: 0, bufferedMs: 0,
      contextRate: 0, resampled: false, prebufferMs: SYSTEM_AUDIO_PREBUFFER_MS,
    };
    this.starting = false;
  }

  async start() {
    if (this.active && this.track) return this.track;
    if (!isTauri()) throw new Error('Звук системы доступен только в приложении Кадр.');
    const core = window.__TAURI__ && window.__TAURI__.core;
    if (!core || typeof core.Channel !== 'function') {
      throw new Error('Tauri Channel недоступен: обновите приложение Кадр.');
    }
    this.starting = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('WebView2 не поддерживает AudioContext.');
      const ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
      this.ctx = ctx;
      if (typeof ctx.audioWorklet === 'undefined') {
        throw new Error('WebView2 не поддерживает AudioWorklet.');
      }
      await ctx.audioWorklet.addModule(new URL('./system-audio-worklet.js', import.meta.url));
      // Проверяем фактическую частоту контекста. Если WebView2 не дал 48 кГц,
      // worklet сам передискретизирует поток (а не проигрывает его с неверной
      // скоростью); факт и частота попадают в диагностику.
      const contextRate = Number(ctx.sampleRate) || 48000;
      this.stats.contextRate = contextRate;
      this.stats.resampled = Math.abs(contextRate - 48000) > 1;
      const node = new AudioWorkletNode(ctx, 'system-audio-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          inputRate: 48000,
          contextRate,
          prebufferMs: SYSTEM_AUDIO_PREBUFFER_MS,
          ringMs: SYSTEM_AUDIO_RING_MS,
          fadeMs: SYSTEM_AUDIO_FADE_MS,
        },
      });
      this.node = node;
      const dest = ctx.createMediaStreamDestination();
      this.dest = dest;
      // В динамики НЕ подключаем: звук уходит только в WebRTC-трек.
      node.connect(dest);
      const track = dest.stream.getAudioTracks()[0];
      if (!track) throw new Error('Не удалось создать аудиодорожку системного звука.');
      try { track.contentHint = 'music'; } catch { /* необязательно */ }
      this.track = track;

      node.port.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || msg.type !== 'stats') return;
        this.stats = {
          levelDb: Number.isFinite(Number(msg.levelDb)) ? Number(msg.levelDb) : -120,
          underruns: Number(msg.underruns) || 0,
          overruns: Number(msg.overruns) || 0,
          bufferedMs: Number(msg.bufferedMs) || 0,
          contextRate: Number(msg.contextRate) || 0,
          resampled: msg.resampled === true,
          prebufferMs: Number(msg.prebufferMs) || SYSTEM_AUDIO_PREBUFFER_MS,
        };
        try { this.onStats({ ...this.stats }); } catch { /* необязательно */ }
      };

      const channel = new core.Channel();
      this.channel = channel;
      channel.onmessage = (payload) => {
        if (!this.active) return;
        let bytes = null;
        if (payload instanceof ArrayBuffer) bytes = new Uint8Array(payload);
        else if (ArrayBuffer.isView(payload)) bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
        if (!bytes || !bytes.byteLength || !this.node) return;
        try {
          this.node.port.postMessage({ type: 'pcm', data: bytes }, [bytes.buffer]);
        } catch {
          // Если буфер нельзя передать (edge case), копируем.
          try { this.node.port.postMessage({ type: 'pcm', data: bytes }); } catch { /* уже */ }
        }
      };

      // Сначала помечаем активным, чтобы сообщения канала не терялись,
      // пока идёт активация WASAPI.
      this.active = true;
      try {
        // Возвращаем фактический статус после активации: в нём уже указан
        // PID процесса WebView2, исключённого из захвата системного звука.
        this.startStatus = await invoke('start_system_audio', { onChunk: channel });
      } catch (err) {
        this.active = false;
        this.startStatus = null;
        throw new Error(String((err && err.message) || err || 'Не удалось запустить захват системного звука.'));
      }
      try { if (ctx.state === 'suspended') await ctx.resume(); } catch { /* необязательно */ }
      this.starting = false;
      return track;
    } catch (err) {
      this.starting = false;
      await this.stop();
      throw err;
    }
  }

  async stop() {
    const wasActive = this.active;
    this.active = false;
    this.starting = false;
    this.startStatus = null;
    const channel = this.channel;
    this.channel = null;
    if (channel) {
      try { channel.onmessage = null; } catch { /* уже */ }
      if (isTauri()) {
        try { await invoke('stop_system_audio'); } catch { /* уже */ }
      }
    } else if (wasActive && isTauri()) {
      try { await invoke('stop_system_audio'); } catch { /* уже */ }
    }
    const node = this.node;
    this.node = null;
    if (node) {
      try { node.port.onmessage = null; } catch { /* уже */ }
      try { node.port.postMessage({ type: 'reset' }); } catch { /* уже */ }
      try { node.disconnect(); } catch { /* уже */ }
    }
    const track = this.track;
    this.track = null;
    if (track) {
      try { track.stop(); } catch { /* уже */ }
    }
    const ctx = this.ctx;
    this.ctx = null;
    this.dest = null;
    if (ctx) {
      try { await ctx.close(); } catch { /* уже */ }
    }
    this.stats = {
      levelDb: -120, underruns: 0, overruns: 0, bufferedMs: 0,
      contextRate: 0, resampled: false, prebufferMs: SYSTEM_AUDIO_PREBUFFER_MS,
    };
  }
}
