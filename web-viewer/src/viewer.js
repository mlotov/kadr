/* Точка входа Web Viewer: разбор ссылки-приглашения, подключение к
   сигнализации, приём потока WebRTC, адаптация качества, мобильный UI. */

import { CONFIG } from './config.js';
import { ViewerUI } from './mobile-ui.js';
import { ViewerPlayer } from './player.js';
import { ViewerPeer, computeDeviceMaxHeight, qualityLevelFromStats } from './webrtc.js';
import { ViewerSignaling, buildAnswer, buildIce } from './signaling.js';
import { AdaptiveQualityController } from '../shared/protocol/adaptive.js';
import { QUALITY_FAIL_TEXT } from '../shared/protocol/control.js';
import { parseInviteLocation, isValidRoomId, isValidToken } from '../shared/protocol/invite.js';
import { DEFAULT_STUN, ERROR_MESSAGES, RESOLUTIONS, FPS_OPTIONS } from '../shared/constants/index.js';
import { micProcessingSupport } from '../shared/webrtc/mic-processing.js';
import { buildRawMicConstraints } from '../shared/audio/software-mic-processing.js';
import { createSoftwareMicChain, primeMicAudioContext } from './mic-chain.js';
import { loadPlaybackPrefs, savePlaybackPrefs } from './playback-mixer.js';
import { createIosMicSessionGuard } from './audio-session.js';
import { detectMobilePlatform, micDegradationNote } from '../shared/audio/device-policy.js';
import { relaxedMicConstraints } from '../shared/webrtc/mic-fallback.js';

const ui = new ViewerUI();
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const mobilePlatform = detectMobilePlatform(navigator.userAgent, navigator.maxTouchPoints);
const iosMicSession = createIosMicSessionGuard();
let lastSavedMix = '';

let invite = null;
let serverBase = '';
let signaling = null;
let peer = null;
let player = null;
let quality = null;
let hostMode = 'auto';
let viewerQualityAllowed = true;
let hostProfile = null;
let iceServers = [...DEFAULT_STUN];
let relayOnly = false;
let room = null;
let sessionActive = false;
let started = false;
let streamPaused = false;
let authCount = 0;
let statsTimer = 0;
let statsBusy = false;
let freshTimer = 0;
let freshAttempts = 0;
let wakeLock = null;
let hiddenAt = 0;
let micStream = null;        // сырой захват getUserMedia (стоп при выключении)
let micChain = null;         // программная обработка Web Audio (mic-chain.js)
let micTrack = null;         // дорожка, которая реально уходит ведущему
let micAudioCtx = null;      // AudioContext, запущенный синхронно в жесте до getUserMedia
let micOn = false;
let micBusy = false;
// Микрофон считается включённым для ведущего только после подтверждения
// mic-status (ведущий реально получает байты). До этого — состояние pending.
let micConfirmed = false;
let micConfirmTimer = 0;
let micWarnTimer = 0;
// 'worklet' — гейт + АРУ в приложении; 'compressor' — только АРУ; 'raw' — без обработки.
let micProcessMode = '';
const micAudioSupport = micProcessingSupport();

/* Настройки обработки микрофона зрителя. Шумоподавление и АРУ всегда
   программные (в приложении) и не запрашиваются у браузера. Системное
   эхоподавление браузера по умолчанию ВЫКЛЮЧЕНО: именно оно переключает
   аудиосессию телефона в режим звонка и ухудшает звук трансляции (тот же
   приём, что в Discord: свой захват и своя обработка вместо системной).
   Ключ v2 — чтобы старые сохранённые значения с echoCancellation: true
   не включили режим звонка незаметно после обновления. */
const MIC_AUDIO_KEY = 'kadr-viewer-mic-audio-v2';

