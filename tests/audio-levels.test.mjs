import test from 'node:test';
import assert from 'node:assert/strict';
import {
  peakAmplitude, rmsAmplitude, peakDb, rmsDb, amplitudeToDb, meterPosition,
  isClipping, clampDb, SILENCE_DB,
} from '../shared/audio/levels.js';

test('уровни: пик и RMS считаются верно', () => {
  const s = new Float32Array([0, 0.5, -0.5, 0.25]);
  assert.equal(peakAmplitude(s), 0.5);
  assert.ok(Math.abs(rmsAmplitude(s) - Math.sqrt((0.25 + 0.25 + 0.0625) / 4)) < 1e-6);
});

test('уровни: дБFS и тишина', () => {
  assert.equal(amplitudeToDb(1), 0);
  assert.ok(Math.abs(amplitudeToDb(0.5) - (-6.0206)) < 0.001);
  assert.equal(amplitudeToDb(0), SILENCE_DB);
  assert.equal(clampDb(-500), SILENCE_DB);
  assert.equal(clampDb(5), 0);
  assert.equal(peakDb(new Float32Array(8)), SILENCE_DB);
});

test('уровни: индикатор и клиппинг', () => {
  assert.equal(meterPosition(SILENCE_DB), 0);
  assert.equal(meterPosition(0), 1);
  assert.ok(meterPosition(-30) > 0.4 && meterPosition(-30) < 0.6);
  assert.equal(isClipping(new Float32Array([0.99])), true);
  assert.equal(isClipping(new Float32Array([0.5])), false);
});
