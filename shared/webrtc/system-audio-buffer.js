/* Кольцевой буфер системного звука: PCM 16 бит / 48 кГц / стерео →
   плавный поток для MediaStreamAudioDestinationNode.

   Зачем отдельный модуль:
     • WebView2 может создать AudioContext с частотой, отличной от 48 кГц
       (например, 44.1 кГц). Тогда вход передискретизируется линейной
       интерполяцией, а не играет с неверной скоростью.
     • Перед началом вывода накапливается предбуфер (по умолчанию 80 мс),
       чтобы первые блоки из Rust не вызвали «дёрганье» и щелчки.
     • На старте после паузы и на затухании перед нехваткой данных
       применяются линейные фейды 2–5 мс — без щелчков на стыках.
     • Нехватка данных (underrun) и переполнение (overrun) считаются
       честно и отдаются в диагностику.

   Модуль не зависит от Web Audio API и тестируется в Node. */

export const SYSTEM_AUDIO_INPUT_RATE = 48000;

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export function normalizeSystemAudioOptions(opts = {}) {
  const o = opts || {};
  const contextRate = clamp(Number(o.contextRate) || 48000, 8000, 192000);
  const prebufferMs = clamp(Number.isFinite(Number(o.prebufferMs)) ? Number(o.prebufferMs) : 80, 20, 500);
  const ringMs = clamp(Number.isFinite(Number(o.ringMs)) ? Number(o.ringMs) : 200, prebufferMs + 40, 1000);
  // Фейды по требованию: 2–5 мс.
  const fadeMs = clamp(Number.isFinite(Number(o.fadeMs)) ? Number(o.fadeMs) : 3, 2, 5);
  const maxBufferedMs = clamp(
    Number.isFinite(Number(o.maxBufferedMs)) ? Number(o.maxBufferedMs) : prebufferMs + 60,
    prebufferMs,
    ringMs,
  );
  return { inputRate: SYSTEM_AUDIO_INPUT_RATE, contextRate, prebufferMs, ringMs, fadeMs, maxBufferedMs };
}

export class SystemAudioBuffer {
  constructor(options = {}) {
    this.opts = normalizeSystemAudioOptions(options);
    const { inputRate, contextRate, prebufferMs, ringMs, fadeMs, maxBufferedMs } = this.opts;
    this.capacity = Math.max(1024, Math.round((ringMs * inputRate) / 1000));
    this.prebufferFrames = Math.max(1, Math.round((prebufferMs * inputRate) / 1000));
    this.maxBufferedFrames = Math.max(this.prebufferFrames, Math.round((maxBufferedMs * inputRate) / 1000));
    // Сколько входных кадров приходится на один выходной кадр.
    this.ratio = inputRate / contextRate;
    this.resampled = Math.abs(contextRate - inputRate) > 1;
    this.fadeFrames = Math.max(1, Math.round((fadeMs * contextRate) / 1000));
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.writePos = 0;
    this.readPos = 0; // дробный индекс самого старого кадра (во входных кадрах)
    this.available = 0; // доступно входных кадров (дробное)
    this.started = false;
    this.fadeInRemaining = 0;
    this.underrunFrames = 0;
    this.overrunFrames = 0;
    this.peak = 0;
    this.totalFrames = 0;
  }

  reset() {
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;
    this.started = false;
    this.fadeInRemaining = 0;
    this.underrunFrames = 0;
    this.overrunFrames = 0;
    this.peak = 0;
    this.totalFrames = 0;
  }

  _dropOldest(frames) {
    const n = frames | 0;
    if (n <= 0) return;
    this.readPos = (this.readPos + n) % this.capacity;
    this.available = Math.max(0, this.available - n);
    this.overrunFrames += n;
  }

