import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SystemAudioBuffer, normalizeSystemAudioOptions, SYSTEM_AUDIO_INPUT_RATE,
} from '../shared/webrtc/system-audio-buffer.js';

/* Блок PCM 20 мс: 960 кадров, 16 бит, стерео (interleaved). */
function block(frames, l = 16384, r = l) {
  const a = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) { a[i * 2] = l; a[i * 2 + 1] = r; }
  return a;
}

function out(frames = 128) {
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  return { L, R };
}

test('буфер: параметры по умолчанию — предбуфер ≥80 мс, фейд 2–5 мс, 48 кГц', () => {
  const o = normalizeSystemAudioOptions({});
  assert.equal(o.inputRate, SYSTEM_AUDIO_INPUT_RATE);
  assert.equal(o.contextRate, 48000);
  assert.ok(o.prebufferMs >= 80);
  assert.ok(o.fadeMs >= 2 && o.fadeMs <= 5);
  assert.equal(o.ringMs > o.prebufferMs, true);
  // Слишком маленький предбуфер не опускается ниже 20 мс, слишком большой — ограничен.
  assert.equal(normalizeSystemAudioOptions({ prebufferMs: 1 }).prebufferMs, 20);
  assert.equal(normalizeSystemAudioOptions({ prebufferMs: 9999 }).prebufferMs, 500);
  assert.equal(normalizeSystemAudioOptions({ fadeMs: 50 }).fadeMs, 5);
});

test('буфер: до заполнения предбуфера отдаётся тишина и не считается underrun', () => {
  const b = new SystemAudioBuffer({ prebufferMs: 80, ringMs: 200 });
  assert.equal(b.prebufferFrames, 3840);
  b.pushPcm16(block(960)); // 20 мс
  const o = out();
  b.process(o.L, o.R);
  assert.ok(o.L.every((v) => v === 0));
  const st = b.consumeStats();
  assert.equal(st.underruns, 0);
  assert.equal(st.started, false);
  assert.equal(st.bufferedMs, 20);
});

test('буфер: после предбуфера звук идёт с линейным фейд-ином (без щелчка)', () => {
  const b = new SystemAudioBuffer({ prebufferMs: 80, ringMs: 200, fadeMs: 3 });
  b.pushPcm16(block(3840)); // ровно 80 мс
  const o = out(256);
  b.process(o.L, o.R);
  assert.equal(b.started, true);
  // Первый сэмпл — нулевой (фейд начинается с 0), к 3 мс (144 кадра) — полная громкость.
  assert.equal(o.L[0], 0);
  assert.ok(o.L[1] > 0 && o.L[1] < 0.01);
  assert.ok(o.L[143] < 0.5);
  assert.ok(Math.abs(o.L[144] - 0.5) < 1e-6);
  assert.ok(o.L[200] > 0.49);
  const st = b.consumeStats();
  assert.equal(st.underruns, 0);
  assert.equal(st.started, true);
  assert.ok(st.levelDb < 0 && st.levelDb > -12);
});

test('буфер: нехватка данных даёт underrun, плавное затухание и повторный предбуфер', () => {
  const b = new SystemAudioBuffer({ prebufferMs: 80, ringMs: 200, fadeMs: 2 });
  // 80 мс + 64 кадра: нехватка случится посреди блока — проверим фейд-аут.
  b.pushPcm16(block(3840 + 64));
  let blocks = 0;
  let lastReal = -1;
  for (let n = 0; n < 100; n++) {
    const o = out(128);
    const before = b.underrunFrames;
    b.process(o.L, o.R);
    const missed = b.underrunFrames - before;
    if (missed > 0) {
      // Хвост перед тишиной погашен: последний реальный сэмпл много меньше полного.
      const use = 128 - missed;
      if (use > 0) lastReal = Math.abs(o.L[use - 1]);
      assert.equal(o.L[127], 0);
      break;
    }
    blocks++;
  }
  assert.ok(blocks > 0, 'должны были прочитать данные до нехватки');
  assert.ok(lastReal >= 0 && lastReal < 0.02, `хвост фейд-аута: ${lastReal}`);
  const st = b.consumeStats();
  assert.ok(st.underruns > 0);
  assert.equal(st.started, false);
  // После паузы снова нужен предбуфер: 20 мс мало.
  b.pushPcm16(block(960));
  const o2 = out(128);
  b.process(o2.L, o2.R);
  assert.equal(o2.L.every((v) => v === 0), true);
  assert.equal(b.started, false);
  // 80 мс — снова старт.
  b.pushPcm16(block(3840));
  const o3 = out(256);
  b.process(o3.L, o3.R);
  assert.equal(b.started, true);
  assert.ok(o3.L[200] > 0.49);
});

test('буфер: переполнение ограничивает задержку и считается в overrun', () => {
  const b = new SystemAudioBuffer({ prebufferMs: 80, ringMs: 200, maxBufferedMs: 140 });
  // 300 мс данных одним куском: кольцо 200 мс, максимум буфера 140 мс.
  b.pushPcm16(block(48000 * 300 / 1000));
  const st = b.consumeStats();
  assert.ok(st.overruns > 0);
  assert.ok(st.bufferedMs <= 140 + 1);
  assert.ok(b.available <= b.maxBufferedFrames + 0.001);
});

test('буфер: при частоте контекста 44.1 кГц включается передискретизация', () => {
  const b = new SystemAudioBuffer({ contextRate: 44100, prebufferMs: 20, ringMs: 1000, maxBufferedMs: 1000 });
  assert.equal(b.resampled, true);
  assert.ok(Math.abs(b.ratio - 48000 / 44100) < 1e-9);
  b.pushPcm16(block(48000, 16384, 16384)); // 1 секунда 48 кГц
  // Секунда выхода на 44.1 кГц должна съесть ~48 000 входных кадров.
  let produced = 0;
  while (produced < 44100) {
    const o = out(128);
    b.process(o.L, o.R);
    produced += 128;
  }
  assert.ok(b.available < 600 && b.available >= 0, `осталось ${b.available}`);
  const st = b.consumeStats();
  assert.equal(st.contextRate, 44100);
  assert.equal(st.resampled, true);
  assert.equal(st.inputRate, 48000);
  assert.ok(st.levelDb > -12);
});

test('буфер: reset очищает состояние и счётчики', () => {
  const b = new SystemAudioBuffer({ prebufferMs: 20, ringMs: 100 });
  b.pushPcm16(block(5000));
  b.process(out().L, out().R);
  b.reset();
  assert.equal(b.available, 0);
  assert.equal(b.started, false);
  const st = b.consumeStats();
  assert.equal(st.underruns, 0);
  assert.equal(st.overruns, 0);
  assert.equal(st.bufferedMs, 0);
  assert.equal(st.levelDb, -120);
});