function loadMicAudioPrefs() {
  const out = { noiseSuppression: true, autoGainControl: true, echoCancellation: false };
  try {
    const raw = JSON.parse(localStorage.getItem(MIC_AUDIO_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      for (const k of Object.keys(out)) if (typeof raw[k] === 'boolean') out[k] = raw[k];
    }
  } catch { /* приватный режим или повреждённые данные */ }
  // Системное эхоподавление недоступно — не запрашиваем и не показываем.
  if (!micAudioSupport.echoCancellation) out.echoCancellation = false;
  return out;
}

function saveMicAudioPrefs() {
  try { localStorage.setItem(MIC_AUDIO_KEY, JSON.stringify(micAudioPrefs)); } catch { /* закрыто */ }
}

let micAudioPrefs = { noiseSuppression: true, autoGainControl: true, echoCancellation: false };
micAudioPrefs = loadMicAudioPrefs();

const store = {
  key(name) { return `${name}:${invite ? invite.roomId : ''}`; },
  get(name) { try { return sessionStorage.getItem(this.key(name)) || ''; } catch { return ''; } },
  set(name, value) { try { sessionStorage.setItem(this.key(name), value); } catch { /* приватный режим */ } },
  remove(name) { try { sessionStorage.removeItem(this.key(name)); } catch { /* закрыто */ } },
};

function randomId(prefix) {
  try {
    const b = new Uint8Array(12);
    crypto.getRandomValues(b);
    return prefix + btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch {
    return prefix + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

function getClientId() {
  let id = store.get('clientId');
  if (!/^c_[A-Za-z0-9_-]{16,40}$/.test(id)) {
    id = randomId('c_');
    store.set('clientId', id);
  }
  return id;
}

/* ------------------------- Инициализация ------------------------- */

function fatal(title, text, { retry = false, kind = 'error' } = {}) {
  endSessionCleanup();
  ui.showMessage({ kind, title, text, retry, home: false });
}

function isLocalServerUrl(value) {
  try {
    const u = new URL(value);
    return ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}

function resolveServerBase() {
  const params = new URLSearchParams(location.search);
  const fromQuery = params.get('server');
  // Адрес из ссылки разрешён только для локальной отладки: так чужой
  // приглашение-ссылка не перенаправит зрителя на посторонний сервер.
  if (fromQuery && isLocalServerUrl(fromQuery)) {
    try { sessionStorage.setItem('ss-server', fromQuery); } catch { /* закрыто */ }
    return fromQuery;
  }
  let saved = '';
  try { saved = sessionStorage.getItem('ss-server') || ''; } catch { /* закрыто */ }
  return saved || CONFIG.signalingBaseUrl || '';
}

function init() {
  if (!window.RTCPeerConnection || !window.MediaStream) {
    fatal('Браузер не поддерживается', 'Нужен современный браузер с WebRTC: Chrome, Яндекс Браузер, Safari или Firefox.', { kind: 'error' });
    return;
  }
  if (window.isSecureContext === false) {
    fatal('Нужен защищённый адрес', 'Откройте ссылку по HTTPS (или localhost при отладке) — иначе браузер не даст воспроизводить видео.', { kind: 'error' });
    return;
  }

  // Диагностический режим: только через TURN (если он настроен на сервере).
  try { relayOnly = new URLSearchParams(location.search).get('relay') === '1'; } catch { relayOnly = false; }
  const parsed = parseInviteLocation(location);
  if (!parsed || !isValidRoomId(parsed.roomId)) {
    fatal('Ссылка не подходит', 'Проверьте, что ссылка-приглашение скопирована целиком: в ней должен быть короткий код комнаты после /j/.', { kind: 'error' });
    return;
  }
  invite = { roomId: parsed.roomId, inviteToken: parsed.inviteToken };

  // Секрет приглашения не оставляем в адресной строке (и в истории).
  if (location.hash) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* необязательно */ }
  }
  // После обновления страницы секрет берём из памяти вкладки.
  if (!isValidToken(invite.inviteToken)) {
    const saved = store.get('invite');
    if (isValidToken(saved)) invite.inviteToken = saved;
  }
  if (!isValidToken(invite.inviteToken)) {
    fatal('Приглашение неполное', 'В ссылке нет секрета приглашения. Попросите отправителя скопировать ссылку целиком (она заканчивается на #…).', { kind: 'error' });
    return;
  }
  store.set('invite', invite.inviteToken);

  serverBase = resolveServerBase();
  if (!serverBase || serverBase.includes('__')) {
    fatal('Сервер не настроен', 'В сборке не указан адрес сервера сигнализации. Укажите его в переменной SS_SIGNALING_URL при сборке.', { kind: 'error' });
    return;
  }

  const playbackPrefs = loadPlaybackPrefs();
  player = new ViewerPlayer({
    video: ui.el.video,
    stage: ui.el.stage,
    systemVolume: playbackPrefs.system,
    hostVolume: playbackPrefs.host,
    onPlaybackChange: handlePlaybackChange,
    onFullscreenChange: (on) => { ui.setFullscreen(on); updateRotateHint(); },
    onUnmuteRequired: (visible) => ui.setUnmuteVisible(visible && document.getElementById('screen-room').hidden === false),
    onToast: (text) => ui.toast(text),
  });
  lastSavedMix = JSON.stringify({ system: playbackPrefs.system, host: playbackPrefs.host });
  handlePlaybackChange(player.playbackState());

  const conn = navigator.connection || {};
  const maxHeight = computeDeviceMaxHeight({
    saveData: !!conn.saveData,
    effectiveType: conn.effectiveType || '',
    cores: navigator.hardwareConcurrency || 8,
    mobile: isMobile,
    longSideCss: Math.max(screen.width, screen.height),
    dpr: window.devicePixelRatio || 1,
  });
  quality = new AdaptiveQualityController({
    maxHeight,
    // Стартуем с 30 к/с, но 60 к/с — допустимый потолок: стартовое
    // значение больше не считается максимальной частотой устройства.
    initialFps: 30,
    deviceMaxFps: 60,
    onRequest: (q) => {
      if (hostMode === 'fixed' || !viewerQualityAllowed) return;
      if (!peer || !peer.sendQuality(q)) return;
    },
  });

  ui.setRotateAvailable(player.canLockOrientation());
  bindUi();
  applyMicAudioUi();
  startSession();
}

function startSession() {
  sessionActive = true;
  started = false;
  streamPaused = false;
  authCount = 0;
  freshAttempts = 0;
  ui.showScreen('loading');
  ui.setStatus('Подключение…', 'work');

  let accessToken = store.get('access');
  let accessExp = Number(store.get('accessExp') || 0);
  if (!accessToken || Date.now() > accessExp - 5000) accessToken = '';

  signaling = new ViewerSignaling({
    baseUrl: serverBase,
    roomId: invite.roomId,
    inviteToken: invite.inviteToken,
    accessToken,
    clientId: getClientId(),
    onMessage: handleSignalMessage,
    onState: handleSignalState,
    onFatal: (code, message) => handleFatal(code, message),
    onReauth: handleReauth,
  });
  signaling.connect();
}

function handleReauth(msg) {
  iceServers = Array.isArray(msg.iceServers) && msg.iceServers.length ? msg.iceServers : [...DEFAULT_STUN];
  store.set('access', msg.accessToken);
  store.set('accessExp', String(msg.accessTokenExpiresAt || 0));
  // Переподключение после обрыва: старый PeerConnection больше не нужен,
  // отправитель пришлёт новый offer.
  if (authCount > 0) resetPeer();
  authCount++;
}

function handleSignalState(state) {
  if (!sessionActive) return;
  if (state === 'reconnecting') {
    ui.setStatus('Переподключение…', 'work');
    if (started) ui.setPlaceholder('Восстанавливаем соединение…', true);
  } else if (state === 'rate-limited') {
    ui.setStatus('Слишком много попыток. Ждём…', 'error');
  }
}

function handleFatal(code, message) {
  if (!sessionActive) return;
  clearStoredSession();
  const titles = {
    'invalid-invite': 'Приглашение недействительно',
    'invite-revoked': 'Приглашение отозвано',
    'room-not-found': 'Комната не найдена',
    'room-closed': 'Трансляция завершена',
    'room-expired': 'Срок приглашения истёк',
    'room-full': 'Комната заполнена',
    'unauthorized': 'Нет доступа',
    'capacity': 'Сервер перегружен',
  };
  fatal(titles[code] || 'Не удалось подключиться', message || ERROR_MESSAGES[code] || 'Попробуйте ещё раз.', {
    kind: 'error',
    retry: code === 'network' || code === 'capacity' || code === 'rate-limited',
  });
}

function handleSignalMessage(msg) {
  if (!sessionActive) return;
  switch (msg.type) {
    case 'auth-ok': {
      room = msg.room;
      started ? ui.showScreen('room') : ui.showStart(room.name, room.id,
        isMobile ? 'Звук включится после нажатия кнопки — так требуют Safari и Chrome на телефоне.' : '');
      ui.setRoom(room.name, room.id);
      ui.setStatus('Ожидаем отправителя…', 'work');
      if (started) ui.setPlaceholder('Ожидаем видео от отправителя…', true);
      break;
    }
    case 'offer': {
      handleOffer(msg.sdp).catch(() => {
        ui.setStatus('Ошибка соединения. Пробуем снова…', 'error');
        scheduleFreshConnection(1500);
      });
      break;
    }
    case 'ice': {
      if (peer) peer.handleIce(msg.candidate).catch(() => {});
      break;
    }
    case 'error': {
      if (msg.code === 'viewer-offline' || msg.code === 'host-offline') break;
      ui.toast(msg.message || ERROR_MESSAGES[msg.code] || 'Ошибка сигнализации');
      break;
    }
    case 'room-updated': {
      if (msg.room) {
        room = msg.room;
        ui.setRoom(room.name, room.id);
      }
      break;
    }
    case 'kicked': {
      if (msg.reason === 'replaced') { resetPeer(); break; }
      clearStoredSession();
      fatal('Доступ закрыт', 'Отправитель отключил вас от просмотра этой трансляции.', { kind: 'ended' });
      break;
    }
    case 'room-closed': {
      clearStoredSession();
      const texts = {
        ended: ['Трансляция завершена', 'Отправитель остановил показ экрана.'],
        'host-left': ['Трансляция завершена', 'Отправитель закрыл комнату или потерял связь.'],
        expired: ['Время вышло', 'Срок действия комнаты истёк.'],
      };
      const [title, text] = texts[msg.reason] || texts.ended;
      fatal(title, text, { kind: 'ended' });
      break;
    }
    default:
      break;
  }
}

/* ------------------------- WebRTC ------------------------- */

function ensurePeer() {
  if (peer && !peer.closed) return peer;
  peer = new ViewerPeer({
    iceServers,
    iceTransportPolicy: relayOnly ? 'relay' : 'all',
    onTrack: (track, stream, info) => {
      if (streamPaused) return;
      if (!started) ui.setPlaceholder('Видео получено. Нажмите «Начать просмотр».', true);
      else if (track.kind === 'video') ui.setPlaceholder('', false);
      let category = '';
      if (track.kind === 'audio' && peer && typeof peer.classifyAudioTrack === 'function') {
        category = peer.classifyAudioTrack(track, info || {});
      }
      player.addTrack(track, { category, stream });
      if (started) { ui.setPlaceholder('', false); startStats(); }
    },
    onState: handlePeerState,
    sendAnswer: (sdp) => signaling.send(buildAnswer(sdp)),
    sendIce: (candidate) => signaling.send(buildIce(candidate)),
    onControl: handleControl,
  });
  return peer;
}

async function handleOffer(sdp) {
  const p = ensurePeer();
  ui.setPlaceholder('Подключаемся к отправителю…', true);
  await p.handleOffer(sdp);
  if (micOn && micTrack) {
    const ok = await p.enableMic(micTrack).catch(() => false);
    if (!ok) stopViewerMicLocal();
  }
  syncMicUi();
}

function handlePeerState(state) {
  if (!sessionActive) return;
  if (state === 'connected') {
    freshAttempts = 0;
    clearFreshTimer();
    ui.setStatus('Подключено', 'ok');
    if (!started) ui.setPlaceholder('Видео готово. Нажмите «Начать просмотр».', true);
    else ui.setPlaceholder('', false);
    startStats();
    acquireWakeLock();
    syncMicUi();
  } else if (state === 'connecting' || state === 'new') {
    ui.setStatus('Подключение…', 'work');
  } else if (state === 'disconnected') {
    ui.setStatus('Связь пропала. Восстанавливаем…', 'work');
    scheduleFreshConnection(8000);
  } else if (state === 'failed') {
    ui.setStatus('Соединение не установилось', 'error');
    scheduleFreshConnection(1500);
  }
}

function handleControl(msg) {
  if (!sessionActive) return;
  switch (msg.type) {
    case 'dc-open': {
      // Сообщаем отправителю стартовый профиль под это устройство.
      // В фиксированном режиме профиль задаёт ведущий — его и запрашиваем.
      if (hostMode === 'fixed' && hostProfile) peer && peer.sendQuality(hostProfile);
      else if (viewerQualityAllowed) peer && peer.sendQuality(quality.current);
      syncMicUi();
      break;
    }
    case 'mode': {
      hostMode = msg.mode === 'fixed' ? 'fixed' : 'auto';
      viewerQualityAllowed = msg.allowViewerQuality !== false;
      if (msg.profile) hostProfile = msg.profile;
      // Возможности источника: выше них автоматика не поднимается.
      quality.setSourceLimits({
        maxHeight: msg.sourceMaxHeight || (msg.profile ? msg.profile.height : 0),
        maxFps: msg.sourceMaxFps || (msg.profile ? msg.profile.fps : 0),
      });
      // Микрофон зрителя разрешён только если ведущий явно включил его.
      if (peer && typeof peer.setMicAllowed === 'function') peer.setMicAllowed(!!msg.allowViewerMic);
      if (msg.allowViewerMic !== true && micOn) {
        stopViewerMicLocal();
        ui.toast('Ведущий выключил приём микрофона');
      }
      if (hostMode === 'fixed') {
        quality.setLocked(true);
        if (hostProfile) quality.confirmApplied(hostProfile.height, hostProfile.fps);
      } else {
        quality.setLocked(false);
      }
      if (hostMode === 'fixed' && hostProfile && peer && peer.dc && peer.dc.readyState === 'open') {
        peer.sendQuality(hostProfile);
      }
      syncMicUi();
      syncQualityPicker();
      break;
    }
    case 'quality-applied': {
      quality.confirmApplied(msg.height, msg.fps);
      syncQualityPicker();
      break;
    }
    case 'quality-failed': {
      quality.requestFailed();
      ui.toast('Качество ' + (msg.label || '') + ' недоступно: ' + (QUALITY_FAIL_TEXT[msg.reason] || 'ограничение устройства'));
      syncQualityPicker();
      break;
    }
    case 'mic-status': {
      // Подтверждение ведущего: его приёмник получает байты нашего микрофона.
      if (!micOn) break;
      if (msg.live) {
        if (!micConfirmed) {
          micConfirmed = true;
          clearMicTimers();
          ui.toast('Микрофон передаётся — ведущий вас слышит');
        }
      } else if (micConfirmed) {
        micConfirmed = false;
      }
      syncMicUi();
      break;
    }
    case 'stream-paused': {
      streamPaused = true;
      // Дорожки не останавливаем: stop() убил бы их навсегда.
      // Отключаем только вывод — последний кадр экрана не остаётся.
      if (player) player.blank();
      ui.setPlaceholder('Трансляция на паузе. Ведущий скоро продолжит.', true);
      ui.setStatus('Пауза', 'idle');
      break;
    }
    case 'stream-resumed': {
      streamPaused = false;
      if (player) player.restore();
      ui.setPlaceholder('', false);
      ui.setStatus('Подключено', 'ok');
      break;
    }
    case 'stream-ended': {
      clearStoredSession();
      fatal('Трансляция остановлена', 'Отправитель прекратил показ экрана.', { kind: 'ended' });
      break;
    }
    default:
      break;
  }
}

/* Полная очистка удалённых дорожек при переподключении. */
function clearRemoteTracks() {
  if (!player) return;
  try {
    if (typeof player.clearTracks === 'function') player.clearTracks();
  } catch { /* уже */ }
}

function resetPeer() {
  clearFreshTimer();
  if (peer) { peer.close(); peer = null; }
  clearRemoteTracks();
  stopStats();
  syncMicUi();
  syncQualityPicker();
}

/* ------------------------- Микрофон зрителя ------------------------- */

function clearMicTimers() {
  if (micConfirmTimer) { clearTimeout(micConfirmTimer); micConfirmTimer = 0; }
  if (micWarnTimer) { clearTimeout(micWarnTimer); micWarnTimer = 0; }
}

/* Закрывает ещё не переданный в цепочку AudioContext. */
function releaseMicAudioContext() {
  const ctx = micAudioCtx;
  micAudioCtx = null;
  if (ctx) {
    try { if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close(); } catch { /* уже */ }
  }
}

/* Освобождает захват: цепочку Web Audio, отправляемую дорожку и сырой
   поток. Сама отправка в PeerConnection отключается отдельно. */
function releaseMicCapture() {
  const stream = micStream;
  const chain = micChain;
  const sent = micTrack;
  micStream = null;
  micChain = null;
  micTrack = null;
  micProcessMode = '';
  iosMicSession.restore();
  releaseMicAudioContext();
  if (chain) { try { chain.cleanup(); } catch { /* уже */ } }
  if (sent && (!stream || !stream.getTracks().includes(sent))) {
    try { sent.stop(); } catch { /* уже */ }
  }
  if (stream) {
    try { stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже */ } }); } catch { /* уже */ }
  }
}

