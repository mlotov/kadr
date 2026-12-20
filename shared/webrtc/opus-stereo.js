/* Стерео Opus в SDP для системного звука ведущего.

   Без строк fmtp «stereo=1;sprop-stereo=1» кодировщик Opus может
   согласовать моно, и системный звук приходит зрителю в одном канале.
   Функция добавляет эти параметры только в аудио-секцию с указанной
   меткой msid (kadr-system-audio). Микрофон и видео не меняются. */

export function enableOpusStereo(sdp, streamId = 'kadr-system-audio') {
  const src = String(sdp || '');
  if (!src || !streamId) return { sdp: src, changed: false, payloadTypes: [] };
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);

  const bounds = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('m=')) bounds.push(i);
  }
  let target = null;
  for (let b = 0; b < bounds.length; b++) {
    const start = bounds[b];
    const end = b + 1 < bounds.length ? bounds[b + 1] : lines.length;
    if (!lines[start].startsWith('m=audio ')) continue;
    let match = false;
    for (let i = start; i < end; i++) {
      if (!lines[i].startsWith('a=msid:')) continue;
      const first = lines[i].slice(7).trim().split(/\s+/)[0];
      if (first === streamId) { match = true; break; }
    }
    if (match) { target = { start, end }; break; }
  }
  if (!target) return { sdp: src, changed: false, payloadTypes: [] };

  const { start, end } = target;
  const pts = [];
  for (let i = start; i < end; i++) {
    const m = /^a=rtpmap:(\d+)\s+opus\/48000\/2/i.exec(lines[i].trim());
    if (m) pts.push(m[1]);
  }
  if (pts.length === 0) return { sdp: src, changed: false, payloadTypes: [] };

  const inserts = [];
  let changed = false;
  for (const pt of pts) {
    let fmtpIdx = -1;
    let rtpmapIdx = -1;
    for (let i = start; i < end; i++) {
      const line = lines[i].trim();
      if (line.startsWith(`a=fmtp:${pt} `)) { fmtpIdx = i; break; }
    }
    if (fmtpIdx >= 0) {
      const value = lines[fmtpIdx];
      if (!/(^|[;\s])stereo=1(;|\s|$)/.test(value)) {
        lines[fmtpIdx] = value.replace(/\s+$/, '') + ';stereo=1;sprop-stereo=1';
        changed = true;
      }
    } else {
      for (let i = start; i < end; i++) {
        if (lines[i].trim().startsWith(`a=rtpmap:${pt} `)) { rtpmapIdx = i; break; }
      }
      if (rtpmapIdx >= 0) {
        inserts.push({ index: rtpmapIdx + 1, line: `a=fmtp:${pt} stereo=1;sprop-stereo=1` });
        changed = true;
      }
    }
  }
  for (const ins of inserts.sort((a, b) => b.index - a.index)) {
    lines.splice(ins.index, 0, ins.line);
  }
  return { sdp: changed ? lines.join(eol) : src, changed, payloadTypes: pts };
}

/* Короткая выжимка строк Opus (rtpmap и fmtp) для диагностики:
   полный SDP не логируется. */
export function opusSdpSummary(sdp) {
  const out = [];
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^a=(rtpmap|fmtp):\d+\s+(opus|.*)/i.test(line) && /opus/i.test(line)) out.push(line);
  }
  return out;
}
