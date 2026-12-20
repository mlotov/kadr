/* Кольцевой буфер системного звука: PCM 16 бит / 48 кГц / стерео →
   плавный поток для MediaStreamAudioDestinationNode.

   Возможности:
     • Передискретизация под частоту AudioContext (линейная интерполяция).
     • Предбуфер с режимами: low (20–30 мс), balance (40–60 мс),
       stability (80–120 мс), auto (адаптивный).
     • Плавная адаптация: при underrun целевой буфер растёт, при долгой
       стабильной работе медленно уменьшается. Без бесконечного роста
       задержки.
     • Компенсация рассинхронизации часов: медленная ограниченная
       коррекция отношения частот (±0.5 %, слышимых скачков высоты нет).
     • Фейды 2–5 мс на старте и при нехватке данных.
     • Честный подсчёт underrun/overrun и статистика.

   Модуль не зависит от Web Audio API и тестируется в Node. */

export const SYSTEM_AUDIO_INPUT_RATE = 48000;

/* Целевые диапазоны предбуфера, мс. Это стартовые цели для проверки
   на реальном оборудовании, а не гарантия сквозной задержки. */
export const BUFFER_MODES = Object.freeze({
  low: Object.freeze({ min: 20, start: 25, max: 30 }),
  balance: Object.freeze({ min: 40, start: 50, max: 60 }),
  stability: Object.freeze({ min: 80, start: 80, max: 120 }),
  auto: Object.freeze({ min: 25, start: 50, max: 100 }),
});

/* Предел коррекции часов: 0.5 %. */
export const MAX_DRIFT_CORRECTION = 0.005;

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export function normalizeBufferMode(mode) {
  return Object.prototype.hasOwnProperty.call(BUFFER_MODES, mode) ? mode : 'stability';
}

export function normalizeSystemAudioOptions(opts = {}) {
  const o = opts || {};
  const mode = normalizeBufferMode(o.mode);
  const range = BUFFER_MODES[mode];
  const contextRate = clamp(Number(o.contextRate) || 48000, 8000, 192000);
  const prebufferMs = clamp(
    Number.isFinite(Number(o.prebufferMs)) ? Number(o.prebufferMs) : range.start,
    20,
    500,
  );
  const ringMs = clamp(Number.isFinite(Number(o.ringMs)) ? Number(o.ringMs) : 200, prebufferMs + 40, 1000);
  // Фейды по требованию: 2–5 мс.
  const fadeMs = clamp(Number.isFinite(Number(o.fadeMs)) ? Number(o.fadeMs) : 3, 2, 5);
  const maxBufferedMs = clamp(
    Number.isFinite(Number(o.maxBufferedMs)) ? Number(o.maxBufferedMs) : prebufferMs + 60,
    prebufferMs,
    ringMs,
  );
  return { inputRate: SYSTEM_AUDIO_INPUT_RATE, contextRate, prebufferMs, ringMs, fadeMs, maxBufferedMs, mode };
}

export class SystemAudioBuffer {
  constructor(options = {}) {
    this.opts = normalizeSystemAudioOptions(options);
    const { inputRate, contextRate, prebufferMs, ringMs, fadeMs, maxBufferedMs, mode } = this.opts;
    this.capacity = Math.max(1024, Math.round((ringMs * inputRate) / 1000));
    this.mode = mode;
    this.rangeMs = BUFFER_MODES[mode];
    // Текущая цель предбуфера (может расти и уменьшаться).
    this.targetPrebufferMs = prebufferMs;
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
    // Коррекция рассинхронизации часов.
    this.driftCorrection = 0;
    // Адаптация цели.
    this.adjustOutFrames = 0;
    this.stableOutFrames = 0;
    this.underrunsSinceAdjust = 0;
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
    this.driftCorrection = 0;
    this.adjustOutFrames = 0;
    this.stableOutFrames = 0;
    this.underrunsSinceAdjust = 0;
  }

  /* Сменить режим на ходу: цель и границы пересчитываются, данные и
     счётчики сохраняются. */
  setMode(mode) {
    const m = normalizeBufferMode(mode);
    this.mode = m;
    this.rangeMs = BUFFER_MODES[m];
    this.targetPrebufferMs = this.rangeMs.start;
    this.prebufferFrames = Math.max(1, Math.round((this.targetPrebufferMs * this.opts.inputRate) / 1000));
    this.maxBufferedFrames = Math.max(
      this.prebufferFrames,
      Math.round(((this.targetPrebufferMs + 60) * this.opts.inputRate) / 1000),
    );
    return m;
  }

  /* Текущее отношение чтения с учётом коррекции часов. */
  effectiveRatio() {
    return this.ratio * (1 + this.driftCorrection);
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
      const cap = n;
      for (let i = 0; i < frames; i++) {
        // Для линейной интерполяции нужны два соседних кадра.
        if (this.available < 2) {
          // Нехватка данных: остаток блока — тишина, плавно гасим хвост.
          this.underrunFrames += frames - i;
          this.underrunsSinceAdjust += 1;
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
        const ratio = this.effectiveRatio();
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
    if (written > 0) this._adapt(frames);
    return written;
  }

  /* Медленная коррекция часов и цели предбуфера.

     Коррекция: ошибка заполнения (available / target − 1) плавно
     переводится в отношение частот. Шаг крошечный (не более 0.02 % за
     блок), предел ±0.5 % — высота звука не прыгает.

     Цель: after underrun растёт на 10 мс, после 5 с стабильной работы
     уменьшается на 5 мс в границах режима. Так буфер не накапливает
     задержку бесконечно. */
  _adapt(frames) {
    const targetFrames = Math.max(1, this.targetPrebufferMs * this.opts.inputRate / 1000);
    const fill = this.available / targetFrames;
    const err = clamp(fill - 1, -1, 1);
    const step = clamp(err * 0.0002, -0.0002, 0.0002);
    this.driftCorrection = clamp(this.driftCorrection + step, -MAX_DRIFT_CORRECTION, MAX_DRIFT_CORRECTION);

    this.adjustOutFrames += frames;
    const perSecond = this.opts.contextRate;
    if (this.adjustOutFrames >= perSecond) {
      this.adjustOutFrames = 0;
      const range = this.rangeMs;
      if (this.underrunsSinceAdjust > 0) {
        this._setTargetMs(this.targetPrebufferMs + 10); // не ниже текущего, вверх
        this.stableOutFrames = 0;
      } else {
        this.stableOutFrames += perSecond;
        if (this.stableOutFrames >= perSecond * 5 && this.targetPrebufferMs > range.min) {
          this._setTargetMs(this.targetPrebufferMs - 5); // стабильно — уменьшаем
          this.stableOutFrames = 0;
        }
      }
      this.underrunsSinceAdjust = 0;
    }
  }

  _setTargetMs(ms) {
    const range = this.rangeMs;
    const next = clamp(ms, range.min, range.max);
    if (next === this.targetPrebufferMs) return;
    this.targetPrebufferMs = next;
    this.prebufferFrames = Math.max(1, Math.round((next * this.opts.inputRate) / 1000));
    const maxMs = Math.min(this.opts.ringMs, next + 60);
    this.maxBufferedFrames = Math.max(this.prebufferFrames, Math.round((maxMs * this.opts.inputRate) / 1000));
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
      targetPrebufferMs: this.targetPrebufferMs,
      mode: this.mode,
      driftPpm: Math.round(this.driftCorrection * 1e6),
      fadeMs: this.opts.fadeMs,
      started: this.started,
    };
  }
}
