/* Расписание очистки: срок жизни комнаты, простой без хозяина,
   удаление неактивных зрителей. Вспомогательные функции для alarm()
   в Durable Object. */

import { isRoomExpired, pruneViewers } from './rooms.js';

export const ALARM_HEARTBEAT_MS = 10 * 60 * 1000;

/* Когда сработает ближайший alarm:
   - истечение срока комнаты;
   - закрытие комнаты, если хозяин пропал (grace-период);
   - периодическая уборка (heartbeat).
   Возвращает timestamp в мс. */
export function nextAlarmAt(room, { now, hostGraceMs, heartbeatMs = ALARM_HEARTBEAT_MS }) {
  let at = now + heartbeatMs;
  if (!room) return at;
  if (room.expiresAt) at = Math.min(at, room.expiresAt);
  if (!room.hostOnline && room.hostOfflineAt) {
    at = Math.min(at, room.hostOfflineAt + hostGraceMs);
  }
  return Math.max(now + 1000, at);
}

/* Что делать при срабатывании alarm. Чистая функция для тестов.
   Возвращает { action: 'close' | 'keep', reason, removedViewerIds, nextAt }. */
export function evaluateAlarm(room, { now, limits }) {
  const hostGraceMs = limits.hostGraceSeconds * 1000;
  if (!room || isRoomExpired(room, now)) {
    return { action: 'close', reason: room && !room.closed ? 'expired' : (room && room.closeReason) || 'expired', removedViewerIds: [], nextAt: 0 };
  }
  if (!room.hostOnline && room.hostOfflineAt && now >= room.hostOfflineAt + hostGraceMs) {
    return { action: 'close', reason: 'host-left', removedViewerIds: [], nextAt: 0 };
  }
  const removedViewerIds = pruneViewers(room, now);
  return {
    action: 'keep',
    reason: '',
    removedViewerIds,
    nextAt: nextAlarmAt(room, { now, hostGraceMs }),
  };
}

/* Безопасный парсинг JSON из тела запроса с ограничением размера. */
export async function readJsonBody(request, maxBytes = 4096) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > maxBytes) return { ok: false, code: 'too-large' };
  let text = '';
  try {
    text = await request.text();
  } catch {
    return { ok: false, code: 'bad-json' };
  }
  if (text.length > maxBytes) return { ok: false, code: 'too-large' };
  if (!text) return { ok: true, value: {} };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, code: 'bad-json' };
    return { ok: true, value };
  } catch {
    return { ok: false, code: 'bad-json' };
  }
}
