/* KADR Codec Manager.

   Единое место выбора видеокодека для ведущего и зрителя. Решение
   принимается по фактическим возможностям браузера
   (RTCRtpSender.getCapabilities / RTCRtpReceiver.getCapabilities), а не
   по User-Agent. Наличие кодека в списке не означает аппаратного
   ускорения — интерфейс не обещает NVENC/QuickSync без подтверждения.

   H.264 остаётся совместимым резервным вариантом: он первым идёт в
   порядке предпочтений для «auto», а при запросе неподдерживаемого
   кодека менеджер честно сообщает об откате. */

export const CODEC_CHOICES = Object.freeze([
  Object.freeze({ id: 'auto', label: 'Авто', mime: '' }),
  Object.freeze({ id: 'h264', label: 'H.264', mime: 'video/h264' }),
  Object.freeze({ id: 'vp8', label: 'VP8', mime: 'video/vp8' }),
  Object.freeze({ id: 'vp9', label: 'VP9', mime: 'video/vp9' }),
  Object.freeze({ id: 'av1', label: 'AV1', mime: 'video/av1' }),
  Object.freeze({ id: 'hevc', label: 'HEVC (H.265)', mime: 'video/hevc' }),
]);

const BY_ID = new Map(CODEC_CHOICES.map((c) => [c.id, c]));
const MIME_TO_ID = Object.freeze({
  'video/h264': 'h264',
  'video/vp8': 'vp8',
  'video/vp9': 'vp9',
  'video/av1': 'av1',
  'video/hevc': 'hevc',
  'video/h265': 'hevc',
});

export function normalizeCodecChoice(id) {
  return BY_ID.has(id) ? id : 'auto';
}

export function codecChoiceLabel(id) {
  return (BY_ID.get(normalizeCodecChoice(id)) || BY_ID.get('auto')).label;
}

export function codecIdFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  return MIME_TO_ID[m] || '';
}

/* Список видеокодеков, которые реально доступны браузеру. */
export function availableVideoCodecs(getCapabilities) {
  let all = [];
  try {
    const caps = typeof getCapabilities === 'function' ? getCapabilities('video') : null;
    all = (caps && caps.codecs) || [];
  } catch { all = []; }
  return Array.isArray(all) ? all : [];
}

/* Доступен ли запрошенный кодек (учитывает RTX/RED/ULPFEC как служебные). */
export function supportsCodec(id, getCapabilities) {
  const choice = normalizeCodecChoice(id);
  if (choice === 'auto') return true;
  const want = BY_ID.get(choice).mime;
  return availableVideoCodecs(getCapabilities).some((c) => String(c.mimeType || '').toLowerCase() === want);
}

function isBaseline(c) {
  const m = /profile-level-id=([0-9a-f]{6})/i.exec(c.sdpFmtpLine || '');
  if (!m) return false;
  const p = m[1].toLowerCase();
  return p.startsWith('42e0') || p.startsWith('4200');
}

function levelOf(c) {
  const m = /profile-level-id=([0-9a-f]{6})/i.exec(c.sdpFmtpLine || '');
  return m ? parseInt(m[1].slice(4), 16) : 0;
}

/* Разбиение возможностей браузера на семейства кодеков. H.264 сортируется:
   Baseline (совместим с Safari и аппаратным декодированием) → прочие профили →
   внутри группы выше уровень. */
function codecGroups(all) {
  const group = (mime) => all.filter((c) => String(c.mimeType || '').toLowerCase() === mime);
  const h264 = group('video/h264');
  const baseline = h264.filter(isBaseline).sort((a, b) => levelOf(b) - levelOf(a));
  const restH264 = h264.filter((c) => !isBaseline(c)).sort((a, b) => levelOf(b) - levelOf(a));
  return {
    h264: [...baseline, ...restH264],
    vp8: group('video/vp8'),
    vp9: group('video/vp9'),
    av1: group('video/av1'),
    hevc: [...group('video/hevc'), ...group('video/h265')],
    rtx: group('video/rtx'),
    red: group('video/red'),
    ulpfec: group('video/ulpfec'),
  };
}

function groupForMime(g, mime) {
  switch (mime) {
    case 'video/h264': return g.h264;
    case 'video/vp8': return g.vp8;
    case 'video/vp9': return g.vp9;
    case 'video/av1': return g.av1;
    case 'video/hevc':
    case 'video/h265': return g.hevc;
    default: return [];
  }
}

const SERVICE_ORDER = ['rtx', 'red', 'ulpfec'];

/* Порядок кодеков для setCodecPreferences с учётом выбора пользователя.
   Выбранный кодек идёт первым (если он доступен), затем — стандартный
   совместимый порядок: H.264 Baseline → H.264 → VP8 → VP9 → AV1 → HEVC →
   служебные rtx/red/ulpfec. Служебные кодеки всегда остаются в конце,
   чтобы не ломать RTX/FEC/RED. */
