/* Диагностика Kadr в Desktop: автоматические проверки окружения и
   сборка отчёта (TXT/JSON). Секреты в отчёт не попадают. */

import { buildReport, makeCheck, formatReportText, formatReportJson, redactSecrets } from '../shared/diagnostics/report.js';
import { micProcessingSupport, readMicProcessing } from '../shared/webrtc/mic-processing.js';
import { orderedVideoCodecs } from '../shared/webrtc/codecs.js';
import {
  buildApiUrl, buildSignalingUrl, buildAuthHost, parseServerMessageEx,
} from '../shared/protocol/signaling.js';
import { PROTOCOL_VERSION, ERROR_MESSAGES } from '../shared/constants/index.js';

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

function errorText(err) {
  return err && err.message ? String(err.message) : String(err || 'неизвестная ошибка');
}

/* Полная проверка WebSocket-авторизации ведущего:
   POST /api/rooms → WS connect → auth host → auth-ok → закрыть → DELETE комнаты.
   Временная комната удаляется при любом исходе. Токены не попадают в текст. */
async function checkHostWebSocket(signalingBaseUrl, { openTimeoutMs = 8000, authTimeoutMs = 10000 } = {}) {
  const apiBase = buildApiUrl(signalingBaseUrl, '/');
  let roomId = '';
  let hostToken = '';
  const closeRoom = async () => {
    if (!roomId || !hostToken) return;
    try {
      await withTimeout(fetch(buildApiUrl(signalingBaseUrl, '/api/rooms/' + encodeURIComponent(roomId)), {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + hostToken },
        cache: 'no-store',
      }).catch(() => null), 5000, null);
    } catch { /* комната закроется по таймауту */ }
  };

  try {
    // 1. Создаём временную диагностическую комнату.
    const ctrl = new AbortController();
    const fetchTimer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try {
      res = await fetch(buildApiUrl(signalingBaseUrl, '/api/rooms'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Диагностика Kadr', maxViewers: 1 }),
        signal: ctrl.signal,
        cache: 'no-store',
      });
    } finally {
      clearTimeout(fetchTimer);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      return { ok: false, detail: 'не удалось создать временную комнату (HTTP ' + res.status + ')' };
    }
    if (typeof data.roomId !== 'string' || typeof data.hostToken !== 'string') {
      return { ok: false, detail: 'сервер вернул неполный ответ при создании комнаты' };
    }
    if (typeof data.protocol === 'number' && data.protocol !== PROTOCOL_VERSION) {
      return { ok: false, detail: `несовместимая версия протокола сервера (${data.protocol} вместо ${PROTOCOL_VERSION})` };
    }
    roomId = data.roomId;
    hostToken = data.hostToken;

    // 2. Открываем WebSocket и проходим авторизацию ведущего.
    const wsResult = await new Promise((resolve) => {
      let done = false;
      let ws = null;
      let openTimer = 0;
      let authTimer = 0;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(openTimer);
        clearTimeout(authTimer);
        if (ws) {
          try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; } catch { /* уже */ }
          try { ws.close(1000, 'diag'); } catch { /* уже */ }
        }
        resolve(v);
      };
      try {
        const wsUrl = buildSignalingUrl(signalingBaseUrl, roomId);
        ws = new WebSocket(wsUrl);
        openTimer = setTimeout(() => finish({ ok: false, detail: 'WebSocket не открылся за ' + Math.round(openTimeoutMs / 1000) + ' с' }), openTimeoutMs);
        ws.onopen = () => {
          if (done) return;
          clearTimeout(openTimer);
          let sent = false;
          try {
            ws.send(JSON.stringify(buildAuthHost(roomId, hostToken)));
            sent = true;
          } catch { sent = false; }
          if (!sent) { finish({ ok: false, detail: 'не удалось отправить авторизацию ведущего' }); return; }
          authTimer = setTimeout(() => finish({ ok: false, detail: 'сервер не подтвердил авторизацию за ' + Math.round(authTimeoutMs / 1000) + ' с' }), authTimeoutMs);
        };
        ws.onmessage = (ev) => {
          if (done) return;
          const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
          const parsed = parseServerMessageEx(raw);
          if (!parsed.ok) {
            finish({ ok: false, detail: parsed.error.message });
            return;
          }
          const msg = parsed.msg;
          if (msg.type === 'error') {
            finish({ ok: false, detail: 'сервер отклонил авторизацию: ' + (ERROR_MESSAGES[msg.code] || msg.code) });
            return;
          }
          if (msg.type === 'auth-ok') {
            if (msg.role !== 'host') {
              finish({ ok: false, detail: 'сервер подтвердил другую роль вместо ведущего' });
              return;
            }
            if (!msg.room || msg.room.id !== roomId) {
              finish({ ok: false, detail: 'ответ auth-ok содержит чужой или некорректный идентификатор комнаты' });
              return;
            }
            finish({ ok: true, detail: 'WebSocket открывается, ведущий авторизован (auth-ok)' });
            return;
          }
          // Другие корректные сообщения до auth-ok не ожидаются, но не ломают проверку.
        };
        ws.onerror = () => finish({ ok: false, detail: 'ошибка WebSocket-соединения' });
        ws.onclose = (ev) => {
          if (done) return;
          finish({ ok: false, detail: 'WebSocket закрылся до подтверждения авторизации' + (ev && ev.code ? ' (код ' + ev.code + ')' : '') });
        };
      } catch (err) {
        finish({ ok: false, detail: 'не удалось открыть WebSocket: ' + errorText(err) });
      }
    });
    return wsResult;
  } finally {
    await closeRoom();
  }
}

