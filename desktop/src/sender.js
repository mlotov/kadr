/* Отправитель (хост) Screen Share Desktop.
   Одна комната, один захваченный поток и отдельное RTCPeerConnection на
   каждого зрителя (чистый P2P: видео и звук идут напрямую, сервер
   сигнализации передаёт только SDP/ICE и управляющие сообщения).
   Здесь же — восстановление сигнализации, ICE restart, адаптация
   качества по запросу зрителя и сбор статистики. */

import {
  DEFAULT_STUN, QUALITIES, LIMITS, PROTOCOL_VERSION,
  qualityByHeight, labelForHeight, ERROR_MESSAGES,
  VOICE_BITRATE, SCREEN_AUDIO_MAX_BITRATE,
} from '../shared/constants/index.js';
import {
  SignalingSocket, buildAuthHost, buildOffer, buildIce, buildEnd, buildKick, buildApiUrl, buildRoomSettings,
} from '../shared/protocol/signaling.js';
import {
  parseControlMessage, buildQualityApplied, buildQualityFailed, buildStreamEnded, buildHello,
} from '../shared/protocol/control.js';
import { buildInviteUrl, isValidRoomId, isValidToken } from '../shared/protocol/invite.js';
import { normalizeSignalingBase } from '../shared/protocol/signaling.js';
import { normalizeBaseUrl } from '../shared/protocol/invite.js';
import {
  addRemoteIceCandidate, addCandidateToCounts, formatCandidateCounts,
} from '../shared/webrtc/ice.js';
import { validateSettings } from './settings.js';
import { acquireDisplay, acquireMic } from './capture.js';
import {
  pcState, preferH264, preferOpus, setSenderParams, tuneAudioSender, stopStream, explainCaptureError,
} from './rtc-utils.js';