/* Разовый захват, который не стал текущим (ошибка/откат): останавливаем. */
function discardMicCapture(stream, chain, sent) {
  iosMicSession.restore();
  if (chain) { try { chain.cleanup(); } catch { /* уже */ } }
  if (sent) { try { sent.stop(); } catch { /* уже */ } }
  if (stream) {
    try { stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже */ } }); } catch { /* уже */ }
  }
}

function stopViewerMicLocal() {
  micOn = false;
  micConfirmed = false;
  clearMicTimers();
  releaseMicCapture();
  if (peer) peer.disableMic().catch(() => {});
  applyMicAudioUi();
}

function micSupported() {
  return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
}

function syncMicUi() {
  // Микрофон зрителя — отдельный режим, включаемый только ведущим.
  // По умолчанию кнопка скрыта и разрешение на микрофон не запрашивается.
  const available = !!(peer && !peer.closed) && peer.micAllowed === true;
  let state;
  if (micBusy) state = 'busy';
  else if (micOn) state = micConfirmed ? 'on' : 'pending';
  else state = available ? 'off' : 'hidden';
  ui.setMicState(state);
}

/* Показывает переключатели обработки и честное пояснение, что именно
   применяется. Шумоподавление и АРУ — программные (работают всегда, если
   включены); эхоподавление — системное, только по явному выбору. */