export async function runDiagnostics({ signalingBaseUrl = '', viewerBaseUrl = '', appVersion = '', host = null } = {}) {
  const checks = [];
  const push = (id, title, status, detail) => checks.push(makeCheck(id, title, status, detail));

  // 1. Сервер сигнализации (HTTP /health — только доступность, не WebSocket).
  let healthOk = false;
  let serverProtocol = 0;
  if (!signalingBaseUrl) {
    push('signaling', 'Сервер сигнализации', 'warn', 'адрес не задан в настройках');
  } else {
    try {
      const res = await withTimeout(fetch(buildApiUrl(signalingBaseUrl, '/health'), { cache: 'no-store' }), 8000, null);
      if (!res) push('signaling', 'Сервер сигнализации', 'fail', 'нет ответа (таймаут)');
      else if (!res.ok) push('signaling', 'Сервер сигнализации', 'fail', 'HTTP ' + res.status);
      else {
        const data = await res.json().catch(() => null);
        if (data && data.ok === true && data.service === 'screen-share-signaling') {
          healthOk = true;
          serverProtocol = Number(data.protocol) || 0;
          if (serverProtocol && serverProtocol !== PROTOCOL_VERSION) {
            push('signaling', 'Сервер сигнализации', 'fail',
              `несовместимая версия протокола сервера: ${serverProtocol}, приложение ожидает ${PROTOCOL_VERSION}`);
          } else {
            push('signaling', 'Сервер сигнализации', 'ok', 'отвечает');
          }
        } else {
          push('signaling', 'Сервер сигнализации', 'fail', 'по адресу отвечает не Кадр');
        }
      }
    } catch {
      push('signaling', 'Сервер сигнализации', 'fail', 'недоступен');
    }
  }

  // 2. WebSocket: полный сценарий с временной комнатой и авторизацией ведущего.
  //    /health сам по себе не считается успешной WebSocket-авторизацией.
  if (!signalingBaseUrl) {
    push('websocket', 'WebSocket и авторизация', 'skip', 'адрес сервера не задан');
  } else if (!healthOk) {
    push('websocket', 'WebSocket и авторизация', 'fail', 'сервер недоступен — проверить WebSocket нельзя');
  } else {
    try {
      const wsCheck = await checkHostWebSocket(signalingBaseUrl);
      push('websocket', 'WebSocket и авторизация', wsCheck.ok ? 'ok' : 'fail', wsCheck.detail);
    } catch (err) {
      push('websocket', 'WebSocket и авторизация', 'fail', 'проверка не удалась: ' + errorText(err));
    }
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
    const hostCands = cands.filter((c) => / typ host/.test(c)).length;
    const srflx = cands.filter((c) => / typ srflx/.test(c)).length;
    try { pc.close(); } catch { /* уже */ }
    push('ice', 'ICE-соединение', hostCands > 0 ? 'ok' : 'warn',
      `локальных кандидатов: ${hostCands}, через STUN: ${srflx}`);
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

  // 7. Звук экрана: нативный WASAPI process loopback (исключает WebView2 и его AudioService).
  //    В диагностике: источник, формат, уровень сигнала, ошибки, переактивации.
  if (host && host.active) {
    const d = host.getDiagnostics();
    const active = !!d.screenAudioActive;
    const source = d.screenAudioSource || (active ? 'захват активен' : 'не активен');
    const parts = [source];
    if (d.screenAudioFormat) parts.push(d.screenAudioFormat);
    if (active) {
      const db = Number(d.screenAudioLevelDb);
      parts.push('уровень ' + (Number.isFinite(db) ? db.toFixed(1) : '-120.0') + ' dBFS');
      const target = Number(d.screenAudioTargetPrebufferMs) || Number(d.screenAudioPrebufferMs) || 50;
      const modeName = { low: 'низкая задержка', balance: 'баланс', stability: 'устойчивость', auto: 'авто' }[d.screenAudioMode] || 'авто';
      parts.push('буфер ' + (Number(d.screenAudioBufferedMs) || 0) + ' мс (цель ' + target + ' мс, режим: ' + modeName + ')');
      if (Number(d.screenAudioDriftPpm)) parts.push('коррекция часов ' + (Number(d.screenAudioDriftPpm) / 1000).toFixed(2) + ' ‰');
      parts.push('недобор ' + (Number(d.screenAudioUnderruns) || 0) + ', переполнение ' + (Number(d.screenAudioOverruns) || 0));
      const rate = Number(d.screenAudioContextRate) || 0;
      if (rate > 0) {
        parts.push('частота контекста ' + rate + ' Гц' + (d.screenAudioResampled ? ' (передискретизация из 48 кГц)' : ''));
      }
    }
    parts.push('переактиваций: ' + (Number(d.screenAudioReconnects) || 0));
    if (d.screenAudioError) parts.push('ошибка: ' + d.screenAudioError);
    const status = active ? 'ok' : (source === 'выключен' ? 'skip' : 'warn');
    push('screenAudio', 'Звук экрана', status, parts.join('; '));
  } else {
    push('screenAudio', 'Звук экрана', 'skip', 'проверяется во время трансляции');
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
