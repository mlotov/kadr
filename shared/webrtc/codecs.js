/* Единая стратегия выбора видеокодека для отправителя и зрителя.

   Порядок: H.264 Baseline (совместим с iOS Safari и аппаратным
   декодированием) → прочие H.264 → VP8 (запасной) → VP9 → AV1 →
   служебные (rtx/red/ulpfec).

   Приоритет строится по фактическим возможностям браузера
   (getCapabilities), а не по User-Agent. Кодек, которого нет у второй
   стороны, всё равно не согласуется (SDP-согласование), поэтому
   принудительно навязывать неподдерживаемый кодек нельзя. */

export function orderedVideoCodecs(getCapabilities) {
  let all = [];
  try {
    const caps = typeof getCapabilities === 'function' ? getCapabilities('video') : null;
    all = (caps && caps.codecs) || [];
  } catch { all = []; }
  if (!all.length) return [];
  const mime = (c) => String(c.mimeType || '').toLowerCase();
  const h264 = all.filter((c) => mime(c) === 'video/h264');
  const vp8 = all.filter((c) => mime(c) === 'video/vp8');
  const vp9 = all.filter((c) => mime(c) === 'video/vp9');
  const av1 = all.filter((c) => mime(c) === 'video/av1');
  const rtx = all.filter((c) => mime(c) === 'video/rtx');
  const red = all.filter((c) => mime(c) === 'video/red');
  const ulpfec = all.filter((c) => mime(c) === 'video/ulpfec');

  const profileOf = (c) => {
    const m = /profile-level-id=([0-9a-f]{6})/i.exec(c.sdpFmtpLine || '');
    return m ? m[1].toLowerCase() : '';
  };
  const isBaseline = (c) => {
    const p = profileOf(c);
    return p.startsWith('42e0') || p.startsWith('4200');
  };
  const levelOf = (c) => {
    const p = profileOf(c);
    return p ? parseInt(p.slice(4), 16) : 0;
  };
  const baseline = h264.filter(isBaseline).sort((a, b) => levelOf(b) - levelOf(a));
  const rest = h264.filter((c) => !isBaseline(c)).sort((a, b) => levelOf(b) - levelOf(a));
  return [...baseline, ...rest, ...vp8, ...vp9, ...av1, ...rtx, ...red, ...ulpfec];
}

/* Применить порядок кодеков к видеотрансиверам соединения. */
export function applyVideoCodecPreferences(pc, ordered) {
  if (!pc || !ordered || !ordered.length) return false;
  let any = false;
  try {
    const trs = pc.getTransceivers().filter((t) =>
      (t.sender && t.sender.track && t.sender.track.kind === 'video') ||
      (t.receiver && t.receiver.track && t.receiver.track.kind === 'video'));
    for (const tr of trs) {
      if (typeof tr.setCodecPreferences !== 'function') continue;
      try {
        tr.setCodecPreferences(ordered);
        any = true;
      } catch {
        try {
          const h264 = ordered.filter((c) => /h264/i.test(c.mimeType || ''));
          if (h264.length) { tr.setCodecPreferences(h264); any = true; }
        } catch { /* останется выбор браузера */ }
      }
    }
  } catch { /* необязательная настройка */ }
  return any;
}

/* Кодек, фактически согласованный для видеоприёма (по getStats). */
export function negotiatedVideoCodec(stats) {
  if (!stats) return '';
  let codec = '';
  stats.forEach((r) => {
    if (r.type !== 'inbound-rtp' && r.type !== 'outbound-rtp') return;
    if (r.kind !== 'video' && r.mediaType !== 'video') return;
    if (!r.codecId) return;
    const c = stats.get(r.codecId);
    if (c && c.mimeType) codec = String(c.mimeType).replace(/^video\//i, '').toUpperCase();
  });
  return codec;
}
