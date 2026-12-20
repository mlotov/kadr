/* Отправитель (хост) Screen Share Desktop.
   Одна комната, один захваченный поток и отдельное RTCPeerConnection на
   каждого зрителя (чистый P2P: видео и звук идут напрямую, сервер
   сигнализации передаёт только SDP/ICE и управляющие сообщения).
   Здесь же — восстановление сигнализации, ICE restart, адаптация
   качества по запросу зрителя и сбор статистики. */

import {
  DEFAULT_STUN, LIMITS, PROTOCOL_VERSION,
  labelForHeight, ERROR_MESSAGES,
  VOICE_BITRATE, SCREEN_AUDIO_MAX_BITRATE,
  RESOLUTIONS, FPS_OPTIONS, ALL_FPS_OPTIONS, bitrateFor, normalizeProfile, resolutionLabel, CONTENT_HINTS,
  MIN_BITRATE, MAX_BITRATE, MANUAL_MAX_BITRATE,
} from '../shared/constants/index.js';
import {
  SignalingSocket, buildAuthHost, buildOffer, buildIce, buildEnd, buildKick, buildApiUrl, buildRoomSettings,
} from '../shared/protocol/signaling.js';
import {
  parseControlMessage, buildQualityApplied, buildQualityFailed, buildStreamEnded, buildHello,
  buildModeMessage, buildMicStatus, buildStreamPaused, buildStreamResumed, QUALITY_FAIL_TEXT,
} from '../shared/protocol/control.js';
import { HOST_MIC_STREAM_ID, HOST_SYSTEM_AUDIO_STREAM_ID } from '../shared/webrtc/audio-routing.js';
import { enableOpusStereo } from '../shared/webrtc/opus-stereo.js';
import { buildInviteUrl, isValidRoomId, isValidToken } from '../shared/protocol/invite.js';
import { normalizeSignalingBase } from '../shared/protocol/signaling.js';
import { normalizeBaseUrl } from '../shared/protocol/invite.js';
import {
  addRemoteIceCandidate, addCandidateToCounts, formatCandidateCounts,
} from '../shared/webrtc/ice.js';
import { validateSettings } from './settings.js';
import { acquireDisplay, acquireMic, setContentHint, readMicProcessing, micProcessingMatches } from './capture.js';
import { MicMixer } from './mic-mixer.js';
import { NativeSystemAudio, systemAudioStatus, SYSTEM_AUDIO_FORMAT, SYSTEM_AUDIO_SOURCE } from './system-audio.js';
import { computeOutboundBudget, scaleBitrates } from '../shared/webrtc/outbound-budget.js';
import { degradationFor } from '../shared/webrtc/mic-processing.js';
import { latencyBreakdown } from '../shared/webrtc/stats.js';
import { normalizeCodecChoice, codecChoiceLabel, codecFallbackMessage, supportsCodec } from '../shared/video/codec-manager.js';
import {
  pcState, preferVideoCodec, preferOpus, setSenderParams, tuneAudioSender, stopStream, explainCaptureError,
} from './rtc-utils.js';

const FETCH_TIMEOUT_MS = 15000;
const OFFER_TIMEOUT_MS = 22000;
const DISCONNECT_RESTART_MS = 6000;
const MAX_ICE_RESTARTS = 5;
const MAX_OFFER_ATTEMPTS = 3;
const MAX_SIGNAL_RECONNECTS = 8;
const SIGNAL_RECONNECT_BASE_MS = 500;
const STARTUP_WATCHDOG_MS = 35000;
const STARTUP_STAGE_DEFS = [
  { id: 'creating-room', label: 'Создание комнаты' },
  { id: 'ws-open', label: 'Открытие WebSocket' },
  { id: 'auth-send', label: 'Отправка авторизации' },
  { id: 'auth-wait', label: 'Ожидание подтверждения сервера' },
  { id: 'auth-ok', label: 'Авторизация подтверждена' },
  { id: 'waiting-viewer', label: 'Ожидание подключения зрителя' },
];
const KNOWN_ERROR_CODES = new Set([
  'room-not-found', 'room-expired', 'room-closed', 'unauthorized', 'invalid-room',
  'invalid-invite', 'invite-revoked', 'room-full', 'rate-limited', 'capacity',
  'message-too-large', 'too-fast', 'viewer-offline', 'host-offline', 'internal', 'bad-request',
]);

class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function fetchJson(url, options, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { ...options, signal: ctrl.signal, cache: 'no-store' });
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError');
    throw new ApiError('network', isAbort
      ? 'Сервер сигнализации не ответил вовремя. Проверьте интернет и попробуйте снова.'
      : 'Не удалось связаться с сервером сигнализации. Проверьте интернет и адрес сервера в настройках.', 0);
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const code = data && data.error ? String(data.error) : 'http-' + res.status;
    let message = data && data.message ? String(data.message) : '';
    if (!message) {
      if (code === 'capacity') message = ERROR_MESSAGES.capacity;
      else if (code === 'rate-limited' || res.status === 429) message = 'Слишком много запросов. Подождите минуту и попробуйте снова.';
      else if (res.status === 401) message = 'Сервер отклонил ключ комнаты. Начните трансляцию заново.';
      else if (res.status === 410) message = 'Срок действия комнаты истёк.';
      else message = 'Сервер сигнализации вернул ошибку (' + res.status + '). Попробуйте позже.';
    }
    throw new ApiError(code, message, res.status);
  }
  return data || {};
}

export class HostSession {
  /* emit(type, payload):
       'state'   — изменилось состояние комнаты/зрителей/приглашения;
       'status'  — { text, kind } короткий статус для панели;
       'toast'   — { text, kind } всплывающее уведомление;
       'diag'    — обновлена статистика (раз в секунду, пока есть зрители);
       'stopped' — { reason } трансляция завершена. */
  constructor({ emit, getSettings, getSources, reconnectBaseMs, maxReconnects, startupWatchdogMs, socketOpenTimeoutMs, socketAuthTimeoutMs } = {}) {
    this.emit = emit || (() => {});
    this.getSettings = getSettings || (() => ({}));
    this.getSources = getSources || (() => []);

    this.active = false;
    this.starting = false;
    this.closing = false;
    // Пауза: видео и системный звук не отправляются, зрители видят заставку.
    this.paused = false;
    this.signalState = 'idle'; // idle | connecting | authenticating | open | reconnecting | closed
    this.signalAuthorized = false;
    this.maxSignalReconnects = Number.isFinite(Number(maxReconnects)) ? Math.max(1, Number(maxReconnects)) : MAX_SIGNAL_RECONNECTS;
    this.reconnectBaseMs = Number.isFinite(Number(reconnectBaseMs)) ? Math.max(0, Number(reconnectBaseMs)) : SIGNAL_RECONNECT_BASE_MS;
    this.startupWatchdogMs = Number.isFinite(Number(startupWatchdogMs)) ? Math.max(100, Number(startupWatchdogMs)) : STARTUP_WATCHDOG_MS;
    this.startupStages = [];
    this.startupStage = '';
    this.startupStartedAt = 0;
    this.startupError = '';
    this.startupWatchdog = 0;
    this.progressTimer = 0;
    this.socketOpenTimeoutMs = Number.isFinite(Number(socketOpenTimeoutMs)) ? Number(socketOpenTimeoutMs) : 0;
    this.socketAuthTimeoutMs = Number.isFinite(Number(socketAuthTimeoutMs)) ? Number(socketAuthTimeoutMs) : 0;
    this.signalFatal = false;
    this.lastError = '';
    this.status = { text: '', kind: 'idle' };

    this.sigBase = '';
    this.viewerBase = '';
    this.room = null;
    this.inviteUrl = '';
    this.qualityHeight = 1080;
    this.fpsCap = 30;
    this.qualityMode = 'auto';
    this.allowViewerQuality = true;
    this.contentHint = 'detail';
    this.videoCodec = 'auto';
    this.maxBitrate = 0;
    this.viewerMicEnabled = false;
    this.micProcessing = { noiseSuppression: true, echoCancellation: true, autoGainControl: true };
    this.micActual = null;
    this.micNote = '';
    this.availableOutgoingBps = null;
    this.iceServers = DEFAULT_STUN.map((x) => ({ urls: x.urls }));
    this.relayOnly = false;
    this.budgetNote = '';
    this.budgetState = 'unknown';
    // Аудиомикшер системного звука.
    this.screenAudioVolume = 1;
    this.screenAudioMuted = false;
    // Явный общий лимит исходящего канала (0 = не задан).
    this.maxUplinkBps = 0;
    // Обработчик "ended" привязывается один раз к экземпляру: без этого
    // removeEventListener не находил его, а this внутри был неопределён.
    this.onCaptureEnded = this.onCaptureEnded.bind(this);

    this.captureStream = null;
    this.videoTrack = null;
    this.screenAudioTrack = null;
    this.audioCapture = null;
    this.screenAudioInfo = null;
    this.micStream = null;
    this.micTrack = null;        // дорожка для отправки (через микшер)
    this.micRawTrack = null;     // исходная дорожка микрофона
    this.micMixer = null;
    this.micVolume = 1;
    this.micMuted = false;
    this.micMixerNote = '';
    this.baseWidth = 1920;
    this.baseHeight = 1080;
    this.baseFps = 60;
    this.captureInfo = null;

    this.peers = new Map();
    this.roster = new Map();
    this.ws = null;
    this.reconnectTimer = 0;
    this.reconnectAttempt = 0;
    this.statsTimer = 0;
    this.statsBusy = false;
    this.destroyed = false;
  }

  /* ------------------------- Публичное API ------------------------- */

  setStatus(text, kind = 'work') {
    this.status = { text, kind };
    this.emit('status', this.status);
  }

  get running() {
    return this.active || this.starting;
  }

  async start() {
    if (this.running) return { ok: false, error: 'busy' };
    const settings = this.getSettings();
    const invalid = validateSettings(settings);
    if (invalid) {
      this.lastError = invalid;
      this.setStatus(invalid, 'error');
      this.emit('state');
      this.emit('need-settings');
      return { ok: false, error: invalid };
    }
    this.starting = true;
    this.closing = false;
    this.signalFatal = false;
    this.signalAuthorized = false;
    this.lastError = '';
    this.reconnectAttempt = 0;
    this.beginStartup();
    this.qualityHeight = RESOLUTIONS.some((r) => r.height === settings.qualityHeight) ? settings.qualityHeight : 1080;
    this.fpsCap = ALL_FPS_OPTIONS.includes(settings.fpsCap) ? settings.fpsCap : 30;
    this.videoCodec = normalizeCodecChoice(settings.videoCodec);
    this.qualityMode = settings.qualityMode === 'fixed' ? 'fixed' : 'auto';
    this.allowViewerQuality = settings.allowViewerQuality !== false;
    this.contentHint = CONTENT_HINTS.includes(settings.contentHint) ? settings.contentHint : 'detail';
    this.maxBitrate = Number.isFinite(Number(settings.maxBitrate)) ? Math.max(0, Number(settings.maxBitrate)) : 0;
    this.screenAudioVolume = Number.isFinite(Number(settings.screenAudioVolume))
      ? Math.max(0, Math.min(1, Number(settings.screenAudioVolume))) : 1;
    this.screenAudioMuted = settings.screenAudioMuted === true;
    this.micVolume = Number.isFinite(Number(settings.micVolume))
      ? Math.max(0, Math.min(1, Number(settings.micVolume))) : 1;
    this.micMuted = settings.micMuted === true;
    // По умолчанию голос зрителя слышен (с предупреждением про эхо на одном ПК).
    this.viewerMicEnabled = settings.viewerMicEnabled !== false;
    this.micProcessing = {
      noiseSuppression: settings.noiseSuppression !== false,
      echoCancellation: settings.echoCancellation !== false,
      autoGainControl: settings.autoGainControl !== false,
    };
    this.sigBase = normalizeSignalingBase(settings.signalingBaseUrl);
    this.viewerBase = normalizeBaseUrl(settings.viewerBaseUrl);
    this.emit('state');

    // 1. Захват экрана/окна (системный выбор WebView2).
    this.setStatus('Выберите экран или окно в системном окне…', 'work');
    let display;
    try {
      const source = (this.getSources() || []).find((s) => s.id === settings.sourceId) || null;
      display = await acquireDisplay({
        source,
        fps: this.fpsCap,
        qualityHeight: this.qualityHeight,
        contentHint: this.contentHint,
      });
    } catch (err) {
      this.starting = false;
      const name = err && err.name ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        this.resetStartup();
        this.setStatus('Вы не выбрали экран. Нажмите «Начать трансляцию» и выберите источник снова.', 'idle');
        this.emit('state');
        return { ok: false, error: 'cancelled' };
      }
      const text = explainCaptureError(err);
      this.lastError = text;
      this.starting = false;
      this.startupError = text;
      this.startupStage = 'creating-room';
      this.setStatus(text, 'error');
      this.emit('progress', this.getStartupProgress());
      this.emit('state');
      this.emit('stopped', { reason: 'startup-failed', title: 'Не удалось запустить захват экрана', text, canRetry: true });
      return { ok: false, error: text };
    }

    if (this.closing || this.destroyed) { stopStream(display.stream); this.starting = false; return { ok: false, error: 'cancelled' }; }
    this.captureStream = display.stream;
    this.videoTrack = display.videoTrack;
    this.screenAudioTrack = display.screenAudioTrack;
    const s = display.settings || {};
    this.baseWidth = Math.round(s.width || this.videoTrack.getSettings().width || 1920);
    this.baseHeight = Math.round(s.height || this.videoTrack.getSettings().height || 1080);
    this.baseFps = Math.round(s.frameRate || this.fpsCap) || this.fpsCap;
    this.videoTrack.addEventListener('ended', this.onCaptureEnded);

    // 2. Системный звук: нативный WASAPI process loopback (без процессов Kadr).
    await this.startScreenAudio(settings);
    if (this.closing || this.destroyed) { this.cleanupLocal(); this.starting = false; return { ok: false, error: 'cancelled' }; }

