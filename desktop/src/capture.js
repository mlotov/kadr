/* Захват экрана и звука в WebView2 (Chromium) и перечисление устройств.
   getDisplayMedia показывает системный выбор источника WebView2: можно
   выбрать весь экран, конкретный монитор или отдельное окно. Список
   мониторов и окон из Rust и параметр displaySurface лишь помогают
   выбрать нужное.

   Обработка микрофона (шумоподавление, эхоподавление, АРУ) настраивается
   отдельно и НИКОГДА не применяется к системному звуку. */

import { listCaptureSources } from './tauri.js';
import {
  micProcessingSupport, buildMicConstraints, readMicProcessing, micProcessingMatches, setContentHint,
} from '../shared/webrtc/mic-processing.js';
export { micProcessingSupport, buildMicConstraints, readMicProcessing, micProcessingMatches, setContentHint };

export function isCaptureSupported() {
  return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
}

export async function getSources() {
  return await listCaptureSources();
}

function safeLabel(device, index, kind) {
  const label = (device.label || '').trim();
  if (label) return label;
  return kind === 'audioinput' ? `Микрофон ${index + 1}` : `Устройство вывода ${index + 1}`;
}

export async function listAudioDevices() {
  const out = { inputs: [], outputs: [], canSelectOutput: false };
  if (!navigator.mediaDevices) return out;
  out.canSelectOutput = typeof HTMLMediaElement !== 'undefined' &&
    typeof HTMLMediaElement.prototype.setSinkId === 'function';
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return out; }
  let inIdx = 0, outIdx = 0;
  for (const d of devices) {
    if (d.kind === 'audioinput') {
      out.inputs.push({ deviceId: d.deviceId, label: safeLabel(d, inIdx++, 'audioinput') });
    } else if (d.kind === 'audiooutput') {
      out.outputs.push({ deviceId: d.deviceId, label: safeLabel(d, outIdx++, 'audiooutput') });
    }
  }
  return out;
}

/* Микрофон отправителя (голос). Возвращает поток или null, если доступа
   нет — трансляция экрана всё равно продолжится.

   Важно: если пользователь просил ВЫКЛЮЧИТЬ обработку (шумоподавление и
   т.п.), мы не откатываемся молча на audio:true — это вернуло бы
   настройки браузера по умолчанию (обработку включённой). Вместо этого
   сообщаем, что запрошенные параметры не применены. */
export async function acquireMic(deviceId, options = {}) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return { stream: null, error: null, note: '' };
  const opts = { ...options, deviceId: deviceId || options.deviceId || '' };
  const wantsOff = opts.noiseSuppression === false || opts.echoCancellation === false || opts.autoGainControl === false;
  const attempts = [];
  // 1. Точный запрос с нужными параметрами обработки.
  attempts.push({ audio: buildMicConstraints(opts), video: false });
  // 2. Без привязки к устройству (устройство могло исчезнуть).
  if (opts.deviceId) attempts.push({ audio: buildMicConstraints({ ...opts, deviceId: '' }), video: false });
  // 3. Упрощённый запрос с явными флагами обработки.
  attempts.push({ audio: { echoCancellation: opts.echoCancellation !== false, noiseSuppression: opts.noiseSuppression !== false, autoGainControl: opts.autoGainControl !== false }, video: false });
  // 4. audio:true — только если пользователь НЕ просил выключать обработку.
  if (!wantsOff) attempts.push({ audio: true, video: false });

  let lastErr = null;
  for (const constraints of attempts) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const track = stream.getAudioTracks()[0];
      if (!track) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* уже */ } continue; }
      try { track.contentHint = 'speech'; } catch { /* необязательно */ }
      const actual = readMicProcessing(track);
      const match = micProcessingMatches(actual, opts);
      let note = '';
      if (!match.ok) {
        const names = { noiseSuppression: 'шумоподавление', echoCancellation: 'эхоподавление', autoGainControl: 'АРУ' };
        if (match.mismatched.length) {
          note = 'Браузер применил другие настройки обработки: ' +
            match.mismatched.map((k) => `${names[k]} ${actual[k] ? 'вкл' : 'выкл'}`).join(', ') + '.';
        } else if (match.unknown.length) {
          note = 'Браузер не подтвердил настройки обработки: ' +
            match.unknown.map((k) => names[k]).join(', ') + '.';
        }
      }
      return { stream, error: null, note, actual };
    } catch (err) {
      lastErr = err;
      const name = err && err.name ? err.name : '';
      // Запрет доступа или отсутствие микрофона — дальше не пробуем.
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError') break;
    }
  }
  return { stream: null, error: lastErr, note: '' };
}

/* Захват экрана/окна. source: { kind: 'monitor'|'window'|'', title } —
   подсказка для системного выбора. contentHint: 'detail' (рабочий стол,
   документы, таблицы) или 'motion' (игры, видео). Возвращает
   { stream, videoTrack, screenAudioTrack, settings }. */
export async function acquireDisplay({ source, fps = 60, qualityHeight = 1080, systemAudio = true, contentHint = 'detail' } = {}) {
  if (!isCaptureSupported()) {
    const err = new Error('getDisplayMedia недоступен в этом WebView2');
    err.name = 'NotSupportedError';
    throw err;
  }
  // Захватываем в собственном разрешении источника (монитора или окна).
  // Качество выбирает кодировщик отдельно для каждого зрителя, поэтому его
  // можно менять на ходу и захват не ограничен выбранным пресетом.
  void qualityHeight;
  const fpsConstraint = { ideal: fps, max: fps };
  const baseVideo = { frameRate: fpsConstraint };
  const hint = source && (source.kind === 'monitor' || source.kind === 'window') ? source.kind : '';
  const videoWithHint = hint ? { ...baseVideo, displaySurface: hint } : baseVideo;

  // Разные версии WebView2/Chromium по-разному принимают ограничения —
  // пробуем от подробных к простым. Отмену пользователем не повторяем.
  const attempts = [];
  if (systemAudio) {
    // Системный звук — без голосовой обработки: музыка и видео должны
    // идти как есть.
    attempts.push({ video: videoWithHint, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    attempts.push({ video: baseVideo, audio: true });
  }
  attempts.push({ video: videoWithHint, audio: false });
  attempts.push({ video: { frameRate: { ideal: fps } }, audio: false });
  attempts.push({ video: true, audio: false });

  let lastErr = null;
  let stream = null;
  for (const constraints of attempts) {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      break;
    } catch (err) {
      lastErr = err;
      const name = err && err.name ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError' || name === 'SecurityError') throw err;
      // TypeError / NotSupportedError / OverconstrainedError — пробуем проще.
    }
  }
  if (!stream) throw lastErr || new Error('Не удалось захватить экран');

  const videoTrack = stream.getVideoTracks()[0] || null;
  if (!videoTrack) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* уже */ }
    const err = new Error('Поток захвата без видеодорожки');
    err.name = 'NotFoundError';
    throw err;
  }
  setContentHint(videoTrack, contentHint);
  const screenAudioTrack = stream.getAudioTracks()[0] || null;
  if (screenAudioTrack) {
    try { screenAudioTrack.contentHint = 'music'; } catch { /* необязательно */ }
  }
  const settings = typeof videoTrack.getSettings === 'function' ? videoTrack.getSettings() : {};
  return { stream, videoTrack, screenAudioTrack, settings };
}

