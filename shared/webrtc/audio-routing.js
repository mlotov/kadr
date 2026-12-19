/* Маршрутизация аудиодорожек в SDP.

   У отправителя три аудиотрансивера:
     1) микрофон ведущего  — sendonly (у зрителя recvonly);
     2) системный звук     — sendonly (у зрителя recvonly);
     3) микрофон зрителя   — recvonly (у зрителя sendonly, если разрешено).

   Зритель должен менять направление ТОЛЬКО у третьего — того, который
   отправитель пометил recvonly. Его находим по mid из SDP. */

/* mid аудио-раздела в SDP, который отправитель пометил как recvonly:
   именно в него зритель может отправить свой микрофон. */
export function findAudioRecvMid(sdp) {
  let cur = null;
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      if (cur && cur.audio && cur.dir === 'recvonly' && cur.mid) return cur.mid;
      cur = { audio: line.startsWith('m=audio '), mid: '', dir: 'sendrecv' };
    } else if (cur) {
      if (line.startsWith('a=mid:')) cur.mid = line.slice(6).trim();
      else if (line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=sendrecv' || line === 'a=inactive') cur.dir = line.slice(2);
    }
  }
  if (cur && cur.audio && cur.dir === 'recvonly' && cur.mid) return cur.mid;
  return '';
}

/* Направление, которое зрителю нужно выставить микрофонному трансиверу.
   Без явного разрешения ведущего — recvonly (микрофон не отправляется). */
export function viewerMicDirection(allowed) {
  return allowed === true ? 'sendonly' : 'recvonly';
}

/* Все аудиотрансиверы с их mid и направлением — для диагностики SDP. */
export function audioTransceiverSummary(sdp) {
  const out = [];
  let cur = null;
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      if (cur) out.push(cur);
      cur = { audio: line.startsWith('m=audio '), mid: '', dir: 'sendrecv' };
    } else if (cur) {
      if (line.startsWith('a=mid:')) cur.mid = line.slice(6).trim();
      else if (line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=sendrecv' || line === 'a=inactive') cur.dir = line.slice(2);
    }
  }
  if (cur) out.push(cur);
  return out.filter((x) => x.audio);
}
