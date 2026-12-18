/* Формат приглашения и общие проверки идентификаторов.
   Публичный ID комнаты сам по себе доступа не даёт: секрет приглашения
   передаётся в URL-фрагменте (#...) и не попадает в логи сервера и Referer. */

import {
  ROOM_ID_ALPHABET,
  ROOM_ID_LENGTH,
  LIMITS,
} from '../constants/index.js';

const ROOM_ID_RE = new RegExp(`^[${ROOM_ID_ALPHABET}]{${ROOM_ID_LENGTH}}$`);
const TOKEN_RE = new RegExp(`^[A-Za-z0-9_-]{${LIMITS.minTokenLength},${LIMITS.maxTokenLength}}$`);
const VIEWER_ID_RE = /^v_[A-Za-z0-9_-]{8,40}$/;

export function isValidRoomId(id) {
  return typeof id === 'string' && ROOM_ID_RE.test(id);
}

export function isValidToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

export function isValidViewerId(id) {
  return typeof id === 'string' && VIEWER_ID_RE.test(id);
}

/* Нормализуем базовый адрес сайта просмотра (без хвостового слэша). */
export function normalizeBaseUrl(baseUrl) {
  const s = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/* Короткая ссылка приглашения: https://site/j/7K4P9M#<inviteToken>. */
export function buildInviteUrl(baseUrl, roomId, inviteToken) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('Некорректный адрес сайта просмотра');
  if (!isValidRoomId(roomId)) throw new Error('Некорректный идентификатор комнаты');
  if (!isValidToken(inviteToken)) throw new Error('Некорректный токен приглашения');
  return `${base}/j/${roomId}#${inviteToken}`;
}

/* Разбор адреса страницы просмотра. Поддерживает:
   - /j/7K4P9M#<token>          (основной формат)
   - /j/7K4P9M?t=<token>        (запасной, если фрагмент потерялся)
   - ?room=7K4P9M&t=<token>     (локальная отладка)
   Возвращает { roomId, inviteToken } или null. */
export function parseInviteLocation(loc) {
  try {
    const path = String(loc.pathname || '');
    const hash = String(loc.hash || '').replace(/^#/, '');
    const params = new URLSearchParams(String(loc.search || ''));
    let roomId = '';
    const m = /^\/j\/([^/]+)\/?$/.exec(path);
    if (m) roomId = decodeURIComponent(m[1]);
    if (!roomId) roomId = params.get('room') || params.get('r') || '';
    roomId = roomId.toUpperCase();
    const inviteToken = hash || params.get('t') || params.get('token') || '';
    return { roomId, inviteToken };
  } catch {
    return null;
  }
}

/* Маскируем токены в диагностике: никогда не печатаем секрет целиком. */
export function maskSecret(value) {
  const s = String(value || '');
  if (s.length <= 6) return '***';
  return s.slice(0, 3) + '…' + s.slice(-2);
}
