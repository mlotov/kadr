import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInviteUrl, parseInviteLocation, normalizeBaseUrl, isValidRoomId, isValidToken, maskSecret,
} from '../shared/protocol/invite.js';
import {
  parseControlMessage, buildQualityRequest, buildQualityApplied, buildQualityFailed, buildStreamEnded, buildHello,
  buildModeMessage,
} from '../shared/protocol/control.js';
import {
  parseClientMessage, parseServerMessage, buildAuthHost, buildAuthViewer, buildOffer, buildAnswer, buildIce,
  buildSignalingUrl, buildApiUrl, SignalingSocket, buildRoomSettings,
} from '../shared/protocol/signaling.js';
import { AdaptiveQualityController, ADAPTIVE_DEFAULTS } from '../shared/protocol/adaptive.js';
import { QUALITIES, LIMITS, RESOLUTIONS, FPS_OPTIONS, qualityForMaxHeight, normalizeProfile, bitrateFor } from '../shared/constants/index.js';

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
  const q720 = parseControlMessage(JSON.stringify(buildQualityRequest(720)));
  assert.equal(q720.type, 'quality');
  assert.equal(q720.height, 720);
  assert.deepEqual(q720.profile, { height: 720, fps: 30, bitrate: 3000000, contentHint: 'detail' });

  // Профиль v2: разрешение и FPS независимы.
  const q = parseControlMessage(JSON.stringify(buildQualityRequest({ height: 720, fps: 60, bitrate: 4500000, contentHint: 'motion' })));
  assert.equal(q.profile.height, 720);
  assert.equal(q.profile.fps, 60);
  assert.equal(q.profile.bitrate, 4500000);
  assert.equal(q.profile.contentHint, 'motion');

  const applied = parseControlMessage(JSON.stringify(buildQualityApplied({ height: 720, fps: 60 }, { stage: 'measured', actual: { width: 1280, height: 720, fps: 58, bitrate: 4e6 } })));
  assert.equal(applied.type, 'quality-applied');
  assert.equal(applied.stage, 'measured');
  assert.equal(applied.fps, 60);
  assert.equal(applied.actual.height, 720);

  const failed = parseControlMessage(JSON.stringify(buildQualityFailed({ height: 720, fps: 60 }, 'unsupported')));
  assert.equal(failed.type, 'quality-failed');
  assert.equal(failed.reason, 'unsupported');

  const mode = parseControlMessage(JSON.stringify(buildModeMessage({ mode: 'fixed', allowViewerQuality: false, allowViewerMic: true, profile: { height: 1080, fps: 60 } })));
  assert.equal(mode.mode, 'fixed');
  assert.equal(mode.allowViewerQuality, false);
  assert.equal(mode.allowViewerMic, true);
  assert.equal(mode.profile.height, 1080);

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
  // Неизвестный FPS/разрешение отбрасываются.
  assert.equal(parseControlMessage(JSON.stringify({ type: 'quality', height: 720, fps: 47 })), null);
  assert.equal(parseControlMessage(JSON.stringify({ type: 'quality', height: 9999, fps: 30 })), null);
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
  assert.deepEqual(ws.sent[0], { v: 2, type: 'auth', role: 'host', roomId: '7K4P9M', token: TOKEN });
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
  assert.equal(ctl.current.fps, 30);

  const bad = { lossPct: 12, rttMs: 100, jitterMs: 10, fps: 30 };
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
  const good = { lossPct: 0.2, rttMs: 40, jitterMs: 5, fps: 30 };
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
  assert.equal(QUALITIES.length, 8);
});

