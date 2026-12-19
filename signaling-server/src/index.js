/* Точка входа Cloudflare Worker: REST для комнат и WebSocket-сигнализация.
   Видео и звук через Worker не проходят — только SDP/ICE и управление. */

import {
  PROTOCOL_VERSION,
  ERROR_CODES,
  ERROR_MESSAGES,
} from '../../shared/constants/index.js';
import { isValidRoomId } from '../../shared/protocol/invite.js';
import {
  jsonResponse,
  errorResponse,
  corsHeaders,
  limitsFromEnv,
  hashIp,
} from './validation.js';
import {
  generateRoomId,
  generateToken,
  createRoomRecord,
  publicRoomInfo,
} from './rooms.js';
import { readJsonBody } from './cleanup.js';

export { RoomDurableObject, ControlDurableObject } from './signaling.js';

function withCors(response, cors) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* Безопасный серверный лог: без токенов, IP и содержимого сообщений. */
function safeLog(event, fields = {}) {
  try {
    const safe = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      safe[k] = typeof v === 'string' ? v.slice(0, 80) : v;
    }
    console.log('[worker] ' + event + ' ' + JSON.stringify(safe));
  } catch { /* лог не должен ломать обработку */ }
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown';
}

/* Локальный резервный ограничитель на случай недоступности Control DO.
   Не полагаемся только на счётчики в памяти: при сбое защиты не даём
   бесконтрольно создавать комнаты. */
const localRate = new Map();

function localRateHit(key, { limit, windowMs, lockMs }, now) {
  const e = localRate.get(key) || { windowStart: now, count: 0, lockedUntil: 0 };
  if (e.lockedUntil > now) return { allowed: false, retryAfterSeconds: Math.ceil((e.lockedUntil - now) / 1000) };
  if (now - e.windowStart > windowMs) { e.windowStart = now; e.count = 0; }
  e.count++;
  if (e.count > limit) {
    e.lockedUntil = now + lockMs;
    e.count = 0;
    e.windowStart = now;
    localRate.set(key, e);
    return { allowed: false, retryAfterSeconds: Math.ceil(lockMs / 1000) };
  }
  localRate.set(key, e);
  if (localRate.size > 1000) {
    for (const [k, v] of localRate) { if (v.lockedUntil <= now && now - v.windowStart > windowMs * 2) localRate.delete(k); }
  }
  return { allowed: true };
}

async function rateHit(env, key, { limit, windowMs, lockMs }) {
  const now = Date.now();
  try {
    const stub = env.CONTROL.get(env.CONTROL.idFromName('rate:' + key));
    const res = await stub.fetch('https://control/rate-hit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit, windowMs, lockMs, now }),
    });
    if (!res.ok) return localRateHit(key, { limit, windowMs, lockMs }, now);
    return await res.json();
  } catch {
    // Control DO недоступен: ограничиваем локально, а не пропускаем всё.
    return localRateHit(key, { limit, windowMs, lockMs }, now);
  }
}

async function handleCreateRoom(request, env, limits, cors) {
  const ip = clientIp(request);
  const ipHash = await hashIp(ip);
  const rate = await rateHit(env, 'create-room:' + ipHash, { limit: 10, windowMs: 60_000, lockMs: 120_000 });
  if (!rate.allowed) {
    return withCors(errorResponse(429, ERROR_CODES.RATE_LIMITED,
      `Слишком много запросов. Повторите через ${rate.retryAfterSeconds || 60} с.`), cors);
  }

  const { ok, value } = await readJsonBody(request, 4096);
  if (!ok) return withCors(errorResponse(400, ERROR_CODES.BAD_REQUEST), cors);
  const name = typeof value.name === 'string' ? value.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 48) : '';
  const requestedViewers = Number(value.maxViewers);
  const maxViewers = Number.isFinite(requestedViewers)
    ? Math.max(1, Math.min(limits.hardMaxViewers, Math.floor(requestedViewers)))
    : limits.defaultMaxViewers;

  const quotaStub = env.CONTROL.get(env.CONTROL.idFromName('quota'));
  const now = Date.now();

  // Подбираем свободный короткий ID (коллизии практически исключены,
  // но проверяем через Durable Object).
  for (let attempt = 0; attempt < 6; attempt++) {
    const roomId = generateRoomId();
    const hostToken = generateToken(24);
    const inviteToken = generateToken(24);
    const record = createRoomRecord({ roomId, name, maxViewers, hostToken, inviteToken, now, limits });

    const reserveRes = await quotaStub.fetch('https://control/reserve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roomId, now,
        maxPerDay: limits.maxRoomsPerDay,
        maxConcurrent: limits.maxConcurrentRooms,
      }),
    });
    const reserve = reserveRes.ok ? await reserveRes.json() : { allowed: false, reason: 'internal' };
    if (!reserve.allowed) {
      const message = reserve.reason === 'daily'
        ? 'Исчерпан бесплатный дневной лимит комнат. Новые комнаты будут доступны после полуночи UTC.'
        : 'Сейчас открыто слишком много комнат. Попробуйте через минуту.';
      return withCors(jsonResponse({ error: ERROR_CODES.CAPACITY, reason: reserve.reason || 'capacity', message }, 503), cors);
    }

    const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    let initRes;
    try {
      initRes = await stub.fetch('https://room/init', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(record),
      });
    } catch {
      initRes = null;
    }
    if (initRes && initRes.status === 409) {
      // ID занят — освобождаем квоту и пробуем новый.
      await quotaStub.fetch('https://control/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId }),
      });
      continue;
    }
    if (!initRes || !initRes.ok) {
      safeLog('room-init-failed', { room: roomId, status: initRes ? initRes.status : 0 });
      await quotaStub.fetch('https://control/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId }),
      });
      return withCors(errorResponse(500, ERROR_CODES.INTERNAL, ERROR_MESSAGES.internal), cors);
    }

    safeLog('room-created', { room: roomId, maxViewers });
    return withCors(jsonResponse({
      roomId,
      hostToken,
      inviteToken,
      name,
      maxViewers,
      expiresAt: record.expiresAt,
      protocol: PROTOCOL_VERSION,
      room: publicRoomInfo(record),
    }, 201), cors);
  }
  return withCors(errorResponse(503, ERROR_CODES.CAPACITY, 'Не удалось выделить комнату. Попробуйте ещё раз.'), cors);
}

