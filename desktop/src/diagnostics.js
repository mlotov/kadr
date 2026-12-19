/* Диагностика Kadr в Desktop: автоматические проверки окружения и
   сборка отчёта (TXT/JSON). Секреты в отчёт не попадают. */

import { buildReport, makeCheck, formatReportText, formatReportJson, redactSecrets } from '../shared/diagnostics/report.js';
import { micProcessingSupport, readMicProcessing } from '../shared/webrtc/mic-processing.js';
import { orderedVideoCodecs } from '../shared/webrtc/codecs.js';

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

export async function runDiagnostics({ signalingBaseUrl = '', viewerBaseUrl = '', appVersion = '', host = null } = {}) {
  const checks = [];
  const push = (id, title, status, detail) => checks.push(makeCheck(id, title, status, detail));

  // 1. Сервер сигнализации.
  if (!signalingBaseUrl) {
    push('signaling', 'Сервер сигнализации', 'warn', 'адрес не задан в настройках');
  } else {
    try {
      const res = await withTimeout(fetch(signalingBaseUrl + '/health', { cache: 'no-store' }), 8000, null);
      if (!res) push('signaling', 'Сервер сигнализации', 'fail', 'нет ответа (таймаут)');
      else if (!res.ok) push('signaling', 'Сервер сигнализации', 'fail', 'HTTP ' + res.status);
      else {
        const data = await res.json().catch(() => null);
        if (data && data.ok === true && data.service === 'screen-share-signaling') {
          push('signaling', 'Сервер сигнализации', 'ok', 'отвечает');
        } else {
          push('signaling', 'Сервер сигнализации', 'fail', 'по адресу отвечает не Кадр');
        }
      }
    } catch {
      push('signaling', 'Сервер сигнализации', 'fail', 'недоступен');
    }
  }

  // 2. WebSocket.
  if (!signalingBaseUrl) {
    push('websocket', 'WebSocket', 'skip', 'адрес сервера не задан');
  } else {
    const ok = await new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const wsUrl = signalingBaseUrl.replace(/^http/i, 'ws') + '/ws?room=AAAAAA';
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => { try { ws.close(); } catch { /* уже */ } finish(false); }, 5000);
        ws.onopen = () => { clearTimeout(timer); try { ws.close(); } catch { /* уже */ } finish(true); };
        ws.onerror = () => { clearTimeout(timer); finish(false); };
      } catch { finish(false); }
    });
    push('websocket', 'WebSocket', ok ? 'ok' : 'warn', ok ? 'соединение открывается' : 'не удалось открыть (проверьте сеть/адрес)');
  }

  // 3. ICE-соединение: локальные кандидаты через временный PeerConnection.
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
    pc.createDataChannel('diag');
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const cands = await new Promise((resolve) => {
      const list = [];
      const timer = setTimeout(() => resolve(list), 4000);
      pc.onicecandidate = (ev) => {
        if (ev.candidate) list.push(ev.candidate.candidate);
        else { clearTimeout(timer); resolve(list); }
      };
    });
    const host = cands.filter((c) => / typ host/.test(c)).length;
    const srflx = cands.filter((c) => / typ srflx/.test(c)).length;
    try { pc.close(); } catch { /* уже */ }
    push('ice', 'ICE-соединение', host > 0 ? 'ok' : 'warn',
      `локальных кандидатов: ${host}, через STUN: ${srflx}`);
  } catch (e) {
    push('ice', 'ICE-соединение', 'fail', 'WebRTC недоступен: ' + (e && e.message ? e.message : String(e)));
  }

  // 4. Кодеки.
  try {
    const caps = typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
      ? orderedVideoCodecs(RTCRtpSender.getCapabilities.bind(RTCRtpSender)) : [];
    const names = [...new Set(caps.map((c) => String(c.mimeType || '').replace(/^video\//i, '').toUpperCase()))];
    push('codecs', 'Кодеки', names.length ? 'ok' : 'warn', names.join(', ') || 'не определены');
  } catch {
    push('codecs', 'Кодеки', 'warn', 'не удалось получить список');
  }

  // 5. Захват экрана.
  const captureOk = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  push('capture', 'Захват экрана', captureOk ? 'ok' : 'fail', captureOk ? 'getDisplayMedia доступен' : 'getDisplayMedia недоступен');

  // 6. Микрофон.
  const sup = micProcessingSupport();
  push('mic', 'Микрофон', sup.noiseSuppression || sup.echoCancellation ? 'ok' : 'warn',
    `шумоподавление: ${sup.noiseSuppression ? 'да' : 'нет'}, эхоподавление: ${sup.echoCancellation ? 'да' : 'нет'}, АРУ: ${sup.autoGainControl ? 'да' : 'нет'}`);

  // 7. Системный звук (по текущему захвату, если идёт трансляция).
  if (host && host.active) {
    push('systemAudio', 'Системный звук', host.screenAudioTrack ? 'ok' : 'warn',
      host.screenAudioTrack ? 'дорожка системного звука есть' : 'системный звук не захвачен');
  } else {
    push('systemAudio', 'Системный звук', 'skip', 'проверяется во время трансляции');
  }

  // 8. Настройки FPS.
  if (host && host.active) {
    const fps = host.fpsCap;
    const actual = host.baseFps;
    push('fps', 'Настройки FPS', actual >= fps - 1 ? 'ok' : 'warn', `выбрано ${fps} к/с, фактически ${actual} к/с`);
  } else {
    push('fps', 'Настройки FPS', 'skip', 'проверяется во время трансляции');
  }

  // 9. Статистика WebRTC.
  if (host && host.active) {
    const diag = host.getDiagnostics();
    const parts = [];
    if (diag.resolution) parts.push(diag.resolution);
    if (diag.fps != null) parts.push(Math.round(diag.fps) + ' к/с');
    if (diag.codec) parts.push(diag.codec);
    if (diag.path) parts.push(diag.path);
    push('stats', 'Статистика WebRTC', parts.length ? 'ok' : 'warn', parts.join(', ') || 'нет данных');
  } else {
    push('stats', 'Статистика WebRTC', 'skip', 'проверяется во время трансляции');
  }

  // 10. Windows Firewall (если доступно через Tauri).
  push('firewall', 'Брандмауэр Windows', 'skip', 'проверьте статус на главном экране');

  const report = buildReport({
    checks,
    platform: (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent.slice(0, 120) : '',
    appVersion,
  });
  return { report, text: formatReportText(report), json: formatReportJson(report) };
}

export { redactSecrets };
