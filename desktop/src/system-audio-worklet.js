/* AudioWorklet для системного звука.
   Принимает PCM 16 бит, 48 кГц, стерео (interleaved) блоками по 20 мс,
   складывает в кольцевой буфер и отдаёт в MediaStreamAudioDestinationNode.
   При нехватке данных выдаёт нули (без разрывов), при переполнении
   отбрасывает самые старые сэмплы. Раз в ~100 мс шлёт статистику. */

class SystemAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    const rate = opts.sampleRate || sampleRate || 48000;
    // 100 мс буфера: компенсирует дрожание доставки блоков из Rust.
    const ringFrames = Math.max(1024, Math.round((opts.ringMs || 100) * rate / 1000));
    this.ringFrames = ringFrames;
    this.left = new Float32Array(ringFrames);
    this.right = new Float32Array(ringFrames);
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;
    this.underrunFrames = 0;
    this.overrunFrames = 0;
    this.peak = 0;
    this.statsFrames = 0;
    this.totalFrames = 0;
    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'pcm' && msg.data) this.pushPcm(msg.data);
      else if (msg.type === 'reset') this.reset();
    };
  }

  reset() {
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;
    this.underrunFrames = 0;
    this.overrunFrames = 0;
    this.peak = 0;
  }

  pushPcm(buffer) {
    let view;
    try {
      view = buffer instanceof ArrayBuffer
        ? new Int16Array(buffer)
        : new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 2));
    } catch {
      return;
    }
    const frames = Math.floor(view.length / 2);
    if (!frames) return;
    const n = this.ringFrames;
    // Если incoming больше кольца — берём только хвост.
    let startFrame = 0;
    if (frames > n) {
      startFrame = frames - n;
      this.overrunFrames += frames - n;
    }
    for (let i = startFrame; i < frames; i++) {
      if (this.available >= n) {
        // Переполнение: сдвигаем чтение, теряем самый старый кадр.
        this.readPos = (this.readPos + 1) % n;
        this.available -= 1;
        this.overrunFrames += 1;
      }
      const l = view[i * 2] / 32768;
      const r = view[i * 2 + 1] / 32768;
      this.left[this.writePos] = l;
      this.right[this.writePos] = r;
      this.writePos = (this.writePos + 1) % n;
      this.available += 1;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const chL = out[0];
    const chR = out.length > 1 ? out[1] : out[0];
    const frames = chL.length;
    const n = this.ringFrames;
    const avail = this.available;
    const use = Math.min(avail, frames);
    for (let i = 0; i < use; i++) {
      const l = this.left[this.readPos];
      const r = this.right[this.readPos];
      chL[i] = l;
      chR[i] = r;
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > this.peak) this.peak = a;
      this.readPos = (this.readPos + 1) % n;
    }
    for (let i = use; i < frames; i++) {
      chL[i] = 0;
      chR[i] = 0;
    }
    if (use < frames) this.underrunFrames += frames - use;
    this.available -= use;
    this.statsFrames += frames;
    this.totalFrames += frames;
    const statsEvery = Math.round((sampleRate || 48000) * 0.1);
    if (this.statsFrames >= statsEvery) {
      this.statsFrames = 0;
      const peakDb = this.peak > 0 ? 20 * Math.log10(this.peak) : -120;
      this.port.postMessage({
        type: 'stats',
        levelDb: Math.max(-120, Math.min(0, peakDb)),
        underruns: this.underrunFrames,
        overruns: this.overrunFrames,
        bufferedMs: Math.round((this.available / (sampleRate || 48000)) * 1000),
        totalFrames: this.totalFrames,
      });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor('system-audio-processor', SystemAudioProcessor);