const FETCH_TIMEOUT_MS = 15000;
const OFFER_TIMEOUT_MS = 22000;
const DISCONNECT_RESTART_MS = 6000;
const MAX_ICE_RESTARTS = 5;
const MAX_SIGNAL_RECONNECTS = 8;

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
  constructor({ emit, getSettings, getSources }) {
    this.emit = emit || (() => {});
    this.getSettings = getSettings || (() => ({}));
    this.getSources = getSources || (() => []);

    this.active = false;
    this.starting = false;
    this.closing = false;
    this.signalState = 'idle'; // idle | connecting | open | reconnecting | closed
    this.signalFatal = false;
    this.lastError = '';
    this.status = { text: '', kind: 'idle' };

    this.sigBase = '';
    this.viewerBase = '';
    this.room = null;
    this.inviteUrl = '';
    this.qualityHeight = 1080;
    this.fpsCap = 60;
    this.viewerMicEnabled = true;

    this.captureStream = null;
    this.videoTrack = null;
    this.screenAudioTrack = null;
    this.micStream = null;
    this.micTrack = null;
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
    this.lastError = '';
    this.reconnectAttempt = 0;
    this.qualityHeight = qualityByHeight(settings.qualityHeight) ? settings.qualityHeight : 1080;
    this.fpsCap = [15, 24, 30, 60].includes(settings.fpsCap) ? settings.fpsCap : 60;
    this.viewerMicEnabled = settings.viewerMicEnabled !== false;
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
        systemAudio: settings.systemAudio !== false,
      });
    } catch (err) {
      this.starting = false;
      const name = err && err.name ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        this.setStatus('Вы не выбрали экран. Нажмите «Начать трансляцию» и выберите источник снова.', 'idle');
        this.emit('state');
        return { ok: false, error: 'cancelled' };
      }
      const text = explainCaptureError(err);
      this.lastError = text;
      this.starting = false;
      this.setStatus(text, 'error');
      this.emit('state');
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

    // 2. Микрофон (необязателен: без него трансляция всё равно идёт).
    let micNote = 'Микрофон выключен.';
    if (settings.micEnabled) {
      const mic = await acquireMic(settings.micDeviceId);
      if (mic.stream) {
        this.micStream = mic.stream;
        this.micTrack = mic.stream.getAudioTracks()[0];
        micNote = 'Микрофон: ' + (this.micTrack.label || 'включён');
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

    // 3. Комната на сервере сигнализации.
    this.setStatus('Создаём комнату…', 'work');
    this.emit('state');
    let created;
    try {
      created = await this.apiCreateRoom(settings);
    } catch (err) {
      this.starting = false;
      this.cleanupLocal();
      this.lastError = err.message || String(err);
      this.setStatus(this.lastError, 'error');
      this.emit('state');
      return { ok: false, error: this.lastError };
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
    const wsOpen = !!(this.ws && this.ws.isOpen);
    this.closing = true;

    // Зрители по DataChannel узнают о конце сразу; сервер продублирует room-closed.
    for (const entry of this.peers.values()) this.sendControl(entry, buildStreamEnded(), true);
    if (wasActive && room) {
      if (wsOpen && this.ws) this.ws.send(buildEnd());
      else if (!wsOpen) { try { await this.apiCloseRoom(room.roomId, room.hostToken); } catch { /* комната закроется по таймауту */ } }
    }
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

  /* Ручной выбор качества отправителем: применяется ко всем зрителям и
     становится качеством по умолчанию для новых. */
  setQuality(height) {
    const q = qualityByHeight(height);
    if (!q) return false;
    this.qualityHeight = q.height;
    for (const entry of this.peers.values()) this.applyPeerQuality(entry, q.height, { notify: true });
    this.emit('state');
    return true;
  }

  /* Ограничение частоты кадров на ходу: применяется к захвату и всем
     зрителям без остановки трансляции. */
  setFpsCap(fps) {
    const f = [15, 24, 30, 60].includes(Number(fps)) ? Number(fps) : this.fpsCap;
    this.fpsCap = f;
    if (!this.active) return true;
    if (this.videoTrack) {
      try { this.videoTrack.applyConstraints({ frameRate: { ideal: f, max: f } }).catch(() => {}); } catch { /* необязательно */ }
    }
    for (const entry of this.peers.values()) {
      if (!entry.closed) this.applyPeerQuality(entry, entry.qualityHeight || this.qualityHeight, { notify: false });
    }
    this.emit('state');
    return true;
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

  /* Сменить экран/окно во время трансляции: новый поток сразу встаёт
     во все соединения через replaceTrack, без пересогласования. */
  async switchSource({ systemAudio } = {}) {
    if (!this.active || this.closing || !this.videoTrack) return { ok: false, error: 'Трансляция не запущена' };
    const settings = this.getSettings() || {};
    const useSystemAudio = systemAudio === undefined ? settings.systemAudio !== false : !!systemAudio;
    const source = (this.getSources() || []).find((s) => s.id === settings.sourceId) || null;
    let display;
    try {
      display = await acquireDisplay({
        source,
        fps: this.fpsCap,
        qualityHeight: this.qualityHeight,
        systemAudio: useSystemAudio,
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
    this.captureStream = newStream;
    this.videoTrack = newTrack;
    this.screenAudioTrack = display.screenAudioTrack || null;
    const s = display.settings || {};
    this.baseWidth = Math.round(s.width || newTrack.getSettings().width || 1920);
    this.baseHeight = Math.round(s.height || newTrack.getSettings().height || 1080);
    this.baseFps = Math.round(s.frameRate || this.fpsCap) || this.fpsCap;
    try { if (oldTrack) oldTrack.removeEventListener('ended', this.onCaptureEnded); } catch { /* уже */ }
    newTrack.addEventListener('ended', this.onCaptureEnded);

    for (const entry of this.peers.values()) {
      if (entry.closed) continue;
      try { if (entry.videoSender) await entry.videoSender.replaceTrack(newTrack); } catch { /* попробуем дальше */ }
      try { if (entry.screenAudioSender) await entry.screenAudioSender.replaceTrack(this.screenAudioTrack); } catch { /* звук необязателен */ }
      if (this.screenAudioTrack) tuneAudioSender(entry.screenAudioSender, SCREEN_AUDIO_MAX_BITRATE);
      this.applyPeerQuality(entry, entry.qualityHeight || this.qualityHeight, { notify: false });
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
      hasScreenAudio: !!this.screenAudioTrack,
    };
    this.emit('toast', { text: 'Источник показа обновлён.', kind: 'ok' });
    this.emit('state');
    return { ok: true };
  }

  /* Микрофон отправителя на ходу: включение, выключение, смена устройства. */
  async setMicEnabled(enabled) {
    const want = !!enabled;
    if (!this.active || this.closing) return { ok: false, error: 'Трансляция не запущена' };
    if (!want) {
      const old = this.micStream;
      this.micStream = null;
      this.micTrack = null;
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
    const mic = await acquireMic(settings.micDeviceId);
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
    this.micTrack = track;
    for (const entry of this.peers.values()) {
      if (entry.closed || !entry.micSender) continue;
      try {
        await entry.micSender.replaceTrack(track);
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

  /* Звук системы на ходу: выключить можно сразу, включение требует
     нового выбора источника (системный диалог захвата). */
  async setSystemAudio(enabled) {
    const want = !!enabled;
    if (!this.active || this.closing) return { ok: true };
    if (!want) {
      const old = this.screenAudioTrack;
      this.screenAudioTrack = null;
      for (const entry of this.peers.values()) {
        if (entry.closed || !entry.screenAudioSender) continue;
        try { await entry.screenAudioSender.replaceTrack(null); } catch { /* уже */ }
      }
      if (old) { try { old.stop(); } catch { /* уже */ } }
      if (this.captureInfo) this.captureInfo.hasScreenAudio = false;
      this.emit('state');
      return { ok: true };
    }
    if (this.screenAudioTrack) return { ok: true };
    return await this.switchSource({ systemAudio: true });
  }

  /* Включить или выключить звук микрофонов зрителей у отправителя. */
  setViewerMicEnabled(enabled) {
    this.viewerMicEnabled = enabled !== false;
    for (const entry of this.peers.values()) {
      if (entry.remoteAudio) {
        try { entry.remoteAudio.muted = !this.viewerMicEnabled; } catch { /* уже */ }
      }
    }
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
        stats: e && e.lastStats ? e.lastStats : null,
        iceRestarts: e ? e.iceRestarts : 0,
        iceSent: e ? formatCandidateCounts(e.sentIce) : '',
        iceRecv: e ? formatCandidateCounts(e.recvIce) : '',
        iceErrors: e ? e.iceErrors : 0,
        mic: !!(e && e.micLive),
      });
    }
    const order = { connected: 0, connecting: 1, new: 2 };
    out.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9));
    return out;
  }

  getDiagnostics() {
    const peers = [...this.peers.values()];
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
    return {
      roomState,
      signalState: this.signalState,
      webrtcState: primary ? primary.state : '',
      resolution: s && s.resolution ? s.resolution : '',
      fps: s && s.width ? Math.round(s.fps) : null,
      bitrateMbps: s ? s.bitrateMbps : null,
      rttMs: s ? s.rttMs : null,
      jitterMs: s ? s.jitterMs : null,
      lossPct: s ? s.lossPct : null,
      path: s && s.path ? s.path : '',
      localType: s ? s.localType : '',
      remoteType: s ? s.remoteType : '',
      codec: s && s.codec ? s.codec : '',
      qualityLabel: primary ? primary.qualityLabel : '',
      iceSent: primary ? formatCandidateCounts(primary.sentIce) : '',
      iceRecv: primary ? formatCandidateCounts(primary.recvIce) : '',
      iceErrors: primary ? primary.iceErrors : 0,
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

  /* ------------------------- Сигнализация (WebSocket) ------------------------- */

  connectSignaling() {
    if (!this.active || this.closing || !this.room) return;
    this.signalState = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting';
    this.emit('state');
    const sock = new SignalingSocket({
      baseUrl: this.sigBase,
      roomId: this.room.roomId,
      onMessage: (msg) => this.onSignalMessage(sock, msg),
      onClose: (info) => this.onSignalClose(sock, info),
      onError: () => { /* закрытие придёт следом */ },
    });
    this.ws = sock;
    try {
      sock.connect(buildAuthHost(this.room.roomId, this.room.hostToken));
    } catch (err) {
      this.lastError = 'Не удалось подключиться к серверу сигнализации: ' + (err && err.message ? err.message : String(err));
      this.ws = null;
      this.scheduleSignalReconnect();
    }
  }

  scheduleSignalReconnect() {
    if (!this.active || this.closing || this.signalFatal) return;
    if (this.reconnectAttempt >= MAX_SIGNAL_RECONNECTS) {
      this.finishByServer('Связь с сервером сигнализации потеряна', 'Не удалось восстановить соединение с сервером. Трансляция остановлена — начните её заново.');
      return;
    }
    this.signalState = 'reconnecting';
    this.reconnectAttempt++;
    const delay = Math.min(8000, 500 * Math.pow(2, Math.min(this.reconnectAttempt - 1, 4))) + Math.floor(Math.random() * 300);
    this.setStatus(`Связь с сервером потеряна. Переподключаемся (попытка ${this.reconnectAttempt})…`, 'work');
    this.emit('state');
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = 0;
      if (!this.active || this.closing) return;
      this.connectSignaling();
    }, delay);
  }

  onSignalClose(sock, info) {
    if (this.ws !== sock) return;
    this.ws = null;
    if (this.closing || !this.active || info.byUs) return;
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
        if (msg.role !== 'host') return;
        this.reconnectAttempt = 0;
        this.signalState = 'open';
        this.lastError = '';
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
    const fatal = ['room-not-found', 'room-expired', 'room-closed', 'unauthorized', 'invalid-room'].includes(msg.code);
    if (fatal) {
      this.signalFatal = true;
      if (msg.code === 'room-expired' || msg.code === 'room-not-found' || msg.code === 'room-closed') {
        this.finishByServer('Комната закрыта', msg.code === 'room-expired'
          ? 'Срок действия комнаты истёк. Начните новую трансляцию.'
          : 'Сервер закрыл комнату (истёк срок или не было связи дольше допустимого). Начните трансляцию заново.');
      } else {
        this.finishByServer('Сервер отклонил подключение', msg.message || ERROR_MESSAGES.unauthorized || 'Начните трансляцию заново.');
      }
      return;
    }
    if (msg.code === 'too-fast' || msg.code === 'message-too-large' || msg.code === 'bad-request') {
      this.lastError = msg.message || ERROR_MESSAGES[msg.code] || 'Ошибка сигнализации';
      this.emit('state');
    }
    // viewer-offline — зритель уже отключился, это нормальная ситуация.
  }

  /* Сервер окончательно закрыл комнату (срок, простой, ошибка). */
  finishByServer(title, text) {
    if (this.closing) return;
    this.closing = true;
    if (this.ws) { const old = this.ws; this.ws = null; old.disconnect(); }
    this.cleanupLocal();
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
        iceServers: DEFAULT_STUN.map((x) => ({ urls: x.urls })),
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
      qualityBusy: false, qualityPending: null, pendingNotifyQuality: null,
      lastStats: null, prevStats: null, lastError: '',
      iceRestarts: 0, restartAttempts: 0, iceTimer: 0, disconnectTimer: 0, offerTimer: 0,
      videoSender: null, micSender: null, screenAudioSender: null,
      micTr: null, screenAudioTr: null,
      viewerMicTr: null, remoteMicTrack: null, remoteAudio: null, remoteMicCleanup: null, micLive: false,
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
      if (entry.pendingNotifyQuality !== null) {
        const h = entry.pendingNotifyQuality;
        entry.pendingNotifyQuality = null;
        this.applyPeerQuality(entry, h, { notify: true });
      }
    };
    dc.onclose = () => { entry.dcOpen = false; };
    dc.onmessage = (ev) => {
      const msg = parseControlMessage(typeof ev.data === 'string' ? ev.data : '');
      if (msg) this.onControlMessage(entry, msg);
    };

    try {
      entry.videoSender = pc.addTrack(this.videoTrack, this.captureStream);
      // Дорожки микрофона и звука системы создаём всегда (sendonly):
      // так их можно включать, выключать и менять на ходу через
      // replaceTrack, без повторного согласования.
      entry.micTr = pc.addTransceiver('audio', { direction: 'sendonly' });
      entry.micSender = entry.micTr.sender;
      if (entry.micSender && this.micTrack) {
        entry.micSender.replaceTrack(this.micTrack).then(() => tuneAudioSender(entry.micSender, VOICE_BITRATE)).catch(() => {});
      }
      entry.screenAudioTr = pc.addTransceiver('audio', { direction: 'sendonly' });
      entry.screenAudioSender = entry.screenAudioTr.sender;
      if (entry.screenAudioSender && this.screenAudioTrack) {
        entry.screenAudioSender.replaceTrack(this.screenAudioTrack).then(() => tuneAudioSender(entry.screenAudioSender, SCREEN_AUDIO_MAX_BITRATE)).catch(() => {});
      }
      // Отдельная аудиодорожка «только приём»: в неё зритель может
      // отправить свой микрофон (включается на стороне зрителя).
      entry.viewerMicTr = pc.addTransceiver('audio', { direction: 'recvonly' });
      const remoteMic = entry.viewerMicTr.receiver ? entry.viewerMicTr.receiver.track : null;
      if (remoteMic) this.attachRemoteMic(entry, remoteMic);
      preferH264(pc);
      preferOpus(pc);
    } catch (err) {
      entry.lastError = 'Не удалось добавить дорожки: ' + (err && err.message ? err.message : String(err));
    }

    pc.onconnectionstatechange = () => this.onPeerState(entry);
    pc.oniceconnectionstatechange = () => this.onPeerState(entry);

    // Начальные параметры кодирования под выбранное качество (без уведомления:
    // зритель сам пришлёт желаемый профиль, как только откроется DataChannel).
    this.applyPeerQuality(entry, this.qualityHeight, { notify: false, initial: true });
    this.sendOffer(entry, false);
  }

  /* Воспроизведение микрофона зрителя на компьютере отправителя. */
  attachRemoteMic(entry, track) {
    if (!entry || entry.closed || !track || entry.remoteMicTrack === track) return;
    entry.remoteMicTrack = track;
    let audio = null;
    try {
      audio = new Audio();
      audio.autoplay = true;
      audio.playsInline = true;
      audio.muted = !this.viewerMicEnabled;
      audio.srcObject = new MediaStream([track]);
      audio.play().catch(() => { /* повторим, когда появятся данные */ });
    } catch {
      audio = null;
    }
    entry.remoteAudio = audio;
    const update = () => {
      if (entry.closed) return;
      const live = !!(track.readyState === 'live' && !track.muted);
      if (entry.micLive !== live) {
        entry.micLive = live;
        this.emit('state');
      }
    };
    track.addEventListener('unmute', update);
    track.addEventListener('mute', update);
    track.addEventListener('ended', update);
    entry.remoteMicCleanup = () => {
      try {
        track.removeEventListener('unmute', update);
        track.removeEventListener('mute', update);
        track.removeEventListener('ended', update);
      } catch { /* уже */ }
    };
    update();
  }

  async sendOffer(entry, iceRestart) {
    const pc = entry.pc;
    if (entry.closed || !pc || pc.signalingState === 'closed') return;
    try {
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (entry.closed) return;
      await pc.setLocalDescription(offer);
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
    entry.offerTimer = setTimeout(() => {
      entry.offerTimer = 0;
      if (entry.closed || !this.peers.has(entry.viewerId)) return;
      if (entry.state === 'connected') return;
      // Если соединение так и не поднялось, а сигнализация уже доступна —
      // пробуем начать согласование заново (новый peer + offer).
      if (this.ws && this.ws.isOpen) {
        if ((entry.offerAttempt || 0) >= 2) {
          entry.lastError = 'Зритель не ответил на предложение соединения (возможно, сеть или брандмауэр Windows блокируют WebRTC).';
          this.emit('state');
          return;
        }
        // Новый peer и новый offer: квота попыток хранится в offerAttempt.
        this.startPeer(entry.viewerId, entry.name);
      } else {
        this.scheduleOfferTimeout(entry);
      }
    }, OFFER_TIMEOUT_MS);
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
      const q = qualityByHeight(msg.height);
      if (q) this.applyPeerQuality(entry, q.height, { notify: true });
    }
    // hello — приветствие зрителя, отдельных действий не требует.
  }

  sendControl(entry, obj, force = false) {
    const dc = entry && entry.dc;
    if (!dc || dc.readyState !== 'open') return false;
    try { dc.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  async applyPeerQuality(entry, targetHeight, { notify = true, initial = false } = {}) {
    if (!entry || entry.closed || !entry.videoSender) return;
    if (entry.qualityBusy) {
      // Пока идёт setParameters, храним только последний запрос.
      entry.qualityPending = { height: targetHeight, notify: (entry.qualityPending ? entry.qualityPending.notify : false) || notify };
      return;
    }
    entry.qualityBusy = true;
    try {
      await this.applyPeerQualityNow(entry, targetHeight, notify);
      while (entry.qualityPending && !entry.closed) {
        const next = entry.qualityPending;
        entry.qualityPending = null;
        await this.applyPeerQualityNow(entry, next.height, next.notify);
      }
    } finally {
      entry.qualityBusy = false;
    }
    void initial;
  }

  async applyPeerQualityNow(entry, targetHeight, notify) {
    const q = qualityByHeight(targetHeight) || qualityByHeight(this.qualityHeight) || QUALITIES[0];
    const baseH = this.baseHeight || 1080;
    const capFps = Math.max(1, Math.min(this.fpsCap || 60, q.fps));
    const scale = Math.max(1, baseH / Math.min(q.height, baseH));
    const realHeight = Math.min(q.height, baseH);
    const label = labelForHeight(realHeight);

    const report = (ok, failedLabel) => {
      if (ok) {
        entry.qualityHeight = q.height;
        entry.qualityLabel = label;
        entry.lastError = '';
        if (notify) this.sendControl(entry, buildQualityApplied(q.height, label));
      } else {
        entry.lastError = 'Не удалось применить качество ' + (failedLabel || q.label);
        if (notify) this.sendControl(entry, buildQualityFailed(q.height, q.label));
      }
      if (!notify && entry.dcOpen) entry.pendingNotifyQuality = q.height;
      this.emit('state');
    };

    try {
      const r = await setSenderParams(entry.videoSender, {
        bitrate: q.bitrate, fps: capFps, scale, degradation: 'maintain-resolution',
      });
      if (r.bitrate && r.scale) { report(true); return; }
    } catch { /* переходим к запасному пути */ }

    // Запасной путь: ограничить сам захват (общая видеодорожка для всех зрителей).
    // Используется только если браузер не умеет scaleResolutionDownBy.
    try {
      const ratio = Math.min(1, q.height / baseH);
      await this.videoTrack.applyConstraints({
        width: { max: Math.max(2, Math.round((this.baseWidth || 1920) * ratio)) },
        height: { max: q.height },
        frameRate: { ideal: capFps },
      });
      report(true);
    } catch {
      report(false, q.label);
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
    if (typeof document !== 'undefined' && document.hidden) return;
    const active = [...this.peers.values()].filter((e) => !e.closed && e.pc &&
      ['connected', 'connecting', 'new', 'disconnected'].includes(e.state));
    if (active.length === 0) return;
    this.statsBusy = true;
    try {
      let changed = false;
      for (const entry of active) {
        if (entry.closed) continue;
        const s = await this.collectPeerStats(entry);
        if (s) { entry.lastStats = s; changed = true; }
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
    report.forEach((r) => {
      byId.set(r.id, r);
      if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) outVideo = r;
      if (r.type === 'remote-inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) remoteInbound = r;
      if (r.type === 'candidate-pair' && r.state === 'succeeded') {
        if (r.selected || r.nominated) pair = r;
        else if (!pair) pair = r;
      }
    });
    const out = {
      ts: now, width: 0, height: 0, resolution: '', fps: 0, bitrateMbps: 0,
      rttMs: null, jitterMs: null, lossPct: 0, framesEncoded: 0, codec: '', path: '',
      localType: '', remoteType: '', availableOutgoingBitrate: null,
    };
    if (outVideo) {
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
      }
      if (!out.fps && Number(outVideo.framesPerSecond) > 0) out.fps = Number(outVideo.framesPerSecond);
      entry.prevStats = { ts: now, bytesSent: Number(outVideo.bytesSent) || 0, framesEncoded: out.framesEncoded };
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

  /* ------------------------- Очистка ------------------------- */

  cleanupLocal() {
    this.stopStatsPolling();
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
    stopStream(this.micStream);
    stopStream(this.captureStream);
    this.captureStream = null;
    this.videoTrack = null;
    this.screenAudioTrack = null;
    this.micStream = null;
    this.micTrack = null;
    this.captureInfo = null;
    this.room = null;
    this.inviteUrl = '';
    this.active = false;
    this.starting = false;
    this.signalState = 'idle';
    this.reconnectAttempt = 0;
    // closing сбрасываем в конце stop(); для finishByServer он уже выставлен.
  }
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
