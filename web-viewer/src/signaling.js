/* Сигнализация Web Viewer: подключение к серверу, авторизация по
   приглашению или временному токену, автоматическое переподключение. */

import {
  SignalingSocket, buildAuthViewer, buildAnswer, buildIce, buildLeave,
} from '../shared/protocol/signaling.js';
import { ERROR_MESSAGES } from '../shared/constants/index.js';

const FATAL_ERRORS = new Set([
  'invalid-room', 'room-not-found', 'room-closed', 'room-expired',
  'invalid-invite', 'invite-revoked', 'unauthorized', 'room-full', 'capacity',
]);

export class ViewerSignaling {
  /* opts: { baseUrl, roomId, inviteToken, accessToken, clientId,
             onMessage, onState, onFatal, onReauth } */
  constructor(opts) {
    this.baseUrl = opts.baseUrl;
    this.roomId = opts.roomId;
    this.inviteToken = opts.inviteToken || '';
    this.accessToken = opts.accessToken || '';
    this.clientId = opts.clientId || '';
    this.onMessage = opts.onMessage || (() => {});
    this.onState = opts.onState || (() => {});
    this.onFatal = opts.onFatal || (() => {});
    this.onReauth = opts.onReauth || (() => {});
    this.socket = null;
    this.state = 'idle';
    this.authed = false;
    this.authedOnce = false;
    this.closedByUser = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.accessTokenExpiresAt = 0;
    this.lastError = null;
  }

  setState(state) {
    this.state = state;
    this.onState(state);
  }

  connect() {
    this.closedByUser = false;
    this.authed = false;
    this.setState(this.authedOnce ? 'reconnecting' : 'connecting');
    const auth = buildAuthViewer(this.roomId, {
      inviteToken: this.inviteToken || undefined,
      accessToken: this.accessToken || undefined,
      clientId: this.clientId,
    });
    if (!this.socket) {
      this.socket = new SignalingSocket({
        baseUrl: this.baseUrl,
        roomId: this.roomId,
        onMessage: (msg) => this.handleMessage(msg),
        onClose: (info) => this.handleClose(info),
        onError: () => { /* закрытие придёт следом */ },
      });
    }
    try {
      this.socket.connect(auth);
    } catch (err) {
      this.lastError = err;
      this.handleClose({ code: 1006, reason: 'connect-failed', byUs: false });
    }
  }

  send(message) {
    return this.socket ? this.socket.send(message) : false;
  }

  handleMessage(msg) {
    if (msg.type === 'auth-ok') {
      this.authed = true;
      this.authedOnce = true;
      this.reconnectAttempt = 0;
      this.accessToken = msg.accessToken || this.accessToken;
      this.accessTokenExpiresAt = msg.accessTokenExpiresAt || 0;
      this.setState('open');
      this.onReauth(msg);
      this.onMessage(msg);
      return;
    }
    if (msg.type === 'error') {
      this.lastError = msg;
      if (FATAL_ERRORS.has(msg.code)) {
        this.closedByUser = true;
        this.fatal(msg.code, msg.message);
        return;
      }
      this.onMessage(msg);
      return;
    }
    if (msg.type === 'kicked' || msg.type === 'room-closed') {
      this.closedByUser = true;
      this.onMessage(msg);
      return;
    }
    this.onMessage(msg);
  }

  fatal(code, message) {
    const text = message || ERROR_MESSAGES[code] || ERROR_MESSAGES.internal;
    this.disconnect();
    this.setState('fatal');
    this.onFatal(code, text);
  }

  handleClose(info) {
    if (this.closedByUser || info.byUs) { this.setState('closed'); return; }
    this.authed = false;
    // Сервер закрыл сокет после фатальной ошибки (неверное приглашение и т. п.)
    if (!this.authedOnce) {
      const code = this.lastError && this.lastError.code;
      if (code && FATAL_ERRORS.has(code)) { this.fatal(code, this.lastError.message); return; }
      if (info.code === 4029) { this.setState('rate-limited'); this.scheduleReconnect(15000); return; }
      // Первое подключение не удалось (сеть/сервер). Пробуем ещё несколько раз.
      if (this.reconnectAttempt >= 4) {
        this.fatal('network', 'Не удалось подключиться к серверу сигнализации. Проверьте интернет и попробуйте снова.');
        return;
      }
    }
    this.setState('reconnecting');
    this.scheduleReconnect();
  }

  scheduleReconnect(forceDelay) {
    if (this.closedByUser) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const attempt = this.reconnectAttempt++;
    const base = forceDelay || Math.min(8000, 1000 * Math.pow(2, Math.min(attempt, 3)));
    const delay = base + Math.floor(Math.random() * 400);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      // Если приглашение ещё ни разу не использовалось или временный токен
      // истёк — пробуем по приглашению (если оно сохранено в этой вкладке).
      if (this.accessToken && this.accessTokenExpiresAt && Date.now() > this.accessTokenExpiresAt - 5000 && this.inviteToken) {
        this.accessToken = '';
      }
      this.connect();
    }, delay);
  }

  /* Немедленное переподключение (кнопка «Повторить подключение»,
     восстановление после failed/возврата из фона). */
  reconnectNow() {
    if (this.closedByUser) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.reconnectAttempt = 0;
    if (this.socket) this.socket.disconnect();
    this.connect();
  }

  disconnect() {
    this.closedByUser = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.socket) this.socket.disconnect();
    this.authed = false;
  }

  /* Осознанный выход из комнаты. */
  leave() {
    if (this.authed) this.send(buildLeave());
    this.disconnect();
    this.setState('closed');
  }
}

export { buildAnswer, buildIce };
