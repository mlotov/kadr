/* Аудио-статистика зрителя (inbound-rtp) — чистая функция для тестов.

   Возвращает null для отсутствующих полей, а не 0: браузер может не
   сообщать часть значений. */

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function parseInboundAudioStats(report) {
  const rows = [];
  if (Array.isArray(report)) {
    for (const r of report) rows.push(r);
  } else if (report && typeof report.forEach === 'function') {
    report.forEach((r) => rows.push(r));
  }
  let audio = null;
  const codecs = new Map();
  for (const r of rows) {
    if (!r) continue;
    if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) audio = r;
    if (r.type === 'codec' && typeof r.mimeType === 'string') codecs.set(r.id, r);
  }
  if (!audio) return null;
  const codec = audio.codecId ? codecs.get(audio.codecId) : null;
  return {
    packetsReceived: numOrNull(audio.packetsReceived),
    packetsLost: numOrNull(audio.packetsLost),
    jitter: numOrNull(audio.jitter),
    jitterBufferDelay: numOrNull(audio.jitterBufferDelay),
    jitterBufferEmittedCount: numOrNull(audio.jitterBufferEmittedCount),
    totalSamplesReceived: numOrNull(audio.totalSamplesReceived),
    totalSamplesDecoded: numOrNull(audio.totalSamplesDecoded),
    concealedSamples: numOrNull(audio.concealedSamples),
    concealmentEvents: numOrNull(audio.concealmentEvents),
    channels: numOrNull(audio.channels),
    clockRate: numOrNull(audio.clockRate),
    codec: codec && typeof codec.mimeType === 'string' ? codec.mimeType : null,
  };
}
