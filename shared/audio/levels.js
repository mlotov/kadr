/* Уровни сигнала для индикаторов аудиомикшера.

   Чистые функции: их проверяют тесты, а Desktop использует их для
   индикаторов RMS, peak и клиппинга. Значения в дБFS: 0 — предел,
   -120 — тишина (ниже не показываем). */

export const SILENCE_DB = -120;
export const CLIP_THRESHOLD = -0.1;

export function clampDb(db) {
  const n = Number(db);
  if (!Number.isFinite(n)) return SILENCE_DB;
  return Math.max(SILENCE_DB, Math.min(0, n));
}

export function amplitudeToDb(amplitude) {
  const a = Number(amplitude);
  if (!Number.isFinite(a) || a <= 0) return SILENCE_DB;
  return clampDb(20 * Math.log10(a));
}

/* Пиковое значение (максимум модуля). */
export function peakAmplitude(samples) {
  if (!samples || typeof samples.length !== 'number') return 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

/* Среднеквадратичное значение. */
export function rmsAmplitude(samples) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] || 0;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

export function peakDb(samples) {
  return amplitudeToDb(peakAmplitude(samples));
}

export function rmsDb(samples) {
  return amplitudeToDb(rmsAmplitude(samples));
}

export function isClipping(samples) {
  return amplitudeToDb(peakAmplitude(samples)) >= CLIP_THRESHOLD;
}

/* Положение индикатора 0…1 для шкалы от -60 дБ до 0 дБ. */
export function meterPosition(db, floorDb = -60) {
  const v = clampDb(db);
  if (v <= floorDb) return 0;
  return Math.max(0, Math.min(1, (v - floorDb) / (0 - floorDb)));
}
