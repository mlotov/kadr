/* Маршрутизация аудиодорожек в SDP.

   Схема (v3.1.3):
     1) микрофон ведущего  — один аудиотрансивер sendrecv с меткой
        a=msid:kadr-viewer-mic <track>. По этой же m-линии зритель
        отправляет свой микрофон обратно (replaceTrack), направление
        после answer никто не меняет;
     2) системный звук     — отдельный sendonly-трансивер с меткой
        a=msid:kadr-system-audio <track>.

   Почему так: смена transceiver.direction после установления соединения
   не применяется без повторного согласования (а у Safari/WebKit ещё и
   требует renegotiation). Поэтому микрофон зрителя идёт по уже
   согласованной sendrecv-линии ведущего: включение — replaceTrack(track),
   выключение — replaceTrack(null).

   Для совместимости со старыми отправителями (3.1.0–3.1.2) остаётся
   поиск отдельного recvonly-раздела: findAudioRecvMid(). */

export const HOST_MIC_STREAM_ID = 'kadr-viewer-mic';
export const HOST_SYSTEM_AUDIO_STREAM_ID = 'kadr-system-audio';

/* Разбирает аудио-секции SDP: mid, направление и msid. */
export function parseAudioSections(sdp) {
  const out = [];
  let cur = null;
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      if (cur && cur.audio) out.push(cur);
      cur = { audio: line.startsWith('m=audio '), mid: '', dir: 'sendrecv', msid: '', msidStream: '', msidTrack: '' };
    } else if (cur) {
      if (line.startsWith('a=mid:')) cur.mid = line.slice(6).trim();
      else if (line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=sendrecv' || line === 'a=inactive') cur.dir = line.slice(2);
      else if (line.startsWith('a=msid:')) {
        cur.msid = line.slice(7).trim();
        const parts = cur.msid.split(/\s+/);
        cur.msidStream = parts[0] || '';
        cur.msidTrack = parts[1] || '';
      }
    }
  }
  if (cur && cur.audio) out.push(cur);
  return out;
}

/* mid аудио-раздела, который старый отправитель пометил как recvonly.
   Оставлено для совместимости с 3.1.0–3.1.2. */
export function findAudioRecvMid(sdp) {
  const sec = parseAudioSections(sdp).find((s) => s.dir === 'recvonly' && s.mid);
  return sec ? sec.mid : '';
}

/* mid аудио-раздела, в который зритель отправляет свой микрофон:
   1) по метке msid kadr-viewer-mic (новый отправитель);
   2) иначе — sendrecv-раздел ведущего (микрофон ведущего);
   3) иначе — старый recvonly-раздел (совместимость). */
export function findViewerMicMid(sdp) {
  const audio = parseAudioSections(sdp).filter((s) => s.mid);
  const tagged = audio.find((s) => s.msidStream === HOST_MIC_STREAM_ID || s.msidTrack === HOST_MIC_STREAM_ID ||
    String(s.msid || '').split(/\s+/).includes(HOST_MIC_STREAM_ID));
  if (tagged) return tagged.mid;
  const sendrecv = audio.find((s) => s.dir === 'sendrecv');
  if (sendrecv) return sendrecv.mid;
  const recvonly = audio.find((s) => s.dir === 'recvonly');
  return recvonly ? recvonly.mid : '';
}

/* Направление трансивера микрофона у зрителя. Всегда sendrecv:
   направление задаёт ведущий в offer, а зритель лишь подставляет или
   убирает дорожку через replaceTrack — без смены direction после answer. */
export function viewerMicDirection() {
  return 'sendrecv';
}

/* Все аудиотрансиверы с их mid, направлением и msid — для диагностики SDP. */
export function audioTransceiverSummary(sdp) {
  return parseAudioSections(sdp).map((s) => ({
    audio: true, mid: s.mid, dir: s.dir, msid: s.msid,
  }));
}

/* Категории удалённого звука для микшера воспроизведения (4.0.7). */
export const AUDIO_CATEGORY_SYSTEM = 'system';
export const AUDIO_CATEGORY_HOST = 'host';

/* Определяет, что за удалённая аудиодорожка: системный звук экрана
   ('system') или голос ведущего из его микрофона ('host').

   Основа — mid трансивера из RTCTrackEvent и offer ведущего:
     • msid kadr-system-audio или направление sendonly → system;
     • msid kadr-viewer-mic или направление sendrecv → host.
   Если SDP/mid недоступны, смотрим метки потока/дорожки, а по умолчанию
   считаем дорожку системным звуком (частая ситуация — только он). */
export function classifyRemoteAudioTrack(meta = {}, sdp = '') {
  const m = meta && typeof meta === 'object' ? meta : {};
  const mid = m.mid != null ? String(m.mid) : '';
  const sections = parseAudioSections(sdp);
  const sec = mid !== '' ? sections.find((s) => s.mid === mid) : null;
  // Сначала метки самой дорожки/потока из RTCTrackEvent, затем msid раздела
  // (если дорожка пришла без меток), затем направление трансивера.
  const own = [m.streamId, m.trackId, m.label].map((v) => String(v || ''));
  if (own.some((t) => t.includes(HOST_SYSTEM_AUDIO_STREAM_ID))) return AUDIO_CATEGORY_SYSTEM;
  if (own.some((t) => t.includes(HOST_MIC_STREAM_ID))) return AUDIO_CATEGORY_HOST;
  if (sec) {
    const secTags = [sec.msidStream, sec.msidTrack, sec.msid].map((v) => String(v || ''));
    if (secTags.some((t) => t.includes(HOST_SYSTEM_AUDIO_STREAM_ID))) return AUDIO_CATEGORY_SYSTEM;
    if (secTags.some((t) => t.includes(HOST_MIC_STREAM_ID))) return AUDIO_CATEGORY_HOST;
    if (sec.dir === 'sendonly') return AUDIO_CATEGORY_SYSTEM;
    if (sec.dir === 'sendrecv' || sec.dir === 'recvonly') return AUDIO_CATEGORY_HOST;
  }
  return AUDIO_CATEGORY_SYSTEM;
}
