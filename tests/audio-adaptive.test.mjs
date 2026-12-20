/* Адаптивный аудиобуфер и компенсация рассинхронизации часов. */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SystemAudioBuffer, normalizeSystemAudioOptions, BUFFER_MODES, MAX_DRIFT_CORRECTION,
} from '../shared/webrtc/system-audio-buffer.js';

function block(frames, l = 16384, r = l) {
  const a = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) { a[i * 2] = l; a[i * 2 + 1] = r; }
  return a;
}

function out(frames = 128) {
  return { L: new Float32Array(frames), R: new Float32Array(frames) };
}

test('режимы буфера: цели соответствуют ТЗ', () => {
  assert.deepEqual(BUFFER_MODES.low, { min: 20, start: 25, max: 30 });
  assert.deepEqual(BUFFER_MODES.balance, { min: 40, start: 50, max: 60 });
  assert.deepEqual(BUFFER_MODES.stability, { min: 80, start: 80, max: 120 });
  assert.equal(normalizeSystemAudioOptions({ mode: 'low' }).prebufferMs, 25);
  assert.equal(normalizeSystemAudioOptions({ mode: 'balance' }).prebufferMs, 50);
  // Неизвестный режим — безопасный по умолчанию.
  assert.equal(normalizeSystemAudioOptions({ mode: 'weird' }).mode, 'stability');
  // Явный prebufferMs важнее режима.
  assert.equal(normalizeSystemAudioOptions({ mode: 'low', prebufferMs: 80 }).prebufferMs, 80);
});

test('буфер: underrun поднимает цель, но не выше границы режима', () => {
  const b = new SystemAudioBuffer({ mode: 'low', prebufferMs: 20, ringMs: 1000, maxBufferedMs: 1000 });
  const before = b.targetPrebufferMs;
  b.pushPcm16(block(960));
  // Запускаем вывод и доводим до нехватки.
  for (let i = 0; i < 40; i++) b.process(out().L, out().R);
  assert.ok(b.underrunsSinceAdjust > 0);
  // Один интервал адаптации (1 секунда выходных кадров).
  b._adapt(48000);
  assert.ok(b.targetPrebufferMs > before);
  assert.ok(b.targetPrebufferMs <= BUFFER_MODES.low.max);
  // Много underrun подряд не выводит за максимум.
  for (let i = 0; i < 20; i++) {
    b.underrunsSinceAdjust = 1;
    b._adapt(48000);
  }
  assert.equal(b.targetPrebufferMs, BUFFER_MODES.low.max);
});

test('буфер: при стабильной работе цель медленно уменьшается до минимума режима', () => {
  const b = new SystemAudioBuffer({ mode: 'balance', prebufferMs: 60, ringMs: 1000, maxBufferedMs: 1000 });
  b.pushPcm16(block(48000));
  b.process(out().L, out().R);
  b.targetPrebufferMs = 60;
  b._setTargetMs(60);
  // 5 секунд без underrun → шаг вниз на 5 мс.
  for (let sec = 0; sec < 6; sec++) {
    b.underrunsSinceAdjust = 0;
    b.stableOutFrames = 48000 * 5;
    b._adapt(48000);
  }
  assert.ok(b.targetPrebufferMs < 60);
  assert.ok(b.targetPrebufferMs >= BUFFER_MODES.balance.min);
  // Ниже минимума не опускается.
  for (let i = 0; i < 50; i++) {
    b.underrunsSinceAdjust = 0;
    b.stableOutFrames = 48000 * 5;
    b._adapt(48000);
  }
  assert.equal(b.targetPrebufferMs, BUFFER_MODES.balance.min);
});

test('часы: коррекция ограничена ±0.5 % и не даёт слышимых скачков', () => {
  const b = new SystemAudioBuffer({ mode: 'balance', prebufferMs: 50, ringMs: 1000, maxBufferedMs: 1000 });
  // Буфер почти пуст: коррекция должна замедлить чтение, но не более предела.
  b.available = 1;
  for (let i = 0; i < 10000; i++) b._adapt(128);
  assert.ok(b.driftCorrection >= -MAX_DRIFT_CORRECTION);
  assert.ok(b.driftCorrection <= MAX_DRIFT_CORRECTION);
  assert.ok(Math.abs(b.effectiveRatio() - b.ratio) <= b.ratio * MAX_DRIFT_CORRECTION + 1e-12);
  // Полный буфер: коррекция ускоряет чтение в тех же пределах.
  b.reset();
  b.available = 48000;
  b.targetPrebufferMs = 50;
  b.prebufferFrames = 2400;
  for (let i = 0; i < 10000; i++) b._adapt(128);
  assert.ok(b.driftCorrection <= MAX_DRIFT_CORRECTION);
  assert.ok(b.driftCorrection > 0);
});

test('часы: длинная работа не теряет данные и держит задержку у цели', () => {
  const b = new SystemAudioBuffer({ mode: 'auto', prebufferMs: 50, ringMs: 300, maxBufferedMs: 200 });
  // 20 секунд ровной подачи блоками по 20 мс и вывод блоками по 128 кадров.
  let pushLeft = 0;
  let produced = 0;
  for (let t = 0; t < 20 * 50; t++) {
    if (pushLeft <= 0) { b.pushPcm16(block(960)); pushLeft = 960; }
    for (let k = 0; k < 15; k++) {
      const o = out(128);
      const written = b.process(o.L, o.R);
      produced += written;
    }
    pushLeft -= 960;
  }
  assert.ok(produced > 0);
  const st = b.consumeStats();
  assert.ok(st.bufferedMs <= 200, `задержка ${st.bufferedMs} мс`);
  assert.ok(st.targetPrebufferMs >= BUFFER_MODES.auto.min && st.targetPrebufferMs <= BUFFER_MODES.auto.max);
  assert.ok(Number.isFinite(st.driftPpm));
});
