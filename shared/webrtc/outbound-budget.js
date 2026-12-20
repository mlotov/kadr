/* Распределение исходящего видеобюджета ведущего.

   Главный принцип: каждое соединение ограничивается САМОСТОЯТЕЛЬНО.
   availableOutgoingBitrate одного PeerConnection — это оценка WebRTC для
   этого соединения, а не пропускная способность интерфейса ведущего.
   Раньше брался минимум оценок по всем зрителям и делился на всех:
   один медленный зритель снижал качество всем. Теперь так нельзя.

   Общий лимит исходящего канала определяется отдельно и только при
   достоверных данных:
     • manual      — лимит задал пользователь (totalUplinkBps);
     • congestion  — все зрители отчитались и видны устойчивые перегрузки,
                     тогда канал оценивается по фактическому трафику;
     • unknown     — данных нет: общий лимит не вводим.

   Когда общий лимит известен, бюджет делится по weighted max-min
   fairness: сначала каждый получает свой минимум, остаток — по весам,
   но не больше запроса и не больше собственного потолка соединения.

   Резерв: аудио (голос + системный звук) только если оно реально
   передаётся, плюс служебный трафик. */

export const BUDGET_DEFAULTS = Object.freeze({
  overheadFactor: 0.85,     // 15% на RTP/RTCP, повторные передачи, накладные расходы
  serviceReserve: 200_000,  // 200 кбит/с на служебный трафик
  voiceBitrate: 64_000,
  screenAudioBitrate: 128_000,
  minVideoBitrate: 200_000,
  congestionRatio: 0.9,     // фактический трафик у потолка оценки = перегрузка
  congestionHeadroom: 1.1,
});

function positive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* Аудиорезерв конкретного зрителя: считаем только реально передаваемое. */
export function audioReserveFor(peer = {}, opts = {}) {
  const o = { ...BUDGET_DEFAULTS, ...opts };
  const voice = peer.sendingVoice === false ? 0 : positive(peer.voiceBitrate) || o.voiceBitrate;
  const screen = peer.sendingScreenAudio === false ? 0 : positive(peer.screenAudioBitrate) || o.screenAudioBitrate;
  return voice + screen;
}

/* Независимый видеопотолок одного соединения по его собственной оценке. */
export function peerIndependentCap(peer = {}, opts = {}) {
  const o = { ...BUDGET_DEFAULTS, ...opts };
  const avail = positive(peer.availableOutgoingBitrate);
  if (!avail) return null;
  return Math.max(0, Math.floor(avail * o.overheadFactor - audioReserveFor(peer, o)));
}

/* Weighted max-min fairness.

   demands — массив запросов (бит/с), weights — веса (по умолчанию 1).
   Возвращает массив выданных значений. Никто не получает больше запроса;
   остаток после «насытившихся» делится между остальными по весам.
   Если total <= 0 — всем 0. */
export function allocateFairShares(demands, total, { minBitrate = 0, weights = null } = {}) {
  const list = Array.isArray(demands) ? demands.map((d) => Math.max(0, Number(d) || 0)) : [];
  const n = list.length;
  if (n === 0) return [];
  const budget = Math.max(0, Number(total) || 0);
  const w = list.map((_, i) => {
    const v = Array.isArray(weights) ? Number(weights[i]) : 1;
    return Number.isFinite(v) && v > 0 ? v : 1;
  });
  const out = new Array(n).fill(0);
  if (budget <= 0) return out;

  let remaining = budget;
  const open = new Set(list.map((_, i) => i));
  // Несколько проходов: на каждом шаге делим остаток по весам и закрываем
  // тех, кому хватает запроса (или минимума).
  for (let pass = 0; pass < n + 1 && open.size > 0 && remaining > 0; pass++) {
    let weightSum = 0;
    for (const i of open) weightSum += w[i];
    if (!(weightSum > 0)) break;
    let closedAny = false;
    for (const i of [...open]) {
      const share = (remaining * w[i]) / weightSum;
      const want = list[i];
      const floor = Math.max(0, Number(minBitrate) || 0);
      // Запрос меньше справедливой доли — отдаём запрос, остаток другим.
      if (want <= share) {
        out[i] = want;
        remaining -= want;
        open.delete(i);
        closedAny = true;
      } else if (floor > share && want >= floor) {
        // Ниже минимума не опускаем, но не больше остатка.
        const give = Math.min(floor, remaining);
        out[i] = give;
        remaining -= give;
        open.delete(i);
        closedAny = true;
      }
    }
    if (!closedAny) {
      // Все открытые получают долю по весам.
      for (const i of [...open]) {
        const share = (remaining * w[i]) / weightSum;
        out[i] = Math.min(list[i], share);
        open.delete(i);
      }
      remaining = 0;
      break;
    }
  }
  // Округление вниз до целых бит/с, без превышения бюджета.
  let sum = 0;
  const rounded = out.map((v) => Math.floor(v));
  for (const v of rounded) sum += v;
  let over = sum - budget;
  for (let i = rounded.length - 1; i >= 0 && over > 0; i--) {
    const cut = Math.min(over, rounded[i]);
    rounded[i] -= cut;
    over -= cut;
  }
  return rounded;
}

/* Общая оценка исходящего канала ведущего.

   Возвращает { source, bps }: source = 'manual' | 'congestion' | 'unknown'. */
