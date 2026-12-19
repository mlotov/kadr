/* Протокол сигнализации Screen Share (общий для Desktop, Web Viewer и
   сервера Cloudflare). Чистые функции разбора/сборки сообщений плюс
   тонкая обёртка над WebSocket.

   Транспорт: WSS, JSON-текст. Видео и звук через сервер НЕ проходят:
   сервер только сводит отправителя и зрителей и пересылает SDP/ICE. */

import { PROTOCOL_VERSION, LIMITS, ERROR_CODES, ERROR_MESSAGES } from '../constants/index.js';
import { isValidRoomId, isValidToken, isValidViewerId } from './invite.js';

const enc = new TextEncoder();

/* Таймауты жизненного цикла SignalingSocket по умолчанию. */
export const SOCKET_OPEN_TIMEOUT_MS = 8000;
export const SOCKET_AUTH_TIMEOUT_MS = 10000;

function byteLength(value) {
  if (typeof value === 'string') return enc.encode(value).length;
  try { return enc.encode(JSON.stringify(value)).length; } catch { return Infinity; }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function cleanName(value) {
  if (typeof value !== 'string') return '';
  // Управляющие символы и переводы строк убираем, длину ограничиваем.
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, LIMITS.maxViewerNameLength);
}

function cleanSdp(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.maxSdpLength) return null;
  if (!value.startsWith('v=0')) return null;
  return value;
}

function cleanCandidate(value) {
  if (value === null || value === '' || value === undefined) return null;
  if (typeof value !== 'string' || value.length > LIMITS.maxIceCandidateLength) return undefined;
  // Кандидат должен начинаться с "candidate:" (или быть пустой строкой —
  // признак конца сбора кандидатов).
  if (!value.startsWith('candidate:')) return undefined;
  return value;
}

function fail(code, message) {
  return { ok: false, code, message: message || ERROR_MESSAGES[code] || 'Ошибка' };
}

/* Разбор сообщения клиента (host/viewer) на сервере и на клиенте перед
   отправкой. Возвращает { ok: true, msg } с нормализованными полями
   либо { ok: false, code }. */
export function parseClientMessage(raw) {
  if (byteLength(raw) > LIMITS.maxMessageBytes) return fail(ERROR_CODES.MESSAGE_TOO_LARGE);
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return fail(ERROR_CODES.BAD_REQUEST); }
  }
  if (!isPlainObject(data) || typeof data.type !== 'string') return fail(ERROR_CODES.BAD_REQUEST);

  switch (data.type) {
    case 'auth': {
      const role = data.role;
      const roomId = typeof data.roomId === 'string' ? data.roomId.toUpperCase() : '';
      if (role !== 'host' && role !== 'viewer') return fail(ERROR_CODES.BAD_REQUEST);
      if (!isValidRoomId(roomId)) return fail(ERROR_CODES.INVALID_ROOM);
      if (role === 'host') {
        if (!isValidToken(data.token)) return fail(ERROR_CODES.UNAUTHORIZED);
        return { ok: true, msg: { type: 'auth', role, roomId, token: data.token } };
      }
      const out = { type: 'auth', role, roomId, name: cleanName(data.name) };
      if (data.accessToken !== undefined) {
        if (!isValidToken(data.accessToken)) return fail(ERROR_CODES.UNAUTHORIZED);
        out.accessToken = data.accessToken;
      } else if (data.inviteToken !== undefined) {
        if (!isValidToken(data.inviteToken)) return fail(ERROR_CODES.INVALID_INVITE);
        out.inviteToken = data.inviteToken;
      } else {
        return fail(ERROR_CODES.INVALID_INVITE);
      }
      if (data.clientId !== undefined) {
        if (typeof data.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(data.clientId)) {
          return fail(ERROR_CODES.BAD_REQUEST);
        }
        out.clientId = data.clientId;
      }
      return { ok: true, msg: out };
    }
    case 'offer': {
      const sdp = cleanSdp(data.sdp);
      if (!sdp) return fail(ERROR_CODES.BAD_REQUEST);
      if (!isValidViewerId(data.to)) return fail(ERROR_CODES.BAD_REQUEST);
      return { ok: true, msg: { type: 'offer', to: data.to, sdp } };
    }
    case 'answer': {
      const sdp = cleanSdp(data.sdp);
      if (!sdp) return fail(ERROR_CODES.BAD_REQUEST);
      return { ok: true, msg: { type: 'answer', sdp } };
    }
    case 'ice': {
      const candidate = cleanCandidate(data.candidate);
      if (candidate === undefined) return fail(ERROR_CODES.BAD_REQUEST);
      const msg = { type: 'ice', candidate };
      if (data.to !== undefined) {
        if (!isValidViewerId(data.to)) return fail(ERROR_CODES.BAD_REQUEST);
        msg.to = data.to;
      }
      return { ok: true, msg };
    }
    case 'kick': {
      if (!isValidViewerId(data.viewerId)) return fail(ERROR_CODES.BAD_REQUEST);
      return { ok: true, msg: { type: 'kick', viewerId: data.viewerId } };
    }
    case 'room-settings': {
      const out = { type: 'room-settings' };
      if (typeof data.name === 'string') out.name = cleanName(data.name).slice(0, 48);
      if (data.maxViewers !== undefined) {
        const n = Number(data.maxViewers);
        if (!Number.isFinite(n)) return fail(ERROR_CODES.BAD_REQUEST);
        out.maxViewers = Math.max(1, Math.min(LIMITS.hardMaxViewers, Math.floor(n)));
      }
      if (typeof data.locked === 'boolean') out.locked = data.locked;
      if (out.name === undefined && out.maxViewers === undefined && out.locked === undefined) {
        return fail(ERROR_CODES.BAD_REQUEST);
      }
      return { ok: true, msg: out };
    }
    case 'end':
      return { ok: true, msg: { type: 'end' } };
    case 'leave':
      return { ok: true, msg: { type: 'leave' } };
    case 'ping':
      return { ok: true, msg: { type: 'ping' } };
    default:
      return fail(ERROR_CODES.BAD_REQUEST);
  }
}

