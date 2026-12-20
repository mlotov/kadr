/* Просмотр трансляции в Screen Share Desktop (режим «Смотреть»).
   Использует тот же приёмник WebRTC, что и мобильный Web Viewer
   (web-viewer/src/webrtc.js и signaling.js копируются сборкой в
   viewer-peer/), поэтому поведение и качество одинаковы. */

import { ViewerPeer, computeDeviceMaxHeight, qualityLevelFromStats } from '../viewer-peer/webrtc.js';
import { ViewerSignaling, buildAnswer, buildIce } from '../viewer-peer/signaling.js';
import { AdaptiveQualityController } from '../shared/protocol/adaptive.js';
import {
  parseInviteLocation, isValidRoomId, isValidToken, normalizeBaseUrl,
} from '../shared/protocol/invite.js';
import { normalizeSignalingBase } from '../shared/protocol/signaling.js';
import { buildHello } from '../shared/protocol/control.js';
import { DEFAULT_STUN, ERROR_MESSAGES, PROTOCOL_VERSION } from '../shared/constants/index.js';

/* Разбирает вставленную ссылку-приглашение или строку «КОД#токен». */
export function parseInviteLink(text) {
  let s = String(text || '').trim();
  if (!s) return null;
  if (/^[A-Za-z0-9]{6}#/.test(s)) s = 'https://invite.local/j/' + s;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const parsed = parseInviteLocation(url);
  if (!parsed || !isValidRoomId(parsed.roomId) || !isValidToken(parsed.inviteToken)) return null;
  return parsed;
}

function randomClientId() {
  try {
    const b = new Uint8Array(12);
    crypto.getRandomValues(b);
    return 'c_' + btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch {
    return 'c_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

export class WatchSession {
  /* emit('watch') — изменилось состояние; main.js читает getView(). */
  constructor({ emit }) {
    this.emit = emit || (() => {});
    this.video = null;
    this.stream = new MediaStream();
    this.state = 'idle'; // idle | connecting | waiting | connected | reconnecting | ended
    this.room = null;
    this.peer = null;
    this.signaling = null;
    this.quality = null;
    this.hostMode = 'auto';
    this.viewerQualityAllowed = true;
    this.hostProfile = null;
    this.iceServers = [...DEFAULT_STUN];
    this.accessToken = '';
    this.accessTokenExpiresAt = 0;
    this.clientId = '';
    this.serverBase = '';
    this.roomId = '';
    this.inviteToken = '';
    this.authCount = 0;
    this.active = false;
    this.freshTimer = 0;
    this.freshAttempts = 0;
    this.statsTimer = 0;
    this.statsBusy = false;
    this.stats = null;
    this.lastError = '';
    this.result = null; // { title, text, kind }
    this.muted = false;
    this.needUnmute = false;
    this.volume = 1;
    this.closingIntentionally = false;
    this.peerState = 'new';
  }

  attachVideo(video) {
    this.video = video;
    if (video) {
      video.srcObject = this.stream;
      video.muted = this.muted;
      video.volume = this.volume;
    }
  }

  isActive() {
    return this.active;
  }

  /* Подключение по ссылке-приглашению. */
  async join(linkText, settings) {
    if (this.active) this.leave(true);
    this.result = null;
    this.lastError = '';
    this.room = null;
    this.stats = null;
    const parsed = parseInviteLink(linkText);
    if (!parsed) {
      this.lastError = 'Ссылка-приглашение не подходит. Она должна выглядеть так: https://сайт/j/7K4P9M#секрет';
      this.emit('watch');
      return { ok: false, error: this.lastError };
    }
    const base = normalizeSignalingBase(settings && settings.signalingBaseUrl);
    if (!base) {
      this.lastError = 'Сначала укажите адрес сервера сигнализации в настройках.';
      this.emit('watch');
      return { ok: false, error: this.lastError };
    }
    void normalizeBaseUrl;
    this.serverBase = base;
    this.roomId = parsed.roomId;
    this.inviteToken = parsed.inviteToken;
    this.clientId = randomClientId();
    this.accessToken = '';
    this.accessTokenExpiresAt = 0;
    this.authCount = 0;
    this.freshAttempts = 0;
    this.peerState = 'new';
    this.active = true;
    this.closingIntentionally = false;
    this.state = 'connecting';
    this.resetPeer();
    this.clearStream();
    this.signaling = new ViewerSignaling({
      baseUrl: this.serverBase,
      roomId: this.roomId,
      inviteToken: this.inviteToken,
      accessToken: '',
      clientId: this.clientId,
      onMessage: (msg) => this.onSignalMessage(msg),
      onState: (st) => this.onSignalState(st),
      onFatal: (code, message) => this.finish('error', 'Не удалось подключиться', message || ERROR_MESSAGES[code] || 'Ошибка подключения.'),
      onReauth: (msg) => this.onReauth(msg),
    });
    this.signaling.connect();
    this.emit('watch');
    return { ok: true };
  }

  leave(silent = false) {
    this.closingIntentionally = true;
    this.active = false;
    this.clearFreshTimer();
    this.stopStats();
    if (this.signaling) { try { this.signaling.leave(); } catch { /* уже */ } this.signaling = null; }
    this.resetPeer();
    this.clearStream();
    this.state = 'idle';
    this.room = null;
    this.stats = null;
    this.result = null;
    this.lastError = '';
    this.peerState = 'new';
    if (!silent) this.emit('watch');
  }

  finish(kind, title, text) {
    this.closingIntentionally = true;
    this.active = false;
    this.clearFreshTimer();
    this.stopStats();
    if (this.signaling) {
      try { this.signaling.closedByUser = true; this.signaling.disconnect(); } catch { /* уже */ }
      this.signaling = null;
    }
    this.resetPeer();
    this.clearStream();
    this.state = 'ended';
    this.result = { kind, title, text };
    this.emit('watch');
  }

  /* ------------------------- Сигнализация ------------------------- */

  onReauth(msg) {
    this.iceServers = Array.isArray(msg.iceServers) && msg.iceServers.length ? msg.iceServers : [...DEFAULT_STUN];
    this.accessToken = msg.accessToken || this.accessToken;
    this.accessTokenExpiresAt = msg.accessTokenExpiresAt || 0;
    if (this.authCount > 0) this.resetPeer();
    this.authCount++;
  }

  onSignalState(st) {
    if (!this.active) return;
    if (st === 'open') { /* ждём auth-ok */ }
    else if (st === 'reconnecting') { this.state = 'reconnecting'; this.emit('watch'); }
    else if (st === 'rate-limited') { this.state = 'reconnecting'; this.lastError = 'Слишком много попыток. Ждём…'; this.emit('watch'); }
  }

  onSignalMessage(msg) {
    if (!this.active) return;
    switch (msg.type) {
      case 'auth-ok': {
        this.room = msg.room;
        if (this.state !== 'connected') this.state = 'waiting';
        this.lastError = '';
        this.emit('watch');
        break;
      }
      case 'offer': {
        this.handleOffer(msg.sdp).catch(() => {
          this.lastError = 'Не удалось принять предложение соединения. Пробуем снова…';
          this.scheduleFresh(1500);
        });
        break;
      }
      case 'ice': {
        if (this.peer) this.peer.handleIce(msg.candidate).catch(() => { /* устаревший кандидат */ });
        break;
      }
      case 'error': {
        if (msg.code === 'viewer-offline' || msg.code === 'host-offline') break;
        this.lastError = msg.message || ERROR_MESSAGES[msg.code] || 'Ошибка сигнализации.';
        this.emit('watch');
        break;
      }
      case 'kicked': {
        if (msg.reason === 'replaced') { this.resetPeer(); break; }
        this.finish('ended', 'Доступ закрыт', 'Отправитель отключил вас от просмотра этой трансляции.');
        break;
      }
      case 'room-closed': {
        const texts = {
          ended: ['Трансляция завершена', 'Отправитель остановил показ экрана.'],
          'host-left': ['Трансляция завершена', 'Отправитель закрыл комнату или потерял связь.'],
          expired: ['Время вышло', 'Срок действия комнаты истёк.'],
        };
        const [title, text] = texts[msg.reason] || texts.ended;
        this.finish('ended', title, text);
        break;
      }
      default:
        break;
    }
  }

  /* ------------------------- WebRTC ------------------------- */

  ensurePeer() {
    if (this.peer && !this.peer.closed) return this.peer;
    if (!this.quality) {
      const maxHeight = computeDeviceMaxHeight({
        cores: navigator.hardwareConcurrency || 8,
        mobile: false,
        longSideCss: Math.max(screen.width, screen.height),
        dpr: window.devicePixelRatio || 1,
      });
      this.quality = new AdaptiveQualityController({
        maxHeight,
        // Как и в Web Viewer: старт 30 к/с, потолок 60 к/с.
        initialFps: 30,
        deviceMaxFps: 60,
        onRequest: (q) => { if (this.peer && this.viewerQualityAllowed) this.peer.sendQuality(q); },
      });
    }
    this.peer = new ViewerPeer({
      iceServers: this.iceServers,
      onTrack: (track) => this.onTrack(track),
      onState: (st) => this.onPeerState(st),
      sendAnswer: (sdp) => { if (this.signaling) this.signaling.send(buildAnswer(sdp)); },
      sendIce: (c) => { if (this.signaling) this.signaling.send(buildIce(c)); },
      onControl: (msg) => this.onControl(msg),
    });
    return this.peer;
  }

  async handleOffer(sdp) {
    const p = this.ensurePeer();
    this.state = 'connecting';
    this.emit('watch');
    await p.handleOffer(sdp);
  }

  resetPeer() {
    if (this.peer) {
      try { this.peer.close(); } catch { /* уже */ }
      this.peer = null;
    }
    this.stopStats();
    this.peerState = 'new';
    this.paused = false;
  }

  clearStream() {
    for (const t of this.stream.getTracks()) {
      try { this.stream.removeTrack(t); } catch { /* уже */ }
    }
    if (this.video) {
      try { this.video.pause(); } catch { /* уже */ }
    }
  }

  onTrack(track) {
    if (!track) return;
    if (!this.stream.getTracks().some((t) => t.id === track.id)) this.stream.addTrack(track);
    this.tryPlay();
    this.emit('watch');
  }

  /* Запуск воспроизведения. Если браузер не даёт играть со звуком без
     явного действия — включаем беззвучно и показываем кнопку «Включить звук». */
  tryPlay() {
    const v = this.video;
    if (!v) return;
    v.volume = this.volume;
    v.muted = this.muted;
    let p;
    try { p = v.play(); } catch { p = null; }
    if (p && p.catch) {
      p.catch(() => {
        if (!v.muted) {
          v.muted = true;
          this.needUnmute = true;
          try { const p2 = v.play(); if (p2 && p2.catch) p2.catch(() => {}); } catch { /* нет дорожек */ }
          this.emit('watch');
        }
      });
    }
  }

  enableSound() {
    this.muted = false;
    this.needUnmute = false;
    this.tryPlay();
    this.emit('watch');
  }

  toggleMute() {
    this.muted = !this.muted;
    if (!this.muted) { this.needUnmute = false; this.tryPlay(); }
    else if (this.video) { this.video.muted = true; }
    this.emit('watch');
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (this.video) this.video.volume = this.volume;
    this.emit('watch');
  }

  onPeerState(st) {
    if (!this.active) return;
    this.peerState = st;
    if (st === 'connected') {
      this.freshAttempts = 0;
      this.clearFreshTimer();
      this.state = 'connected';
      this.lastError = '';
      this.startStats();
      this.tryPlay();
      if (this.peer && this.peer.dc && this.peer.dc.readyState === 'open' && this.quality && this.viewerQualityAllowed) {
        this.peer.sendQuality(this.hostMode === 'fixed' && this.hostProfile ? this.hostProfile : this.quality.current);
      }
    } else if (st === 'connecting' || st === 'new') {
      if (this.state !== 'connected') this.state = 'connecting';
    } else if (st === 'disconnected') {
      this.state = 'reconnecting';
      this.scheduleFresh(8000);
    } else if (st === 'failed') {
      this.state = 'reconnecting';
      this.lastError = 'Соединение не установилось. Пробуем восстановить…';
      this.scheduleFresh(1500);
    }
    this.emit('watch');
  }

  onControl(msg) {
    if (!this.active) return;
    switch (msg.type) {
      case 'dc-open': {
        if (this.peer && this.quality) {
          try { this.peer.dc.send(JSON.stringify(buildHello('viewer', PROTOCOL_VERSION))); } catch { /* уже */ }
          if (this.viewerQualityAllowed) this.peer.sendQuality(this.hostMode === 'fixed' && this.hostProfile ? this.hostProfile : this.quality.current);
        }
        break;
      }
      case 'mode': {
        this.hostMode = msg.mode === 'fixed' ? 'fixed' : 'auto';
        this.viewerQualityAllowed = msg.allowViewerQuality !== false;
        if (msg.profile) this.hostProfile = msg.profile;
        if (this.quality) {
          if (this.hostMode === 'fixed') {
            this.quality.setLocked(true);
            if (this.hostProfile) this.quality.confirmApplied(this.hostProfile.height, this.hostProfile.fps);
          } else {
            this.quality.setLocked(false);
          }
        }
        if (this.hostMode === 'fixed' && this.hostProfile && this.peer && this.peer.dc && this.peer.dc.readyState === 'open') {
          this.peer.sendQuality(this.hostProfile);
        }
        break;
      }
      case 'quality-applied': {
        if (this.quality) this.quality.confirmApplied(msg.height, msg.fps);
        break;
      }
      case 'quality-failed': {
        if (this.quality) this.quality.requestFailed();
        break;
      }
      case 'stream-paused': {
        this.paused = true;
        // Дорожки не останавливаем (stop() убил бы их навсегда) —
        // только отключаем вывод, чтобы не осталось последнего кадра.
        if (this.video) {
          try { this.video.pause(); } catch { /* уже */ }
          this.video.srcObject = null;
        }
        this.emit('watch');
        break;
      }
      case 'stream-resumed': {
        this.paused = false;
        if (this.video && this.video.srcObject !== this.stream) this.video.srcObject = this.stream;
        this.tryPlay();
        this.emit('watch');
        break;
      }
      case 'stream-ended': {
        this.finish('ended', 'Трансляция остановлена', 'Отправитель прекратил показ экрана.');
        break;
      }
      default:
        break;
    }
  }

  reconnectNow() {
    if (!this.active) return;
    this.freshAttempts = 0;
    this.resetPeer();
    this.state = 'reconnecting';
    if (this.signaling) this.signaling.reconnectNow();
    this.emit('watch');
  }

  scheduleFresh(delayMs) {
    if (this.freshTimer || !this.active) return;
    this.freshTimer = setTimeout(() => {
      this.freshTimer = 0;
      if (!this.active) return;
      const st = this.peer ? this.peer.state() : 'closed';
      if (st === 'connected') return;
      this.freshAttempts++;
      if (this.freshAttempts > 6) {
        this.finish('error', 'Соединение потеряно', 'Не удалось восстановить связь с отправителем. Проверьте интернет и попробуйте снова.');
        return;
      }
      this.resetPeer();
      this.state = 'reconnecting';
      if (this.signaling) this.signaling.reconnectNow();
      this.emit('watch');
    }, delayMs);
  }

  clearFreshTimer() {
    if (this.freshTimer) { clearTimeout(this.freshTimer); this.freshTimer = 0; }
  }

  /* ------------------------- Статистика ------------------------- */

  startStats() {
    this.stopStats();
    if (!this.peer) return;
    this.statsTimer = setInterval(() => this.pollStats(), 1000);
    this.pollStats();
  }

  stopStats() {
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = 0; }
    this.statsBusy = false;
  }

  async pollStats() {
    // Свёрнутое окно не останавливает сбор статистики и адаптацию.
    if (this.statsBusy || !this.active) return;
    const p = this.peer;
    if (!p || p.closed) return;
    this.statsBusy = true;
    try {
      const s = await p.collectStats();
      if (!s || p !== this.peer) return;
      this.stats = s;
      if (this.quality && this.state === 'connected' && s.width > 0) {
        this.quality.noteSample({
          lossPct: s.lossPct,
          rttMs: s.rttMs,
          jitterMs: s.jitterMs,
          fps: s.fps,
          framesDecoded: s.framesDecoded,
          framesDropped: s.framesDropped,
          qualityLimitationReason: s.qualityLimitationReason || '',
        });
      }
      this.emit('watch');
    } catch { /* статистика необязательна */ } finally {
      this.statsBusy = false;
    }
  }

  onVisibilityReturn() {
    if (!this.active) return;
    if (this.state === 'connected') {
      this.tryPlay();
      this.startStats();
      return;
    }
    const st = this.peer ? this.peer.state() : 'closed';
    if (st === 'failed' || st === 'disconnected' || st === 'closed') {
      if (this.signaling && this.signaling.state === 'open') this.scheduleFresh(800);
      else if (this.signaling) this.signaling.reconnectNow();
    } else if (this.signaling && ['closed', 'idle'].includes(this.signaling.state)) {
      this.signaling.reconnectNow();
    }
  }

  getView() {
    const s = this.stats;
    const lvl = qualityLevelFromStats(s);
    return {
      state: this.state,
      paused: !!this.paused,
      active: this.active,
      room: this.room,
      result: this.result,
      lastError: this.lastError,
      muted: this.muted,
      needUnmute: this.needUnmute,
      volume: this.volume,
      peerState: this.peerState,
      quality: this.quality ? { label: this.quality.current.label, manual: this.quality.manual } : null,
      stats: s,
      level: lvl,
      statsLine: s && s.width ? {
        resolution: s.resolution,
        fps: Math.round(s.fps),
        bitrate: s.bitrateMbps > 0 ? s.bitrateMbps.toFixed(1) + ' Мбит/с' : '—',
        rtt: s.rttMs == null ? '—' : s.rttMs + ' мс',
        loss: (Number(s.lossPct) || 0).toFixed(1) + '%',
        jitter: s.jitterMs == null ? '—' : s.jitterMs + ' мс',
        codec: s.codec || '—',
        path: s.path ? (s.path === 'TURN' ? 'TURN (ретранслятор)' : 'P2P (напрямую)') : '—',
      } : null,
    };
  }
}
