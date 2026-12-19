/* Модель комнаты и генерация идентификаторов.
   Чистые функции без привязки к Cloudflare — покрываются тестами. */

import {
  ROOM_ID_ALPHABET,
  ROOM_ID_LENGTH,
  LIMITS,
  ERROR_CODES,
} from '../../shared/constants/index.js';
import { isValidRoomId, isValidToken, isValidViewerId } from '../../shared/protocol/invite.js';
import { safeEqual } from './validation.js';

function randomBytes(n) {
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return buf;
}

export function bytesToB64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* Короткий ID комнаты: 6 символов из 32-буквенного алфавита.
   5 бит на символ, смещения нет: 32 делит 256 нацело. */
export function generateRoomId() {
  const bytes = randomBytes(ROOM_ID_LENGTH);
  let out = '';
  for (let i = 0; i < ROOM_ID_LENGTH; i++) out += ROOM_ID_ALPHABET[bytes[i] & 31];
  return out;
}

/* Секрет приглашения / хозяина: 24 случайных байта → 32 символа base64url
   (192 бита энтропии — подбор невозможен). */
export function generateToken(bytes = 24) {
  return bytesToB64url(randomBytes(bytes));
}

/* Временный ID зрителя: v_ + 16 символов base64url (96 бит). */
export function generateViewerId() {
  return 'v_' + bytesToB64url(randomBytes(12));
}

export function generateClientId() {
  return 'c_' + bytesToB64url(randomBytes(12));
}

/* Новая запись комнаты. Хранится в Durable Object. */
export function createRoomRecord({ roomId, name = '', maxViewers, hostToken, inviteToken, now, limits = LIMITS }) {
  const cap = Math.max(1, Math.min(limits.hardMaxViewers, Number(maxViewers) || limits.defaultMaxViewers));
  return {
    id: roomId,
    name: String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 48),
    hostToken,
    inviteToken,
    inviteVersion: 1,
    revokedInvites: [],
    createdAt: now,
    expiresAt: now + limits.roomTtlSeconds * 1000,
    maxViewers: cap,
    hostOnline: false,
    hostLastSeenAt: now,
    viewers: {},
    closed: false,
    closeReason: '',
    locked: false,        // закрыта для новых зрителей
  };
}

export function verifyHostToken(room, token) {
  return !!room && typeof token === 'string' && safeEqual(room.hostToken, token);
}

/* Проверка приглашения. Публичный ID комнаты сам по себе доступа не даёт.
   Возвращает { ok: true } или { ok: false, code }. */
export function verifyInvite(room, inviteToken, now) {
  if (!room || room.closed) return { ok: false, code: ERROR_CODES.ROOM_NOT_FOUND };
  if (isRoomExpired(room, now)) return { ok: false, code: ERROR_CODES.ROOM_EXPIRED };
  if (typeof inviteToken !== 'string' || !isValidToken(inviteToken)) {
    return { ok: false, code: ERROR_CODES.INVALID_INVITE };
  }
  if (Array.isArray(room.revokedInvites) && room.revokedInvites.some((t) => safeEqual(t, inviteToken))) {
    return { ok: false, code: ERROR_CODES.INVITE_REVOKED };
  }
  if (!safeEqual(room.inviteToken, inviteToken)) {
    return { ok: false, code: ERROR_CODES.INVALID_INVITE };
  }
  return { ok: true };
}

export function isRoomExpired(room, now) {
  return !room || room.closed || now >= room.expiresAt;
}

/* Ротация приглашения: старый токен попадает в список отозванных
   (ограниченным по длине), новый становится действующим. */
export function rotateInvite(room, now) {
  if (Array.isArray(room.revokedInvites)) {
    room.revokedInvites.push(room.inviteToken);
    if (room.revokedInvites.length > 8) room.revokedInvites.splice(0, room.revokedInvites.length - 8);
  } else {
    room.revokedInvites = [room.inviteToken];
  }
  room.inviteToken = generateToken();
  room.inviteVersion = (room.inviteVersion || 0) + 1;
  room.inviteRotatedAt = now;
  return room.inviteToken;
}

export function activeViewerCount(room) {
  return Object.keys(room.viewers || {}).length;
}

