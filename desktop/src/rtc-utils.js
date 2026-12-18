/* Низкоуровневые помощники WebRTC, перенесённые из прежней версии
   Screen Share: выбор кодеков (H.264 для совместимости с Safari,
   Opus для звука), аккуратное применение параметров отправителя и
   состояние RTCPeerConnection. */

export function pcState(pc) {
  if (!pc) return 'closed';
  if (pc.connectionState) return pc.connectionState;
  const ice = pc.iceConnectionState;
  if (ice === 'completed' || ice === 'connected') return 'connected';
  if (ice === 'checking') return 'connecting';
  if (ice === 'disconnected') return 'disconnected';
  if (ice === 'failed') return 'failed';
  if (ice === 'closed') return 'closed';
  return 'new';
}

export function explainCaptureError(err) {
  const name = err && err.name ? err.name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') return 'Вы не выбрали экран или запретили доступ. Нажмите кнопку и попробуйте снова.';
  if (name === 'NotFoundError') return 'Не найдено подходящее устройство для захвата.';
  if (name === 'NotReadableError') return 'Устройство занято другой программой. Закройте её и попробуйте снова.';
  if (name === 'OverconstrainedError') return 'Не удалось подобрать параметры захвата.';
  if (name === 'SecurityError') return 'Система запретила захват экрана на этой странице.';
  if (name === 'NotSupportedError' || name === 'TypeError') {
    return 'WebView2 не поддерживает захват экрана (getDisplayMedia). Обновите WebView2 Runtime или Windows.';
  }
  return 'Не удалось начать захват: ' + (err && err.message ? err.message : String(err));
}

/* H.264 Baseline первым: его понимают и WebView2, и Safari на iPhone/iPad,
   и Chrome. VP8 — запасной вариант. */
export function preferH264(pc) {
  try {
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
    const all = (RTCRtpSender.getCapabilities('video') || {}).codecs || [];
    const mime = (c) => (c.mimeType || '').toLowerCase();
    const h264 = all.filter((c) => mime(c) === 'video/h264');
    if (h264.length === 0) return;
    const vp8 = all.filter((c) => mime(c) === 'video/vp8');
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
    const chosen = [...baseline, ...rest, ...vp8, ...rtx, ...red, ...ulpfec];
    if (chosen.length === 0) return;

    const videoTrs = pc.getTransceivers().filter((t) =>
      (t.sender && t.sender.track && t.sender.track.kind === 'video') ||
      (t.receiver && t.receiver.track && t.receiver.track.kind === 'video'));
    for (const tr of videoTrs) {
      if (typeof tr.setCodecPreferences !== 'function') continue;
      try { tr.setCodecPreferences(chosen); } catch {
        try { tr.setCodecPreferences(baseline); } catch {
          try { tr.setCodecPreferences([...baseline, ...rtx]); } catch { /* обычный выбор */ }
        }
      }
    }
  } catch { /* останется выбор браузера */ }
}

export function preferOpus(pc) {
  try {
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
    const all = (RTCRtpSender.getCapabilities('audio') || {}).codecs || [];
    const mime = (c) => (c.mimeType || '').toLowerCase();
    const opus = all.filter((c) => mime(c) === 'audio/opus');
    if (opus.length === 0) return;
    const red = all.filter((c) => mime(c) === 'audio/red');
    const cn = all.filter((c) => mime(c) === 'audio/cn');
    const tel = all.filter((c) => mime(c) === 'audio/telephone-event');
    const chosen = [...opus, ...red, ...cn, ...tel];
    const audioTrs = pc.getTransceivers().filter((t) =>
      (t.sender && t.sender.track && t.sender.track.kind === 'audio') ||
      (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio'));
    for (const t of audioTrs) {
      if (typeof t.setCodecPreferences !== 'function') continue;
      try { t.setCodecPreferences(chosen); } catch {
        try { t.setCodecPreferences(opus); } catch { /* необязательно */ }
      }
    }
  } catch { /* необязательная настройка */ }
}

/* Браузеры (особенно Safari) отвергают setParameters целиком, если в
   объекте есть незнакомое поле. Поэтому применяем поля по одному. */
export async function setSenderParams(sender, wanted) {
  const result = { bitrate: false, fps: false, scale: false, degradation: false };
  if (!sender || typeof sender.setParameters !== 'function') return result;
  const setOne = async (key, mutate) => {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      mutate(params);
      await sender.setParameters(params);
      result[key] = true;
    } catch { /* поле не поддерживается */ }
  };
  if (wanted.bitrate) await setOne('bitrate', (p) => { p.encodings[0].maxBitrate = wanted.bitrate; });
  if (wanted.fps) await setOne('fps', (p) => { p.encodings[0].maxFramerate = wanted.fps; });
  if (wanted.scale) await setOne('scale', (p) => { p.encodings[0].scaleResolutionDownBy = wanted.scale; });
  if (wanted.degradation) await setOne('degradation', (p) => { p.degradationPreference = wanted.degradation; });
  return result;
}

export async function tuneAudioSender(sender, bitrate) {
  if (!sender || !sender.track) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrate;
    await sender.setParameters(params);
  } catch { /* необязательная настройка */ }
}

export function stopStream(stream) {
  if (!stream) return;
  try { stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже */ } }); } catch { /* не поток */ }
}