function applyMicAudioUi() {
  const browser = micProcessingSupport();
  const sup = {
    noiseSuppression: true,
    autoGainControl: true,
    echoCancellation: browser.echoCancellation,
  };
  if (!sup.echoCancellation) micAudioPrefs.echoCancellation = false;
  let note = '';
  if (micOn) {
    const word = (v) => (v ? 'вкл' : 'выкл');
    if (micProcessMode === 'raw') {
      note = 'Обработка в приложении недоступна — микрофон отправляется без неё.';
    } else {
      note = `Обработка в приложении: шумоподавление ${word(micAudioPrefs.noiseSuppression)}, `
        + `АРУ ${word(micAudioPrefs.autoGainControl)}.`;
      if (micProcessMode === 'compressor') {
        note += ' Шумоподавление в приложении недоступно: работает только фильтр и АРУ.';
      }
    }
    if (micAudioPrefs.echoCancellation) {
      note += ' Системное эхоподавление браузера включено: на телефоне звук трансляции может стать тише или уйти в режим звонка.';
    } else {
      note += ' Системное эхоподавление браузера выключено. На Android Chrome включение микрофона всё равно может включать телефонный аудиорежим (ограничение платформы) — подстройте громкость ползунками «Звук экрана» и «Голос ведущего».';
    }
    if (micFallbackNote) note += ' ' + micFallbackNote;
    const platform = mobilePlatform;
    if (platform === 'ios') note += ' ' + micDegradationNote('ios');
    else if (platform === 'android') note += ' ' + micDegradationNote('android');
  }
  ui.setMicAudio(micAudioPrefs, sup, note);
}

