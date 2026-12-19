/* Проверки и ограничители для сервера сигнализации. */

import { LIMITS, ERROR_CODES } from '../../shared/constants/index.js';

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse({ error: code, message: message || code }, status, extraHeaders);
}

/* Сравнение секретов без раннего выхода (constant-time). */
export function safeEqual(a, b) {
  const x = String(a == null ? '' : a);
  const y = String(b == null ? '' : b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/* Хэш IP для журналов и лимитов: сам адрес не храним. */
export async function hashIp(ip) {
  const data = new TextEncoder().encode('screen-share:' + String(ip || 'unknown'));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* Лимит неудачных попыток: скользящее окно + блокировка.
   Чистый класс с внедряемыми часами — легко тестируется. */
export class AttemptLimiter {
  constructor({ limit, windowMs, lockMs, maxKeys = 512 }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.lockMs = lockMs;
    this.maxKeys = maxKeys;
    this.entries = new Map();
    this.lockedTotal = 0;
  }

  prune(now) {
    if (this.entries.size <= this.maxKeys) return;
    for (const [key, e] of this.entries) {
      const locked = e.lockedUntil > now;
      const stale = e.windowStart + this.windowMs * 2 < now && !locked;
      if (stale) this.entries.delete(key);
      if (this.entries.size <= this.maxKeys * 0.75) break;
    }
  }

  /* Заблокирован ли ключ. Возвращает секунды до разблокировки (0 — можно). */
  retryAfter(key, now) {
    const e = this.entries.get(key);
    if (!e) return 0;
    if (e.lockedUntil > now) return Math.ceil((e.lockedUntil - now) / 1000);
    return 0;
  }

  /* Отметить неудачную попытку. Возвращает { remaining, lockedFor }. */
  fail(key, now) {
    let e = this.entries.get(key);
    if (!e || (now - e.windowStart > this.windowMs && e.lockedUntil <= now)) {
      e = { count: 0, windowStart: now, lockedUntil: 0 };
      this.entries.set(key, e);
      this.prune(now);
    }
    e.count++;
    if (e.count >= this.limit) {
      e.lockedUntil = now + this.lockMs;
      e.count = 0;
      e.windowStart = now;
      return { remaining: 0, lockedFor: Math.ceil(this.lockMs / 1000) };
    }
    return { remaining: this.limit - e.count, lockedFor: 0 };
  }

  clear(key) {
    this.entries.delete(key);
  }

  /* Сериализация для Durable Object Storage: счётчики должны переживать
     перезапуск экземпляра. */
  serialize() {
    const out = [];
    for (const [key, e] of this.entries) {
      out.push({ key, count: e.count, windowStart: e.windowStart, lockedUntil: e.lockedUntil });
    }
    return out;
  }

  restore(list) {
    if (!Array.isArray(list)) return;
    this.entries.clear();
    for (const item of list) {
      if (!item || typeof item.key !== 'string') continue;
      this.entries.set(item.key, {
        count: Math.max(0, Number(item.count) || 0),
        windowStart: Number(item.windowStart) || 0,
        lockedUntil: Number(item.lockedUntil) || 0,
      });
    }
  }
}

/* Читает числовую настройку из env с ограничениями. */
export function envInt(env, name, fallback, min, max) {
  const raw = env && env[name] !== undefined ? env[name] : fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function limitsFromEnv(env) {
  const e = env || {};
  const num = (name, fallback, min, max) => {
    const n = Number(e[name]);
    if (e[name] === undefined || !Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
  };
  return {
    ...LIMITS,
    maxRoomsPerDay: num('MAX_ROOMS_PER_DAY', LIMITS.maxRoomsPerDay, 1, 100000),
    maxConcurrentRooms: num('MAX_CONCURRENT_ROOMS', LIMITS.maxConcurrentRooms, 1, 5000),
    roomTtlSeconds: num('ROOM_TTL_SECONDS', LIMITS.roomTtlSeconds, 60, 24 * 3600),
    roomIdleSeconds: num('ROOM_IDLE_SECONDS', LIMITS.roomIdleSeconds, 30, 24 * 3600),
    hostGraceSeconds: num('HOST_GRACE_SECONDS', LIMITS.hostGraceSeconds, 10, 3600),
    defaultMaxViewers: num('DEFAULT_MAX_VIEWERS', LIMITS.defaultMaxViewers, 1, LIMITS.hardMaxViewers),
    hardMaxViewers: num('HARD_MAX_VIEWERS', LIMITS.hardMaxViewers, 1, 32),
    accessTokenTtlSeconds: num('ACCESS_TOKEN_TTL_SECONDS', LIMITS.accessTokenTtlSeconds, 60, 3600),
    maxFailedJoinsPerMinute: num('MAX_FAILED_JOINS_PER_MINUTE', LIMITS.maxFailedJoinsPerMinute, 3, 1000),
    maxSignalingMessagesPerMinute: num('MAX_SIGNALING_MESSAGES_PER_MINUTE', LIMITS.maxSignalingMessagesPerMinute, 30, 10000),
  };
}

/* Необязательный TURN из окружения Worker. Если не задан — только STUN. */
export function turnFromEnv(env) {
  const e = env || {};
  const raw = String(e.TURN_URLS || '').trim();
  if (!raw) return { turnUrls: [], username: '', credential: '' };
  const turnUrls = raw.split(',').map((s) => s.trim()).filter((s) => /^turns?:/i.test(s)).slice(0, 8);
  return {
    turnUrls,
    username: String(e.TURN_USERNAME || '').slice(0, 128),
    credential: String(e.TURN_CREDENTIAL || '').slice(0, 256),
  };
}

export function parseOrigins(env) {
  const raw = (env && env.ALLOWED_ORIGINS ? String(env.ALLOWED_ORIGINS) : '*').trim();
  if (!raw || raw === '*') return '*';
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function corsHeaders(request, env) {
  const origins = parseOrigins(env);
  const origin = request.headers.get('Origin') || '';
  let allow = '';
  if (origins === '*') allow = '*';
  else if (origin && origins.includes(origin)) allow = origin;
  if (!allow) return {};
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,authorization',
    'Access-Control-Max-Age': '86400',
    ...(allow !== '*' ? { Vary: 'Origin' } : {}),
  };
}

export { ERROR_CODES };