export function estimateUplink(peers, opts = {}) {
  const o = { ...BUDGET_DEFAULTS, ...opts };
  const list = Array.isArray(peers) ? peers : [];
  const manual = positive(o.totalUplinkBps);
  if (manual) return { source: 'manual', bps: manual };

  if (list.length === 0) return { source: 'unknown', bps: null };
  let actual = 0;
  let congested = false;
  for (const p of list) {
    const a = positive(p && p.bitrateMbps) * 1e6;
    actual += a;
    const avail = positive(p && p.availableOutgoingBitrate);
    if (avail > 0 && a >= avail * o.congestionRatio) congested = true;
  }
  // Наблюдаемая перегрузка у всех соединений — единственный достоверный
  // признак, что канал близок к пределу. Иначе общий лимит неизвестен.
  if (congested && actual > 0) {
    return { source: 'congestion', bps: Math.round(actual * o.congestionHeadroom) };
  }
  return { source: 'unknown', bps: null };
}

/* Главная функция.

   peers: [{
     viewerId, availableOutgoingBitrate, bitrateMbps, appliedBitrate,
     requestedBitrate, sendingVoice, sendingScreenAudio, weight,
   }]
   opts: { totalUplinkBps, ...BUDGET_DEFAULTS }

   Возвращает:
     state       — unknown | sufficient | insufficient | zero;
     source      — откуда взят общий лимит;
     allocations — по каждому зрителю: demand, cap, allocated, limited;
     total       — доступный общий видеобюджет (null, если неизвестен);
     perViewer   — наименьшая выдача (совместимость со старым API). */
export function computeOutboundBudget(peers, opts = {}) {
  const o = { ...BUDGET_DEFAULTS, ...opts };
  const list = Array.isArray(peers) ? peers : [];
  const count = list.length;

  const rows = list.map((p) => {
    const peer = p || {};
    const cap = peerIndependentCap(peer, o);
    const requested = positive(peer.requestedBitrate) || positive(peer.appliedBitrate);
    const demand = cap == null ? requested : Math.min(requested, cap);
    return {
      viewerId: peer.viewerId || '',
      requested,
      cap,
      demand,
      weight: positive(peer.weight) || 1,
    };
  });

  const requestedTotal = rows.reduce((s, r) => s + r.requested, 0);
  let actual = 0;
  for (const p of list) actual += positive(p && p.bitrateMbps) * 1e6;

  const uplink = estimateUplink(list, o);
  const usable = uplink.bps == null
    ? null
    : Math.max(0, Math.floor(uplink.bps * o.overheadFactor - o.serviceReserve));

  if (count === 0) {
    return {
      state: 'unknown', source: 'unknown', allocations: [], estimate: null,
      total: null, perViewer: null, actual: 0, needed: 0,
    };
  }

  let allocations;
  let total;
  if (usable == null) {
    // Общий лимит неизвестен: только независимые ограничения соединений.
    allocations = rows.map((r) => ({
      viewerId: r.viewerId,
      requested: r.requested,
      cap: r.cap,
      allocated: r.demand,
      limited: r.cap != null && r.requested > r.cap,
    }));
    total = allocations.reduce((s, a) => s + a.allocated, 0);
  } else if (usable <= 0) {
    return {
      state: 'zero', source: uplink.source, allocations: rows.map((r) => ({
        viewerId: r.viewerId, requested: r.requested, cap: r.cap, allocated: 0, limited: true,
      })),
      estimate: uplink.bps, total: 0, perViewer: 0, actual, needed: requestedTotal,
    };
  } else {
    const shares = allocateFairShares(
      rows.map((r) => r.demand),
      usable,
      { minBitrate: o.minVideoBitrate, weights: rows.map((r) => r.weight) },
    );
    allocations = rows.map((r, i) => ({
      viewerId: r.viewerId,
      requested: r.requested,
      cap: r.cap,
      allocated: shares[i],
      limited: shares[i] + 1 < r.requested,
    }));
    total = usable;
  }

  const constrained = allocations.some((a) => a.limited);
  const needed = requestedTotal;
  // Ни у одного соединения нет доступного видеобюджета — состояние zero.
  if (usable == null && rows.length > 0 && rows.every((r) => r.cap != null && r.cap <= 0) && requestedTotal > 0) {
    return {
      state: 'zero', source: uplink.source, allocations,
      estimate: null, total: 0, perViewer: 0, actual, needed,
    };
  }
  const perViewer = allocations.length ? Math.min(...allocations.map((a) => a.allocated)) : null;

  let state;
  if (constrained) state = 'insufficient';
  else if (uplink.source === 'unknown' && rows.every((r) => r.cap == null)) state = 'unknown';
  else state = 'sufficient';

  return {
    state,
    source: uplink.source,
    allocations,
    estimate: uplink.bps,
    total: total == null ? 0 : total,
    perViewer,
    actual,
    needed,
  };
}

/* Пропорциональное снижение (совместимость со старым API).
   Не ниже minBitrate; не больше исходного запроса. */
export function scaleBitrates(profiles, totalBudget, minBitrate = 200_000) {
  const list = Array.isArray(profiles) ? profiles : [];
  const total = list.reduce((sum, p) => sum + positive(p && p.bitrate), 0);
  if (!(total > 0) || !(totalBudget > 0)) return list.map((p) => ({ ...p }));
  const ratio = Math.min(1, totalBudget / total);
  return list.map((p) => ({
    ...p,
    bitrate: Math.min(positive(p.bitrate), Math.max(minBitrate, Math.round(positive(p.bitrate) * ratio))),
  }));
}