/* Ручной выбор качества доступен, только если ведущий разрешил и режим
   не фиксированный. */
function syncQualityPicker() {
  const visible = !!(peer && !peer.closed) && hostMode !== 'fixed' && viewerQualityAllowed;
  ui.setQualityPicker(visible, RESOLUTIONS.slice().reverse(), FPS_OPTIONS.slice().reverse(), quality.current);
}

/* Микрофон: запрашиваем только выбранные и поддерживаемые ограничения;
   на Safari часть ограничений может не поддержаться — тогда пробуем
   более простой запрос. */
/* Последнее уточнение запроса микрофона: сообщение показывается в
   micAudioNote. Пустая строка — ограничения применились как запрошены. */
let micFallbackNote = '';

/* Ошибки ограничений: запрос можно повторить без необязательных
   параметров, но НЕ меняя выбор пользователя (обработка, устройство). */
function micConstraintError(name) {
  return name === 'OverconstrainedError' || name === 'TypeError' || name === 'ConstraintNotSatisfiedError';
}

async function openMicStream() {
  // Захват «сырой»: системная обработка браузера не запрашивается (кроме
  // эхоподавления, если пользователь включил его сам). Иначе Android
  // переводит звук в режим связи, а iOS — в VoiceProcessingIO, и звук
  // трансляции деградирует. Обработка — в приложении (prepareMicSend).
  // Откат не должен молча включать обработку или менять микрофон.
  micFallbackNote = '';
  // iOS Safari 16.4+: обходной путь WebKit bug 218012 — до захвата
  // переводим аудиосессию в play-and-record, после захвата — в playback.
  iosMicSession.beforeCapture(mobilePlatform);
  const audio = buildRawMicConstraints({ browserEcho: micAudioPrefs.echoCancellation === true });
  const md = navigator.mediaDevices;
  const captured = (stream) => { iosMicSession.afterCapture(); return stream; };
  try {
    return captured(await md.getUserMedia({ audio, video: false }));
  } catch (e) {
    const name = e && e.name ? e.name : '';
    if (!micConstraintError(name)) { iosMicSession.restore(); throw e; }
    // Убираем только необязательные подсказки частоты и каналов.
    const relaxed = relaxedMicConstraints(audio);
    try {
      const stream = captured(await md.getUserMedia({ audio: relaxed, video: false }));
      micFallbackNote = 'Частота и число каналов не заданы: браузер выбрал их сам.';
      return stream;
    } catch (again) {
      iosMicSession.restore();
      const name2 = again && again.name ? again.name : '';
      if (audio.deviceId && (name2 === 'OverconstrainedError' || name2 === 'NotFoundError')) {
        throw Object.assign(new Error('Выбранный микрофон недоступен'), { name: 'DeviceUnavailableError' });
      }
      throw again;
    }
  }
}

/* Готовит дорожку к отправке: сырой захват прогоняется через программную
   обработку Web Audio (гейт + АРУ + ФВЧ). Возвращает дорожку, цепочку и
   режим ('worklet'/'compressor'/'raw'). Если Web Audio недоступен,
   отправляется сырая дорожка — без выдумок. */
async function prepareMicSend(stream) {
  const rawTrack = stream.getAudioTracks()[0];
  if (!rawTrack) {
    releaseMicAudioContext();
    return null;
  }
  // Контекст, запущенный в жесте, переходит во владение цепочки
  // (при неудаче цепочка сама его закроет).
  const primed = micAudioCtx;
  micAudioCtx = null;
  let chain = null;
  try { chain = await createSoftwareMicChain(stream, micAudioPrefs, globalThis, primed); } catch { chain = null; }
  if (!chain || !chain.track) {
    // На случай исключения до передачи контекста в цепочку.
    if (primed && primed.state !== 'closed') {
      try { primed.close(); } catch { /* уже */ }
    }
    return { track: rawTrack, chain: null, mode: 'raw' };
  }
  return { track: chain.track, chain, mode: chain.mode };
}

/* Открывает новый захват, готовит программную обработку и отправляет
   дорожку ведущему. При успехе сохраняет состояние; при ошибке всё
   освобождает. Исключения getUserMedia пробрасывает. */
