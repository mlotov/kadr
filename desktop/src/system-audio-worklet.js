/* AudioWorklet для системного звука.
   Принимает PCM 16 бит, 48 кГц, стерео (interleaved) блоками по 20 мс.
   Вся логика буфера (предбуфер ≥80 мс, фейды 2–5 мс, передискретизация
   под частоту AudioContext, подсчёт underrun/overrun) — в
   shared/webrtc/system-audio-buffer.js, чтобы её можно было тестировать. */

import { SystemAudioBuffer } from '../shared/webrtc/system-audio-buffer.js';

class SystemAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.buf = new SystemAudioBuffer({
      contextRate: o.contextRate || sampleRate || 48000,
      mode: o.mode,
      prebufferMs: o.prebufferMs,
      ringMs: o.ringMs,
      fadeMs: o.fadeMs,
      maxBufferedMs: o.maxBufferedMs,
    });
    this.statsFrames = 0;
    this.statsEvery = Math.round((sampleRate || 48000) * 0.1);
    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'pcm' && msg.data) {
        let view;
        try {
          view = msg.data instanceof ArrayBuffer
            ? new Int16Array(msg.data)
            : new Int16Array(msg.data.buffer, msg.data.byteOffset, Math.floor(msg.data.byteLength / 2));
        } catch {
          return;
        }
        this.buf.pushPcm16(view);
      } else if (msg.type === 'reset') {
        this.buf.reset();
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const chL = out[0];
    const chR = out.length > 1 ? out[1] : out[0];
    this.buf.process(chL, chR);
    this.statsFrames += chL.length;
    if (this.statsFrames >= this.statsEvery) {
      this.statsFrames = 0;
      const stats = this.buf.consumeStats();
      this.port.postMessage({ type: 'stats', ...stats });
    }
    return true;
  }
}

registerProcessor('system-audio-processor', SystemAudioProcessor);