function cleanRoomInfo(r) {
  if (!isPlainObject(r)) return null;
  const roomId = typeof r.id === 'string' && isValidRoomId(r.id) ? r.id : '';
  if (!roomId) return null;
  return {
    id: roomId,
    name: cleanName(r.name),
    expiresAt: Number(r.expiresAt) || 0,
    maxViewers: Math.max(1, Math.min(LIMITS.hardMaxViewers, Number(r.maxViewers) || LIMITS.defaultMaxViewers)),
    viewerCount: Math.max(0, Number(r.viewerCount) || 0),
    locked: r.locked === true,
  };
}

/* Разбор сообщения сервера на клиенте с диагностикой ошибок.
   Возвращает { ok: true, msg } либо
   { ok: false, error: { code, message, type? } }.
   В ошибке нет сырых данных сообщения, токенов, SDP и секретов. */
export function parseServerMessageEx(raw) {
  const badStruct = (message) => ({ ok: false, error: { code: 'bad-structure', message } });
  if (byteLength(raw) > LIMITS.maxMessageBytes) {
    return badStruct('Сообщение сервера слишком большое.');
  }
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch {
      return { ok: false, error: { code: 'bad-json', message: 'Сервер отправил некорректный JSON.' } };
    }
  }
  if (!isPlainObject(data) || typeof data.type !== 'string') {
    return badStruct('Сообщение сервера не соответствует формату протокола.');
  }
  const safeType = data.type.slice(0, 32);
  // Проверяем версию протокола, если сервер её прислал.
  if (data.v !== undefined && Number(data.v) !== PROTOCOL_VERSION) {
    return {
      ok: false,
      error: {
        code: 'protocol-mismatch',
        type: safeType,
        message: `Несовместимая версия протокола сервера (${String(data.v).slice(0, 8)} вместо ${PROTOCOL_VERSION}). Обновите приложение и сервер.`,
      },
    };
  }
  const ok = (msg) => ({ ok: true, msg });
  switch (data.type) {
    case 'auth-ok': {
      const role = data.role;
      if (role !== 'host' && role !== 'viewer') {
        return badStruct('Ответ auth-ok содержит неверную роль.');
      }
      if (!isPlainObject(data.room)) {
        return badStruct('Ответ auth-ok не содержит данных комнаты.');
      }
      const room = cleanRoomInfo(data.room);
      if (!room) {
        return badStruct('Ответ auth-ok содержит некорректный идентификатор комнаты.');
      }
      const msg = { type: 'auth-ok', role, room };
      if (role === 'viewer') {
        if (!isValidViewerId(data.viewerId) || !isValidToken(data.accessToken)) {
          return badStruct('Ответ auth-ok для зрителя неполный или некорректный.');
        }
        msg.viewerId = data.viewerId;
        msg.accessToken = data.accessToken;
        msg.accessTokenExpiresAt = Number(data.accessTokenExpiresAt) || 0;
      } else if (data.viewers !== undefined) {
        if (!Array.isArray(data.viewers)) {
          return badStruct('Ответ auth-ok содержит некорректный список зрителей.');
        }
        msg.viewers = data.viewers
          .filter((v) => isPlainObject(v) && isValidViewerId(v.id))
          .slice(0, LIMITS.hardMaxViewers)
          .map((v) => ({ id: v.id, name: cleanName(v.name), connected: !!v.connected }));
      }
      // ICE-серверы (STUN + необязательный TURN) для обеих ролей.
      if (Array.isArray(data.iceServers)) {
        msg.iceServers = data.iceServers
          .filter((x) => isPlainObject(x) && (typeof x.urls === 'string' || Array.isArray(x.urls)))
          .slice(0, 8)
          .map((x) => {
            const urls = Array.isArray(x.urls)
              ? x.urls.filter((u) => typeof u === 'string' && /^(stun|stuns|turn|turns):/i.test(u)).slice(0, 8)
              : (/^(stun|stuns|turn|turns):/i.test(x.urls) ? x.urls : '');
            if (!urls || (Array.isArray(urls) && urls.length === 0)) return null;
            return {
              urls,
              ...(typeof x.username === 'string' ? { username: x.username } : {}),
              ...(typeof x.credential === 'string' ? { credential: x.credential } : {}),
            };
          })
          .filter(Boolean);
      }
      return ok(msg);
    }
    case 'viewer-joined': {
      if (!isPlainObject(data.viewer) || !isValidViewerId(data.viewer.id)) {
        return badStruct('Некорректное сообщение viewer-joined.');
      }
      return ok({
        type: 'viewer-joined',
        viewer: { id: data.viewer.id, name: cleanName(data.viewer.name) },
        rejoin: !!data.rejoin,
      });
    }
    case 'viewer-left':
      if (!isValidViewerId(data.viewerId)) return badStruct('Некорректное сообщение viewer-left.');
      return ok({ type: 'viewer-left', viewerId: data.viewerId, reason: String(data.reason || '').slice(0, 32) });
    case 'offer': {
      const sdp = cleanSdp(data.sdp);
      if (!sdp) return badStruct('Некорректное сообщение offer.');
      return ok({ type: 'offer', from: String(data.from || 'host'), sdp });
    }
    case 'answer': {
      const sdp = cleanSdp(data.sdp);
      if (!sdp || !isValidViewerId(data.from)) return badStruct('Некорректное сообщение answer.');
      return ok({ type: 'answer', from: data.from, sdp });
    }
    case 'ice': {
      const candidate = cleanCandidate(data.candidate);
      if (candidate === undefined) return badStruct('Некорректное сообщение ice.');
      return ok({
        type: 'ice',
        from: typeof data.from === 'string' ? data.from.slice(0, 64) : '',
        candidate,
      });
    }
    case 'error':
      return ok({
        type: 'error',
        code: typeof data.code === 'string' ? data.code.slice(0, 32) : ERROR_CODES.INTERNAL,
        message: typeof data.message === 'string' ? data.message.slice(0, 200)
          : (ERROR_MESSAGES[data.code] || ERROR_MESSAGES.internal),
      });
    case 'kicked':
      return ok({ type: 'kicked', reason: String(data.reason || 'kicked').slice(0, 32) });
    case 'room-closed':
      return ok({ type: 'room-closed', reason: String(data.reason || 'ended').slice(0, 32) });
    case 'invite-rotated':
      return isValidToken(data.inviteToken)
        ? ok({ type: 'invite-rotated', inviteToken: data.inviteToken })
        : badStruct('Некорректное сообщение invite-rotated.');
    case 'room-updated': {
      const room = cleanRoomInfo(data.room);
      if (!room) return badStruct('Некорректное сообщение room-updated.');
      return ok({ type: 'room-updated', room });
    }
    case 'pong':
      return ok({ type: 'pong' });
    default:
      return {
        ok: false,
        error: {
          code: 'unknown-message',
          type: safeType,
          message: `Сервер отправил неизвестное сообщение (${safeType}). Возможно, версии приложения и сервера не совпадают.`,
        },
      };
  }
}