test('качество: разрешение и FPS независимы, 4K в списке', () => {
  assert.deepEqual(RESOLUTIONS.map((r) => r.height), [360, 480, 540, 720, 900, 1080, 1440, 2160]);
  assert.deepEqual([...FPS_OPTIONS], [15, 24, 25, 30, 50, 60]);
  // 720p 60 к/с допустим и имеет более высокий битрейт, чем 720p 30 к/с.
  assert.ok(bitrateFor(720, 60) > bitrateFor(720, 30));
  assert.equal(bitrateFor(720, 30), 3000000);
  // 540p и 900p — новые ступени между классическими разрешениями.
  assert.ok(bitrateFor(540, 30) > bitrateFor(480, 30));
  assert.ok(bitrateFor(900, 30) > bitrateFor(720, 30) && bitrateFor(900, 30) < bitrateFor(1080, 30));
  // 25 и 50 к/с — новые стандартные частоты.
  assert.ok(bitrateFor(1080, 50) > bitrateFor(1080, 30));
  assert.ok(bitrateFor(1080, 25) < bitrateFor(1080, 30));
  const p = normalizeProfile({ height: 720, fps: 60 });
  assert.equal(p.fps, 60);
  assert.equal(p.bitrate, bitrateFor(720, 60));
  assert.equal(normalizeProfile({ height: 900, fps: 30 }).height, 900);
  assert.equal(normalizeProfile({ height: 540, fps: 25 }).height, 540);
  // Экспериментальные 90/120 проходят только через полный список.
  assert.equal(normalizeProfile({ height: 1080, fps: 120 }).fps, 120);
  assert.equal(normalizeProfile({ height: 720, fps: 47 }), null);
  assert.equal(normalizeProfile({ height: 600, fps: 30 }), null);
  // Битрейт ограничивается сверху.
  // Ручной потолок допускает до 100 Мбит/с.
  assert.equal(normalizeProfile({ height: 360, fps: 15, bitrate: 999_000_000 }).bitrate, 100_000_000);
  assert.equal(normalizeProfile({ height: 360, fps: 15, bitrate: 1 }).bitrate, 200_000);
});

test('адаптация: 60 FPS проверяется по выбранной цели, а не по потолку 30', () => {
  let t = 0;
  const req = [];
  const ctl = new AdaptiveQualityController({ maxHeight: 1080, fps: 60, now: () => t, onRequest: (q, r) => req.push([q.height, q.fps, r]) });
  assert.equal(ctl.current.fps, 60);
  // 20 к/с — это нормально для цели 30 (порог 13.5), но плохо для цели 60 (порог 27).
  const s = { lossPct: 0.2, rttMs: 40, jitterMs: 5, fps: 20 };
  t = ADAPTIVE_DEFAULTS.minDownIntervalMs;
  ctl.noteSample(s); ctl.noteSample(s); ctl.noteSample(s);
  // Сначала снижается частота кадров, разрешение остаётся.
  // Лестница FPS: 60 → 50 → 30 → 25 → 24 → 15.
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 50);
  assert.deepEqual(req.at(-1), [1080, 50, 'auto-down']);
  t += ADAPTIVE_DEFAULTS.minDownIntervalMs;
  ctl.noteSample(s); ctl.noteSample(s); ctl.noteSample(s);
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 30);
});

test('адаптация: неизвестные показатели не считаются хорошими', () => {
  let t = 0;
  const ctl = new AdaptiveQualityController({ maxHeight: 1440, fps: 30, now: () => t });
  // Нет никаких данных — решения нет.
  assert.equal(ctl.noteSample({}), null);
  // Известен только FPS, сеть неизвестна — проверка сети пропускается.
  const s = { fps: 30 };
  t = ADAPTIVE_DEFAULTS.minUpIntervalMs;
  for (let i = 0; i < 8; i++) ctl.noteSample(s);
  // Может поднять разрешение (сеть не мешает), но не из-за «нулевых потерь».
  assert.equal(ctl.current.height, 1440);
});

test('адаптация: перегрузка процессора снижает FPS, а не разрешение', () => {
  let t = 0;
  const req = [];
  const ctl = new AdaptiveQualityController({ maxHeight: 1080, fps: 60, now: () => t, onRequest: (q, r) => req.push([q.height, q.fps, r]) });
  const s = { lossPct: 0.1, rttMs: 30, jitterMs: 3, fps: 60, qualityLimitationReason: 'cpu' };
  t = ADAPTIVE_DEFAULTS.minDownIntervalMs;
  ctl.noteSample(s); ctl.noteSample(s); ctl.noteSample(s);
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 50);
  assert.equal(req.at(-1)[2], 'auto-down');
  t += ADAPTIVE_DEFAULTS.minDownIntervalMs;
  ctl.noteSample(s); ctl.noteSample(s); ctl.noteSample(s);
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 30);
});

test('адаптация: фиксированный режим блокирует автоматику', () => {
  let t = 0;
  const ctl = new AdaptiveQualityController({ maxHeight: 1080, fps: 30, now: () => t });
  ctl.setLocked(true);
  const bad = { lossPct: 20, rttMs: 900, jitterMs: 300, fps: 1 };
  t = ADAPTIVE_DEFAULTS.minDownIntervalMs + 1000;
  for (let i = 0; i < 10; i++) ctl.noteSample(bad);
  assert.equal(ctl.current.height, 1080);
  ctl.setLocked(false);
  for (let i = 0; i < 3; i++) ctl.noteSample(bad);
  // Первая ступень вниз по лестнице разрешений: 1080 → 900.
  assert.equal(ctl.current.height, 900);
});
