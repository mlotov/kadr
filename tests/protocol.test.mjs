import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInviteUrl, parseInviteLocation, normalizeBaseUrl, isValidRoomId, isValidToken, maskSecret,
} from '../shared/protocol/invite.js';
import {
  parseControlMessage, buildQualityRequest, buildQualityApplied, buildQualityFailed, buildStreamEnded, buildHello,
} from '../shared/protocol/control.js';
import {
  parseClientMessage, parseServerMessage, buildAuthHost, buildAuthViewer, buildOffer, buildAnswer, buildIce,
  buildSignalingUrl, buildApiUrl, SignalingSocket, buildRoomSettings,
} from '../shared/protocol/signaling.js';
import { AdaptiveQualityController, ADAPTIVE_DEFAULTS } from '../shared/protocol/adaptive.js';
import { QUALITIES, LIMITS, qualityForMaxHeight } from '../shared/constants/index.js';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWx';

test('приглашение: короткая ссылка и разбор', () => {
  const url = buildInviteUrl('https://screen-share.pages.dev/', '7K4P9M', TOKEN);
  assert.equal(url, `https://screen-share.pages.dev/j/7K4P9M#${TOKEN}`);
  const parsed = parseInviteLocation({ pathname: '/j/7k4p9m', hash: '#' + TOKEN, search: '' });
  assert.deepEqual(parsed, { roomId: '7K4P9M', inviteToken: TOKEN });
  // Запасной вариант с query-параметрами
  const alt = parseInviteLocation({ pathname: '/j/7K4P9M', hash: '', search: '?t=' + TOKEN });
  assert.equal(alt.inviteToken, TOKEN);
  const local = parseInviteLocation({ pathname: '/', hash: '', search: '?room=7K4P9M&t=' + TOKEN });
  assert.equal(local.roomId, '7K4P9M');
  // Фрагмента нет — токена нет, доступ не даётся
  const noTok = parseInviteLocation({ pathname: '/j/7K4P9M', hash: '', search: '' });
  assert.equal(noTok.inviteToken, '');
});

test('приглашение: проверки форматов', () => {
  assert.equal(isValidRoomId('7K4P9M'), true);
  assert.equal(isValidRoomId('7k4p9m'), false);
  assert.equal(isValidRoomId('O0I1L2'), false);
  assert.equal(isValidRoomId('7K4P9'), false);
  assert.equal(isValidRoomId('7K4P9M '), false);
  assert.equal(isValidToken(TOKEN), true);
  assert.equal(isValidToken('short'), false);
  assert.equal(isValidToken('a'.repeat(200)), false);
  assert.equal(isValidToken('has space in the token value'), false);
  assert.equal(normalizeBaseUrl('javascript:alert(1)'), '');
  assert.equal(normalizeBaseUrl('https://example.com/'), 'https://example.com');
  assert.throws(() => buildInviteUrl('https://example.com', 'bad', TOKEN));
  assert.equal(maskSecret(TOKEN).includes(TOKEN), false);
});

test('управляющие сообщения DataChannel: сборка и разбор', () => {
  assert.deepEqual(parseControlMessage(JSON.stringify(buildQualityRequest(720))), { type: 'quality', height: 720 });
  assert.deepEqual(parseControlMessage(JSON.stringify(buildQualityApplied(720, '720p'))), { type: 'quality-applied', height: 720, label: '720p' });
  assert.deepEqual(parseControlMessage(JSON.stringify(buildQualityFailed(720, '720p'))), { type: 'quality-failed', height: 720, label: '720p' });
  assert.deepEqual(parseControlMessage(JSON.stringify(buildStreamEnded())), { type: 'stream-ended' });
  assert.deepEqual(parseControlMessage(JSON.stringify(buildHello('host', 1))), { type: 'hello', role: 'host', version: 1 });
  // Мусор и лишние поля
  assert.equal(parseControlMessage('not json'), null);
  assert.equal(parseControlMessage(''), null);
  assert.equal(parseControlMessage(JSON.stringify({ type: 'quality', height: '720' })), null);
  assert.equal(parseControlMessage(JSON.stringify({ type: 'unknown' })), null);
  assert.equal(parseControlMessage(JSON.stringify({ type: 'quality', height: 720, extra: 'x'.repeat(5000) })), null);
  assert.equal(parseControlMessage('x'.repeat(LIMITS.maxControlBytes + 1)), null);
  assert.deepEqual(parseControlMessage(JSON.stringify({ type: 'quality-applied', height: 720, label: 'x'.repeat(100) })).label.length, 16);
});