/* Совместимая обёртка: возвращает только корректное сообщение или null. */
export function parseServerMessage(raw) {
  const res = parseServerMessageEx(raw);
  return res.ok ? res.msg : null;
}

/* --- Сборщики сообщений клиента (единые для Desktop и Web Viewer) --- */

export function buildAuthHost(roomId, token) {
  return { v: PROTOCOL_VERSION, type: 'auth', role: 'host', roomId, token };
}

export function buildAuthViewer(roomId, { inviteToken, accessToken, clientId, name } = {}) {
  const msg = { v: PROTOCOL_VERSION, type: 'auth', role: 'viewer', roomId };
  if (accessToken) msg.accessToken = accessToken;
  else msg.inviteToken = inviteToken;
  if (clientId) msg.clientId = clientId;
  if (name) msg.name = name;
  return msg;
}

export function buildOffer(viewerId, sdp) {
  return { v: PROTOCOL_VERSION, type: 'offer', to: viewerId, sdp };
}

export function buildAnswer(sdp) {
  return { v: PROTOCOL_VERSION, type: 'answer', sdp };
}

export function buildIce(candidate, to) {
  const msg = { v: PROTOCOL_VERSION, type: 'ice', candidate: candidate || null };
  if (to) msg.to = to;
  return msg;
}