async function handleRotateInvite(request, env, roomId, cors) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return withCors(errorResponse(401, ERROR_CODES.UNAUTHORIZED), cors);
  const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
  const res = await stub.fetch('https://room/invite/rotate', {
    method: 'POST',
    headers: { authorization: auth },
  });
  const data = await res.json().catch(() => ({ ok: false, error: ERROR_CODES.INTERNAL }));
  if (!res.ok || !data.ok) {
    const code = data.error || ERROR_CODES.INTERNAL;
    return withCors(errorResponse(res.status === 410 ? 410 : res.status === 401 ? 401 : 500, code), cors);
  }
  return withCors(jsonResponse({ inviteToken: data.inviteToken }, 200), cors);
}

async function handleCloseRoom(request, env, roomId, cors) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return withCors(errorResponse(401, ERROR_CODES.UNAUTHORIZED), cors);
  const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
  const res = await stub.fetch('https://room/close', {
    method: 'POST',
    headers: { authorization: auth },
  });
  const data = await res.json().catch(() => ({ ok: false, error: ERROR_CODES.INTERNAL }));
  if (!res.ok || !data.ok) {
    return withCors(errorResponse(res.status === 401 ? 401 : 410, data.error || ERROR_CODES.INTERNAL), cors);
  }
  return withCors(jsonResponse({ ok: true }, 200), cors);
}

async function handleWebSocket(request, env, roomId) {
  if (!isValidRoomId(roomId)) {
    safeLog('ws-invalid-room', {});
    return errorResponse(400, ERROR_CODES.INVALID_ROOM);
  }
  const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
  const headers = new Headers(request.headers);
  headers.set('x-client-ip', clientIp(request));
  const forwarded = new Request('https://room/ws', { method: 'GET', headers });
  try {
    const response = await stub.fetch(forwarded);
    safeLog('ws-forwarded', { room: roomId, status: response.status });
    return response;
  } catch (err) {
    safeLog('ws-forward-error', { room: roomId, error: String(err && err.message || err) });
    return errorResponse(500, ERROR_CODES.INTERNAL, ERROR_MESSAGES.internal);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: cors });
      }
      if (url.pathname === '/health' && request.method === 'GET') {
        return withCors(jsonResponse({
          ok: true,
          service: 'screen-share-signaling',
          protocol: PROTOCOL_VERSION,
          time: Date.now(),
        }), cors);
      }

      const limits = limitsFromEnv(env);

      if (url.pathname === '/api/rooms' && request.method === 'POST') {
        return await handleCreateRoom(request, env, limits, cors);
      }

      const rotateMatch = /^\/api\/rooms\/([^/]+)\/invite\/rotate$/.exec(url.pathname);
      if (rotateMatch && request.method === 'POST') {
        const roomId = decodeURIComponent(rotateMatch[1]).toUpperCase();
        if (!isValidRoomId(roomId)) return withCors(errorResponse(400, ERROR_CODES.INVALID_ROOM), cors);
        return await handleRotateInvite(request, env, roomId, cors);
      }

      const roomMatch = /^\/api\/rooms\/([^/]+)$/.exec(url.pathname);
      if (roomMatch && request.method === 'DELETE') {
        const roomId = decodeURIComponent(roomMatch[1]).toUpperCase();
        if (!isValidRoomId(roomId)) return withCors(errorResponse(400, ERROR_CODES.INVALID_ROOM), cors);
        return await handleCloseRoom(request, env, roomId, cors);
      }

      if (url.pathname === '/ws' && request.method === 'GET') {
        const roomId = (url.searchParams.get('room') || '').toUpperCase();
        return await handleWebSocket(request, env, roomId);
      }

      return withCors(errorResponse(404, 'not-found', 'Не найдено'), cors);
    } catch (err) {
      safeLog('worker-internal-error', { error: String(err && err.message || err) });
      return withCors(errorResponse(500, ERROR_CODES.INTERNAL,
        ERROR_MESSAGES.internal), cors);
    }
  },
};