    // 3. Микрофон (необязателен: без него трансляция всё равно идёт).
    let micNote = 'Микрофон выключен.';
    if (settings.micEnabled) {
      const mic = await acquireMic(settings.micDeviceId, this.micProcessing);
      if (mic.stream) {
        this.micStream = mic.stream;
        const rawTrack = mic.stream.getAudioTracks()[0];
        this.micActual = readMicProcessing(rawTrack);
        this.micTrack = await this.attachMic(mic.stream, rawTrack);
        micNote = 'Микрофон: ' + (rawTrack.label || 'включён');
        if (mic.note) { micNote += ' ' + mic.note; this.micNote = mic.note; }
      } else {
        micNote = mic.error
          ? 'Микрофон недоступен: ' + (mic.error.name === 'NotAllowedError' ? 'доступ запрещён' : (mic.error.message || mic.error.name)) + '.'
          : 'Микрофон не найден.';
      }
    }
    if (this.closing || this.destroyed) { this.cleanupLocal(); this.starting = false; return { ok: false, error: 'cancelled' }; }

    this.captureInfo = {
      label: this.videoTrack.label || 'Экран',
      width: this.baseWidth,
      height: this.baseHeight,
      fps: this.baseFps,
      hasScreenAudio: !!this.screenAudioTrack,
      hasMic: !!this.micTrack,
      micNote,
    };

    // 4. Комната на сервере сигнализации.
    this.setStatus('Создаём комнату…', 'work');
    this.enterStartupStage('creating-room');
    this.startStartupWatchdog();
    this.emit('state');
    let created;
    try {
      created = await this.apiCreateRoom(settings);
    } catch (err) {
      const text = err.message || String(err);
      await this.failStartup('Не удалось создать комнату', text);
      return { ok: false, error: text };
    }
    if (this.closing || this.destroyed) { this.starting = false; try { await this.apiCloseRoom(created.roomId, created.hostToken); } catch { /* уже */ } this.cleanupLocal(); return { ok: false, error: 'cancelled' }; }

    this.room = {
      roomId: created.roomId,
      hostToken: created.hostToken,
      inviteToken: created.inviteToken,
      name: created.name || settings.roomName || 'Трансляция экрана',
      maxViewers: Number(created.maxViewers) || settings.maxViewers || LIMITS.defaultMaxViewers,
      expiresAt: Number(created.expiresAt) || 0,
    };
    this.roster.clear();
    this.active = true;
    this.starting = false;
    this.rebuildInvite();
    this.setStatus('Комната создана. Подключаемся к серверу сигнализации…', 'work');
    this.enterStartupStage('ws-open');
    this.emit('state');

