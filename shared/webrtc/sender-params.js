/* Применение параметров RTCRtpSender и проверка результата.

   getParameters() и setParameters() идут без промежуточного await, чтобы
   не потерять изменения, внесённые браузером между вызовами.

   Результат разделяет два разных понятия:
     accepted — браузер принял параметры (setParameters не бросил ошибку);
     verified — параметры реально видны в getParameters() после применения.

   setParameters не гарантирует, что браузер применил всё: например,
   maxFramerate может быть молча проигнорирован. Поэтому «принято» и
   «достигнуто» — разные вещи. */

export async function setSenderParams(sender, wanted) {
  const result = {
    accepted: { bitrate: false, fps: false, scale: false, degradation: false },
    verified: { bitrate: false, fps: false, scale: false, degradation: false },
    params: null,
  };
  if (!sender || typeof sender.setParameters !== 'function' || typeof sender.getParameters !== 'function') return result;
  const w = wanted || {};
  let params;
  try { params = sender.getParameters(); } catch { return result; }
  if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
  const enc = params.encodings[0];
  if (Number.isFinite(w.bitrate) && w.bitrate > 0) enc.maxBitrate = w.bitrate;
  if (Number.isFinite(w.fps) && w.fps > 0) enc.maxFramerate = w.fps;
  if (Number.isFinite(w.scale) && w.scale >= 1) enc.scaleResolutionDownBy = w.scale;
  if (typeof w.degradation === 'string' && w.degradation) params.degradationPreference = w.degradation;

  try {
    await sender.setParameters(params);
    result.accepted.bitrate = Number.isFinite(w.bitrate) && w.bitrate > 0;
    result.accepted.fps = Number.isFinite(w.fps) && w.fps > 0;
    result.accepted.scale = Number.isFinite(w.scale) && w.scale >= 1;
    result.accepted.degradation = typeof w.degradation === 'string' && !!w.degradation;
  } catch {
    // Браузер мог отвергнуть объект целиком (чаще всего — неизвестное поле).
    // Пробуем по одному полю, чтобы применить хотя бы часть.
    const fields = [
      ['bitrate', (p) => { p.encodings[0].maxBitrate = w.bitrate; }],
      ['fps', (p) => { p.encodings[0].maxFramerate = w.fps; }],
      ['scale', (p) => { p.encodings[0].scaleResolutionDownBy = w.scale; }],
      ['degradation', (p) => { p.degradationPreference = w.degradation; }],
    ];
    for (const [key, mutate] of fields) {
      if (w[key] === undefined || w[key] === null) continue;
      try {
        const p = sender.getParameters();
        if (!p.encodings || p.encodings.length === 0) p.encodings = [{}];
        mutate(p);
        await sender.setParameters(p);
        result.accepted[key] = true;
      } catch { /* поле не поддерживается */ }
    }
  }

  // Читаем фактические параметры после применения.
  let after = null;
  try { after = sender.getParameters(); } catch { after = null; }
  result.params = after;
  const encAfter = after && after.encodings && after.encodings[0] ? after.encodings[0] : null;
  if (encAfter) {
    if (Number.isFinite(w.bitrate) && Number.isFinite(encAfter.maxBitrate) && encAfter.maxBitrate === w.bitrate) result.verified.bitrate = true;
    if (Number.isFinite(w.fps) && Number.isFinite(encAfter.maxFramerate) && Math.abs(encAfter.maxFramerate - w.fps) < 0.01) result.verified.fps = true;
    if (Number.isFinite(w.scale) && Number.isFinite(encAfter.scaleResolutionDownBy) && Math.abs(encAfter.scaleResolutionDownBy - w.scale) < 0.01) result.verified.scale = true;
  }
  if (typeof w.degradation === 'string' && after && after.degradationPreference === w.degradation) result.verified.degradation = true;
  return result;
}