export function codecOrderFor(preference, getCapabilities) {
  const all = availableVideoCodecs(getCapabilities);
  if (!all.length) return [];
  const g = codecGroups(all);
  const def = [...g.h264, ...g.vp8, ...g.vp9, ...g.av1, ...g.hevc];
  const service = SERVICE_ORDER.flatMap((k) => g[k]);
  const choice = normalizeCodecChoice(preference);
  if (choice === 'auto') return [...def, ...service];
  const chosen = g[choice === 'h264' ? 'h264' : choice] || [];
  const others = def.filter((c) => !chosen.includes(c));
  return [...chosen, ...others, ...service];
}

const SDP_CODEC_NAMES = Object.freeze({
  h264: 'video/h264', vp8: 'video/vp8', vp9: 'video/vp9', av1: 'video/av1',
  hevc: 'video/hevc', h265: 'video/hevc', rtx: 'video/rtx', red: 'video/red', ulpfec: 'video/ulpfec',
});

/* Порядок видеокодеков в присланном offer (a=rtpmap внутри m=video).
   Нужен зрителю, чтобы не перебивать выбор ведущего: Codec Manager ведущего
   уже расставил кодеки в offer, а зритель лишь сохраняет этот порядок и
   отбрасывает то, что не умеет декодировать. */
export function offeredVideoMimeOrder(sdp) {
  const lines = String(sdp || '').replace(/\r/g, '').split('\n');
  const order = [];
  let inVideo = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('m=')) { inVideo = line.startsWith('m=video '); continue; }
    if (!inVideo) continue;
    const m = /^a=rtpmap:\d+\s+([A-Za-z0-9-]+)\/\d+/i.exec(line);
    if (!m) continue;
    const mime = SDP_CODEC_NAMES[m[1].toLowerCase()];
    if (mime && !order.includes(mime)) order.push(mime);
  }
  return order;
}

/* Порядок для ответа зрителя: сначала кодеки в порядке offer ведущего
   (выбор пользователя на стороне ведущего), затем остальные доступные.
   Если offer не разобрался — обычный совместимый порядок. */
export function codecOrderForOffer(offerSdp, getCapabilities) {
  const all = availableVideoCodecs(getCapabilities);
  if (!all.length) return [];
  const offered = offeredVideoMimeOrder(offerSdp).filter((m) => !m.startsWith('video/rtx') && m !== 'video/red' && m !== 'video/ulpfec');
  if (!offered.length) return codecOrderFor('auto', getCapabilities);
  const g = codecGroups(all);
  const out = [];
  const add = (arr) => { for (const c of arr) if (!out.includes(c)) out.push(c); };
  for (const mime of offered) add(groupForMime(g, mime));
  for (const key of ['h264', 'vp8', 'vp9', 'av1', 'hevc']) add(g[key]);
  for (const key of SERVICE_ORDER) add(g[key]);
  return out;
}

/* Честное сообщение пользователю при отсутствии запрошенного кодека.
   Возвращает null, если кодек доступен (или выбран «Авто»). */
export function codecFallbackMessage(preference, getCapabilities) {
  const choice = normalizeCodecChoice(preference);
  if (choice === 'auto') return null;
  if (supportsCodec(choice, getCapabilities)) return null;
  const label = BY_ID.get(choice).label;
  const hasH264 = supportsCodec('h264', getCapabilities);
  return hasH264
    ? `Ваше устройство не поддерживает кодек ${label}. Используется H.264.`
    : `Ваше устройство не поддерживает кодек ${label}. Используется кодек по умолчанию.`;
}

/* Название согласованного кодека по getStats(). */
export function negotiatedCodecLabel(stats) {
  if (!stats) return '';
  let label = '';
  try {
    stats.forEach((r) => {
      if (r.type !== 'inbound-rtp' && r.type !== 'outbound-rtp') return;
      if (r.kind !== 'video' && r.mediaType !== 'video') return;
      if (!r.codecId) return;
      const c = stats.get(r.codecId);
      const id = codecIdFromMime(c && c.mimeType);
      if (id) label = (BY_ID.get(id) || {}).label || id.toUpperCase();
    });
  } catch { /* нет статистики */ }
  return label;
}

export function codecStatsFromCapabilities(getCapabilities) {
  const avail = availableVideoCodecs(getCapabilities);
  const ids = new Set();
  for (const c of avail) {
    const id = codecIdFromMime(c.mimeType);
    if (id) ids.add(id);
  }
  const out = {};
  for (const c of CODEC_CHOICES) {
    if (c.id === 'auto') continue;
    out[c.id] = ids.has(c.id);
  }
  return out;
}
