/* Расчёты по статистике getStats(), не зависящие от браузера.

   Здесь только чистые функции: их проверяют тесты, а Desktop Sender,
   Desktop Viewer и Web Viewer используют один и тот же код.

   Потери считаются по приросту между соседними замерами:
     dLost = max(0, lost - prevLost)
     dReceived = received - prevReceived
     lossPct = 100 * dLost / (dLost + dReceived)
   Расчёт возможен только при корректных данных и положительном
   знаменателе. Неизвестная статистика — это null, а не «0 %». */

/* Ключ потока: смена SSRC или трека означает новые счётчики. */
export function streamKey(report) {
  if (!report || typeof report !== 'object') return '';
  const ssrc = report.ssrc;
  if (ssrc != null && ssrc !== '') return 'ssrc:' + String(ssrc);
  const track = report.trackIdentifier;
  if (track) return 'track:' + String(track);
  return '';
}

/* Разность двух счётчиков потерь. Отрицательная коррекция packetsLost
   (бывает после переупорядочивания) не считается потерей. */
export function lossDelta({ lost, received, prevLost, prevReceived, reset = false } = {}) {
  const l = Number(lost);
  const r = Number(received);
  if (!Number.isFinite(l) || !Number.isFinite(r)) return null;
  if (reset) return null;
  const pl = Number(prevLost);
  const pr = Number(prevReceived);
  if (!Number.isFinite(pl) || !Number.isFinite(pr)) return null;
  // Полученные пакеты уменьшились — это сброс статистики, а не потери.
  if (r < pr) return null;
  // Отрицательная коррекция packetsLost (переупорядочивание): не потери.
  const dLost = Math.max(0, l - pl);
  const dRec = r - pr;
  const total = dLost + dRec;
  if (!(total > 0)) return null;
  return {
    dLost,
    dReceived: dRec,
    lossPct: Math.min(100, Math.max(0, (dLost / total) * 100)),
  };
}

/* Суммарные значения по нескольким потокам (несколько входящих RTP). */
export function sumCounters(list, keys) {
  const out = {};
  for (const k of keys) out[k] = 0;
  let any = false;
  for (const r of Array.isArray(list) ? list : []) {
    if (!r) continue;
    for (const k of keys) {
      const v = Number(r[k]);
      if (Number.isFinite(v)) { out[k] += v; any = true; }
    }
  }
  return any ? out : null;
}

/* Среднее время кодирования/декодирования на кадр, мс.
   Encode: 1000 * d(totalEncodeTime) / d(framesEncoded). */
export function perFrameMs({ time, frames, prevTime, prevFrames } = {}) {
  const t = Number(time);
  const f = Number(frames);
  const pt = Number(prevTime);
  const pf = Number(prevFrames);
  if (![t, f, pt, pf].every(Number.isFinite)) return null;
  const dFrames = f - pf;
  const dTime = t - pt;
  if (!(dFrames > 0) || !(dTime >= 0)) return null;
  return (1000 * dTime) / dFrames;
}

/* Задержка jitter-буфера на выданный кадр, мс. */
export function jitterBufferMs({ delay, emitted, prevDelay, prevEmitted } = {}) {
  const d = Number(delay);
  const e = Number(emitted);
  const pd = Number(prevDelay);
  const pe = Number(prevEmitted);
  if (![d, e, pd, pe].every(Number.isFinite)) return null;
  const dEmitted = e - pe;
  const dDelay = d - pd;
  if (!(dEmitted > 0) || !(dDelay >= 0)) return null;
  return (1000 * dDelay) / dEmitted;
}

/* Снимок счётчиков для следующего замера. */
export function nextSample(report, prev = null) {
  if (!report) return null;
  const key = streamKey(report);
  const same = !!prev && prev.key === key;
  return {
    key,
    ts: Date.now(),
    lost: Number(report.packetsLost) || 0,
    received: Number(report.packetsReceived) || 0,
    bytes: Number(report.bytesReceived) || 0,
    frames: Number(report.framesDecoded) || 0,
    time: Number(report.totalDecodeTime) || 0,
    reset: !same,
  };
}

/* Сквозная задержка не равна RTT: RTT — время пакета туда и обратно.
   Здесь только достоверно измеримые составляющие; неизвестное — null.
   e2eMs намеренно не вычисляется из RTT: без синхронизированных часов
   захвата и отображения корректная оценка невозможна. */
export function latencyBreakdown({ rtt, jitter, encodeMs, decodeMs, jitterBufferMs } = {}) {
  const num = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const out = {
    rttMs: num(rtt),
    jitterMs: num(jitter),
    encodeMs: num(encodeMs),
    decodeMs: num(decodeMs),
    jitterBufferMs: num(jitterBufferMs),
    e2eMs: null,
  };
  return out;
}

/* «Нет данных» вместо выдуманного нуля. */
export function formatMs(v) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n) || n < 0) return 'Нет данных';
  return `${Math.round(n)} мс`;
}