async function enableMicWithFreshCapture() {
  const stream = await openMicStream();
  const prepared = await prepareMicSend(stream);
  if (!prepared || !prepared.track) {
    discardMicCapture(stream, prepared && prepared.chain, null);
    return false;
  }
  let ok = false;
  if (peer && !peer.closed) {
    try { ok = await peer.enableMic(prepared.track); } catch { ok = false; }
  }
  if (!ok) {
    discardMicCapture(stream, prepared.chain, prepared.track);
    return false;
  }
  micStream = stream;
  micChain = prepared.chain;
  micTrack = prepared.track;
  micProcessMode = prepared.mode;
  return true;
}

/* Повторное открытие микрофона с текущими настройками после неудачной
   смены обработки: голос не должен пропасть. */
async function reopenMicWithPrefs() {
  if (!micOn || !peer || peer.closed) return;
  try {
    if (await enableMicWithFreshCapture()) applyMicAudioUi();
  } catch { /* микрофон вернётся при следующем включении */ }
  applyMicAudioUi();
}

/* Понятный текст ошибки микрофона. */
function micErrorText(e) {
  const name = e && e.name ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Доступ к микрофону запрещён';
  if (name === 'NotFoundError') return 'Микрофон не найден';
  if (name === 'DeviceUnavailableError' || name === 'OverconstrainedError') {
    return 'Выбранный микрофон недоступен. Выберите другой микрофон или микрофон по умолчанию.';
  }
  return 'Не удалось включить микрофон';
}

async function toggleViewerMic() {
  if (micBusy) return;
  if (micOn) {
    stopViewerMicLocal();
    syncMicUi();
    ui.toast('Микрофон выключен');
    return;
  }
  if (!peer || peer.closed || peer.micAllowed !== true) {
    ui.toast('Ведущий не разрешил микрофон');
    return;
  }
  if (typeof peer.hasMicTransceiver !== 'function' || !peer.hasMicTransceiver()) {
    ui.toast('Микрофон пока недоступен — дождитесь подключения');
    return;
  }
  if (!micSupported()) {
    ui.toast('Браузер не поддерживает микрофон');
    return;
  }
  micBusy = true;
  syncMicUi();
  // Запускаем AudioContext синхронно в жесте, пока не начали ждать
  // разрешение на микрофон (иначе iOS Safari может его приостановить).
  releaseMicAudioContext();
  micAudioCtx = primeMicAudioContext();
  try {
    const ok = await enableMicWithFreshCapture();
    if (!ok) {
      ui.toast('Не удалось включить микрофон');
    } else {
      micOn = true;
      micConfirmed = false;
      clearMicTimers();
      // «Включён» показываем только после подтверждения ведущего (mic-status).
      ui.toast('Микрофон включён — ждём подтверждения ведущего…');
      micWarnTimer = setTimeout(() => {
        micWarnTimer = 0;
        if (micOn && !micConfirmed) {
          ui.toast('Микрофон включён, но звук пока не доходит до ведущего. Проверьте разрешение и выбранное устройство.', 5000);
        }
      }, 4000);
    }
  } catch (e) {
    ui.toast(micErrorText(e));
  } finally {
    micBusy = false;
    releaseMicAudioContext();
    syncMicUi();
    applyMicAudioUi();
  }
}

/* Смена обработки на ходу: новый getUserMedia с обновлёнными ограничениями
   и replaceTrack в тот же отправитель — соединение и видео не прерываются. */
let micSettingsBusy = false;
async function applyMicAudioSettings() {
  saveMicAudioPrefs();
  applyMicAudioUi();
  if (!micOn || micBusy || micSettingsBusy || !peer || peer.closed) return;
  micSettingsBusy = true;
  // Один захват за раз: на iOS два одновременных getUserMedia меняют
  // аудиосессию и могут ухудшить воспроизведение. Поэтому старый поток
  // закрывается до открытия нового; при ошибке возвращаем прежние настройки.
  const prevPrefs = { ...micAudioPrefs };
  releaseMicCapture();
  // Новый контекст — снова синхронно в обработчике изменения флажка.
  micAudioCtx = primeMicAudioContext();
  try {
    const ok = await enableMicWithFreshCapture();
    if (!ok) {
      ui.toast('Не удалось применить настройки микрофона');
      // Возвращаем прежний захват, чтобы голос не пропал.
      micAudioPrefs = prevPrefs;
      saveMicAudioPrefs();
      await reopenMicWithPrefs();
      return;
    }
    ui.toast('Настройки обработки микрофона применены');
  } catch (e) {
    micAudioPrefs = prevPrefs;
    saveMicAudioPrefs();
    ui.toast(micErrorText(e));
    await reopenMicWithPrefs();
  } finally {
    micSettingsBusy = false;
    releaseMicAudioContext();
    applyMicAudioUi();
  }
}

/* Полное переподключение: заново поднимаем соединение через
   сигнализацию, отправитель пришлёт новый offer. */
function scheduleFreshConnection(delayMs) {
  if (freshTimer || !sessionActive) return;
  freshTimer = setTimeout(() => {
    freshTimer = 0;
    if (!sessionActive) return;
    const st = peer ? peer.state() : 'closed';
    if (st === 'connected') return;
    freshAttempts++;
    if (freshAttempts > 6) {
      fatal('Соединение не установилось', 'Не удалось установить прямое соединение с отправителем. Проверьте, что на компьютере разрешены входящие подключения в брандмауэре Windows и что сеть не блокирует WebRTC (UDP). Можно переключиться на другую сеть и повторить.', { kind: 'error', retry: true });
      return;
    }
    resetPeer();
    ui.setStatus('Переподключение…', 'work');
    // Временный токен мог истечь — signalling сам решит, что отправить.
    if (signaling) signaling.reconnectNow();
  }, delayMs);
}

