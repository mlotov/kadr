/* Контроль суммарной исходящей нагрузки ведущего.

   availableOutgoingBitrate одного PeerConnection — это оценка WebRTC для
   конкретного соединения, а не точная пропускная способность интерфейса.
   Поэтому берём минимум по соединениям и дополняем фактической исходящей
   статистикой.

   Состояния бюджета:
     unknown      — оценка недоступна (ограничений не вводим);
     sufficient   — хватает;
     insufficient — не хватает, но есть сколько;
     zero         — доступного бюджета нет.

   Резерв: аудио (голос + системный звук) на каждого зрителя, служебный
   трафик и запас на повторные передачи. */

export const BUDGET_DEFAULTS = Object.freeze({
  overheadFactor: 0.85,   // 15% запаса на служебный трафик и ретрансмиссии
  serviceReserve: 200_000, // 200 кбит/с на служебный трафик
  voiceBitrate: 64_000,
  screenAudioBitrate: 128_000,
});

/* peers: [{ availableOutgoingBitrate, bitrateMbps, appliedBitrate }] */
export function computeOutboundBudget(peers, opts = {}) {
  const o = { ...BUDGET_DEFAULTS, ...opts };
  const list = Array.isArray(peers) ? peers : [];
  const count = Math.max(1, list.length);

  let est = null;
  for (const p of list) {
    const v = Number(p && p.availableOutgoingBitrate);
    if (Number.isFinite(v) && v > 0) est = est == null ? v : Math.min(est, v);
  }
  if (est == null) return { state: 'unknown', perViewer: null, total: null, estimate: null, actual: 0, needed: 0 };

  let actual = 0;
  for (const p of list) {
    const b = Number(p && p.bitrateMbps);
    if (Number.isFinite(b) && b > 0) actual += b * 1e6;
  }
  const reserve = count * (o.voiceBitrate + o.screenAudioBitrate) + o.serviceReserve;
  const usable = Math.max(0, est * o.overheadFactor - reserve);
  const total = Math.floor(usable);
  const perViewer = Math.floor(usable / count);
  const needed = list.reduce((sum, p) => sum + (Number(p && p.appliedBitrate) || 0), 0);

  if (total <= 0) return { state: 'zero', perViewer: 0, total: 0, estimate: est, actual, needed };
  if (needed > total || actual > est * 0.9) {
    return { state: 'insufficient', perViewer, total, estimate: est, actual, needed };
  }
  return { state: 'sufficient', perViewer, total, estimate: est, actual, needed };
}

/* Новые битрейты зрителей при нехватке: пропорционально, не ниже minBitrate. */
export function scaleBitrates(profiles, totalBudget, minBitrate = 200_000) {
  const list = Array.isArray(profiles) ? profiles : [];
  const total = list.reduce((sum, p) => sum + (Number(p && p.bitrate) || 0), 0);
  if (!(total > 0) || !(totalBudget > 0)) return list.map((p) => ({ ...p }));
  const ratio = totalBudget / total;
  return list.map((p) => ({
    ...p,
    bitrate: Math.max(minBitrate, Math.round((Number(p.bitrate) || 0) * ratio)),
  }));
}