    this.connectSignaling();
    this.startStatsPolling();
    return { ok: true, roomId: this.room.roomId };
  }

  /* Остановка трансляции. reason: 'user' | 'capture-ended' | 'room-closed' | 'destroy'. */
  async stop(reason = 'user') {
    if (!this.active && !this.starting) return;
    const room = this.room;
    const wasActive = this.active;
    const wsOpen = !!(this.ws && this.ws.isOpen && this.signalAuthorized);
    this.closing = true;

    // Зрители по DataChannel узнают о конце сразу; сервер продублирует room-closed.
    for (const entry of this.peers.values()) this.sendControl(entry, buildStreamEnded(), true);
    if (wasActive && room) {
      if (wsOpen && this.ws) this.ws.send(buildEnd());
      else { try { await this.apiCloseRoom(room.roomId, room.hostToken); } catch { /* комната закроется по таймауту */ } }
    }
    this.resetStartup();
    this.cleanupLocal();
    this.emit('state');
    this.emit('stopped', { reason });
  }

  /* Обновить приглашение (отозвать старую ссылку и QR-код). */
  async rotateInvite() {
    if (!this.active || !this.room) return { ok: false, error: 'Трансляция не запущена' };
    try {
      const data = await fetchJson(
        buildApiUrl(this.sigBase, '/api/rooms/' + encodeURIComponent(this.room.roomId) + '/invite/rotate'),
        { method: 'POST', headers: { authorization: 'Bearer ' + this.room.hostToken } },
        10000,
      );
      if (!data || !isValidToken(data.inviteToken)) throw new ApiError('internal', 'Сервер вернул некорректный ответ.');
      this.applyInviteToken(data.inviteToken);
      this.emit('toast', { text: 'Приглашение обновлено. Старые ссылки и QR-коды больше не работают.', kind: 'ok' });
      return { ok: true };
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Не удалось обновить приглашение: ' + (err && err.message ? err.message : String(err));
      this.lastError = message;
      this.emit('toast', { text: message, kind: 'error' });
      this.emit('state');
      return { ok: false, error: message };
    }
  }

  /* Профиль ведущего: разрешение + FPS + битрейт + тип контента.
     В фиксированном режиме это единственный профиль для всех зрителей.
     В автоматическом — стартовый профиль для новых зрителей. */
  hostProfile() {
    const height = RESOLUTIONS.some((r) => r.height === this.qualityHeight) ? this.qualityHeight : 1080;
    const fps = ALL_FPS_OPTIONS.includes(this.fpsCap) ? this.fpsCap : 30;
    let bitrate = bitrateFor(height, fps);
    // Ручной лимит — это потолок, который может быть и выше таблицы:
    // так пользователь сам повышает качество, а не только снижает его.
    if (this.maxBitrate > 0) bitrate = this.maxBitrate;
    bitrate = Math.max(MIN_BITRATE, Math.min(MANUAL_MAX_BITRATE, bitrate));
    return normalizeProfile({ height, fps, bitrate, contentHint: this.contentHint });
  }

  /* Ручной выбор разрешения ведущим. В фиксированном режиме применяется
     ко всем зрителям и становится профилем для новых; в автоматическом —
     только для новых (у каждого зрителя своя адаптация). */
  setQuality(height) {
    if (!RESOLUTIONS.some((r) => r.height === Number(height))) return false;
    this.qualityHeight = Number(height);
    if (this.active) this.applyHostProfileToPeers();
    this.emit('state');
    return true;
  }

  /* Частота кадров ведущего: независима от разрешения.
     Применяем к захвату и ПРОВЕРЯЕМ фактический результат через
     track.getSettings(). Если браузер не дал выбранный предел — честно
     сообщаем и запоминаем фактическое значение. */
  async setFpsCap(fps) {
    const f = ALL_FPS_OPTIONS.includes(Number(fps)) ? Number(fps) : this.fpsCap;
    this.fpsCap = f;
    if (!this.active) { this.emit('state'); return { ok: true, fps: f }; }
    let actual = f;
    let applied = true;
    if (this.videoTrack) {
      try {
        await this.videoTrack.applyConstraints({ frameRate: { ideal: f, max: f } });
        const s = typeof this.videoTrack.getSettings === 'function' ? this.videoTrack.getSettings() : {};
        const got = Number(s.frameRate);
        if (Number.isFinite(got) && got > 0) {
          actual = Math.round(got);
          applied = actual >= f - 1;
        } else {
          // Браузер не сообщил фактический FPS — не считаем это подтверждением.
          applied = false;
          actual = 0;
        }
      } catch {
        applied = false;
        actual = 0;
      }
    }
    if (!applied) {
      const note = actual > 0
        ? `Захват отдаёт ${actual} к/с вместо ${f} к/с — браузер ограничил частоту.`
        : `Не удалось применить предел ${f} к/с к захвату.`;
      this.fpsNote = note;
      this.lastError = note;
      this.emit('toast', { text: note, kind: 'error' });
    } else {
      this.fpsNote = '';
    }
    if (this.captureInfo) this.captureInfo.fps = actual || this.baseFps;
    this.baseFps = actual || this.baseFps;
    this.applyHostProfileToPeers();
    this.broadcastMode();
    this.emit('state');
    return { ok: applied, fps: actual || f, requested: f };
  }

  setQualityMode(mode) {
    this.qualityMode = mode === 'fixed' ? 'fixed' : 'auto';
    if (this.active) {
      this.applyHostProfileToPeers();
      this.broadcastMode();
    }
    this.emit('state');
    return true;
  }

  setAllowViewerQuality(allow) {
    this.allowViewerQuality = allow !== false;
    if (this.active) this.broadcastMode();
    this.emit('state');
    return true;
  }

  setContentHint(hint) {
    this.contentHint = CONTENT_HINTS.includes(hint) ? hint : 'detail';
    if (this.videoTrack) setContentHint(this.videoTrack, this.contentHint);
    if (this.active) this.applyHostProfileToPeers();
    this.emit('state');
    return true;
  }

  /* Выбор видеокодека (Codec Manager). Предпочтение применяется к новым
     соединениям; в уже идущей трансляции смена кодека требует
     пересогласования SDP, поэтому она вступает в силу для новых
     подключений — об этом честно сообщаем. Если браузер не поддерживает
     запрошенный кодек, остаётся совместимый порядок (H.264 первым). */
  setVideoCodec(id) {
    const choice = normalizeCodecChoice(id);
    this.videoCodec = choice;
    let note = '';
    try {
      const caps = (typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities)
        ? RTCRtpSender.getCapabilities.bind(RTCRtpSender) : null;
      note = codecFallbackMessage(choice, caps) || '';
      this.codecSupported = choice === 'auto' ? true : supportsCodec(choice, caps);
    } catch { this.codecSupported = true; }
    if (note) this.emit('toast', { text: note, kind: 'info' });
    this.emit('state');
    return { ok: !note, codec: choice, note, label: codecChoiceLabel(choice) };
  }

  setMaxBitrate(bps) {
    const n = Number(bps);
    this.maxBitrate = Number.isFinite(n) && n > 0 ? Math.max(MIN_BITRATE, Math.min(MANUAL_MAX_BITRATE, Math.round(n))) : 0;
    if (this.active) this.applyHostProfileToPeers();
    this.emit('state');
    return true;
  }

  /* Применить профиль ведущего к зрителям согласно режиму. */
  applyHostProfileToPeers() {
    const profile = this.hostProfile();
    for (const entry of this.peers.values()) {
      if (entry.closed) continue;
      if (this.qualityMode === 'fixed') {
        entry.lockedProfile = profile;
        this.applyPeerQuality(entry, profile, { notify: true });
      } else {
        entry.lockedProfile = null;
        // В автоматическом режиме профиль ведущего — потолок и для тех,
        // кто выбрал своё качество: снижение максимума ведущего действует
        // на всех, но не сбрасывает остальные настройки зрителя.
        const wanted = entry.requestedProfile || profile;
        const capped = normalizeProfile({
          height: Math.min(wanted.height, profile.height),
          fps: Math.min(wanted.fps, profile.fps),
          bitrate: this.maxBitrate > 0 ? Math.min(wanted.bitrate, this.maxBitrate) : wanted.bitrate,
          contentHint: profile.contentHint,
        }) || profile;
        if (!entry.qualityChosen) {
          entry.requestedProfile = capped;
          this.applyPeerQuality(entry, capped, { notify: true });
        } else if (capped.height !== wanted.height || capped.fps !== wanted.fps || capped.bitrate !== wanted.bitrate) {
          entry.requestedProfile = capped;
          this.applyPeerQuality(entry, capped, { notify: true });
        }
      }
    }
  }

  /* Возможности источника: что физически отдаёт экран и захват. */
  sourceLimits() {
    return {
      sourceMaxHeight: Math.max(2, Math.round(this.baseHeight || 1080)),
      sourceMaxFps: ALL_FPS_OPTIONS.includes(this.fpsCap) ? this.fpsCap : 30,
    };
  }

  broadcastMode() {
    const msg = buildModeMessage({
      mode: this.qualityMode,
      allowViewerQuality: this.allowViewerQuality,
      allowViewerMic: this.viewerMicEnabled,
      profile: this.hostProfile(),
      ...this.sourceLimits(),
    });
    for (const entry of this.peers.values()) {
      if (!entry.closed) this.sendControl(entry, msg);
    }
  }

  /* Название трансляции на ходу: обновляет комнату и сообщает зрителям. */
  setRoomName(name) {
    const clean = String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
    if (this.room) this.room.name = clean;
    if (this.active) this.sendSignal(buildRoomSettings({ name: clean }));
    this.emit('state');
    return clean;
  }

  /* Лимит зрителей на ходу: сервер сразу применяет его к новым входам. */
  setMaxViewers(maxViewers) {
    const m = Math.max(1, Math.min(LIMITS.hardMaxViewers, Math.floor(Number(maxViewers) || 2)));
    if (this.room) this.room.maxViewers = m;
    if (this.active) this.sendSignal(buildRoomSettings({ maxViewers: m }));
    this.emit('state');
    return m;
  }

  /* Пауза и продолжение трансляции.

     Видео и системный звук перестают отправляться через replaceTrack(null):
     зритель получает заставку, а не последний конфиденциальный кадр.
     Переподключения зрителей не требуется. Микрофон ведущего не трогаем:
     его поведение на паузе задаётся отдельно в настройках. */
  async setPaused(paused) {
    const want = !!paused;
    if (!this.active || this.closing || !this.videoTrack) return { ok: false, error: 'Трансляция не запущена' };
    if (want === this.paused) return { ok: true, paused: want };
    this.paused = want;
    for (const entry of this.peers.values()) {
      if (entry.closed) continue;
      try {
        if (entry.videoSender) await entry.videoSender.replaceTrack(want ? null : this.videoTrack);
      } catch (err) {
        entry.lastError = 'Не удалось применить паузу: ' + (err && err.message ? err.message : String(err));
      }
      try {
        if (entry.screenAudioSender) {
          if (want) await entry.screenAudioSender.replaceTrack(null);
          else if (this.screenAudioTrack) await entry.screenAudioSender.replaceTrack(this.screenAudioTrack);
        }
      } catch { /* звук восстановится при следующем подключении */ }
      this.sendControl(entry, want ? buildStreamPaused() : buildStreamResumed(), true);
    }
    const text = want
      ? 'Пауза: зрители видят заставку, системный звук не передаётся.'
      : 'Трансляция продолжена.';
    this.setStatus(text, want ? 'work' : 'ok');
    this.emit('toast', { text, kind: 'info' });
    this.emit('state');
    return { ok: true, paused: want };
  }

  /* Закрыть комнату для новых зрителей (или снова открыть). Уже
     подключённые продолжают смотреть. */
  setRoomLocked(locked) {
    const want = !!locked;
    if (this.room) this.room.locked = want;
    if (this.active) this.sendSignal(buildRoomSettings({ locked: want }));
    this.emit('state');
    return want;
  }

  /* Сменить экран/окно во время трансляции: новый поток сразу встаёт
     во все соединения через replaceTrack, без пересогласования. */
  async switchSource() {
    if (!this.active || this.closing || !this.videoTrack) return { ok: false, error: 'Трансляция не запущена' };
    const settings = this.getSettings() || {};
    const source = (this.getSources() || []).find((s) => s.id === settings.sourceId) || null;
    let display;
    try {
      display = await acquireDisplay({
        source,
        fps: this.fpsCap,
        qualityHeight: this.qualityHeight,
        contentHint: this.contentHint,
      });
    } catch (err) {
      const name = err && err.name ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') return { ok: false, error: 'cancelled' };
      const text = explainCaptureError(err);
      this.emit('toast', { text, kind: 'error' });
      return { ok: false, error: text };
    }
    if (!this.active || this.closing) { stopStream(display.stream); return { ok: false, error: 'cancelled' }; }

    const newStream = display.stream;
    const newTrack = display.videoTrack;
    const oldStream = this.captureStream;
    const oldTrack = this.videoTrack;
    const oldBase = { width: this.baseWidth, height: this.baseHeight, fps: this.baseFps };
    this.captureStream = newStream;
    this.videoTrack = newTrack;
    const s = display.settings || {};
    this.baseWidth = Math.round(s.width || newTrack.getSettings().width || 1920);
    this.baseHeight = Math.round(s.height || newTrack.getSettings().height || 1080);
    this.baseFps = Math.round(s.frameRate || this.fpsCap) || this.fpsCap;
    try { if (oldTrack) oldTrack.removeEventListener('ended', this.onCaptureEnded); } catch { /* уже */ }
    newTrack.addEventListener('ended', this.onCaptureEnded);

    // Источник изменился: зрители сразу узнают новые реальные потолки.
    this.broadcastMode();

    let failed = 0;
    let live = 0;
    for (const entry of this.peers.values()) {
      if (entry.closed) continue;
      live++;
      let replaced = false;
      let error = null;
      try {
        // На паузе новый источник тоже не отправляется, пока не продолжат.
        if (entry.videoSender) await entry.videoSender.replaceTrack(this.paused ? null : newTrack);
        replaced = !!entry.videoSender;
      } catch (err) {
        replaced = false;
        error = err;
      }
      if (!replaced) {
        failed++;
        entry.lastError = 'Не удалось заменить источник: ' + (error && error.message ? error.message : 'браузер отклонил замену');
        // Сохраняем прежний рабочий источник у этого зрителя.
        if (oldTrack && entry.videoSender) {
          try { await entry.videoSender.replaceTrack(oldTrack); } catch { /* уже */ }
        }
        continue;
      }
      entry.qualityState = 'requested';
      entry.measuredOk = false;
      // Звук системы не зависит от выбранного экрана и остаётся прежним.
      this.applyPeerQuality(entry, entry.requestedProfile || this.hostProfile(), { notify: false });
    }

    // Ни одному зрителю замена не удалась — откатываемся целиком.
    if (failed > 0 && failed === live && oldTrack) {
      this.captureStream = oldStream;
      this.videoTrack = oldTrack;
      this.baseWidth = oldBase.width;
      this.baseHeight = oldBase.height;
      this.baseFps = oldBase.fps;
      try { newTrack.removeEventListener('ended', this.onCaptureEnded); } catch { /* уже */ }
      try { oldTrack.addEventListener('ended', this.onCaptureEnded); } catch { /* уже */ }
      stopStream(newStream);
      const text = 'Не удалось переключить источник: браузер отклонил замену. Оставлен прежний источник.';
      this.emit('toast', { text, kind: 'error' });
      this.broadcastMode();
      this.emit('state');
      return { ok: false, error: text };
    }

    if (oldStream && oldStream !== newStream) {
      try {
        oldStream.getTracks().forEach((t) => {
          if (t !== newTrack && t !== this.screenAudioTrack) { try { t.stop(); } catch { /* уже */ } }
        });
      } catch { /* уже */ }
    }
    this.captureInfo = {
      ...(this.captureInfo || {}),
      label: newTrack.label || 'Экран',
      width: this.baseWidth,
      height: this.baseHeight,
      fps: this.baseFps,
    };
    const text = failed > 0
      ? `Источник обновлён. У ${failed} зрителей остался прежний источник — они увидят его до переподключения.`
      : `Источник показа обновлён: ${this.baseWidth}×${this.baseHeight}.`;
    this.emit('toast', { text, kind: failed > 0 ? 'info' : 'ok' });
    this.emit('state');
    return { ok: true, failed };
  }

  /* Микрофон отправителя на ходу: включение, выключение, смена устройства. */
  async setMicEnabled(enabled) {
    const want = !!enabled;
    if (!this.active || this.closing) return { ok: false, error: 'Трансляция не запущена' };
    if (!want) {
      const old = this.micStream;
      this.micStream = null;
      this.micTrack = null;
      this.micRawTrack = null;
      this.destroyMicMixer();
      for (const entry of this.peers.values()) {
        if (entry.closed || !entry.micSender) continue;
        try { await entry.micSender.replaceTrack(null); } catch { /* уже */ }
      }
      stopStream(old);
      if (this.captureInfo) this.captureInfo.hasMic = false;
      this.emit('state');
      return { ok: true };
    }
    const settings = this.getSettings() || {};
    const mic = await acquireMic(settings.micDeviceId, this.micProcessing);
    if (!this.active || this.closing) { stopStream(mic.stream); return { ok: false, error: 'cancelled' }; }
    const track = mic.stream && mic.stream.getAudioTracks ? mic.stream.getAudioTracks()[0] : null;
    if (!track) {
      stopStream(mic.stream);
      const err = mic.error;
      const reason = err
        ? (err.name === 'NotAllowedError' ? 'доступ запрещён' : (err.message || err.name))
        : 'не найден';
      const text = 'Микрофон недоступен: ' + reason + '.';
      this.emit('toast', { text, kind: 'error' });
      this.emit('state');
      return { ok: false, error: text };
    }
    const old = this.micStream;
    this.micStream = mic.stream;
    const sendTrack = await this.attachMic(mic.stream, track);
    for (const entry of this.peers.values()) {
      if (entry.closed || !entry.micSender) continue;
      try {
        await entry.micSender.replaceTrack(sendTrack);
        tuneAudioSender(entry.micSender, VOICE_BITRATE);
      } catch { /* попробуем дальше */ }
    }
    if (old && old !== mic.stream) stopStream(old);
    if (this.captureInfo) {
      this.captureInfo.hasMic = true;
      this.captureInfo.micNote = 'Микрофон: ' + (track.label || 'включён');
    }
    this.emit('toast', { text: 'Микрофон обновлён.', kind: 'ok' });
    this.emit('state');
    return { ok: true };
  }

  /* Запуск нативного захвата системного звука (WASAPI process loopback).
     Исключается процесс WebView2 и его дочерние процессы (AudioService),
     поэтому звук самого Kadr в захват не попадает: WASAPI исключает только
     непосредственных детей цели, а AudioService — внук screen-share.exe.
     При недоступности звук выключается, трансляция идёт дальше. */
  async startScreenAudio(settings) {
    await this.stopScreenAudio();
    this.screenAudioInfo = {
      enabled: settings.systemAudio !== false,
      active: false,
      supported: true,
      source: 'выключен',
      format: SYSTEM_AUDIO_FORMAT,
      levelDb: -120,
      underruns: 0,
      overruns: 0,
      bufferedMs: 0,
      contextRate: 0,
      resampled: false,
      prebufferMs: 80,
      error: '',
      reconnects: 0,
    };
    if (settings.systemAudio === false) return;
    const st = await systemAudioStatus();
    this.screenAudioInfo.supported = st.supported;
    this.screenAudioInfo.format = st.format || SYSTEM_AUDIO_FORMAT;
    if (!st.supported) {
      this.screenAudioInfo.source = 'недоступен';
      this.screenAudioInfo.error = st.tauri === false
        ? 'Звук системы доступен только в приложении Кадр.'
        : (st.error || `Звук системы недоступен: нужна Windows 10 версии 2004 (сборка ${st.minBuild || 19041}) или новее (установлена сборка ${st.build || '?'}).`);
      this.emit('toast', { text: this.screenAudioInfo.error + ' Трансляция продолжится без звука системы.', kind: 'info' });
      this.emit('state');
      return;
    }
    try {
      if (!this.audioCapture) {
        this.audioCapture = new NativeSystemAudio({ onStats: (s) => this.onScreenAudioStats(s) });
      }
      const track = await this.audioCapture.start();
      if (this.closing || this.destroyed) { await this.stopScreenAudio(); return; }
      this.screenAudioTrack = track;
      if (this.audioCapture) {
        this.audioCapture.setVolume(this.screenAudioVolume);
        this.audioCapture.setMuted(this.screenAudioMuted);
      }
      this.screenAudioInfo.active = true;
      const live = this.audioCapture.startStatus || {};
      this.screenAudioInfo.source = live.source || st.source || SYSTEM_AUDIO_SOURCE;
      this.screenAudioInfo.reconnects = Number(live.reconnects) || 0;
      this.screenAudioInfo.error = '';
    } catch (err) {
      this.screenAudioTrack = null;
      this.screenAudioInfo.active = false;
      this.screenAudioInfo.source = 'ошибка активации';
      this.screenAudioInfo.error = String((err && err.message) || err || 'Не удалось запустить захват системного звука.');
      await this.stopScreenAudio();
      this.emit('toast', { text: this.screenAudioInfo.error + ' Трансляция продолжится без звука системы.', kind: 'error' });
    }
  }

  onScreenAudioStats(stats) {
    if (!this.screenAudioInfo) return;
    const s = stats || {};
    this.screenAudioInfo.levelDb = Number.isFinite(s.levelDb) ? s.levelDb : -120;
    this.screenAudioInfo.underruns = Number(s.underruns) || 0;
    this.screenAudioInfo.overruns = Number(s.overruns) || 0;
    this.screenAudioInfo.bufferedMs = Number(s.bufferedMs) || 0;
    if (Number(s.contextRate) > 0) this.screenAudioInfo.contextRate = Number(s.contextRate);
    this.screenAudioInfo.resampled = s.resampled === true;
    if (Number(s.prebufferMs) > 0) this.screenAudioInfo.prebufferMs = Number(s.prebufferMs);
  }

  async stopScreenAudio() {
    const cap = this.audioCapture;
    this.audioCapture = null;
    if (cap) {
      try { await cap.stop(); } catch { /* уже */ }
    }
    const oldTrack = this.screenAudioTrack;
    this.screenAudioTrack = null;
    if (oldTrack) { try { oldTrack.stop(); } catch { /* уже */ } }
    if (this.screenAudioInfo) this.screenAudioInfo.active = false;
  }

  /* Звук экрана на ходу: выключение и включение без нового выбора источника.
     Трансляция заранее создаёт аудиотрансивер с треком null, поэтому трек
     подставляется через replaceTrack без пересогласования. */
  async setSystemAudio(enabled) {
    const want = !!enabled;
    if (this.closing) return { ok: true };
    if (!this.active) return { ok: true };
    if (!want) {
      for (const entry of this.peers.values()) {
        if (entry.closed || !entry.screenAudioSender) continue;
        try { await entry.screenAudioSender.replaceTrack(null); } catch { /* уже */ }
      }
      await this.stopScreenAudio();
      if (this.screenAudioInfo) {
        this.screenAudioInfo.enabled = false;
        this.screenAudioInfo.active = false;
        this.screenAudioInfo.levelDb = -120;
        this.screenAudioInfo.error = '';
        this.screenAudioInfo.source = 'выключен';
      }
      if (this.captureInfo) this.captureInfo.hasScreenAudio = false;
      this.emit('state');
      return { ok: true };
    }
    if (this.screenAudioTrack) {
      if (this.screenAudioInfo) this.screenAudioInfo.enabled = true;
      return { ok: true };
    }
    const settings = { ...(this.getSettings() || {}), systemAudio: true };
    await this.startScreenAudio(settings);
    if (!this.screenAudioTrack) {
      const error = (this.screenAudioInfo && this.screenAudioInfo.error) || 'Звук системы недоступен.';
      this.emit('state');
      return { ok: false, error };
    }
    for (const entry of this.peers.values()) {
      if (entry.closed || !entry.screenAudioSender) continue;
      try {
        await entry.screenAudioSender.replaceTrack(this.screenAudioTrack);
        tuneAudioSender(entry.screenAudioSender, SCREEN_AUDIO_MAX_BITRATE);
      } catch { /* попробуем дальше */ }
    }
    if (this.captureInfo) this.captureInfo.hasScreenAudio = true;
    if (this.screenAudioInfo) this.screenAudioInfo.enabled = true;
    this.emit('state');
    return { ok: true };
  }

  /* Громкость системного звука для зрителей (аудиомикшер). */
  setScreenAudioVolume(v) {
    const n = Number(v);
    this.screenAudioVolume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    if (this.audioCapture) this.audioCapture.setVolume(this.screenAudioVolume);
    this.emit('state');
    return this.screenAudioVolume;
  }

  /* Mute системного звука: громкость 0 без потери маршрута и настроек. */
  setScreenAudioMuted(muted) {
    this.screenAudioMuted = muted === true;
    if (this.audioCapture) this.audioCapture.setMuted(this.screenAudioMuted);
    this.emit('state');
    return this.screenAudioMuted;
  }

  /* Уровни для индикаторов: пик, RMS, клиппинг. */
  getScreenAudioLevels() {
    if (!this.audioCapture) return { levelDb: -120, rmsDb: -120, clipping: false };
    try { return this.audioCapture.levels(); } catch { return { levelDb: -120, rmsDb: -120, clipping: false }; }
  }

  /* Подключить микрофон к графу громкости. Если Web Audio недоступен,
     отправляется исходная дорожка: микрофон не пропадает. */
  async attachMic(stream, rawTrack) {
    this.micRawTrack = rawTrack || null;
    this.micMixerNote = '';
    try {
      if (!this.micMixer) this.micMixer = new MicMixer();
      const out = await this.micMixer.mount(stream, { volume: this.micVolume, muted: this.micMuted });
      if (out) {
        this.micTrack = out;
        return out;
      }
      this.micMixerNote = 'Громкость микрофона недоступна: Web Audio не создал граф.';
    } catch (err) {
      this.micMixerNote = 'Громкость микрофона недоступна: ' + String((err && err.message) || err);
    }
    this.micTrack = rawTrack || null;
    return this.micTrack;
  }

  destroyMicMixer() {
    if (!this.micMixer) return;
    try { this.micMixer.destroy(); } catch { /* уже */ }
    this.micMixer = null;
  }

  setMicVolume(v) {
    const n = Number(v);
    this.micVolume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    if (this.micMixer) this.micMixer.setVolume(this.micVolume);
    this.emit('state');
    return this.micVolume;
  }

  setMicMuted(muted) {
    this.micMuted = muted === true;
    if (this.micMixer) this.micMixer.setMuted(this.micMuted);
    this.emit('state');
    return this.micMuted;
  }

  getMicLevels() {
    if (!this.micMixer) return { levelDb: -120, rmsDb: -120, clipping: false };
    try { return this.micMixer.levels(); } catch { return { levelDb: -120, rmsDb: -120, clipping: false }; }
  }

  /* Обработка микрофона на ходу: шумоподавление, эхоподавление, АРУ.
     Меняем ограничения у работающей дорожки; если браузер не даёт —
     пересоздаём микрофонный поток и подменяем дорожку через replaceTrack
     во всех соединениях (трансляция и системный звук не прерываются). */
  async setMicProcessing(patch = {}) {
    const next = {
      noiseSuppression: patch.noiseSuppression === undefined ? this.micProcessing.noiseSuppression : !!patch.noiseSuppression,
      echoCancellation: patch.echoCancellation === undefined ? this.micProcessing.echoCancellation : !!patch.echoCancellation,
      autoGainControl: patch.autoGainControl === undefined ? this.micProcessing.autoGainControl : !!patch.autoGainControl,
    };
    this.micProcessing = next;
    if (!this.active || !this.micTrack || this.closing) { this.emit('state'); return { ok: true }; }
    const want = {
      noiseSuppression: next.noiseSuppression,
      echoCancellation: next.echoCancellation,
      autoGainControl: next.autoGainControl,
    };
    // 1. Пробуем применить к текущей дорожке без пересоздания.
    let applied = false;
    let match = { ok: false, unknown: [], mismatched: [] };
    const constraintTrack = this.micRawTrack || this.micTrack;
    try {
      await constraintTrack.applyConstraints(want);
      match = micProcessingMatches(readMicProcessing(constraintTrack), want);
      applied = match.ok;
    } catch { applied = false; }
    if (applied) {
      this.micActual = readMicProcessing(constraintTrack);
      this.micNote = '';
      this.emit('state');
      return { ok: true, recreated: false };
    }
    // 2. Пересоздаём поток и подменяем дорожку.
    const settings = this.getSettings() || {};
    const mic = await acquireMic(settings.micDeviceId, next);
    if (!this.active || this.closing) { stopStream(mic.stream); return { ok: false, error: 'cancelled' }; }
    const track = mic.stream && mic.stream.getAudioTracks ? mic.stream.getAudioTracks()[0] : null;
    if (!track) { stopStream(mic.stream); return { ok: false, error: 'mic-unavailable' }; }
    const old = this.micStream;
    this.micStream = mic.stream;
    const sendTrack = await this.attachMic(mic.stream, track);
    for (const entry of this.peers.values()) {
      if (entry.closed || !entry.micSender) continue;
      try { await entry.micSender.replaceTrack(sendTrack); tuneAudioSender(entry.micSender, VOICE_BITRATE); } catch { /* попробуем дальше */ }
    }
    if (old && old !== mic.stream) stopStream(old);
    this.micActual = readMicProcessing(track);
    const actualMatch = micProcessingMatches(this.micActual, want);
    this.micNote = mic.note || (actualMatch.ok ? '' : 'Браузер не подтвердил запрошенные настройки обработки микрофона.');
    if (this.micNote) this.emit('toast', { text: this.micNote, kind: 'info' });
    this.emit('state');
    return { ok: actualMatch.ok, recreated: true, note: this.micNote };
  }

  /* Включить или выключить звук микрофонов зрителей у отправителя.
     Это локальное воспроизведение на компьютере ведущего; громкость и
     mute у каждого зрителя свои (setViewerVoiceVolume / setViewerVoiceMuted).
     При включении обязательно вызываем play() синхронно в том же
     пользовательском жесте (клик по флажку), иначе автовоспроизведение
     может быть заблокировано.
     Системный звук захватывает весь ПК, кроме WebView2 и его AudioService,
     поэтому голос зрителя в трансляцию не возвращается; но микрофон ведущего
     может услышать колонки — отсюда предупреждение про эхо на одном ПК. */
  setViewerMicEnabled(enabled) {
    this.viewerMicEnabled = enabled === true;
    for (const entry of this.peers.values()) {
      const audio = entry.remoteAudio;
      if (audio) {
        try {
          audio.volume = entry.voiceVolume == null ? 1 : entry.voiceVolume;
          audio.muted = !this.viewerMicEnabled || entry.voiceMuted === true;
          // play() — синхронно, до любых await: остаёмся в жесте пользователя.
          if (this.viewerMicEnabled && !entry.voiceMuted) {
            const p = audio.play();
            if (p && typeof p.catch === 'function') p.catch(() => { /* повторим по unmute */ });
          }
        } catch { /* уже */ }
      }
      // Отправляем зрителю разрешение на микрофон.
      this.sendControl(entry, buildModeMessage({
        mode: this.qualityMode, allowViewerQuality: this.allowViewerQuality, allowViewerMic: this.viewerMicEnabled,
        profile: this.hostProfile(), ...this.sourceLimits(),
      }));
    }
    this.emit('state');
    return true;
  }

  /* Громкость и mute голоса конкретного зрителя в аудиомикшере ведущего.
     Действуют на локальное воспроизведение и не влияют на то, что слышат
     другие зрители. */
  setViewerVoiceVolume(viewerId, volume) {
    const entry = this.peers.get(viewerId);
    if (!entry) return false;
    const n = Number(volume);
    entry.voiceVolume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    try {
      if (entry.remoteAudio) entry.remoteAudio.volume = entry.voiceVolume;
    } catch { /* уже */ }
    this.emit('state');
    return true;
  }

  setViewerVoiceMuted(viewerId, muted) {
    const entry = this.peers.get(viewerId);
    if (!entry) return false;
    entry.voiceMuted = muted === true;
    try {
      if (entry.remoteAudio) {
        entry.remoteAudio.muted = !this.viewerMicEnabled || entry.voiceMuted;
        if (!entry.remoteAudio.muted) {
          const p = entry.remoteAudio.play();
          if (p && typeof p.catch === 'function') p.catch(() => { /* нет данных */ });
        }
      }
    } catch { /* уже */ }
    this.emit('state');
    return true;
  }

  kickViewer(viewerId) {
    if (!this.active || !this.room || !viewerId) return false;
    if (!this.sendSignal(buildKick(viewerId))) return false;
    this.closePeer(viewerId);
    this.roster.delete(viewerId);
    this.emit('toast', { text: 'Зритель отключён. Его ссылка-приглашение продолжает работать для других.', kind: 'info' });
    this.emit('state');
    return true;
  }

  /* Принудительное переподключение сигнализации (кнопка «Повторить»). */
  reconnectSignalingNow() {
    if (!this.active || this.closing) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = 0; }
    if (this.ws) { const old = this.ws; this.ws = null; old.disconnect(); }
    this.connectSignaling();
  }

  destroy() {
    this.destroyed = true;
    if (this.ws) { const old = this.ws; this.ws = null; old.disconnect(); }
    this.cleanupLocal();
  }

  /* ------------------------- Снимки для UI ------------------------- */

  getViewers() {
    const ids = new Set([...this.roster.keys(), ...this.peers.keys()]);
    const out = [];
    for (const id of ids) {
      const r = this.roster.get(id);
      const e = this.peers.get(id);
      out.push({
        id,
        name: (r && r.name) || (e && e.name) || 'Зритель',
        online: !!(r && r.connected),
        state: e ? e.state : 'ожидает',
        stateLabel: peerStateLabel(e ? e.state : 'waiting'),
        qualityLabel: e && e.qualityLabel ? e.qualityLabel : '',
        qualityState: e && e.qualityState ? e.qualityState : '',
        appliedProfile: e && e.appliedProfile ? e.appliedProfile : null,
        limitReason: e && e.limitReason ? e.limitReason : '',
        stats: e && e.lastStats ? e.lastStats : null,
        iceRestarts: e ? e.iceRestarts : 0,
        iceSent: e ? formatCandidateCounts(e.sentIce) : '',
        iceRecv: e ? formatCandidateCounts(e.recvIce) : '',
        iceErrors: e ? e.iceErrors : 0,
        mic: !!(e && e.micLive),
        voiceVolume: e && Number.isFinite(e.voiceVolume) ? e.voiceVolume : 1,
        voiceMuted: !!(e && e.voiceMuted),
        codec: e && e.lastStats && e.lastStats.codec ? e.lastStats.codec : '',
      });
    }
    const order = { connected: 0, connecting: 1, new: 2 };
    out.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9));
    return out;
  }

  getDiagnostics() {
    const peers = [...this.peers.values()];
    const audio = this.screenAudioInfo || null;
    const primary = peers.find((p) => p.state === 'connected' && p.lastStats) ||
      peers.find((p) => p.lastStats) || peers[0] || null;
    const s = primary ? primary.lastStats : null;
    const viewers = this.getViewers();
    const online = viewers.filter((v) => v.state === 'connected').length;
    const roomState = !this.active
      ? 'не активна'
      : this.signalState === 'open'
        ? `открыта · ${online} из ${this.room.maxViewers} зрителей`
        : this.signalState === 'reconnecting'
          ? 'ожидает сервер сигнализации'
          : 'подключается к серверу';
    const stageInfo = this.startupStages.find((s) => s.id === this.startupStage);
    const stageLabel = stageInfo
      ? `${stageInfo.label} (${((stageInfo.state === 'active' && stageInfo.startedAt ? Date.now() - stageInfo.startedAt : stageInfo.durationMs) / 1000).toFixed(1)} с)`
      : '';
    return {
      roomState,
      stage: stageLabel,
      signalState: this.signalState,
      webrtcState: primary ? primary.state : '',
      resolution: s && s.resolution ? s.resolution : '',
      fps: s && s.width ? Math.round(s.fps) : null,
      bitrateMbps: s ? s.bitrateMbps : null,
      rttMs: s ? s.rttMs : null,
      jitterMs: s ? s.jitterMs : null,
      lossPct: s ? s.lossPct : null,
      qualityLimitationReason: s && s.qualityLimitationReason ? s.qualityLimitationReason : '',
      budgetNote: this.budgetNote || '',
      budgetState: this.budgetState || 'unknown',
      totalOutgoingMbps: peers.reduce((sum, e) => sum + (e.lastStats && Number.isFinite(e.lastStats.bitrateMbps) ? e.lastStats.bitrateMbps : 0), 0),
      qualityMode: this.qualityMode,
      path: s && s.path ? s.path : '',
      localType: s ? s.localType : '',
      remoteType: s ? s.remoteType : '',
      codec: s && s.codec ? s.codec : '',
      videoCodec: this.videoCodec,
      codecRequested: codecChoiceLabel(this.videoCodec),
      encodeMs: s && s.encodeMs != null ? s.encodeMs : null,
      // RTT — не сквозная задержка. Отдаём только измеримые составляющие;
      // e2eMs остаётся null, пока нет достоверного измерения.
      latency: latencyBreakdown({
        rtt: s && s.rttMs,
        jitter: s && s.jitterMs,
        encodeMs: s && s.encodeMs,
      }),
      qualityLabel: primary ? primary.qualityLabel : '',
      iceSent: primary ? formatCandidateCounts(primary.sentIce) : '',
      iceRecv: primary ? formatCandidateCounts(primary.recvIce) : '',
      iceErrors: primary ? primary.iceErrors : 0,
      screenAudioActive: !!(audio && audio.active),
      screenAudioSource: audio ? audio.source : '',
      screenAudioFormat: audio ? audio.format : SYSTEM_AUDIO_FORMAT,
      screenAudioLevelDb: audio && Number.isFinite(audio.levelDb) ? audio.levelDb : -120,
      screenAudioTargetPrebufferMs: (audio && audio.targetPrebufferMs) || 0,
      screenAudioMode: (audio && audio.mode) || 'auto',
      screenAudioDriftPpm: (audio && audio.driftPpm) || 0,
      screenAudioVolume: this.screenAudioVolume,
      screenAudioMuted: this.screenAudioMuted,
      screenAudioError: audio ? audio.error : '',
      screenAudioReconnects: audio ? (Number(audio.reconnects) || 0) : 0,
      screenAudioUnderruns: audio ? (Number(audio.underruns) || 0) : 0,
      screenAudioOverruns: audio ? (Number(audio.overruns) || 0) : 0,
      screenAudioBufferedMs: audio ? (Number(audio.bufferedMs) || 0) : 0,
      screenAudioContextRate: audio ? (Number(audio.contextRate) || 0) : 0,
      screenAudioResampled: !!(audio && audio.resampled),
      screenAudioPrebufferMs: audio ? (Number(audio.prebufferMs) || 80) : 80,
      viewerMicLive: !!(primary && primary.micLive),
      viewerMicBytes: primary ? (Number(primary.viewerMicBytes) || 0) : 0,
      lastError: this.lastError || (primary && primary.lastError) || '',
      viewers,
    };
  }

  /* ------------------------- Сервер сигнализации (REST) ------------------------- */

  async apiCreateRoom(settings) {
    const name = (settings.roomName || '').trim() || 'Трансляция экрана';
    const maxViewers = Math.max(1, Math.min(LIMITS.hardMaxViewers, Number(settings.maxViewers) || LIMITS.defaultMaxViewers));
    const data = await fetchJson(buildApiUrl(this.sigBase, '/api/rooms'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, maxViewers }),
    });
    if (!isValidRoomId(data.roomId) || !isValidToken(data.hostToken) || !isValidToken(data.inviteToken)) {
      throw new ApiError('internal', 'Сервер сигнализации вернул неполный ответ. Попробуйте ещё раз.');
    }
    return data;
  }

  async apiCloseRoom(roomId, hostToken) {
    return await fetchJson(buildApiUrl(this.sigBase, '/api/rooms/' + encodeURIComponent(roomId)), {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + hostToken },
    }, 8000);
  }

  rebuildInvite() {
    this.inviteUrl = '';
    if (!this.room || !this.viewerBase) return;
    try {
      this.inviteUrl = buildInviteUrl(this.viewerBase, this.room.roomId, this.room.inviteToken);
    } catch {
      this.inviteUrl = '';
    }
  }

  applyInviteToken(inviteToken) {
    if (!this.room || !isValidToken(inviteToken)) return;
    this.room.inviteToken = inviteToken;
    this.rebuildInvite();
    this.emit('state');
  }

  /* ------------------------- Этапы запуска ------------------------- */

  startProgressTicker() {
    if (this.progressTimer) return;
    this.progressTimer = setInterval(() => {
      if (this.closing || this.destroyed) { this.stopProgressTicker(); return; }
      if (this.startupStages.some((st) => st.state === 'active')) {
        this.emit('progress', this.getStartupProgress());
      }
    }, 200);
    if (this.progressTimer && typeof this.progressTimer.unref === 'function') this.progressTimer.unref();
  }

  stopProgressTicker() {
    if (this.progressTimer) { clearInterval(this.progressTimer); this.progressTimer = 0; }
  }

  startStartupWatchdog() {
    this.clearStartupWatchdog();
    this.startupWatchdog = setTimeout(() => {
      this.startupWatchdog = 0;
      if (!this.active || this.signalAuthorized || this.closing) return;
      const text = `Подключение к серверу сигнализации заняло больше ${Math.round(this.startupWatchdogMs / 1000)} с. `
        + (this.lastError ? this.lastError : 'Сервер не ответил вовремя.');
      this.failStartup('Превышено время подключения', text);
    }, this.startupWatchdogMs);
    if (this.startupWatchdog && typeof this.startupWatchdog.unref === 'function') this.startupWatchdog.unref();
  }

  clearStartupWatchdog() {
    if (this.startupWatchdog) { clearTimeout(this.startupWatchdog); this.startupWatchdog = 0; }
  }

  resetStartup() {
    this.stopProgressTicker();
    this.clearStartupWatchdog();
    this.startupStages = [];
    this.startupStage = '';
    this.startupStartedAt = 0;
    this.startupError = '';
    this.emit('progress', this.getStartupProgress());
  }

  beginStartup() {
    this.stopProgressTicker();
    this.clearStartupWatchdog();
    this.startupStartedAt = Date.now();
    this.startupError = '';
    this.startupStage = '';
    this.startupStages = STARTUP_STAGE_DEFS.map((s) => ({
      id: s.id, label: s.label, startedAt: 0, endedAt: 0, durationMs: 0, state: 'pending',
    }));
    this.emit('progress', this.getStartupProgress());
  }

  enterStartupStage(id) {
    if (!this.startupStages.length) return;
    const now = Date.now();
    for (const st of this.startupStages) {
      if (st.id === id) {
        if (st.state === 'done' || st.state === 'active') break;
        st.state = 'active';
        st.startedAt = now;
        st.endedAt = 0;
        st.durationMs = 0;
        break;
      }
      if (st.state === 'active') {
        st.state = 'done';
        st.endedAt = now;
        st.durationMs = Math.max(0, now - (st.startedAt || now));
      }
    }
    this.startupStage = id;
    if (id === 'waiting-viewer') this.stopProgressTicker();
    else this.startProgressTicker();
    this.emit('progress', this.getStartupProgress());
    this.emit('state');
  }

  markStartupFailed() {
    const now = Date.now();
    for (const st of this.startupStages) {
      if (st.state === 'active') {
        st.state = 'error';
        st.endedAt = now;
        st.durationMs = Math.max(0, now - (st.startedAt || now));
      }
    }
  }

  getStartupProgress() {
    const now = Date.now();
    return {
      stages: this.startupStages.map((st) => ({
        id: st.id,
        label: st.label,
        state: st.state,
        durationMs: st.state === 'active' && st.startedAt ? Math.max(0, now - st.startedAt) : st.durationMs,
      })),
      current: this.startupStage || '',
      error: this.startupError || '',
      canRetry: !!this.startupError && !this.active,
      active: (this.active || this.starting) && !this.closing,
      elapsedMs: this.startupStartedAt ? Math.max(0, now - this.startupStartedAt) : 0,
    };
  }

  /* Аварийное завершение запуска: понятная причина, закрытие временной
     комнаты через API, освобождение захвата экрана и микрофона,
     возврат в состояние готовности к запуску. */
  async failStartup(title, text) {
    if (this.destroyed) return;
    if (this.closing && !this.active && !this.starting) return;
    this.closing = true;
    this.signalFatal = true;
    this.clearStartupWatchdog();
    this.stopProgressTicker();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = 0; }
    const room = this.room;
    if (this.ws) { const old = this.ws; this.ws = null; old.disconnect(); }
    if (room) {
      try { await this.apiCloseRoom(room.roomId, room.hostToken); } catch { /* комната закроется по таймауту */ }
    }
    const message = String(text || title || 'Не удалось подключиться к серверу сигнализации.');
    this.lastError = message;
    this.startupError = message;
    this.markStartupFailed();
    this.cleanupLocal();
    this.closing = false;
    this.setStatus(message, 'error');
    this.emit('progress', this.getStartupProgress());
    this.emit('state');
    this.emit('stopped', { reason: 'startup-failed', title: title || 'Ошибка запуска', text: message, canRetry: true });
  }

  /* ------------------------- Сигнализация (WebSocket) ------------------------- */

  connectSignaling() {
    if (!this.active || this.closing || !this.room) return;
    this.signalState = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting';
    if (!this.signalAuthorized && this.startupStages.length) {
      if (this.reconnectAttempt > 0) {
        // Новая попытка: этапы рукопожатия снова ожидают выполнения.
        for (const st of this.startupStages) {
          if (['ws-open', 'auth-send', 'auth-wait', 'auth-ok'].includes(st.id)) {
            st.state = 'pending'; st.startedAt = 0; st.endedAt = 0; st.durationMs = 0;
          }
        }
      }
      this.enterStartupStage('ws-open');
    }
    this.emit('state');
    const sockOpts = {
      baseUrl: this.sigBase,
      roomId: this.room.roomId,
      onMessage: (msg) => this.onSignalMessage(sock, msg),
      onClose: (info) => this.onSignalClose(sock, info),
      onError: (info) => this.onSignalTransportError(sock, info),
      onState: (state) => this.onSocketState(sock, state),
    };
    if (this.socketOpenTimeoutMs) sockOpts.openTimeoutMs = this.socketOpenTimeoutMs;
    if (this.socketAuthTimeoutMs) sockOpts.authTimeoutMs = this.socketAuthTimeoutMs;
    const sock = new SignalingSocket(sockOpts);
    this.ws = sock;
    try {
      sock.connect(buildAuthHost(this.room.roomId, this.room.hostToken));
    } catch (err) {
      this.lastError = 'Не удалось подключиться к серверу сигнализации: ' + (err && err.message ? err.message : String(err));
      this.ws = null;
      this.setStatus(this.lastError, 'work');
      this.scheduleSignalReconnect();
    }
  }

  onSocketState(sock, state) {
    if (this.ws !== sock || this.signalAuthorized) return;
    this.signalState = state === 'authorized' ? 'open' : state;
    if (!this.startupStages.length) return;
    if (state === 'open') this.enterStartupStage('auth-send');
    else if (state === 'authenticating') this.enterStartupStage('auth-wait');
  }

  onSignalTransportError(sock, info) {
    if (this.ws !== sock || this.closing || this.signalFatal || !this.active) return;
    const code = info && info.code ? info.code : 'ws-error';
    const message = info && info.message ? info.message : '';
    // Несовместимый протокол или формат ответа сервера.
    if (['bad-json', 'bad-structure', 'protocol-mismatch', 'unknown-message', 'auth-role-mismatch'].includes(code)) {
      const text = message || 'Сервер вернул сообщение неверного формата.';
      this.lastError = text;
      if (!this.signalAuthorized) {
        this.signalFatal = true;
        this.failStartup('Несовместимый ответ сервера',
          text + ' Проверьте версию приложения и адрес сервера сигнализации.');
        return;
      }
      this.emit('state');
      return;
    }
    // Сетевые ошибки и таймауты: причина запишется, переподключение запустит onClose.
    if (message) this.lastError = message;
    else if (code === 'ws-error') this.lastError = 'Ошибка WebSocket-соединения.';
    this.emit('state');
  }

  scheduleSignalReconnect() {
    if (!this.active || this.closing || this.signalFatal) return;
    if (this.reconnectAttempt >= this.maxSignalReconnects) {
      const reason = this.lastError ? ' Причина: ' + this.lastError : '';
      if (!this.signalAuthorized) {
        this.failStartup('Не удалось подключиться к серверу сигнализации',
          `Сервер сигнализации не подтвердил подключение после ${this.reconnectAttempt} попыток.` + reason);
      } else {
        this.finishByServer('Связь с сервером сигнализации потеряна',
          'Не удалось восстановить соединение с сервером. Трансляция остановлена — начните её заново.' + reason);
      }
      return;
    }
    this.signalState = 'reconnecting';
    this.reconnectAttempt++;
    const base = this.reconnectBaseMs;
    const delay = Math.min(8000, Math.max(base, base * Math.pow(2, Math.min(this.reconnectAttempt - 1, 4)))) + Math.floor(Math.random() * Math.min(300, base + 1));
    const prefix = this.signalAuthorized ? 'Связь с сервером потеряна' : 'Нет связи с сервером сигнализации';
    this.setStatus(`${prefix}. Переподключаемся (попытка ${this.reconnectAttempt})…`, 'work');
    this.emit('state');
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = 0;
      if (!this.active || this.closing) return;
      this.connectSignaling();
    }, delay);
    if (this.reconnectTimer && typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  onSignalClose(sock, info) {
    if (this.ws !== sock) return;
    this.ws = null;
    if (this.closing || !this.active || info.byUs) return;
    if (!this.signalAuthorized) {
      if (info.errorCode === 'ws-closed-before-open') this.lastError = 'WebSocket закрылся до открытия.';
      else if (info.errorCode === 'ws-closed-during-auth') this.lastError = 'Соединение закрылось во время авторизации.';
      else if (info.code === 4003) this.lastError = 'Сервер отклонил авторизацию.';
      else if (info.code === 4004) this.lastError = 'Комната не найдена на сервере.';
      this.emit('state');
      this.scheduleSignalReconnect();
      return;
    }
    if (this.signalState === 'open') this.lastError = 'Связь с сервером сигнализации прервалась. P2P-соединения продолжают работать.';
    this.scheduleSignalReconnect();
  }

  sendSignal(message) {
    if (!this.ws || !this.ws.isOpen) return false;
    return this.ws.send(message);
  }

  onSignalMessage(sock, msg) {
    if (this.ws !== sock || !this.active) return;
    switch (msg.type) {
      case 'auth-ok': {
        if (msg.role !== 'host') {
          this.signalFatal = true;
          this.failStartup('Несовместимый ответ сервера', 'Сервер подтвердил авторизацию не для ведущего.');
          return;
        }
        this.reconnectAttempt = 0;
        this.signalAuthorized = true;
        this.clearStartupWatchdog();
        this.signalState = 'open';
        this.lastError = '';
        if (this.startupStages.length) {
          this.enterStartupStage('auth-ok');
          this.enterStartupStage('waiting-viewer');
        }
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) {
          this.iceServers = msg.iceServers;
        }
        if (this.room) {
          this.room.maxViewers = msg.room.maxViewers || this.room.maxViewers;
          this.room.expiresAt = msg.room.expiresAt || this.room.expiresAt;
          if (msg.room.name) this.room.name = msg.room.name;
        }
        // Сверяем список зрителей на сервере со своими соединениями.
        const listed = new Map((msg.viewers || []).map((v) => [v.id, v]));
        for (const [id, v] of listed) {
          const existing = this.peers.get(id);
          this.roster.set(id, { id, name: v.name || (existing && existing.name) || '', connected: !!v.connected });
        }
        for (const id of [...this.roster.keys()]) {
          if (!listed.has(id)) { this.roster.delete(id); this.closePeer(id); }
        }
        this.onSignalUp();
        this.setStatus('Трансляция идёт. Отправьте приглашение зрителям.', 'ok');
        this.emit('state');
        break;
      }
      case 'viewer-joined': {
        this.roster.set(msg.viewer.id, { id: msg.viewer.id, name: msg.viewer.name || '', connected: true });
        // Каждому (в том числе переподключившемуся) зрителю — свежее соединение.
        this.startPeer(msg.viewer.id, msg.viewer.name || '');
        this.emit('toast', { text: `${msg.viewer.name || 'Зритель'} подключается…`, kind: 'info' });
        this.emit('state');
        break;
      }
      case 'viewer-left': {
        const r = this.roster.get(msg.viewerId);
        if (msg.reason === 'disconnected') {
          // Связь с сервером у зрителя прервалась. P2P-поток может ещё идти —
          // соединение не рвём, ждём переподключения (или таймаута комнаты).
          if (r) r.connected = false;
        } else {
          this.roster.delete(msg.viewerId);
          this.closePeer(msg.viewerId);
          if (msg.reason === 'left') {
            const name = r && r.name ? r.name : 'Зритель';
            this.emit('toast', { text: `${name} вышел из просмотра.`, kind: 'info' });
          }
        }
        this.emit('state');
        break;
      }
      case 'answer': {
        const entry = this.peers.get(msg.from);
        if (entry) this.onPeerAnswer(entry, msg.sdp);
        break;
      }
      case 'ice': {
        const entry = this.peers.get(msg.from);
        if (entry) this.onPeerRemoteIce(entry, msg.candidate);
        break;
      }
      case 'invite-rotated': {
        this.applyInviteToken(msg.inviteToken);
        break;
      }
      case 'error': {
        this.onSignalError(msg);
        break;
      }
      case 'room-closed': {
        this.signalFatal = true;
        this.finishByServer('Комната закрыта', msg.reason === 'expired'
          ? 'Срок действия комнаты истёк (4 часа). Начните новую трансляцию.'
          : 'Сервер закрыл комнату. Начните трансляцию заново.');
        break;
      }
      default:
        break;
    }
  }

  onSignalUp() {
    // После восстановления сигнализации: у кого соединение не установлено —
    // пересоздаём peer и шлём новый offer (старые ICE-кандидаты могли потеряться).
    for (const [id, v] of this.roster) {
      if (v.connected) {
        const entry = this.peers.get(id);
        if (!entry || entry.state !== 'connected') this.startPeer(id, v.name || '');
      }
    }
  }

  onSignalError(msg) {
    const code = msg && msg.code ? msg.code : 'internal';
    const text = (msg && msg.message) || ERROR_MESSAGES[code] || ERROR_MESSAGES.internal;
    const fatalAuth = ['room-not-found', 'room-expired', 'room-closed', 'unauthorized', 'invalid-room', 'invalid-invite', 'invite-revoked', 'room-full'].includes(code);

    if (fatalAuth) {
      this.signalFatal = true;
      // Ошибки авторизации не повторяем с тем же неправильным токеном/адресом.
      if (!this.signalAuthorized) {
        const title = code === 'unauthorized' ? 'Сервер отклонил авторизацию ведущего'
          : code === 'room-not-found' ? 'Комната не найдена на сервере'
            : code === 'room-expired' ? 'Срок действия комнаты истёк'
              : code === 'room-closed' ? 'Комната закрыта'
                : code === 'invalid-room' ? 'Неверный идентификатор комнаты'
                  : 'Сервер отклонил подключение';
        this.failStartup(title, text);
        return;
      }
      if (code === 'room-expired' || code === 'room-not-found' || code === 'room-closed') {
        this.finishByServer('Комната закрыта', code === 'room-expired'
          ? 'Срок действия комнаты истёк. Начните новую трансляцию.'
          : 'Сервер закрыл комнату (истёк срок или не было связи дольше допустимого). Начните трансляцию заново.');
      } else {
        this.finishByServer('Сервер отклонил подключение', text || 'Начните трансляцию заново.');
      }
      return;
    }

    // bad-request во время авторизации: сервер не понял формат запроса.
    if (code === 'bad-request' && !this.signalAuthorized) {
      this.signalFatal = true;
      this.failStartup('Сервер отклонил формат авторизации', text + ' Проверьте версию приложения и сервера.');
      return;
    }

    // Временные ошибки сервера (internal, rate-limited, capacity, неизвестные коды):
    // записываем причину и переподключаемся с экспоненциальной задержкой.
    const retryable = code === 'internal' || !KNOWN_ERROR_CODES.has(code) || code === 'rate-limited' || code === 'capacity';
    if (retryable) {
      this.lastError = 'Ошибка сервера сигнализации: ' + text;
      if (!this.signalAuthorized) {
        if (this.ws) { const old = this.ws; this.ws = null; old.disconnect(); }
        this.scheduleSignalReconnect();
        this.emit('state');
      } else {
        this.setStatus(this.lastError, 'error');
        this.emit('state');
      }
      return;
    }

    if (code === 'too-fast' || code === 'message-too-large') {
      this.lastError = text;
      this.emit('state');
    }
    // viewer-offline / host-offline — собеседник уже отключился, это нормальная ситуация.
  }

  /* Сервер окончательно закрыл комнату (срок, простой, ошибка).
     Закрываем комнату через API (если она ещё существует) и освобождаем ресурсы. */
  async finishByServer(title, text) {
    if (this.closing) return;
    this.closing = true;
    this.signalFatal = true;
    this.clearStartupWatchdog();
    this.stopProgressTicker();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = 0; }
    const room = this.room;
    if (this.ws) { const old = this.ws; this.ws = null; old.disconnect(); }
    if (room) {
      try { await this.apiCloseRoom(room.roomId, room.hostToken); } catch { /* комната закроется по таймауту */ }
    }
    this.lastError = text || this.lastError;
    this.cleanupLocal();
    this.closing = false;
    this.emit('state');
    this.emit('stopped', { reason: 'room-closed', title, text });
  }

  onCaptureEnded() {
    if (this.closing) return;
    if (!this.active && !this.starting) return;
    this.stop('capture-ended');
  }

  /* ------------------------- Соединения со зрителями ------------------------- */

  startPeer(viewerId, name = '') {
    if (!this.active || this.closing || !this.videoTrack) return;
    const previous = this.peers.get(viewerId);
    const offerAttempt = previous ? (previous.offerAttempt || 0) : 0;
    this.closePeer(viewerId);
    let pc;
    try {
      pc = new RTCPeerConnection({
        iceServers: this.iceServers,
      iceTransportPolicy: this.relayOnly ? 'relay' : 'all',
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });
    } catch (err) {
      this.lastError = 'WebRTC недоступен: ' + (err && err.message ? err.message : String(err));
      this.emit('state');
      return;
    }
    const entry = {
      viewerId, name, pc, dc: null, state: 'new', createdAt: Date.now(),
      closed: false, offerSent: false, dcOpen: false, offerAttempt,
      pendingRemoteIce: [], qualityHeight: this.qualityHeight, qualityLabel: labelForHeight(Math.min(this.qualityHeight, this.baseHeight)),
      requestedProfile: null, lockedProfile: null, qualityChosen: false,
      qualityBusy: false, qualityPending: null, pendingNotifyQuality: null,
      appliedProfile: null, appliedAt: 0, measuredOk: false, limitReason: '',
      qualityState: 'requested', qualityGoodStreak: 0, qualityBadStreak: 0,
      lastStats: null, prevStats: null, lastError: '',
      iceRestarts: 0, restartAttempts: 0, iceTimer: 0, disconnectTimer: 0, offerTimer: 0,
      videoSender: null, micSender: null, screenAudioSender: null,
      micTr: null, screenAudioTr: null,
      remoteMicTrack: null, remoteAudio: null, remoteMicCleanup: null, micLive: false,
      voiceVolume: 1, voiceMuted: false,
      viewerMicBytes: 0, viewerMicBytesPrev: 0, viewerMicActiveAt: 0, viewerMicLastSentAt: 0, viewerMicLastLive: null,
      sentIce: {}, recvIce: {}, recvIceSeen: new Set(), iceErrors: 0,
    };
    this.peers.set(viewerId, entry);

    pc.onicecandidate = (ev) => {
      if (entry.closed || this.peers.get(viewerId) !== entry) return;
      const candidate = ev.candidate && ev.candidate.candidate ? ev.candidate.candidate : null;
      if (candidate) addCandidateToCounts(entry.sentIce, candidate);
      this.sendSignal(buildIce(candidate, viewerId));
    };
    pc.onicecandidateerror = () => { entry.iceErrors++; };

    const dc = pc.createDataChannel('control', { ordered: true });
    entry.dc = dc;
    dc.onopen = () => {
      entry.dcOpen = true;
      try { dc.send(JSON.stringify(buildHello('host', PROTOCOL_VERSION))); } catch { /* закрыт */ }
      // Сообщаем зрителю режим и профиль ведущего.
      this.sendControl(entry, buildModeMessage({
        mode: this.qualityMode,
        allowViewerQuality: this.allowViewerQuality,
        allowViewerMic: this.viewerMicEnabled,
        profile: this.hostProfile(),
        ...this.sourceLimits(),
      }));
      if (entry.pendingNotifyQuality !== null) {
        const p = entry.pendingNotifyQuality;
        entry.pendingNotifyQuality = null;
        this.applyPeerQuality(entry, p, { notify: true });
      }
      // Новый зритель во время паузы сразу видит заставку.
      if (this.paused) this.sendControl(entry, buildStreamPaused(), true);
    };
    dc.onclose = () => { entry.dcOpen = false; };
    dc.onmessage = (ev) => {
      const msg = parseControlMessage(typeof ev.data === 'string' ? ev.data : '');
      if (msg) this.onControlMessage(entry, msg);
    };

    try {
      entry.videoSender = pc.addTrack(this.videoTrack, this.captureStream);
      if (this.paused) {
        // Пауза: дорожка нужна для согласования, но не отправляется.
        entry.videoSender.replaceTrack(null).catch(() => {});
      }
      // Микрофон ведущего — ОДИН аудиотрансивер sendrecv с меткой
      // kadr-viewer-mic: по этой же m-линии зритель отправляет свой
      // микрофон обратно через replaceTrack. Направление после answer
      // не меняется (это важно для Safari/WebKit и без renegotiation).
      entry.micTr = pc.addTransceiver('audio', { direction: 'sendrecv' });
      entry.micSender = entry.micTr.sender;
      tagAudioSender(entry.micSender, HOST_MIC_STREAM_ID);
      if (entry.micSender && this.micTrack) {
        entry.micSender.replaceTrack(this.micTrack).then(() => tuneAudioSender(entry.micSender, VOICE_BITRATE)).catch(() => {});
      }
      // Системный звук — отдельный sendonly-трансивер со своей меткой.
      entry.screenAudioTr = pc.addTransceiver('audio', { direction: 'sendonly' });
      entry.screenAudioSender = entry.screenAudioTr.sender;
      tagAudioSender(entry.screenAudioSender, HOST_SYSTEM_AUDIO_STREAM_ID);
      if (entry.screenAudioSender && this.screenAudioTrack && !this.paused) {
        entry.screenAudioSender.replaceTrack(this.screenAudioTrack).then(() => tuneAudioSender(entry.screenAudioSender, SCREEN_AUDIO_MAX_BITRATE)).catch(() => {});
      }
      // Приём микрофона зрителя идёт по линии микрофона ведущего (sendrecv).
      const remoteMic = entry.micTr.receiver ? entry.micTr.receiver.track : null;
      if (remoteMic) this.attachRemoteMic(entry, remoteMic);
      preferVideoCodec(pc, this.videoCodec);
      preferOpus(pc);
    } catch (err) {
      entry.lastError = 'Не удалось добавить дорожки: ' + (err && err.message ? err.message : String(err));
    }

    pc.onconnectionstatechange = () => this.onPeerState(entry);
    pc.oniceconnectionstatechange = () => this.onPeerState(entry);

    // Начальные параметры кодирования под выбранное качество (без уведомления:
    // зритель сам пришлёт желаемый профиль, как только откроется DataChannel).
    this.applyPeerQuality(entry, this.hostProfile(), { notify: false, initial: true });
    this.sendOffer(entry, false);
  }

  /* Воспроизведение микрофона зрителя на компьютере отправителя.
     Громкость и mute у каждого зрителя свои; глобально звук включается
     через setViewerMicEnabled. Голос зрителя не возвращается в трансляцию:
     системный звук захватывает только чужие процессы (WebView2 и его
     AudioService исключены). Но микрофон ведущего может услышать колонки —
     поэтому в настройках есть предупреждение. */
  attachRemoteMic(entry, track) {
    if (!entry || entry.closed || !track || entry.remoteMicTrack === track) return;
    entry.remoteMicTrack = track;
    let audio = null;
    try {
      audio = new Audio();
      audio.autoplay = true;
      audio.playsInline = true;
      audio.volume = entry.voiceVolume == null ? 1 : entry.voiceVolume;
      audio.muted = !this.viewerMicEnabled || entry.voiceMuted === true;
      audio.srcObject = new MediaStream([track]);
      if (this.viewerMicEnabled && !entry.voiceMuted) {
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(() => { /* повторим по unmute */ });
      }
    } catch {
      audio = null;
    }
    entry.remoteAudio = audio;
    const kick = () => {
      if (entry.closed || !entry.remoteAudio || !this.viewerMicEnabled || entry.voiceMuted) return;
      try {
        entry.remoteAudio.muted = false;
        entry.remoteAudio.volume = entry.voiceVolume == null ? 1 : entry.voiceVolume;
        const p = entry.remoteAudio.play();
        if (p && typeof p.catch === 'function') p.catch(() => { /* нет данных */ });
      } catch { /* уже */ }
    };
    track.addEventListener('unmute', kick);
    track.addEventListener('ended', kick);
    entry.remoteMicCleanup = () => {
      try {
        track.removeEventListener('unmute', kick);
        track.removeEventListener('ended', kick);
      } catch { /* уже */ }
    };
  }

  async sendOffer(entry, iceRestart) {
    const pc = entry.pc;
    if (entry.closed || !pc || pc.signalingState === 'closed') return;
    try {
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (entry.closed) return;
      // Opus для системного звука согласуем стерео: без fmtp stereo=1
      // кодировщик может уйти в моно. Микрофон и видео не меняются.
      const stereo = enableOpusStereo(offer.sdp, HOST_SYSTEM_AUDIO_STREAM_ID);
      entry.audioStereoNegotiated = stereo.changed === true;
      if (stereo.changed) {
        try {
          await pc.setLocalDescription({ type: 'offer', sdp: stereo.sdp });
        } catch {
          // Браузер не принял изменённый SDP — работаем без стерео-мутации.
          entry.audioStereoNegotiated = false;
          await pc.setLocalDescription(offer);
        }
      } else {
        await pc.setLocalDescription(offer);
      }
      if (entry.closed) return;
      entry.state = pcState(pc);
      const ok = this.sendSignal(buildOffer(entry.viewerId, pc.localDescription.sdp));
      entry.offerSent = ok;
      if (iceRestart) entry.iceRestarts++;
      if (!ok) {
        // Сигнализация недоступна — отправим заново после её восстановления.
        this.scheduleOfferTimeout(entry);
      } else {
        this.scheduleOfferTimeout(entry);
      }
      this.emit('state');
    } catch (err) {
      entry.lastError = 'Не удалось создать offer: ' + (err && err.message ? err.message : String(err));
      this.emit('state');
    }
  }

  scheduleOfferTimeout(entry) {
    if (entry.offerTimer) clearTimeout(entry.offerTimer);
    const attempt = entry.offerAttempt || 0;
    // Экспоненциальная пауза с небольшим разбросом: не долбим сеть.
    const delay = OFFER_TIMEOUT_MS + Math.min(30000, attempt * 5000) + Math.floor(Math.random() * 800);
    entry.offerTimer = setTimeout(() => {
      entry.offerTimer = 0;
      if (entry.closed || !this.peers.has(entry.viewerId)) return;
      if (entry.state === 'connected') return;
      // Если соединение так и не поднялось, а сигнализация уже доступна —
      // пробуем начать согласование заново (новый peer + offer).
      if (this.ws && this.ws.isOpen) {
        if (attempt >= MAX_OFFER_ATTEMPTS) {
          entry.lastError = 'Зритель не ответил на предложение соединения (возможно, сеть или брандмауэр Windows блокируют WebRTC).';
          this.emit('state');
          return;
        }
        // Счётчик попыток переносится в новый peer, иначе он никогда не растёт.
        entry.offerAttempt = attempt + 1;
        this.startPeer(entry.viewerId, entry.name);
      } else {
        this.scheduleOfferTimeout(entry);
      }
    }, delay);
  }

  async onPeerAnswer(entry, sdp) {
    const pc = entry.pc;
    if (entry.closed || !pc) return;
    try {
      if (pc.signalingState !== 'have-local-offer') return;
      await pc.setRemoteDescription({ type: 'answer', sdp });
      this.recordRemoteSdp(entry, sdp);
      if (entry.offerTimer) { clearTimeout(entry.offerTimer); entry.offerTimer = 0; }
      const queued = entry.pendingRemoteIce.splice(0);
      for (const c of queued) await this.addRemoteIce(entry, c);
      entry.state = pcState(pc);
      entry.lastError = '';
      entry.restartAttempts = 0;
      this.emit('state');
    } catch (err) {
      entry.lastError = 'Не удалось принять ответ зрителя: ' + (err && err.message ? err.message : String(err));
      this.emit('state');
    }
  }

  /* Учитывает кандидатов, пришедших в SDP ответа, без двойного счёта
     с trickle-кандидатами (одинаковые строки пропускаем). */
  recordRemoteSdp(entry, sdp) {
    if (!entry || typeof sdp !== 'string' || !sdp) return;
    for (const raw of sdp.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('a=candidate:')) this.recordRemoteCandidate(entry, line.slice(2));
    }
  }

  recordRemoteCandidate(entry, candidate) {
    if (!entry || !candidate) return;
    const text = String(candidate).trim().replace(/^a=/, '');
    if (!text || entry.recvIceSeen.has(text) || entry.recvIceSeen.size >= 128) return;
    entry.recvIceSeen.add(text);
    addCandidateToCounts(entry.recvIce, text);
  }

  async onPeerRemoteIce(entry, candidate) {
    if (entry.closed) return;
    if (!candidate) return; // конец сбора кандидатов
    this.recordRemoteCandidate(entry, candidate);
    const pc = entry.pc;
    if (!pc || !pc.remoteDescription || pc.signalingState === 'have-local-offer') {
      if (entry.pendingRemoteIce.length < 64) entry.pendingRemoteIce.push(candidate);
      return;
    }
    await this.addRemoteIce(entry, candidate);
  }

  async addRemoteIce(entry, candidate) {
    // Удалённый кандидат приходит только строкой; sdpMid/sdpMLineIndex
    // подбираются по ice-ufrag из удалённого SDP (см. shared/webrtc/ice.js).
    try {
      await addRemoteIceCandidate(entry.pc, candidate);
    } catch { /* устаревший кандидат */ }
  }

  onPeerState(entry) {
    if (entry.closed || this.peers.get(entry.viewerId) !== entry) return;
    const pc = entry.pc;
    const st = pcState(pc);
    const changed = st !== entry.state;
    entry.state = st;
    if (st === 'connected') {
      entry.restartAttempts = 0;
      entry.lastError = '';
      if (entry.offerTimer) { clearTimeout(entry.offerTimer); entry.offerTimer = 0; }
      if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = 0; }
    } else if (st === 'disconnected') {
      if (!entry.disconnectTimer) {
        entry.disconnectTimer = setTimeout(() => {
          entry.disconnectTimer = 0;
          if (entry.closed) return;
          if (pcState(entry.pc) === 'disconnected') this.tryIceRestart(entry, 'disconnected');
          else if (pcState(entry.pc) === 'connected') this.emit('state');
        }, DISCONNECT_RESTART_MS);
      }
    } else if (st === 'failed') {
      if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = 0; }
      this.tryIceRestart(entry, 'failed');
    }
    if (changed) {
      if (st === 'connected') this.emit('toast', { text: `${entry.name || 'Зритель'} подключился — видео идёт напрямую (P2P).`, kind: 'ok' });
      if (st === 'failed') this.emit('toast', { text: `${entry.name || 'Зритель'}: соединение не установилось. Разрешите входящие подключения в брандмауэре Windows или проверьте сеть (WebRTC может блокироваться).`, kind: 'error' });
      this.emit('state');
    }
  }

  tryIceRestart(entry, cause) {
    if (entry.closed || !this.active || this.closing) return;
    const pc = entry.pc;
    if (!pc || pc.signalingState === 'closed') return;
    if (!this.ws || !this.ws.isOpen) return; // после восстановления сигнализации будет новый offer
    if (entry.iceTimer) return;
    if (entry.restartAttempts >= MAX_ICE_RESTARTS) {
      entry.lastError = 'Не удалось восстановить соединение со зрителем (' + cause + ', попыток: ' + entry.restartAttempts + ').';
      this.emit('state');
      return;
    }
    entry.restartAttempts++;
    const delay = cause === 'failed' ? 800 : 400;
    entry.iceTimer = setTimeout(() => {
      entry.iceTimer = 0;
      if (entry.closed || !this.active || this.closing) return;
      const cur = pcState(entry.pc);
      if (cur === 'connected' || cur === 'closed') return;
      if (entry.pc.signalingState !== 'stable') {
        // Идёт согласование — подождём и попробуем ещё раз.
        entry.restartAttempts = Math.max(0, entry.restartAttempts - 1);
        this.tryIceRestart(entry, cause);
        return;
      }
      this.lastError = '';
      this.sendOffer(entry, true);
      // Если после рестарта ICE соединение не оживёт, следующий таймаут попробует ещё раз.
      if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = 0; }
      entry.disconnectTimer = setTimeout(() => {
        entry.disconnectTimer = 0;
        if (!entry.closed && pcState(entry.pc) !== 'connected') {
          const st = pcState(entry.pc);
          if (st === 'disconnected' || st === 'failed') this.tryIceRestart(entry, st);
        }
      }, OFFER_TIMEOUT_MS);
    }, delay);
  }

  closePeer(viewerId) {
    const entry = this.peers.get(viewerId);
    if (!entry) return;
    this.peers.delete(viewerId);
    entry.closed = true;
    if (entry.iceTimer) clearTimeout(entry.iceTimer);
    if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
    if (entry.offerTimer) clearTimeout(entry.offerTimer);
    entry.iceTimer = entry.disconnectTimer = entry.offerTimer = 0;
    try { if (entry.dc) { entry.dc.onopen = entry.dc.onclose = entry.dc.onmessage = null; entry.dc.close(); } } catch { /* уже */ }
    try { if (entry.remoteMicCleanup) entry.remoteMicCleanup(); } catch { /* уже */ }
    try {
      if (entry.remoteAudio) { entry.remoteAudio.pause(); entry.remoteAudio.srcObject = null; }
    } catch { /* уже */ }
    entry.remoteAudio = null;
    entry.remoteMicTrack = null;
    entry.micLive = false;
    try {
      entry.pc.onicecandidate = entry.pc.onconnectionstatechange = entry.pc.oniceconnectionstatechange = null;
      entry.pc.close();
    } catch { /* уже */ }
  }

  /* ------------------------- Качество и DataChannel ------------------------- */

  onControlMessage(entry, msg) {
    if (entry.closed) return;
    if (msg.type === 'quality') {
      // В фиксированном режиме или при запрете смены качества зритель не
      // может менять профиль — честно сообщаем причину.
      if (this.qualityMode === 'fixed' || !this.allowViewerQuality) {
        this.sendControl(entry, buildQualityFailed(msg.profile || msg.height, 'disabled'));
        return;
      }
      entry.qualityChosen = true;
      entry.requestedProfile = msg.profile;
      this.applyPeerQuality(entry, msg.profile, { notify: true });
    }
    // hello — приветствие зрителя, отдельных действий не требует.
  }

  sendControl(entry, obj, force = false) {
    const dc = entry && entry.dc;
    if (!dc || dc.readyState !== 'open') return false;
    try { dc.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  async applyPeerQuality(entry, targetProfile, { notify = true, initial = false } = {}) {
    if (!entry || entry.closed || !entry.videoSender) return;
    const profile = normalizeProfile(targetProfile) || this.hostProfile();
    if (entry.qualityBusy) {
      // Пока идёт setParameters, храним только последний запрос.
      entry.qualityPending = { profile, notify: (entry.qualityPending ? entry.qualityPending.notify : false) || notify };
      return;
    }
    entry.qualityBusy = true;
    try {
      await this.applyPeerQualityNow(entry, profile, notify);
      while (entry.qualityPending && !entry.closed) {
        const next = entry.qualityPending;
        entry.qualityPending = null;
        await this.applyPeerQualityNow(entry, next.profile, next.notify);
      }
    } finally {
      entry.qualityBusy = false;
    }
    void initial;
  }

  /* Применить профиль к отправителю конкретного зрителя.
     Никогда не меняет общую видеодорожку: только RTCRtpSender.setParameters.
     Разделяет «параметры приняты» и «фактическое качество достигнуто». */
  async applyPeerQualityNow(entry, profileInput, notify) {
    const profile = normalizeProfile(profileInput) || this.hostProfile();
    const baseH = this.baseHeight || 1080;
    const baseW = this.baseWidth || 1920;
    const effHeight = Math.min(profile.height, baseH);
    const effFps = Math.min(profile.fps, this.fpsCap || 60);
    const scale = Math.max(1, baseH / effHeight);
    const label = resolutionLabel(effHeight);

    // Битрейт: профиль, ограниченный максимумом ведущего и бюджетом
    // исходящей скорости (если он известен).
    let bitrate = profile.bitrate;
    if (this.maxBitrate > 0) bitrate = Math.min(bitrate, this.maxBitrate);
    // Только собственный бюджет этого зрителя. Никакого деления общего
    // минимума оценок: медленный зритель не влияет на остальных.
    const budget = this.videoBudgetFor(entry);
    const allocation = budget.allocations.find((a) => a.viewerId === entry.viewerId);
    if (allocation && allocation.allocated > 0 && allocation.allocated < bitrate) {
      bitrate = Math.max(MIN_BITRATE, Math.round(allocation.allocated));
    }

    const fail = (reason) => {
      entry.lastError = 'Не удалось применить качество ' + label + ': ' + (QUALITY_FAIL_TEXT[reason] || reason);
      entry.limitReason = reason;
      if (notify) this.sendControl(entry, buildQualityFailed(profile, reason, label));
      if (!notify && !entry.dcOpen) entry.pendingNotifyQuality = profile;
      this.emit('state');
    };

    let r;
    try {
      r = await setSenderParams(entry.videoSender, {
        bitrate,
        fps: effFps,
        scale,
        degradation: degradationFor(this.contentHint),
      });
    } catch {
      fail('rejected');
      return;
    }

    const accepted = r.accepted.bitrate && r.accepted.fps && r.accepted.scale;
    if (!accepted) {
      // Индивидуальное масштабирование недоступно — НЕ трогаем общую
      // видеодорожку, а честно сообщаем об ограничении.
      const reason = !r.accepted.scale ? 'unsupported' : (!r.accepted.fps ? 'fps' : 'bitrate');
      fail(reason);
      return;
    }

    entry.qualityHeight = profile.height;
    entry.qualityLabel = label;
    entry.appliedProfile = { height: effHeight, fps: effFps, bitrate, contentHint: profile.contentHint };
    entry.appliedAt = Date.now();
    entry.measuredOk = false;
    entry.qualityState = 'accepted';
    entry.qualityGoodStreak = 0;
    entry.qualityBadStreak = 0;
    entry.limitReason = '';
    entry.lastError = '';
    if (notify) {
      this.sendControl(entry, buildQualityApplied(profile, { stage: 'params', label }));
    } else if (!entry.dcOpen) {
      entry.pendingNotifyQuality = profile;
    }
    this.emit('state');
  }

  /* Проверка фактического качества по статистике кодировщика.

     Состояния (entry.qualityState):
       'requested'   — профиль запрошен;
       'accepted'    — параметры кодировщика приняты браузером;
       'confirmed'   — фактическое качество подтверждено статистикой;
       'limited-hw'  — ограничено оборудованием (CPU/кодировщик);
       'limited-net' — ограничено сетью;
       'unknown'     — результат неизвестен (нет статистики).

     Измеряем за несколько интервалов подряд, чтобы кратковременная
     просадка не превращалась в ложный вердикт. */
  verifyPeerQuality(entry) {
    if (!entry || entry.closed || !entry.appliedProfile) return;
    if (entry.qualityState === 'confirmed' || entry.qualityState === 'limited-hw' || entry.qualityState === 'limited-net') return;
    const s = entry.lastStats;
    if (!s || !s.width) return;
    if (Date.now() - entry.appliedAt < 2200) return; // даём кодировщику устояться

    const target = entry.appliedProfile;
    const hOk = s.height <= target.height + 2 && s.height >= Math.max(2, target.height - 2);
    const fpsKnown = Number.isFinite(s.fps) && s.fps > 0;
    // Без данных о FPS качество НЕ считаем достигнутым.
    const fpsOk = fpsKnown && s.fps >= target.fps * 0.85;

    if (hOk && fpsOk) {
      entry.qualityGoodStreak = (entry.qualityGoodStreak || 0) + 1;
      entry.qualityBadStreak = 0;
      if (entry.qualityGoodStreak >= 2) {
        entry.qualityState = 'confirmed';
        entry.measuredOk = true;
        entry.limitReason = '';
        entry.lastError = '';
        this.sendControl(entry, buildQualityApplied(target, {
          stage: 'measured',
          label: resolutionLabel(target.height),
          actual: { width: s.width, height: s.height, fps: s.fps, bitrate: s.bitrateMbps * 1e6 },
        }));
        this.emit('state');
      }
      return;
    }

    entry.qualityBadStreak = (entry.qualityBadStreak || 0) + 1;
    entry.qualityGoodStreak = 0;
    if (entry.qualityBadStreak < 3) return; // ждём несколько интервалов

    // Причина: оборудование или сеть.
    const lim = s.qualityLimitationReason || '';
    const netLimited = lim === 'bandwidth' || (Number.isFinite(s.lossPct) && s.lossPct > 5);
    const hwLimited = lim === 'cpu' || lim === 'other' || !netLimited;
    entry.qualityState = netLimited ? 'limited-net' : (hwLimited ? 'limited-hw' : 'unknown');
    entry.measuredOk = true;
    const reason = !hOk ? 'resolution' : (netLimited ? 'bitrate' : 'fps');
    entry.limitReason = reason;
    entry.lastError = 'Качество ' + resolutionLabel(target.height) + ' не достигнуто: ' + (QUALITY_FAIL_TEXT[reason] || reason);
    this.sendControl(entry, buildQualityFailed(target, reason, resolutionLabel(target.height)));
    this.emit('state');
  }

  /* Бюджет исходящей скорости.

     Возвращает объект с явным состоянием:
       { state: 'unknown' }      — оценка недоступна (ограничений не вводим);
       { state: 'sufficient', perViewer, total } — хватает;
       { state: 'insufficient', perViewer, total } — не хватает, есть сколько;
       { state: 'zero', perViewer: 0, total: 0 } — доступного бюджета нет.

     availableOutgoingBitrate одного PeerConnection — это оценка WebRTC для
     конкретного соединения, а не точная пропускная способность интерфейса.
     Поэтому берём минимум по соединениям и дополняем фактической
     исходящей статистикой. */
  videoBudgetFor(entry) {
    void entry;
    const peers = [...this.peers.values()].filter((e) => !e.closed && e.state === 'connected');
    return computeOutboundBudget(peers.map((e) => ({
      viewerId: e.viewerId,
      availableOutgoingBitrate: e.lastStats ? e.lastStats.availableOutgoingBitrate : null,
      bitrateMbps: e.lastStats ? e.lastStats.bitrateMbps : 0,
      appliedBitrate: e.appliedProfile ? e.appliedProfile.bitrate : 0,
      requestedBitrate: e.requestedProfile
        ? e.requestedProfile.bitrate
        : (e.appliedProfile ? e.appliedProfile.bitrate : 0),
      // Аудиорезерв только при реальной передаче.
      sendingVoice: !!this.micTrack,
      sendingScreenAudio: !!this.screenAudioTrack,
    })), {
      totalUplinkBps: this.maxUplinkBps,
      voiceBitrate: VOICE_BITRATE,
      screenAudioBitrate: SCREEN_AUDIO_MAX_BITRATE,
    });
  }

  /* Пересчёт бюджета по статистике: если суммарные запросы зрителей
     превышают исходящую скорость — в авторежиме снижаем битрейт, в
     фиксированном предупреждаем ведущего. Предупреждение НЕ очищается,
     пока скорость действительно недостаточна. */
  rebalanceBudget() {
    const peers = [...this.peers.values()].filter((e) => !e.closed && e.state === 'connected' && e.appliedProfile);
    if (peers.length === 0) { this.budgetNote = ''; this.budgetState = 'unknown'; return; }
    const b = this.videoBudgetFor();
    this.budgetState = b.state;
    this.availableOutgoingBps = b.source === 'unknown' ? null : b.estimate;
    if (b.state === 'zero') {
      this.budgetNote = 'Нет доступной исходящей скорости для видео (' + peers.length + ' зрит.).';
    } else if (b.state === 'insufficient') {
      this.budgetNote = this.qualityMode === 'fixed'
        ? 'Выбранное качество превышает исходящую скорость для ' + peers.length + ' зрит.'
        : 'Битрейт одного из соединений ограничен его собственной скоростью.';
    } else {
      this.budgetNote = '';
    }

    for (const alloc of b.allocations) {
      const entry = this.peers.get(alloc.viewerId);
      if (!entry || entry.closed || !entry.appliedProfile) continue;
      const current = entry.appliedProfile.bitrate || 0;
      const wanted = alloc.requested || current;
      // Плавное снижение и восстановление: шагами, без скачков.
      let next = current;
      if (alloc.allocated > 0 && alloc.allocated < current * 0.98) {
        next = Math.max(MIN_BITRATE, Math.round((current + alloc.allocated) / 2));
      } else if (b.state === 'sufficient' && current < wanted * 0.95) {
        next = Math.min(wanted, Math.round(current * 1.15) + MIN_BITRATE);
      }
      if (next !== current) {
        entry.appliedProfile = { ...entry.appliedProfile, bitrate: next };
        this.applyPeerQuality(entry, entry.appliedProfile, { notify: false });
      }
    }
  }

  /* ------------------------- Статистика (getStats) ------------------------- */

  startStatsPolling() {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => { this.pollStats(); }, 1000);
  }

  stopStatsPolling() {
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = 0; }
    this.statsBusy = false;
  }

  async pollStats() {
    if (this.statsBusy || !this.active || this.closing) return;
    // Свёрнутое окно НЕ останавливает статистику: без неё не работают
    // адаптация битрейта, проверка соединения и восстановление.
    const active = [...this.peers.values()].filter((e) => !e.closed && e.pc &&
      ['connected', 'connecting', 'new', 'disconnected'].includes(e.state));
    if (active.length === 0) return;
    this.statsBusy = true;
    try {
      let changed = false;
      for (const entry of active) {
        if (entry.closed) continue;
        const s = await this.collectPeerStats(entry);
        if (s) {
          entry.lastStats = s;
          changed = true;
          this.verifyPeerQuality(entry);
          this.updateViewerMicStatus(entry);
        }
      }
      // Оценка исходящей скорости: берём минимум по соединениям.
      let minOut = null;
      for (const entry of active) {
        const v = entry.lastStats && entry.lastStats.availableOutgoingBitrate;
        if (Number.isFinite(v) && v > 0) minOut = minOut == null ? v : Math.min(minOut, v);
      }
      if (minOut != null) this.availableOutgoingBps = minOut;
      if (changed) this.rebalanceBudget();
      // Переактивации и ошибки WASAPI-захвата (смена устройства вывода).
      if (this.screenAudioInfo && this.screenAudioInfo.active) {
        try {
          const st = await systemAudioStatus();
          if (st) {
            this.screenAudioInfo.reconnects = Number(st.reconnects) || 0;
            if (st.error) this.screenAudioInfo.error = st.error;
            else if (this.screenAudioInfo.active && this.screenAudioInfo.reconnects === 0) this.screenAudioInfo.error = '';
          }
        } catch { /* необязательно */ }
      }
      if (changed && this.active) this.emit('diag', this.getDiagnostics());
    } catch { /* статистика необязательна */ } finally {
      this.statsBusy = false;
    }
  }

  async collectPeerStats(entry) {
    const pc = entry.pc;
    if (!pc) return null;
    let report;
    try { report = await pc.getStats(); } catch { return null; }
    if (entry.closed) return null;
    const now = performance.now();
    const byId = new Map();
    let outVideo = null, remoteInbound = null, pair = null;
    // Входящий звук на mic-линии = микрофон зрителя (системный звук идёт
    // только от ведущего, входящих аудиопотоков больше нет).
    const micMid = entry.micTr && entry.micTr.mid != null ? String(entry.micTr.mid) : '';
    const micTrackId = entry.remoteMicTrack && entry.remoteMicTrack.id ? String(entry.remoteMicTrack.id) : '';
    const inboundAudio = [];
    report.forEach((r) => {
      byId.set(r.id, r);
      if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) outVideo = r;
      if (r.type === 'remote-inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) remoteInbound = r;
      if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) inboundAudio.push(r);
      if (r.type === 'candidate-pair' && r.state === 'succeeded') {
        if (r.selected || r.nominated) pair = r;
        else if (!pair) pair = r;
      }
    });
    let viewerMicBytes = 0;
    for (const r of inboundAudio) {
      const matchMid = micMid && r.mid != null && String(r.mid) === micMid;
      const matchTrack = micTrackId && r.trackIdentifier === micTrackId;
      if (matchMid || matchTrack) viewerMicBytes += Number(r.bytesReceived) || 0;
    }
    if (!viewerMicBytes && inboundAudio.length === 1 && !micMid) {
      viewerMicBytes = Number(inboundAudio[0].bytesReceived) || 0;
    }
    entry.viewerMicBytes = viewerMicBytes;
    const out = {
      ts: now, width: 0, height: 0, resolution: '', fps: 0, bitrateMbps: 0,
      rttMs: null, jitterMs: null, lossPct: 0, framesEncoded: 0, codec: '', path: '',
      localType: '', remoteType: '', availableOutgoingBitrate: null,
      qualityLimitationReason: '', framesDropped: 0, viewerMicBytes, encodeMs: null,
    };
    if (outVideo) {
      if (typeof outVideo.qualityLimitationReason === 'string') out.qualityLimitationReason = outVideo.qualityLimitationReason;
      out.framesDropped = Number(outVideo.framesDropped) || 0;
      out.width = Number(outVideo.frameWidth) || 0;
      out.height = Number(outVideo.frameHeight) || 0;
      out.resolution = out.width && out.height ? `${out.width}×${out.height}` : '';
      out.framesEncoded = Number(outVideo.framesEncoded) || 0;
      if (outVideo.codecId) {
        const c = byId.get(outVideo.codecId);
        if (c && c.mimeType) out.codec = c.mimeType.replace(/^video\//i, '').toUpperCase();
      }
      const prev = entry.prevStats;
      if (prev && now > prev.ts) {
        const dt = (now - prev.ts) / 1000;
        const dBytes = (Number(outVideo.bytesSent) || 0) - prev.bytesSent;
        const dFrames = out.framesEncoded - prev.framesEncoded;
        if (dt > 0.2 && dBytes >= 0) out.bitrateMbps = (dBytes * 8) / dt / 1e6;
        if (dt > 0.2 && dFrames >= 0) out.fps = dFrames / dt;
        // Среднее время кодирования кадра: 1000 * d(totalEncodeTime) / d(framesEncoded).
        const encTime = Number(outVideo.totalEncodeTime);
        if (Number.isFinite(encTime) && Number.isFinite(prev.encodeTime) && prev.framesEncoded != null) {
          const dT = encTime - prev.encodeTime;
          if (dFrames > 0 && dT >= 0) out.encodeMs = Math.round((1000 * dT / dFrames) * 10) / 10;
        }
      }
      if (!out.fps && Number(outVideo.framesPerSecond) > 0) out.fps = Number(outVideo.framesPerSecond);
      entry.prevStats = {
        ts: now, bytesSent: Number(outVideo.bytesSent) || 0, framesEncoded: out.framesEncoded,
        encodeTime: Number.isFinite(Number(outVideo.totalEncodeTime)) ? Number(outVideo.totalEncodeTime) : null,
      };
    }
    if (remoteInbound) {
      if (Number.isFinite(remoteInbound.roundTripTime)) out.rttMs = Math.round(remoteInbound.roundTripTime * 1000);
      if (Number.isFinite(remoteInbound.jitter)) out.jitterMs = Math.round(remoteInbound.jitter * 1000);
      if (Number.isFinite(remoteInbound.fractionLost)) out.lossPct = Math.max(0, Math.min(100, remoteInbound.fractionLost * 100));
    }
    if (pair) {
      if (out.rttMs == null && Number.isFinite(pair.currentRoundTripTime)) out.rttMs = Math.round(pair.currentRoundTripTime * 1000);
      if (Number.isFinite(pair.availableOutgoingBitrate)) out.availableOutgoingBitrate = pair.availableOutgoingBitrate;
      const lc = byId.get(pair.localCandidateId);
      const rc = byId.get(pair.remoteCandidateId);
      if (lc || rc) {
        const lt = lc && lc.candidateType ? lc.candidateType : '?';
        const rt = rc && rc.candidateType ? rc.candidateType : '?';
        out.localType = lt;
        out.remoteType = rt;
        out.path = (lt === 'relay' || rt === 'relay') ? 'TURN' : 'P2P';
      }
    }
    out.qualityLabel = entry.qualityLabel || '';
    return out;
  }

  /* Подтверждение зрителю, что его микрофон реально доходит до ведущего:
     смотрим на прирост bytesReceived в inbound-rtp mic-линии. Пока байты
     не пришли, live = false — зритель не показывает «передаётся» раньше времени. */
  updateViewerMicStatus(entry) {
    if (entry.closed || !entry.micTr) return;
    const bytes = Number(entry.viewerMicBytes) || 0;
    const now = Date.now();
    if (bytes > entry.viewerMicBytesPrev) entry.viewerMicActiveAt = now;
    entry.viewerMicBytesPrev = bytes;
    const live = entry.viewerMicActiveAt > 0 && (now - entry.viewerMicActiveAt) <= 3000;
    const changed = entry.micLive !== live;
    entry.micLive = live;
    const due = changed || entry.viewerMicLastLive !== live || (now - entry.viewerMicLastSentAt) >= 2000;
    if (due && this.sendControl(entry, buildMicStatus({ live, bytes }))) {
      entry.viewerMicLastSentAt = now;
      entry.viewerMicLastLive = live;
    }
    if (changed) this.emit('state');
  }

  /* ------------------------- Очистка ------------------------- */

  cleanupLocal() {
    this.stopStatsPolling();
    this.stopProgressTicker();
    this.clearStartupWatchdog();
    this.signalAuthorized = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = 0; }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.disconnect(); } catch { /* уже */ }
    }
    for (const id of [...this.peers.keys()]) this.closePeer(id);
    this.peers.clear();
    this.roster.clear();
    if (this.videoTrack) {
      try { this.videoTrack.removeEventListener('ended', this.onCaptureEnded); } catch { /* уже */ }
    }
    this.destroyMicMixer();
    this.micRawTrack = null;
    stopStream(this.micStream);
    stopStream(this.captureStream);
    const cap = this.audioCapture;
    this.audioCapture = null;
    if (cap) { try { const p = cap.stop(); if (p && p.catch) p.catch(() => {}); } catch { /* уже */ } }
    if (this.screenAudioTrack) { try { this.screenAudioTrack.stop(); } catch { /* уже */ } }
    this.captureStream = null;
    this.videoTrack = null;
    this.screenAudioTrack = null;
    this.screenAudioInfo = null;
    this.micStream = null;
    this.micTrack = null;
    this.captureInfo = null;
    this.room = null;
    this.inviteUrl = '';
    this.paused = false;
    this.active = false;
    this.starting = false;
    this.signalState = 'idle';
    this.signalFatal = false;
    this.reconnectAttempt = 0;
    // closing сбрасываем в конце stop(); для finishByServer он уже выставлен.
  }
}

/* Метка msid для аудиоотправителя. В Chromium/WebView2 нет стандартного
   setStreamIds (есть только setStreams), поэтому:
     1) если движок умеет setStreamIds — ставим метку kadr-viewer-mic /
        kadr-system-audio, зритель найдёт линию по a=msid;
     2) иначе даём отправителю MediaStream (msid перестаёт быть «-»), а
        зритель находит mic-линию по направлению sendrecv в offer.
   В любом случае маршрутизация не зависит от наличия нестандартного API. */
function tagAudioSender(sender, streamId) {
  if (!sender) return;
  try {
    if (typeof sender.setStreamIds === 'function') { sender.setStreamIds([streamId]); return; }
    if (typeof sender.setStreams === 'function' && typeof MediaStream === 'function') {
      sender.setStreams(new MediaStream());
    }
  } catch { /* метка необязательна */ }
}

function peerStateLabel(state) {
  switch (state) {
    case 'connected': return 'подключён';
    case 'connecting': return 'соединяется…';
    case 'new': return 'ждёт ответа…';
    case 'disconnected': return 'связь прервалась, восстанавливаем…';
    case 'failed': return 'ошибка соединения, перезапуск…';
    case 'closed': return 'закрыт';
    default: return 'ожидает';
  }
}
