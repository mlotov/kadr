/* Низкоуровневые помощники WebRTC: выбор кодеков, аккуратное применение
   параметров отправителя и состояние RTCPeerConnection.

   Единая стратегия кодеков для обеих сторон (отправитель и зритель):
   H.264 Baseline (совместим с iOS Safari и аппаратным декодированием) →
   H.264 прочие профили → VP8 (запасной) → VP9 → AV1 → служебные (rtx/red/ulpfec).
   Приоритет строится по фактическим возможностям браузера
   (getCapabilities), а не только по User-Agent. */

import { orderedVideoCodecs, applyVideoCodecPreferences } from '../shared/webrtc/codecs.js';
import { codecOrderFor } from '../shared/video/codec-manager.js';
import { setSenderParams } from '../shared/webrtc/sender-params.js';

export { orderedVideoCodecs };

/* Применить выбранный пользователем видеокодек (Codec Manager).
   preference: 'auto' | 'h264' | 'vp8' | 'vp9' | 'av1' | 'hevc'.
   Если запрошенного кодека нет в возможностях браузера, остаётся
   совместимый порядок (H.264 первым) — без ложного обещания. */
export function preferVideoCodec(pc, preference = 'auto') {
  try {
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return false;
    const order = codecOrderFor(preference, RTCRtpSender.getCapabilities.bind(RTCRtpSender));
    if (!order.length) return false;
    return applyVideoCodecPreferences(pc, order);
  } catch { return false; }
}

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
    applyVideoCodecPreferences(pc, orderedVideoCodecs(RTCRtpSender.getCapabilities.bind(RTCRtpSender)));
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

/* Применение параметров отправителя и проверка результата — в shared,
   чтобы ту же логику можно было тестировать вне браузера. */
export { setSenderParams };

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