export function buildKick(viewerId) {
  return { v: PROTOCOL_VERSION, type: 'kick', viewerId };
}

export function buildEnd() {
  return { v: PROTOCOL_VERSION, type: 'end' };
}

export function buildLeave() {
  return { v: PROTOCOL_VERSION, type: 'leave' };
}

/* Изменение названия комнаты и лимита зрителей на ходу (только хост). */
export function buildRoomSettings({ name, maxViewers, locked } = {}) {
  const msg = { v: PROTOCOL_VERSION, type: 'room-settings' };
  if (typeof name === 'string') msg.name = name;
  if (maxViewers !== undefined && Number.isFinite(Number(maxViewers))) msg.maxViewers = Number(maxViewers);
  if (typeof locked === 'boolean') msg.locked = locked;
  return msg;
}

/* --- URL сервера сигнализации --- */

export function normalizeSignalingBase(baseUrl) {
  const s = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!['https:', 'http:', 'wss:', 'ws:'].includes(u.protocol)) return '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function buildSignalingUrl(baseUrl, roomId) {
  const base = normalizeSignalingBase(baseUrl);
  if (!base) throw new Error('Некорректный адрес сервера сигнализации');
  const u = new URL(base);
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  u.pathname = (u.pathname.replace(/\/+$/, '') || '') + '/ws';
  u.search = '';
  u.hash = '';
  u.searchParams.set('room', roomId);
  return u.toString();
}

export function buildApiUrl(baseUrl, path) {
  const base = normalizeSignalingBase(baseUrl);
  if (!base) throw new Error('Некорректный адрес сервера сигнализации');
  const u = new URL(base);
  if (u.protocol === 'wss:') u.protocol = 'https:';
  if (u.protocol === 'ws:') u.protocol = 'http:';
  u.pathname = (u.pathname.replace(/\/+$/, '') || '') + (path.startsWith('/') ? path : '/' + path);
  u.search = '';
  return u.toString();
}

/* Обёртка над WebSocket с полным жизненным циклом:
     connecting → open → authenticating → authorized;
   отдельные таймауты на открытие сокета и на получение auth-ok.
   Переподключение — забота вызывающего кода (у хоста и зрителя оно разное).
   Все таймеры привязаны к конкретному сокету и очищаются при auth-ok,
   закрытии, ручном отключении и начале нового подключения. */
export class SignalingSocket {
  constructor({
    baseUrl, roomId, WebSocketImpl, onMessage, onOpen, onClose, onError, onState,
    openTimeoutMs = SOCKET_OPEN_TIMEOUT_MS,
    authTimeoutMs = SOCKET_AUTH_TIMEOUT_MS,
  }) {
    this.baseUrl = baseUrl;
    this.roomId = roomId;
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket;
    this.onMessage = onMessage || (() => {});
    this.onOpen = onOpen || (() => {});
    this.onClose = onClose || (() => {});
    this.onError = onError || (() => {});
    this.onState = onState || (() => {});
    this.openTimeoutMs = openTimeoutMs;
    this.authTimeoutMs = authTimeoutMs;
    this.ws = null;
    this.closedByUs = false;
    this.state = 'idle'; // idle | connecting | open | authenticating | authorized | closed
    this.openTimer = 0;
    this.authTimer = 0;
    this.expectedRole = '';
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === 1;
  }

