/* Добавление удалённых ICE-кандидатов по «голой» строке candidate.
   Протокол сигнализации передаёт только строку кандидата (без sdpMid и
   sdpMLineIndex), а современные браузеры (Chromium 124+, Safari) требуют
   хотя бы одно из этих полей в addIceCandidate(). Поэтому определяем
   нужный m-раздел по атрибуту ufrag из строки кандидата и ice-ufrag
   в удалённом SDP (при BUNDLE все кандидаты относятся к одному
   транспортному разделу). */

/* Разбирает m-разделы удалённого SDP: [{ index, mid, ufrag, port }]. */
export function parseMediaSections(sdp) {
  const out = [];
  if (typeof sdp !== 'string' || !sdp) return out;
  let cur = null;
  for (const raw of sdp.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      const parts = line.split(' ');
      cur = { index: out.length, mid: '', ufrag: '', port: parts[1] || '0' };
      out.push(cur);
    } else if (cur) {
      if (line.startsWith('a=mid:')) cur.mid = line.slice(6).trim();
      else if (line.startsWith('a=ice-ufrag:')) cur.ufrag = line.slice(12).trim();
    }
  }
  return out;
}

/* Подбирает { candidate, sdpMid, sdpMLineIndex } для addIceCandidate(). */
export function iceCandidateInit(pc, candidate) {
  const cand = String(candidate || '');
  const sdp = pc && pc.remoteDescription ? pc.remoteDescription.sdp : '';
  const sections = parseMediaSections(sdp);
  const m = /(?:^|\s)ufrag\s+(\S+)/.exec(cand);
  const ufrag = m ? m[1] : '';
  let chosen = ufrag ? sections.find((s) => s.ufrag === ufrag) : null;
  if (!chosen) chosen = sections.find((s) => s.ufrag && s.port !== '0') || sections.find((s) => s.mid) || sections[0] || null;
  if (chosen) {
    const init = { candidate: cand, sdpMLineIndex: chosen.index };
    if (chosen.mid) init.sdpMid = chosen.mid;
    return init;
  }
  return { candidate: cand, sdpMid: '0', sdpMLineIndex: 0 };
}

/* Тип ICE-кандидата из строки "candidate:... typ host|srflx|prflx|relay". */
export function candidateType(candidate) {
  const m = /\btyp\s+([a-z0-9]+)/i.exec(String(candidate || ''));
  return m ? m[1].toLowerCase() : '';
}

/* Счётчики кандидатов по типам для диагностики соединения. */
export function addCandidateToCounts(counts, candidate) {
  if (!counts) return;
  const type = candidateType(candidate);
  if (!type) return;
  counts[type] = (counts[type] || 0) + 1;
}

/* Учитывает кандидатов, переданных прямо в SDP (a=candidate:...). */
export function addSdpCandidatesToCounts(counts, sdp) {
  if (!counts || typeof sdp !== 'string' || !sdp) return;
  for (const raw of sdp.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('a=candidate:')) addCandidateToCounts(counts, line.slice(2));
  }
}

/* Человекочитаемая сводка: "host×2, srflx×1". */
export function formatCandidateCounts(counts) {
  if (!counts) return '';
  const order = ['host', 'srflx', 'prflx', 'relay'];
  const rank = (k) => {
    const i = order.indexOf(k);
    return i < 0 ? order.length : i;
  };
  return Object.keys(counts)
    .filter((k) => counts[k] > 0)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((k) => `${k}×${counts[k]}`)
    .join(', ');
}

/* Пытается добавить кандидата, пробуя несколько допустимых вариантов.
   Возвращает true, если кандидат принят (или уже устарел — не ошибка). */
export async function addRemoteIceCandidate(pc, candidate) {
  if (!pc || !candidate || pc.signalingState === 'closed') return false;
  const init = iceCandidateInit(pc, candidate);
  try { await pc.addIceCandidate(init); return true; } catch { /* следующий вариант */ }
  try { await pc.addIceCandidate({ candidate: init.candidate, sdpMLineIndex: init.sdpMLineIndex }); return true; } catch { /* следующий */ }
  try { await pc.addIceCandidate({ candidate: init.candidate, sdpMid: '0', sdpMLineIndex: 0 }); return true; } catch { /* не принят */ }
  try { await pc.addIceCandidate(init.candidate); return true; } catch { /* не принят */ }
  return false;
}