test('сигнализация: сообщения клиента', () => {
  const a = parseClientMessage(JSON.stringify(buildAuthHost('7K4P9M', TOKEN)));
  assert.equal(a.ok, true);
  assert.equal(a.msg.role, 'host');
  assert.equal(a.msg.roomId, '7K4P9M');

  const v = parseClientMessage(JSON.stringify(buildAuthViewer('7K4P9M', { inviteToken: TOKEN, clientId: 'c_12345678', name: '  Телефон\u0000 ' })));
  assert.equal(v.ok, true);
  assert.equal(v.msg.inviteToken, TOKEN);
  assert.equal(v.msg.name, 'Телефон');

  // Только ID комнаты — недостаточно
  assert.equal(parseClientMessage({ type: 'auth', role: 'viewer', roomId: '7K4P9M' }).ok, false);
  assert.equal(parseClientMessage({ type: 'auth', role: 'host', roomId: '7K4P9M', token: 'bad' }).ok, false);
  assert.equal(parseClientMessage({ type: 'auth', role: 'viewer', roomId: 'bad', inviteToken: TOKEN }).code, 'invalid-room');

  const sdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n';
  const offer = parseClientMessage(buildOffer('v_1234567890abcdef', sdp));
  assert.equal(offer.ok, true);
  assert.equal(offer.msg.to, 'v_1234567890abcdef');
  assert.equal(parseClientMessage(buildOffer('v_1234567890abcdef', 'v=0' + 'x'.repeat(LIMITS.maxSdpLength))).ok, false);
  assert.equal(parseClientMessage(buildOffer('not-a-viewer', sdp)).ok, false);
  assert.equal(parseClientMessage(buildAnswer(sdp)).ok, true);
  assert.equal(parseClientMessage(buildIce('candidate:1 1 udp 1 1.2.3.4 1 typ host', 'v_1234567890abcdef')).ok, true);
  assert.equal(parseClientMessage(buildIce('javascript:alert(1)')).ok, false);
  assert.equal(parseClientMessage(buildIce(null, 'v_1234567890abcdef')).msg.candidate, null);
  assert.equal(parseClientMessage({ type: 'kick', viewerId: 'v_1234567890abcdef' }).ok, true);
  assert.equal(parseClientMessage({ type: 'end' }).ok, true);
  assert.equal(parseClientMessage({ type: 'leave' }).ok, true);
  assert.equal(parseClientMessage({ type: '__proto__' }).ok, false);
  assert.equal(parseClientMessage('x'.repeat(LIMITS.maxMessageBytes + 1)).code, 'message-too-large');
});

test('сигнализация: сообщения сервера', () => {
  const auth = parseServerMessage({
    type: 'auth-ok', role: 'viewer', room: { id: '7K4P9M', name: 'Экран', expiresAt: 123, maxViewers: 2, viewerCount: 1 },
    viewerId: 'v_1234567890abcdef', accessToken: TOKEN, accessTokenExpiresAt: 999,
    iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'evil' }],
  });
  assert.equal(auth.type, 'auth-ok');
  assert.equal(auth.iceServers.length, 1);
  assert.equal(parseServerMessage({ type: 'auth-ok', role: 'viewer', room: { id: 'bad' } }), null);
  const joined = parseServerMessage({ type: 'viewer-joined', viewer: { id: 'v_1234567890abcdef', name: 'Я' }, rejoin: true });
  assert.equal(joined.rejoin, true);
  const offer = parseServerMessage({ type: 'offer', sdp: 'v=0\r\n', from: 'host' });
  assert.equal(offer.sdp, 'v=0\r\n');
  assert.equal(parseServerMessage({ type: 'offer', sdp: 'bad' }), null);
  assert.equal(parseServerMessage({ type: 'answer', from: 'v_1234567890abcdef', sdp: 'v=0\r\n' }).from, 'v_1234567890abcdef');
  assert.equal(parseServerMessage({ type: 'ice', candidate: 'candidate:1 1 udp 1 1.2.3.4 1 typ host', from: 'host' }).candidate.startsWith('candidate:'), true);
  assert.equal(parseServerMessage({ type: 'error', code: 'invalid-invite' }).message.length > 0, true);
  assert.equal(parseServerMessage({ type: 'weird' }), null);
});

test('URL сервера сигнализации', () => {
  assert.equal(buildSignalingUrl('https://ss.example.workers.dev/', '7K4P9M'), 'wss://ss.example.workers.dev/ws?room=7K4P9M');
  assert.equal(buildSignalingUrl('http://127.0.0.1:8791', '7K4P9M'), 'ws://127.0.0.1:8791/ws?room=7K4P9M');
  assert.equal(buildSignalingUrl('wss://ss.example.workers.dev/api', '7K4P9M'), 'wss://ss.example.workers.dev/api/ws?room=7K4P9M');
  assert.equal(buildApiUrl('https://ss.example.workers.dev/', '/api/rooms'), 'https://ss.example.workers.dev/api/rooms');
  assert.throws(() => buildSignalingUrl('ftp://x', '7K4P9M'));
});

