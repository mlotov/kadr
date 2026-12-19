/* Обработка микрофона: ограничения getUserMedia, чтение фактических
   настроек дорожки, подсказка кодировщику о типе контента.

   Три функции обработки звука — разные вещи:
     noiseSuppression  — убирает фоновый шум;
     echoCancellation  — борется с попаданием воспроизводимого звука в микрофон;
     autoGainControl   — управляет уровнем громкости голоса.
   Пользователь управляет ими независимо. Ни одна из них не применяется
   к системному звуку. */

export function micProcessingSupport(mediaDevices) {
  const out = { noiseSuppression: false, echoCancellation: false, autoGainControl: false };
  try {
    const md = mediaDevices || (typeof navigator !== 'undefined' ? navigator.mediaDevices : null);
    if (!md || typeof md.getSupportedConstraints !== 'function') return out;
    const c = md.getSupportedConstraints() || {};
    out.noiseSuppression = !!c.noiseSuppression;
    out.echoCancellation = !!c.echoCancellation;
    out.autoGainControl = !!c.autoGainControl;
  } catch { /* считаем, что не поддерживается */ }
  return out;
}

/* Ограничения для микрофона: обработка включается/выключается по
   настройкам пользователя. */
export function buildMicConstraints(options = {}) {
  const o = options || {};
  const audio = {
    echoCancellation: o.echoCancellation !== false,
    noiseSuppression: o.noiseSuppression !== false,
    autoGainControl: o.autoGainControl !== false,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
  };
  if (o.deviceId) audio.deviceId = { exact: o.deviceId };
  return audio;
}

/* Фактические параметры обработки, которые применил браузер. */
export function readMicProcessing(track) {
  const out = { noiseSuppression: null, echoCancellation: null, autoGainControl: null, deviceId: '' };
  if (!track || typeof track.getSettings !== 'function') return out;
  try {
    const s = track.getSettings() || {};
    if (typeof s.noiseSuppression === 'boolean') out.noiseSuppression = s.noiseSuppression;
    if (typeof s.echoCancellation === 'boolean') out.echoCancellation = s.echoCancellation;
    if (typeof s.autoGainControl === 'boolean') out.autoGainControl = s.autoGainControl;
    if (typeof s.deviceId === 'string') out.deviceId = s.deviceId;
  } catch { /* нет настроек */ }
  return out;
}

/* Три состояния каждой функции обработки:
     'on'        — подтверждена включённой;
     'off'       — подтверждена выключенной;
     'unknown'   — браузер не сообщил / не поддерживается.
   Неизвестное НЕ считается подтверждением ни включения, ни выключения. */
export function micProcessingState(actual, key) {
  const a = actual || {};
  const v = a[key];
  if (v === true) return 'on';
  if (v === false) return 'off';
  return 'unknown';
}

export function micProcessingStates(actual) {
  return {
    noiseSuppression: micProcessingState(actual, 'noiseSuppression'),
    echoCancellation: micProcessingState(actual, 'echoCancellation'),
    autoGainControl: micProcessingState(actual, 'autoGainControl'),
  };
}

/* Совпадают ли фактические настройки дорожки с желаемыми.
   Неизвестное (null) НЕ считаем совпавшим: браузер не подтвердил —
   значит, результат не подтверждён. Возвращает { ok, unknown, mismatched }. */
export function micProcessingMatches(actual, wanted) {
  const a = actual || {};
  const w = wanted || {};
  const keys = ['noiseSuppression', 'echoCancellation', 'autoGainControl'];
  const unknown = [];
  const mismatched = [];
  for (const k of keys) {
    if (w[k] === undefined) continue;
    const v = a[k];
    if (v === null || v === undefined) { unknown.push(k); continue; }
    if (v !== w[k]) mismatched.push(k);
  }
  return { ok: mismatched.length === 0 && unknown.length === 0, unknown, mismatched };
}

/* Применённые значения по дорожке: то, что реально подтвердил браузер. */
export function micProcessingSummary(actual) {
  const st = micProcessingStates(actual);
  const text = (v) => (v === 'on' ? 'вкл' : v === 'off' ? 'выкл' : 'неизвестно');
  return `шумоподавление: ${text(st.noiseSuppression)}, эхоподавление: ${text(st.echoCancellation)}, АРУ: ${text(st.autoGainControl)}`;
}

/* Подсказка кодировщику о типе контента. Это именно подсказка: браузер
   может её проигнорировать — не считаем её гарантией качества.
   balanced → detail в contentHint (чёткость текста), но деградация
   maintain-framerate (см. sender.js). */
export function setContentHint(track, hint) {
  if (!track) return false;
  const value = hint === 'motion' ? 'motion' : 'detail';
  try {
    if (track.contentHint === value) return true;
    track.contentHint = value;
    return track.contentHint === value;
  } catch {
    return false;
  }
}

/* Политика деградации для режима контента. */
export function degradationFor(hint) {
  if (hint === 'motion') return 'maintain-framerate';
  if (hint === 'balanced') return 'balanced';
  return 'maintain-resolution';
}
