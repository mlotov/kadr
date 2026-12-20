/* Политика отката при запросе микрофона.

   Откат разрешено делать только для необязательных подсказок частоты и
   каналов. Обработку (эхоподавление, шумоподавление, АРУ) и выбранное
   устройство менять молча нельзя: это меняет звук без согласия
   пользователя. На iOS включённое эхоподавление вызывает треск вывода
   (WebKit 326286), поэтому тихое включение особенно опасно. */

export function relaxedMicConstraints(audio) {
  const out = { ...(audio || {}) };
  delete out.channelCount;
  delete out.sampleRate;
  return out;
}

const PROCESSING_KEYS = ['noiseSuppression', 'echoCancellation', 'autoGainControl'];

/* Что изменилось бы между двумя наборами ограничений. */
export function micConstraintsChange(before, after) {
  const a = before || {};
  const b = after || {};
  const processingChanged = PROCESSING_KEYS.filter((k) => a[k] !== b[k]);
  const deviceChanged = (a.deviceId || '') !== (b.deviceId || '');
  return { processingChanged, deviceChanged, silentChange: processingChanged.length > 0 || deviceChanged };
}

/* Текст для пользователя, когда часть ограничений не применилась. */
export function micFallbackText(change, applied) {
  const parts = [];
  if (applied && applied.relaxed) parts.push('Частота и число каналов не заданы: браузер выбрал их сам.');
  if (change && change.deviceChanged) parts.push('Выбранный микрофон не применён.');
  if (change && change.processingChanged.length) parts.push('Настройки обработки микрофона не применены.');
  return parts.join(' ');
}