function clearFreshTimer() {
  if (freshTimer) { clearTimeout(freshTimer); freshTimer = 0; }
}

/* ------------------------- Статистика и качество ------------------------- */

function startStats() {
  stopStats();
  if (!peer) return;
  statsTimer = setInterval(pollStats, 1000);
  pollStats();
}

function stopStats() {
  if (statsTimer) { clearInterval(statsTimer); statsTimer = 0; }
  statsBusy = false;
}

async function pollStats() {
  // Скрытая вкладка не отключает статистику: от неё зависят адаптация и
  // восстановление качества. Частота таймера может снижаться браузером.
  if (statsBusy || !sessionActive) return;
  const p = peer;
  if (!p || p.closed) return;
  statsBusy = true;
  try {
    const s = await p.collectStats();
    if (!s || p !== peer) return;
    const lvl = qualityLevelFromStats(s);
    const roomLine = room ? `открыта до ${new Date(room.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '—';
    ui.setStats(s, lvl, roomLine);
    if (started) syncMicUi();
    if (started && quality && s.width > 0) {
      // Неизвестные показатели передаём как null — контроллер пропускает
      // соответствующую проверку, а не считает нулевые значения идеалом.
      quality.noteSample({
        lossPct: s.lossPct,
        rttMs: s.rttMs,
        jitterMs: s.jitterMs,
        fps: s.fps,
        framesDecoded: s.framesDecoded,
        framesDropped: s.framesDropped,
        qualityLimitationReason: s.qualityLimitationReason || '',
      });
    }
  } catch {
    /* статистика необязательна */
  } finally {
    statsBusy = false;
  }
}

/* ------------------------- Плеер и интерфейс ------------------------- */

function handlePlaybackChange(st) {
  ui.setMuted(st.muted);
  ui.setSystemVolume(st.systemVolume);
  ui.setVoiceVolume(st.hostVolume);
  ui.setMixerMode(st.audioMode, st.mixerSupported);
  const mix = JSON.stringify({ system: st.systemVolume, host: st.hostVolume });
  if (mix !== lastSavedMix) {
    lastSavedMix = mix;
    savePlaybackPrefs({ system: st.systemVolume, host: st.hostVolume });
  }
  if (started && st.started && st.hasVideo && st.paused && peer && peer.state() === 'connected') {
    ui.setPauseOverlay(true);
  } else {
    ui.setPauseOverlay(false);
  }
  updateRotateHint();
}

function updateRotateHint() {
  const v = ui.el.video;
  const landscapeVideo = v.videoWidth > v.videoHeight && v.videoWidth > 0;
  const portrait = window.innerHeight > window.innerWidth;
  ui.setPortraitHint(!!(mobilePortrait() && landscapeVideo && started && portrait && !player.isFullscreen()));
}

function mobilePortrait() {
  return isMobile;
}

async function startWatch() {
  if (!player) return;
  // Жест: заранее создаём/запускаем Web Audio-микшер синхронно до await.
  player.primeAudio();
  started = true;
  ui.showScreen('room');
  ui.setStarted(true);
  ui.setRoom(room ? room.name : '', invite.roomId);
  ui.setPlaceholder(peer && peer.state() === 'connected' ? '' : 'Ожидаем видео от отправителя…', !(peer && peer.state() === 'connected'));
  ui.setStatus(peer && peer.state() === 'connected' ? 'Подключено' : 'Ожидаем отправителя…', peer && peer.state() === 'connected' ? 'ok' : 'work');
  await player.start();
  // Показываем плеер и запускаем статистику/адаптацию.
  startStats();
  acquireWakeLock();
  syncMicUi();
  syncQualityPicker();
  if (peer && peer.dc && peer.dc.readyState === 'open' && viewerQualityAllowed) {
    peer.sendQuality(hostMode === 'fixed' && hostProfile ? hostProfile : quality.current);
  }
}

function fullReconnect() {
  if (!sessionActive) return;
  freshAttempts = 0;
  resetPeer();
  ui.setPlaceholder('Переподключаемся…', true);
  ui.setStatus('Переподключение…', 'work');
  if (signaling) signaling.reconnectNow();
}

function leaveRoom() {
  if (signaling) signaling.leave();
  clearStoredSession();
  endSessionCleanup();
  ui.showMessage({
    kind: 'info',
    title: 'Вы вышли из комнаты',
    text: 'Чтобы вернуться, откройте ссылку-приглашение снова или попросите новую.',
    home: false,
  });
}

function clearStoredSession() {
  store.remove('access');
  store.remove('accessExp');
  store.remove('invite');
}

function endSessionCleanup() {
  sessionActive = false;
  clearFreshTimer();
  stopStats();
  releaseWakeLock();
  stopViewerMicLocal();
  syncMicUi();
  if (peer) { peer.close(); peer = null; }
  if (player) { player.pause(); player.reset(); }
  if (signaling) { signaling.closedByUser = true; signaling.disconnect(); }
}

function bindUi() {
  ui.el.btnStartWatch.addEventListener('click', () => { startWatch(); });
  ui.el.btnMsgRetry.addEventListener('click', () => { location.reload(); });
  ui.el.btnMsgHome.addEventListener('click', () => { location.reload(); });
  ui.el.btnUnmute.addEventListener('click', (ev) => { ev.stopPropagation(); player.unmute(); });
  ui.el.btnMute.addEventListener('click', () => {
    const st = player.playbackState();
    player.setMuted(!st.muted);
  });
  if (ui.el.btnMic) {
    ui.el.btnMic.addEventListener('click', () => { toggleViewerMic(); });
  }
  const audioBind = [
    ['micNoiseSuppression', 'noiseSuppression'],
    ['micEchoCancellation', 'echoCancellation'],
    ['micAutoGainControl', 'autoGainControl'],
  ];
  for (const [elKey, prefKey] of audioBind) {
    const input = ui.el[elKey];
    if (!input) continue;
    input.addEventListener('change', () => {
      micAudioPrefs[prefKey] = input.checked;
      applyMicAudioSettings();
    });
  }
  if (ui.el.btnApplyQuality) {
    ui.el.btnApplyQuality.addEventListener('click', () => {
      if (hostMode === 'fixed' || !viewerQualityAllowed) {
        ui.toast('Ведущий запретил менять качество');
        return;
      }
      const height = Number(ui.el.pickResolution.value);
      const fps = Number(ui.el.pickFps.value);
      if (!quality.requestManual(height, fps)) return;
      if (peer) peer.sendQuality(quality.current);
      ui.toast(`Запрошено ${quality.current.label}, ${fps} к/с`);
    });
  }
  if (ui.el.btnAutoQuality) {
    ui.el.btnAutoQuality.addEventListener('click', () => {
      if (hostMode === 'fixed') { ui.toast('Ведущий зафиксировал качество'); return; }
      quality.enableAuto();
      if (peer) peer.sendQuality(quality.current);
      syncQualityPicker();
      ui.toast('Качество снова подбирается автоматически');
    });
  }
  ui.el.volume.addEventListener('input', () => {
    player.primeAudio();
    player.setSystemVolume(Number(ui.el.volume.value));
  });
  if (ui.el.volumeVoice) {
    ui.el.volumeVoice.addEventListener('input', () => {
      player.primeAudio();
      player.setVoiceVolume(Number(ui.el.volumeVoice.value));
    });
  }
  // Любой тап/клавиша возобновляет приостановленный системой AudioContext
  // (жест пользователя). Контекст до «Начать просмотр» не создаём.
  const resumeAudioOnGesture = () => { if (player && started) player.resumeAudio(); };
  document.addEventListener('pointerdown', resumeAudioOnGesture, { passive: true, capture: true });
  document.addEventListener('keydown', resumeAudioOnGesture, true);
  ui.el.btnFullscreen.addEventListener('click', () => { player.toggleFullscreen(); });
  ui.el.btnRotate.addEventListener('click', async () => {
    const locked = await player.toggleLandscape();
    ui.el.btnRotate.classList.toggle('active', locked);
  });
  ui.el.btnReconnect.addEventListener('click', () => { fullReconnect(); });
  ui.el.btnLeave.addEventListener('click', () => { leaveRoom(); });
  ui.el.btnResume.addEventListener('click', () => { player.resumeIfNeeded(); });

  // Тап по видео в полноэкранном режиме показывает/прячет панели.
  let lastTap = 0;
  ui.el.stage.addEventListener('click', (ev) => {
    if (ev.target.closest('button, input, label')) return;
    const now = Date.now();
    if (now - lastTap < 350) { player.toggleFullscreen(); lastTap = 0; return; }
    lastTap = now;
    setTimeout(() => { if (lastTap === now) ui.el.stage.classList.toggle('controls-hidden'); }, 380);
  });
  ui.el.video.addEventListener('loadedmetadata', updateRotateHint);
  window.addEventListener('resize', updateRotateHint);
  window.addEventListener('orientationchange', () => setTimeout(updateRotateHint, 250));

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      stopStats();
      return;
    }
    handleVisibleReturn();
  });
  // pagehide/pageshow: вкладка выгружается/возвращается из bfcache.
  window.addEventListener('pagehide', () => { stopStats(); });
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) handleVisibleReturn(); });
  window.addEventListener('online', () => {
    if (sessionActive && signaling && !signaling.authed) signaling.reconnectNow();
  });
  window.addEventListener('offline', () => {
    if (sessionActive) ui.setStatus('Нет сети. Ждём подключения…', 'work');
  });
}

let visibleReturnTimer = 0;

async function handleVisibleReturn() {
  if (!sessionActive) return;
  // После сворачивания браузер мог приостановить видео и/или соединение.
  if (started) await player.resumeIfNeeded();
  const st = peer ? peer.state() : 'new';
  if (st === 'connected') {
    ui.setStatus('Подключено', 'ok');
    startStats();
  } else if (st === 'failed' || st === 'closed') {
    if (signaling && signaling.state === 'open') scheduleFreshConnection(800);
    else if (signaling) signaling.reconnectNow();
  } else if (st === 'disconnected') {
    // Не пересоздаём соединение сразу: после возврата из фона оно часто
    // восстанавливается само. Даём ему шанс и проверяем через пару секунд.
    if (!visibleReturnTimer) {
      visibleReturnTimer = setTimeout(() => {
        visibleReturnTimer = 0;
        if (!sessionActive) return;
        const cur = peer ? peer.state() : 'closed';
        if (cur === 'connected') { ui.setStatus('Подключено', 'ok'); startStats(); return; }
        if (cur === 'disconnected' || cur === 'failed' || cur === 'closed') {
          if (signaling && signaling.state === 'open') scheduleFreshConnection(800);
          else if (signaling) signaling.reconnectNow();
        }
      }, 2500);
    }
  } else if (signaling && signaling.state !== 'open' && signaling.state !== 'reconnecting' && signaling.state !== 'fatal') {
    signaling.reconnectNow();
  } else {
    startStats();
  }
  if (!wakeLock) acquireWakeLock();
  void hiddenAt;
}

/* ------------------------- Wakelock ------------------------- */

async function acquireWakeLock() {
  try {
    if (!('wakeLock' in navigator) || wakeLock) return;
    if (!started || document.visibilityState !== 'visible') return;
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { wakeLock = null; }
}

function releaseWakeLock() {
  try { if (wakeLock) wakeLock.release(); } catch { /* уже */ }
  wakeLock = null;
}

init();