test('SignalingSocket: отправляет auth после открытия и разбирает ответы', () => {
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeWS.last = this; }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  const got = [];
  const sock = new SignalingSocket({
    baseUrl: 'https://ss.example.workers.dev', roomId: '7K4P9M', WebSocketImpl: FakeWS,
    onMessage: (m) => got.push(m),
  });
  sock.connect(buildAuthHost('7K4P9M', TOKEN));
  const ws = FakeWS.last;
  assert.equal(ws.url, 'wss://ss.example.workers.dev/ws?room=7K4P9M');
  ws.readyState = 1; ws.onopen();
  assert.deepEqual(ws.sent[0], { v: 1, type: 'auth', role: 'host', roomId: '7K4P9M', token: TOKEN });
  ws.onmessage({ data: JSON.stringify({ type: 'pong' }) });
  ws.onmessage({ data: 'garbage' });
  assert.deepEqual(got, [{ type: 'pong' }]);
  assert.equal(sock.isOpen, true);
  sock.disconnect();
  assert.equal(sock.isOpen, false);
});

test('комната на ходу: room-settings от хоста и room-updated для зрителей', () => {
  const parsed = parseClientMessage(JSON.stringify(buildRoomSettings({ name: 'Новое имя', maxViewers: 3 })));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.msg, { type: 'room-settings', name: 'Новое имя', maxViewers: 3 });
  const onlyName = parseClientMessage(JSON.stringify(buildRoomSettings({ name: 'A' })));
  assert.deepEqual(onlyName.msg, { type: 'room-settings', name: 'A' });
  const clamped = parseClientMessage(JSON.stringify(buildRoomSettings({ maxViewers: 99 })));
  assert.equal(clamped.msg.maxViewers, LIMITS.hardMaxViewers);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'room-settings' })).ok, false);

  const updated = parseServerMessage(JSON.stringify({
    type: 'room-updated',
    room: { id: '7K4P9M', name: 'Новое имя', expiresAt: 123, maxViewers: 3, viewerCount: 1 },
  }));
  assert.equal(updated.type, 'room-updated');
  assert.equal(updated.room.name, 'Новое имя');
  assert.equal(updated.room.maxViewers, 3);
  assert.equal(parseServerMessage(JSON.stringify({ type: 'room-updated', room: { id: 'bad' } })), null);
});

test('адаптивное качество: гистерезис, ручной режим, потолок устройства', () => {
  let t = 0;
  const requests = [];
  const ctl = new AdaptiveQualityController({ maxHeight: 1440, now: () => t, onRequest: (q, reason) => requests.push([q.height, reason]) });
  assert.equal(ctl.current.height, 1440);

  const bad = { lossPct: 12, rttMs: 100, jitterMs: 10, fps: 60 };
  // Двух плохих замеров недостаточно
  ctl.noteSample(bad); ctl.noteSample(bad);
  assert.equal(ctl.current.height, 1440);
  // Третий подряд — снижение (интервал с последнего переключения прошёл)
  t = ADAPTIVE_DEFAULTS.minDownIntervalMs;
  ctl.noteSample(bad);
  assert.equal(ctl.current.height, 1080);
  assert.deepEqual(requests.at(-1), [1080, 'auto-down']);

  // Сразу второй шаг вниз не делается: пауза 8 секунд
  t += 1000;
  ctl.noteSample(bad); ctl.noteSample(bad); ctl.noteSample(bad);
  assert.equal(ctl.current.height, 1080);

  // Хорошие замеры: 7 недостаточно, 8-й поднимает ступень (после паузы 16 с)
  const good = { lossPct: 0.2, rttMs: 40, jitterMs: 5, fps: 60 };
  t += ADAPTIVE_DEFAULTS.minUpIntervalMs;
  for (let i = 0; i < 7; i++) ctl.noteSample(good);
  assert.equal(ctl.current.height, 1080);
  ctl.noteSample(good);
  assert.equal(ctl.current.height, 1440);
  assert.deepEqual(requests.at(-1), [1440, 'auto-up']);

  // Ручной выбор отключает автоматику
  t += 100000;
  ctl.requestManual(480);
  assert.equal(ctl.current.height, 480);
  assert.equal(ctl.manual, true);
  for (let i = 0; i < 20; i++) ctl.noteSample(bad);
  assert.equal(ctl.current.height, 480);
  ctl.enableAuto();
  assert.equal(ctl.noteSample({ ...bad }), null);

  // Потолок устройства: телефон с экраном 720p не получает 2K
  let t2 = 0;
  const req2 = [];
  const phone = new AdaptiveQualityController({ maxHeight: 720, now: () => t2, onRequest: (q) => req2.push(q.height) });
  assert.equal(phone.current.height, 720);
  phone.setDeviceMaxHeight(360);
  assert.equal(phone.current.height, 360);
  assert.equal(qualityForMaxHeight(720).label, '720p');
  assert.equal(QUALITIES.length, 6);
});