/* Подключение зрителя по приглашению (или переподключение по clientId /
   accessToken). Возвращает { ok, viewer, rejoin } или { ok: false, code }.
   accessTokenTtlSeconds — срок временного токена. */
export function admitViewer(room, { name = '', clientId = '', inviteToken = '', accessToken = '', ipHash = '', now, limits = LIMITS }) {
  if (!room || room.closed) return { ok: false, code: ERROR_CODES.ROOM_NOT_FOUND };
  if (isRoomExpired(room, now)) return { ok: false, code: ERROR_CODES.ROOM_EXPIRED };
  const viewers = room.viewers || (room.viewers = {});

  // Переподключение по временному токену доступа.
  if (accessToken) {
    const existing = Object.values(viewers).find((v) => v.accessToken && safeEqual(v.accessToken, accessToken));
    if (!existing) return { ok: false, code: ERROR_CODES.UNAUTHORIZED };
    existing.connected = true;
    existing.lastSeenAt = now;
    existing.accessTokenExpiresAt = now + limits.accessTokenTtlSeconds * 1000;
    if (name) existing.name = name;
    return { ok: true, viewer: existing, rejoin: true };
  }

  // Приглашение действительно?
  const inviteOk = verifyInvite(room, inviteToken, now);
  if (!inviteOk.ok) return inviteOk;

  // Тот же клиент (обновление страницы, переподключение) занимает своё место.
  // Проверяем ДО блокировки комнаты: уже подключённый зритель может вернуться.
  if (clientId) {
    const same = Object.values(viewers).find((v) => v.clientId && v.clientId === clientId);
    if (same) {
      same.connected = true;
      same.lastSeenAt = now;
      same.accessToken = generateToken(24);
      same.accessTokenExpiresAt = now + limits.accessTokenTtlSeconds * 1000;
      if (name) same.name = name;
      return { ok: true, viewer: same, rejoin: true };
    }
  }

  // Комната закрыта для новых зрителей: новых не пускаем.
  if (room.locked) return { ok: false, code: ERROR_CODES.ROOM_CLOSED };

  // Лимит зрителей.
  if (Object.keys(viewers).length >= room.maxViewers) {
    return { ok: false, code: ERROR_CODES.ROOM_FULL };
  }

  let id = generateViewerId();
  while (viewers[id]) id = generateViewerId();
  const viewer = {
    id,
    name: String(name || '').slice(0, LIMITS.maxViewerNameLength),
    clientId: clientId || '',
    ipHash: ipHash || '',
    accessToken: generateToken(24),
    accessTokenExpiresAt: now + limits.accessTokenTtlSeconds * 1000,
    connected: true,
    joinedAt: now,
    lastSeenAt: now,
  };
  viewers[id] = viewer;
  return { ok: true, viewer, rejoin: false };
}

export function removeViewer(room, viewerId) {
  if (!room || !room.viewers) return false;
  if (!room.viewers[viewerId]) return false;
  delete room.viewers[viewerId];
  return true;
}

/* Публичное описание комнаты (без секретов). */
export function publicRoomInfo(room) {
  return {
    id: room.id,
    name: room.name || '',
    expiresAt: room.expiresAt,
    maxViewers: room.maxViewers,
    viewerCount: Object.keys(room.viewers || {}).length,
    locked: room.locked === true,
  };
}

export function hostViewerList(room) {
  return Object.values(room.viewers || {}).map((v) => ({
    id: v.id,
    name: v.name || '',
    connected: !!v.connected,
  }));
}

/* Удаление зрителей, которые отключились и чей временный токен истёк.
   Возвращает список удалённых id. */
export function pruneViewers(room, now) {
  const removed = [];
  if (!room || !room.viewers) return removed;
  for (const [id, v] of Object.entries(room.viewers)) {
    if (!isValidViewerId(id)) { delete room.viewers[id]; continue; }
    const tokenExpired = now >= (v.accessTokenExpiresAt || 0);
    if (!v.connected && tokenExpired) {
      delete room.viewers[id];
      removed.push(id);
    }
  }
  return removed;
}

export { isValidRoomId, isValidToken, isValidViewerId };