  get isAuthorized() {
    return this.state === 'authorized';
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    try { this.onState(state); } catch { /* обработчик не должен ломать сокет */ }
  }

  clearTimers() {
    if (this.openTimer) { clearTimeout(this.openTimer); this.openTimer = 0; }
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = 0; }
  }

  connect(authMessage) {
    // Новое подключение всегда начинается с чистого состояния:
    // таймеры и сокет старого соединения не должны влиять на новое.
    this.disconnect();
    this.clearTimers();
    this.closedByUs = false;
    this.expectedRole = authMessage && typeof authMessage.role === 'string' ? authMessage.role : '';
    if (!this.WebSocketImpl) throw new Error('WebSocket недоступен');
    const url = buildSignalingUrl(this.baseUrl, this.roomId);
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    this.setState('connecting');

    this.openTimer = setTimeout(() => {
      this.openTimer = 0;
      if (this.ws !== ws) return; // таймер старого соединения
      this.failConnection(ws, 'ws-open-timeout',
        `Не удалось открыть WebSocket за ${Math.round(this.openTimeoutMs / 1000)} с. Проверьте адрес сервера, интернет и брандмауэр.`,
        'connecting');
    }, this.openTimeoutMs);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      if (this.openTimer) { clearTimeout(this.openTimer); this.openTimer = 0; }
      this.setState('open');
      this.onOpen();
      const sent = this.send(authMessage);
      if (!sent) {
        this.failConnection(ws, 'auth-send-failed',
          'Не удалось отправить авторизацию ведущего на сервер.', 'open');
        return;
      }
      this.setState('authenticating');
      this.authTimer = setTimeout(() => {
        this.authTimer = 0;
        if (this.ws !== ws) return;
        this.failConnection(ws, 'auth-timeout',
          `Сервер не подтвердил авторизацию за ${Math.round(this.authTimeoutMs / 1000)} с.`, 'authenticating');
      }, this.authTimeoutMs);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
      const res = parseServerMessageEx(raw);
      if (!res.ok) {
        this.onError({
          code: res.error.code,
          message: res.error.message,
          type: res.error.type,
          stage: this.state,
        });
        return;
      }
      const msg = res.msg;
      if (msg.type === 'auth-ok') {
        if (this.expectedRole && msg.role !== this.expectedRole) {
          this.failConnection(ws, 'auth-role-mismatch',
            'Сервер вернул auth-ok для другой роли (ожидалась роль «' + this.expectedRole + '»).', 'authenticating');
          return;
        }
        this.clearTimers();
        this.setState('authorized');
        this.onMessage(msg);
        return;
      }
      if (msg.type === 'error') {
        // Ответ сервера на авторизацию (или другую ошибку): таймер
        // ожидания auth-ok больше не нужен, решением занимается вызывающий код.
        if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = 0; }
      }
      this.onMessage(msg);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.onError({ code: 'ws-error', message: 'Ошибка WebSocket-соединения.', stage: this.state });
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.clearTimers();
      const stage = this.state;
      this.ws = null;
      let errorCode = '';
      if (!this.closedByUs) {
        if (stage === 'connecting') errorCode = 'ws-closed-before-open';
        else if (stage === 'authenticating' || stage === 'open') errorCode = 'ws-closed-during-auth';
      }
      this.setState('closed');
      this.onClose({
        code: ev && ev.code ? ev.code : 1006,
        reason: ev && ev.reason ? ev.reason : '',
        byUs: this.closedByUs,
        stage,
        errorCode,
      });
    };
  }

  /* Завершить текущее неуспешное подключение: очистить таймеры,
     записать причину, закрыть сокет и сообщить вызывающему коду. */
  failConnection(ws, code, message, stage) {
    if (this.ws !== ws) return;
    this.clearTimers();
    this.ws = null;
    try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; } catch { /* уже */ }
    try { ws.close(4000, String(code).slice(0, 60)); } catch { /* уже */ }
    this.setState('closed');
    try { this.onError({ code, message, stage }); } catch { /* уже */ }
    try { this.onClose({ code: 1006, reason: code, byUs: false, stage, errorCode: code }); } catch { /* уже */ }
  }

  send(message) {
    if (!this.isOpen) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  disconnect() {
    this.clearTimers();
    this.closedByUs = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; } catch { /* уже */ }
      try { ws.close(1000, 'bye'); } catch { /* уже */ }
    }
    this.setState('idle');
  }
}