  /* Принимает Int16Array (interleaved L,R). */
  pushPcm16(view) {
    if (!view || typeof view.length !== 'number') return;
    const frames = Math.floor(view.length / 2);
    if (frames <= 0) return;
    const n = this.capacity;
    let start = 0;
    if (frames > n) {
      start = frames - n;
      this.overrunFrames += start;
    }
    for (let i = start; i < frames; i++) {
      if (this.available >= n) this._dropOldest(1);
      const l = view[i * 2] / 32768;
      const r = view[i * 2 + 1] / 32768;
      this.left[this.writePos] = l;
      this.right[this.writePos] = r;
      this.writePos = (this.writePos + 1) % n;
      this.available += 1;
    }
    // Ограничиваем накопленную задержку: при всплеске доставки
    // отбрасываем самые старые кадры, а не копим их до размера кольца.
    if (this.available > this.maxBufferedFrames) {
      this._dropOldest(Math.floor(this.available - this.maxBufferedFrames));
    }
  }

  /* Заполняет выходные буферы (длина = кадры AudioWorklet, обычно 128).
     outR может совпадать с outL (моно). Возвращает число реально
     записанных выходных кадров. */
  process(outL, outR) {
    const frames = outL.length;
    const outRight = outR && outR !== outL ? outR : null;
    const n = this.capacity;
    let written = 0;
    if (this.started) {
      const ratio = this.ratio;
      const cap = n;
      for (let i = 0; i < frames; i++) {
        // Для линейной интерполяции нужны два соседних кадра.
        if (this.available < 2) {
          // Нехватка данных: остаток блока — тишина, плавно гасим хвост.
          this.underrunFrames += frames - i;
          const from = Math.max(0, i - this.fadeFrames);
          for (let k = from; k < i; k++) {
            const g = (i - k) / this.fadeFrames;
            outL[k] *= g;
            if (outRight) outRight[k] *= g;
          }
          for (let k = i; k < frames; k++) {
            outL[k] = 0;
            if (outRight) outRight[k] = 0;
          }
          written = i;
          this.started = false;
          this.fadeInRemaining = 0;
          break;
        }
        const base = Math.floor(this.readPos);
        const frac = this.readPos - base;
        const idx0 = ((base % cap) + cap) % cap;
        const idx1 = (idx0 + 1) % cap;
        let l = this.left[idx0] + (this.left[idx1] - this.left[idx0]) * frac;
        let r = this.right[idx0] + (this.right[idx1] - this.right[idx0]) * frac;
        if (this.fadeInRemaining > 0) {
          const g = 1 - this.fadeInRemaining / this.fadeFrames;
          l *= g;
          r *= g;
          this.fadeInRemaining -= 1;
        }
        outL[i] = l;
        if (outRight) outRight[i] = r;
        const a = Math.max(Math.abs(l), Math.abs(r));
        if (a > this.peak) this.peak = a;
        this.readPos += ratio;
        if (this.readPos >= cap) this.readPos -= cap;
        this.available -= ratio;
        written = i + 1;
      }
    } else {
      // Копим предбуфер: до его заполнения отдаём тишину.
      if (this.available >= this.prebufferFrames) {
        this.started = true;
        this.fadeInRemaining = this.fadeFrames;
        return this.process(outL, outR);
      }
      for (let i = 0; i < frames; i++) {
        outL[i] = 0;
        if (outRight) outRight[i] = 0;
      }
    }
    this.totalFrames += frames;
    return written;
  }

  /* Снимок статистики за интервал; peak сбрасывается. */
  consumeStats() {
    const peak = this.peak;
    const levelDb = peak > 0 ? Math.max(-120, Math.min(0, 20 * Math.log10(peak))) : -120;
    this.peak = 0;
    return {
      levelDb,
      underruns: this.underrunFrames,
      overruns: this.overrunFrames,
      bufferedMs: Math.round((this.available / this.opts.inputRate) * 1000),
      totalFrames: this.totalFrames,
      contextRate: this.opts.contextRate,
      inputRate: this.opts.inputRate,
      resampled: this.resampled,
      prebufferMs: this.opts.prebufferMs,
      fadeMs: this.opts.fadeMs,
      started: this.started,
    };
  }
}
