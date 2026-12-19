/* Протокол сигнализации Screen Share (общий для Desktop, Web Viewer и
   сервера Cloudflare). Чистые функции разбора/сборки сообщений плюс
   тонкая обёртка над WebSocket.

   Транспорт: WSS, JSON-текст. Видео и звук через сервер НЕ проходят:
   сервер только сводит отправителя и зрителей и пересылает SDP/ICE. */

import { PROTOCOL_VERSION, LIMITS, ERROR_CODES, ERROR_MESSAGES } from '../constants/index.js';
import { isValidRoomId, isValidToken, isValidViewerId } from './invite.js';

const enc = new TextEncoder();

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

/* Разбор сообщения сервера на клиенте. Неизвестные типы и мусор
   отбрасываются (возвращается null). */
export function parseServerMessage(raw) {
  if (byteLength(raw) > LIMITS.maxMessageBytes) return null;
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return null; }
  }
  if (!isPlainObject(data) || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'auth-ok': {
      const role = data.role;
      const room = cleanRoomInfo(data.room);
      if ((role !== 'host' && role !== 'viewer') || !room) return null;
      const msg = { type: 'auth-ok', role, room };
      if (role === 'viewer') {
        if (!isValidViewerId(data.viewerId) || !isValidToken(data.accessToken)) return null;
        msg.viewerId = data.viewerId;
        msg.accessToken = data.accessToken;
        msg.accessTokenExpiresAt = Number(data.accessTokenExpiresAt) || 0;
        if (Array.isArray(data.iceServers)) {
          msg.iceServers = data.iceServers
            .filter((x) => isPlainObject(x) && typeof x.urls === 'string' && /^(stun|stuns|turn|turns):/i.test(x.urls))
            .slice(0, 8)
            .map((x) => ({
              urls: x.urls,
              ...(typeof x.username === 'string' ? { username: x.username } : {}),
              ...(typeof x.credential === 'string' ? { credential: x.credential } : {}),
            }));
        }
      } else if (Array.isArray(data.viewers)) {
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
      return msg;
    }
    case 'viewer-joined': {
      if (!isPlainObject(data.viewer) || !isValidViewerId(data.viewer.id)) return null;
      return {
        type: 'viewer-joined',
        viewer: { id: data.viewer.id, name: cleanName(data.viewer.name) },
        rejoin: !!data.rejoin,
      };
    }
    case 'viewer-left':
      if (!isValidViewerId(data.viewerId)) return null;
      return { type: 'viewer-left', viewerId: data.viewerId, reason: String(data.reason || '').slice(0, 32) };
    case 'offer': {
      const sdp = cleanSdp(data.sdp);
      if (!sdp) return null;
      return { type: 'offer', from: String(data.from || 'host'), sdp };
    }
    case 'answer': {
      const sdp = cleanSdp(data.sdp);
      if (!sdp || !isValidViewerId(data.from)) return null;
      return { type: 'answer', from: data.from, sdp };
    }
    case 'ice': {
      const candidate = cleanCandidate(data.candidate);
      if (candidate === undefined) return null;
      return {
        type: 'ice',
        from: typeof data.from === 'string' ? data.from.slice(0, 64) : '',
        candidate,
      };
    }
    case 'error':
      return {
        type: 'error',
        code: typeof data.code === 'string' ? data.code.slice(0, 32) : ERROR_CODES.INTERNAL,
        message: typeof data.message === 'string' ? data.message.slice(0, 200)
          : (ERROR_MESSAGES[data.code] || ERROR_MESSAGES.internal),
      };
    case 'kicked':
      return { type: 'kicked', reason: String(data.reason || 'kicked').slice(0, 32) };
    case 'room-closed':
      return { type: 'room-closed', reason: String(data.reason || 'ended').slice(0, 32) };
    case 'invite-rotated':
      return isValidToken(data.inviteToken) ? { type: 'invite-rotated', inviteToken: data.inviteToken } : null;
    case 'room-updated': {
      const room = cleanRoomInfo(data.room);
      if (!room) return null;
      return { type: 'room-updated', room };
    }
    case 'pong':
      return { type: 'pong' };
    default:
      return null;
  }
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

/* Тонкая обёртка над WebSocket: подключается, шлёт auth-сообщение
   после открытия, разбирает входящие сообщения. Переподключение —
   забота вызывающего кода (у хоста и зрителя оно разное). */
export class SignalingSocket {
  constructor({ baseUrl, roomId, WebSocketImpl, onMessage, onOpen, onClose, onError }) {
    this.baseUrl = baseUrl;
    this.roomId = roomId;
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket;
    this.onMessage = onMessage || (() => {});
    this.onOpen = onOpen || (() => {});
    this.onClose = onClose || (() => {});
    this.onError = onError || (() => {});
    this.ws = null;
    this.closedByUs = false;
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === 1;
  }

  connect(authMessage) {
    this.disconnect();
    this.closedByUs = false;
    if (!this.WebSocketImpl) throw new Error('WebSocket недоступен');
    const url = buildSignalingUrl(this.baseUrl, this.roomId);
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.onOpen();
      this.send(authMessage);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const msg = parseServerMessage(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (msg) this.onMessage(msg);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.onError();
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.onClose({ code: ev && ev.code ? ev.code : 1006, reason: ev && ev.reason ? ev.reason : '', byUs: this.closedByUs });
    };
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
    this.closedByUs = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; } catch { /* уже */ }
      try { ws.close(1000, 'bye'); } catch { /* уже */ }
    }
  }
}
