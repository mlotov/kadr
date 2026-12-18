import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../shared/constants/index.js';
import {
  generateRoomId, generateToken, generateViewerId, generateClientId,
  createRoomRecord, verifyHostToken, verifyInvite, rotateInvite, admitViewer,
  removeViewer, pruneViewers, publicRoomInfo, hostViewerList, isRoomExpired,
} from '../signaling-server/src/rooms.js';
import { AttemptLimiter, safeEqual, limitsFromEnv, parseOrigins, envInt } from '../signaling-server/src/validation.js';
import { nextAlarmAt, evaluateAlarm, readJsonBody } from '../signaling-server/src/cleanup.js';

const NOW = 1_800_000_000_000;
const HOST = 'hostToken_1234567890abcdef';
const INVITE = 'inviteToken_1234567890abcd';

function makeRoom(over = {}) {
  return createRoomRecord({
    roomId: '7K4P9M', name: 'Экран', maxViewers: 2, hostToken: HOST, inviteToken: INVITE, now: NOW, limits: LIMITS, ...over,
  });
}

test('генерация ID и токенов', () => {
  const ids = new Set();
  for (let i = 0; i < 200; i++) {
    const id = generateRoomId();
    assert.match(id, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
    ids.add(id);
  }
  assert.ok(ids.size > 190);
  const t = generateToken();
  assert.match(t, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(generateToken(), t);
  assert.match(generateViewerId(), /^v_[A-Za-z0-9_-]{16}$/);
  assert.match(generateClientId(), /^c_[A-Za-z0-9_-]{16}$/);
});

test('комната: запись, проверка хозяина и приглашения', () => {
  const room = makeRoom();
  assert.equal(room.id, '7K4P9M');
  assert.equal(room.expiresAt, NOW + LIMITS.roomTtlSeconds * 1000);
  assert.equal(room.maxViewers, 2);
  assert.equal(verifyHostToken(room, HOST), true);
  assert.equal(verifyHostToken(room, HOST + 'x'), false);
  assert.equal(verifyHostToken(room, ''), false);
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);

  assert.equal(verifyInvite(room, INVITE, NOW).ok, true);
  assert.equal(verifyInvite(room, 'wrong_token_1234567890', NOW).code, 'invalid-invite');
  assert.equal(verifyInvite(room, '', NOW).ok, false);
  assert.equal(verifyInvite(room, INVITE, NOW + LIMITS.roomTtlSeconds * 1000).code, 'room-expired');
  room.closed = true;
  assert.equal(verifyInvite(room, INVITE, NOW).code, 'room-not-found');
});

test('ротация приглашения отзывает старый токен', () => {
  const room = makeRoom();
  const fresh = rotateInvite(room, NOW + 1000);
  assert.notEqual(fresh, INVITE);
  assert.equal(verifyInvite(room, INVITE, NOW + 1000).code, 'invite-revoked');
  assert.equal(verifyInvite(room, fresh, NOW + 1000).ok, true);
  assert.equal(room.inviteVersion, 2);
  // Список отозванных не растёт бесконечно
  for (let i = 0; i < 20; i++) rotateInvite(room, NOW + 2000 + i);
  assert.ok(room.revokedInvites.length <= 8);
});

test('допуск зрителей: приглашение, лимит, переподключение', () => {
  const room = makeRoom();
  const a = admitViewer(room, { inviteToken: INVITE, clientId: generateClientId(), name: 'Первый', now: NOW, limits: LIMITS });
  assert.equal(a.ok, true);
  assert.equal(a.rejoin, false);
  assert.equal(a.viewer.connected, true);
  assert.ok(a.viewer.accessToken.length >= 32);
  assert.equal(publicRoomInfo(room).viewerCount, 1);
  assert.equal(publicRoomInfo(room).id, '7K4P9M');
  assert.equal(JSON.stringify(publicRoomInfo(room)).includes(HOST), false);
  assert.equal(JSON.stringify(hostViewerList(room)).includes(a.viewer.accessToken), false);

  const b = admitViewer(room, { inviteToken: INVITE, clientId: generateClientId(), name: 'Второй', now: NOW, limits: LIMITS });
  assert.equal(b.ok, true);
  // Третий сверх лимита
  const c = admitViewer(room, { inviteToken: INVITE, clientId: generateClientId(), name: 'Третий', now: NOW, limits: LIMITS });
  assert.equal(c.ok, false);
  assert.equal(c.code, 'room-full');
  // Неверное приглашение
  const d = admitViewer(room, { inviteToken: 'wrong_token_1234567890abcd', clientId: generateClientId(), now: NOW, limits: LIMITS });
  assert.equal(d.ok, false);
  assert.equal(d.code, 'invalid-invite');

  // Тот же clientId занимает своё место, а не создаёт новое
  const oldToken = a.viewer.accessToken;
  const again = admitViewer(room, { inviteToken: INVITE, clientId: a.viewer.clientId, name: 'Первый', now: NOW + 5000, limits: LIMITS });
  assert.equal(again.ok, true);
  assert.equal(again.rejoin, true);
  assert.equal(again.viewer.id, a.viewer.id);
  assert.notEqual(again.viewer.accessToken, oldToken);
  assert.equal(admitViewer(room, { accessToken: oldToken, now: NOW + 5500, limits: LIMITS }).ok, false);
  assert.equal(Object.keys(room.viewers).length, 2);

  // Переподключение по временному токену
  const rejoin = admitViewer(room, { accessToken: again.viewer.accessToken, now: NOW + 6000, limits: LIMITS });
  assert.equal(rejoin.ok, true);
  assert.equal(rejoin.viewer.id, a.viewer.id);
  assert.equal(rejoin.rejoin, true);
  const badTok = admitViewer(room, { accessToken: 'wrongtoken_1234567890abcdef', now: NOW + 6000, limits: LIMITS });
  assert.equal(badTok.ok, false);
  assert.equal(badTok.code, 'unauthorized');

  // Истёкший временный токен не принимается после уборки
  removeViewer(room, a.viewer.id);
  assert.equal(room.viewers[a.viewer.id], undefined);
  assert.equal(removeViewer(room, a.viewer.id), false);
});

test('уборка зрителей и alarm', () => {
  const room = makeRoom();
  const a = admitViewer(room, { inviteToken: INVITE, clientId: generateClientId(), now: NOW, limits: LIMITS });
  a.viewer.connected = false;
  // Токен ещё жив — зрителя не удаляем
  assert.deepEqual(pruneViewers(room, NOW + 1000), []);
  assert.ok(room.viewers[a.viewer.id]);
  // После истечения временного токена — удаляем
  const later = NOW + LIMITS.accessTokenTtlSeconds * 1000 + 1;
  assert.deepEqual(pruneViewers(room, later), [a.viewer.id]);
  assert.deepEqual(room.viewers, {});

  const limits = { ...LIMITS, hostGraceSeconds: 90 };
  assert.equal(isRoomExpired(room, NOW + 10), false);
  assert.equal(isRoomExpired(room, room.expiresAt), true);

  const hostOffline = makeRoom();
  hostOffline.hostOnline = false;
  hostOffline.hostOfflineAt = NOW;
  const keep = evaluateAlarm(hostOffline, { now: NOW + 1000, limits });
  assert.equal(keep.action, 'keep');
  assert.ok(keep.nextAt <= NOW + 90000 + 1);
  const close = evaluateAlarm(hostOffline, { now: NOW + 90000, limits });
  assert.equal(close.action, 'close');
  assert.equal(close.reason, 'host-left');

  const expired = evaluateAlarm(makeRoom(), { now: NOW + LIMITS.roomTtlSeconds * 1000, limits });
  assert.equal(expired.action, 'close');
  assert.equal(expired.reason, 'expired');

  const at = nextAlarmAt(makeRoom(), { now: NOW, hostGraceMs: 90000 });
  assert.ok(at <= NOW + 10 * 60 * 1000);
});

test('ограничитель попыток входа', () => {
  const lim = new AttemptLimiter({ limit: 3, windowMs: 60000, lockMs: 30000 });
  assert.equal(lim.retryAfter('ip1', 0), 0);
  assert.equal(lim.fail('ip1', 0).remaining, 2);
  assert.equal(lim.fail('ip1', 0).remaining, 1);
  const third = lim.fail('ip1', 0);
  assert.equal(third.remaining, 0);
  assert.equal(third.lockedFor, 30);
  assert.equal(lim.retryAfter('ip1', 1000), 29);
  assert.equal(lim.retryAfter('ip1', 31000), 0);
  lim.clear('ip1');
  assert.equal(lim.retryAfter('ip1', 1000), 0);
});

test('настройки из env и CORS', () => {
  assert.equal(envInt({ A: '5' }, 'A', 10, 1, 3), 3);
  assert.equal(envInt({}, 'A', 2, 1, 3), 2);
  assert.equal(envInt({}, 'A', 50, 1, 3), 3);
  const lim = limitsFromEnv({ MAX_ROOMS_PER_DAY: '7', HARD_MAX_VIEWERS: '4', DEFAULT_MAX_VIEWERS: '2', ROOM_TTL_SECONDS: '120' });
  assert.equal(lim.maxRoomsPerDay, 7);
  assert.equal(lim.hardMaxViewers, 4);
  assert.equal(lim.roomTtlSeconds, 120);
  assert.equal(parseOrigins({ ALLOWED_ORIGINS: '*' }), '*');
  assert.deepEqual(parseOrigins({ ALLOWED_ORIGINS: 'https://a.test, http://tauri.localhost' }), ['https://a.test', 'http://tauri.localhost']);
});

test('readJsonBody: лимит размера и мусор', async () => {
  const mk = (body) => new Request('https://x/', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.deepEqual((await readJsonBody(mk('{"a":1}'), 100)).value, { a: 1 });
  assert.equal((await readJsonBody(mk('not json'), 100)).ok, false);
  assert.equal((await readJsonBody(mk('{"a":"' + 'x'.repeat(200) + '"}'), 100)).code, 'too-large');
  assert.deepEqual((await readJsonBody(mk(''), 100)).value, {});
});
