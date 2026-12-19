import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  SignalingSocket, parseServerMessageEx, buildAuthHost,
} from '../shared/protocol/signaling.js';
import { PROTOCOL_VERSION } from '../shared/constants/index.js';

/* В исходниках Desktop импорты указывают на ../shared, как в собранном
   dist/. В тестах перенаправляем их на общий каталог shared/. */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.includes('/desktop/src/') && specifier.startsWith('../shared/')) {
      const mapped = new URL(specifier, context.parentURL).href.replace('/desktop/shared/', '/shared/');
      return nextResolve(mapped, context);
    }
    return nextResolve(specifier, context);
  },
});

const { HostSession } = await import('../desktop/src/sender.js');

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWx';
const ROOM = '7K4P9M';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class FakeWS {
  static instances = [];
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWS.instances.push(this);
    FakeWS.last = this;
  }
  open() {
    this.readyState = 1;
    if (this.onopen) this.onopen();
  }
  message(data) {
    if (this.onmessage) this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
  error() {
    if (this.onerror) this.onerror({});
  }
  serverClose(code = 1006, reason = '') {
    this.readyState = 3;
    if (this.onclose) this.onclose({ code, reason });
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(JSON.parse(data));
  }
  close() { this.readyState = 3; }
}

function authOk(role = 'host') {
  return {
    v: PROTOCOL_VERSION,
    type: 'auth-ok',
    role,
    room: { id: ROOM, name: 'Тест', expiresAt: Date.now() + 60000, maxViewers: 2, viewerCount: 0 },
    viewers: [],
    iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
  };
}

function makeSocket(extra = {}) {
  FakeWS.instances = [];
  const errors = [];
  const closes = [];
  const messages = [];
  const states = [];
  const sock = new SignalingSocket({
    baseUrl: 'https://ss.example.test',
    roomId: ROOM,
    WebSocketImpl: FakeWS,
    openTimeoutMs: 30,
    authTimeoutMs: 30,
    onMessage: (m) => messages.push(m),
    onError: (e) => errors.push(e),
    onClose: (c) => closes.push(c),
    onState: (s) => states.push(s),
    ...extra,
  });
  return { sock, errors, closes, messages, states };
}

async function makeHost(t, extra = {}) {
  FakeWS.instances = [];
  const fetchCalls = [];
  const events = [];
  const originalFetch = globalThis.fetch;
  const originalWS = globalThis.WebSocket;
  globalThis.WebSocket = FakeWS;
  globalThis.fetch = async (url, opts = {}) => {
    fetchCalls.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {} });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; globalThis.WebSocket = originalWS; });

  const host = new HostSession({
    emit: (type, payload) => events.push({ type, payload }),
    getSettings: () => ({}),
    socketOpenTimeoutMs: 25,
    socketAuthTimeoutMs: 25,
    reconnectBaseMs: 5,
    maxReconnects: 3,
    startupWatchdogMs: 2000,
    ...extra,
  });
  host.sigBase = 'https://ss.example.test';
  host.room = {
    roomId: ROOM, hostToken: TOKEN, inviteToken: 'InviteToken_1234567890abcd',
    name: 'Тест', maxViewers: 2, expiresAt: Date.now() + 60000,
  };
  host.active = true;
  host.beginStartup();
  host.enterStartupStage('creating-room');
  host.enterStartupStage('ws-open');
  host.connectSignaling();
  return { host, fetchCalls, events };
}

function waitFor(pred, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (pred()) { resolve(); return; }
      if (Date.now() - start > timeoutMs) { reject(new Error('timeout waiting for condition')); return; }
      setTimeout(tick, 5);
    };
    tick();
  });
}

test('1. WebSocket не открывается: таймаут открытия, без зависания', async () => {
  const { sock, errors, closes, states } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  await waitFor(() => closes.length > 0);
  assert.equal(sock.state, 'closed');
  assert.equal(errors[0].code, 'ws-open-timeout');
  assert.equal(errors[0].stage, 'connecting');
  assert.equal(closes[0].errorCode, 'ws-open-timeout');
  assert.ok(states.includes('connecting'));
  assert.equal(sock.isOpen, false);
});

test('2. WebSocket открылся, но сервер молчит: таймаут auth-ok', async () => {
  const { sock, errors, closes } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  const ws = FakeWS.last;
  ws.open();
  assert.equal(sock.state, 'authenticating');
  await waitFor(() => closes.length > 0);
  assert.equal(errors[0].code, 'auth-timeout');
  assert.equal(errors[0].stage, 'authenticating');
  assert.equal(closes[0].errorCode, 'auth-timeout');
  assert.equal(sock.state, 'closed');
});

test('3. Авторизация отправлена, но auth-ok не получен: отправка и отказ по таймауту', async () => {
  const { sock, errors, messages } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  const ws = FakeWS.last;
  ws.open();
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, 'auth');
  assert.equal(ws.sent[0].role, 'host');
  assert.equal(ws.sent[0].roomId, ROOM);
  assert.equal(ws.sent[0].token, TOKEN);
  await waitFor(() => errors.some((e) => e.code === 'auth-timeout'));
  assert.equal(messages.length, 0);
});

test('4. Сервер возвращает auth-ok: состояние authorized и разбор ответа', async () => {
  const { sock, messages, errors, closes } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  const ws = FakeWS.last;
  ws.open();
  ws.message(authOk('host'));
  assert.equal(sock.state, 'authorized');
  assert.equal(sock.isAuthorized, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'auth-ok');
  assert.equal(messages[0].room.id, ROOM);
  assert.equal(errors.length, 0);
  assert.equal(closes.length, 0);

  // Проверка протокола и структуры ответа.
  const mismatch = parseServerMessageEx({ v: PROTOCOL_VERSION + 1, type: 'auth-ok', role: 'host', room: { id: ROOM } });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'protocol-mismatch');
  const badRole = parseServerMessageEx({ type: 'auth-ok', role: 'admin', room: { id: ROOM } });
  assert.equal(badRole.error.code, 'bad-structure');
  const badRoom = parseServerMessageEx({ type: 'auth-ok', role: 'host', room: { id: 'bad' } });
  assert.equal(badRoom.error.code, 'bad-structure');
  assert.equal(parseServerMessageEx({ type: 'auth-ok', role: 'host', room: {} }).error.code, 'bad-structure');
});

test('5. Сервер возвращает unauthorized: без повторных попыток, комната закрывается', async (t) => {
  const { host, fetchCalls, events } = await makeHost(t);
  const ws = FakeWS.last;
  ws.open();
  ws.message({ v: PROTOCOL_VERSION, type: 'error', code: 'unauthorized', message: 'Нет доступа к комнате.' });
  await waitFor(() => events.some((e) => e.type === 'stopped'));
  assert.equal(FakeWS.instances.length, 1, 'повторных подключений быть не должно');
  assert.equal(host.active, false);
  assert.equal(host.room, null);
  assert.equal(host.closing, false);
  assert.equal(host.startupError.includes('доступ'), true);
  const del = fetchCalls.find((c) => c.method === 'DELETE');
  assert.ok(del, 'комната должна быть закрыта через API');
  assert.equal(del.url, `https://ss.example.test/api/rooms/${ROOM}`);
  assert.equal(del.headers.authorization, 'Bearer ' + TOKEN);
  const stopped = events.find((e) => e.type === 'stopped').payload;
  assert.equal(stopped.reason, 'startup-failed');
  assert.equal(stopped.canRetry, true);
});

test('6. Сервер возвращает room-not-found: понятная ошибка и очистка', async (t) => {
  const { host, fetchCalls, events } = await makeHost(t);
  const ws = FakeWS.last;
  ws.open();
  ws.message({ v: PROTOCOL_VERSION, type: 'error', code: 'room-not-found' });
  await waitFor(() => events.some((e) => e.type === 'stopped'));
  const stopped = events.find((e) => e.type === 'stopped').payload;
  assert.equal(stopped.reason, 'startup-failed');
  assert.equal(stopped.title, 'Комната не найдена на сервере');
  assert.equal(FakeWS.instances.length, 1);
  assert.ok(fetchCalls.some((c) => c.method === 'DELETE'));
  assert.equal(host.active, false);
});

test('7. Сервер возвращает internal: переподключение с задержкой и остановка после лимита', async (t) => {
  const { host, fetchCalls, events } = await makeHost(t, { maxReconnects: 2 });
  let ws = FakeWS.last;
  ws.open();
  ws.message({ v: PROTOCOL_VERSION, type: 'error', code: 'internal', message: 'Внутренняя ошибка сервера.' });
  // Вторая попытка.
  await waitFor(() => FakeWS.instances.length === 2);
  assert.equal(host.reconnectAttempt, 1);
  ws = FakeWS.last;
  ws.open();
  ws.message({ v: PROTOCOL_VERSION, type: 'error', code: 'internal' });
  // Третья попытка.
  await waitFor(() => FakeWS.instances.length === 3);
  assert.equal(host.reconnectAttempt, 2);
  ws = FakeWS.last;
  ws.open();
  ws.message({ v: PROTOCOL_VERSION, type: 'error', code: 'internal' });
  // Лимит исчерпан: приложение останавливается, комната закрывается.
  await waitFor(() => events.some((e) => e.type === 'stopped'));
  assert.equal(FakeWS.instances.length, 3);
  assert.equal(host.active, false);
  assert.equal(host.room, null);
  assert.equal(host.startupError.includes('Внутренняя ошибка сервера'), true);
  assert.ok(fetchCalls.some((c) => c.method === 'DELETE'));
  assert.equal(events.find((e) => e.type === 'stopped').payload.reason, 'startup-failed');
});

test('8. Сервер отправляет некорректный JSON: ошибка формата, без зависания', async (t) => {
  const { sock, errors, messages } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  const ws = FakeWS.last;
  ws.open();
  ws.message('{not-json');
  assert.equal(errors[0].code, 'bad-json');
  assert.equal(messages.length, 0);
  sock.disconnect();

  const { host, fetchCalls, events } = await makeHost(t);
  const hws = FakeWS.last;
  hws.open();
  hws.message('{not-json');
  await waitFor(() => events.some((e) => e.type === 'stopped'));
  const stopped = events.find((e) => e.type === 'stopped').payload;
  assert.equal(stopped.reason, 'startup-failed');
  assert.equal(stopped.title, 'Несовместимый ответ сервера');
  assert.equal(FakeWS.instances.length, 1, 'несовместимый формат не повторяем');
  assert.ok(fetchCalls.some((c) => c.method === 'DELETE'));
  assert.equal(host.active, false);
});

test('9. Сервер отправляет неизвестное сообщение: отдельная ошибка unknown-message', async (t) => {
  const { sock, errors } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  const ws = FakeWS.last;
  ws.open();
  ws.message(JSON.stringify({ type: 'future-message', secret: TOKEN }));
  assert.equal(errors[0].code, 'unknown-message');
  assert.equal(errors[0].message.includes(TOKEN), false, 'токен не должен попадать в ошибку');
  sock.disconnect();

  const parsed = parseServerMessageEx({ type: 'future-message' });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'unknown-message');
  const broken = parseServerMessageEx({ foo: 1 });
  assert.equal(broken.error.code, 'bad-structure');
});

test('10. WebSocket закрывается во время авторизации: причина и переподключение', async (t) => {
  const { sock, closes, states } = makeSocket();
  sock.connect(buildAuthHost(ROOM, TOKEN));
  const ws = FakeWS.last;
  ws.open();
  assert.ok(states.includes('authenticating'));
  ws.serverClose(1006, 'gone');
  assert.equal(closes.length, 1);
  assert.equal(closes[0].errorCode, 'ws-closed-during-auth');
  assert.equal(sock.state, 'closed');

  const { host, events } = await makeHost(t, { maxReconnects: 2 });
  const hws = FakeWS.last;
  hws.open();
  hws.serverClose(1006, 'gone');
  await waitFor(() => FakeWS.instances.length === 2);
  assert.equal(host.lastError, 'Соединение закрылось во время авторизации.');
  assert.equal(host.signalAuthorized, false);
  // Дождаться исчерпания попыток и остановки.
  await waitFor(() => events.some((e) => e.type === 'stopped'));
  assert.equal(host.active, false);
});

test('11. Старый WebSocket отвечает после начала переподключения: ответ игнорируется', async (t) => {
  const { host, events } = await makeHost(t);
  const first = FakeWS.last;
  first.open();
  first.serverClose(1006, 'drop');
  await waitFor(() => FakeWS.instances.length === 2);
  const second = FakeWS.last;
  second.open();
  // Старый сокет «оживает» и присылает auth-ok и ошибку.
  first.message(authOk('host'));
  first.error();
  first.serverClose(1000, 'late');
  second.message(authOk('host'));
  assert.equal(host.signalAuthorized, true);
  assert.equal(host.signalState, 'open');
  assert.equal(FakeWS.instances.length, 2);
  assert.equal(events.some((e) => e.type === 'stopped'), false);
});

test('12. Несколько последовательных переподключений и сброс счётчика после auth-ok', async (t) => {
  const { host } = await makeHost(t, { maxReconnects: 5 });
  for (let i = 1; i <= 3; i++) {
    const ws = FakeWS.last;
    ws.open();
    ws.serverClose(1006, 'drop-' + i);
    await waitFor(() => FakeWS.instances.length === i + 1);
    assert.equal(host.reconnectAttempt, i);
  }
  const finalWs = FakeWS.last;
  finalWs.open();
  finalWs.message(authOk('host'));
  assert.equal(host.signalAuthorized, true);
  assert.equal(host.reconnectAttempt, 0);
  assert.equal(FakeWS.instances.length, 4);
  // После успешной авторизации этапы запуска завершены.
  const progress = host.getStartupProgress();
  assert.equal(progress.stages.find((s) => s.id === 'auth-ok').state, 'done');
  assert.equal(progress.stages.find((s) => s.id === 'waiting-viewer').state, 'active');
  assert.equal(progress.error, '');
});

test('13. Очистка комнаты и ресурсов после неудачной авторизации', async (t) => {
  const { host, fetchCalls, events } = await makeHost(t);
  let videoStopped = 0;
  let micStopped = 0;
  const displayTrack = { stop: () => { videoStopped++; }, addEventListener() {}, removeEventListener() {} };
  const micTrack = { stop: () => { micStopped++; } };
  host.videoTrack = displayTrack;
  host.captureStream = { getTracks: () => [displayTrack] };
  host.micTrack = micTrack;
  host.micStream = { getTracks: () => [micTrack] };
  host.baseHeight = 1080;
  host.baseWidth = 1920;
  host.baseFps = 30;
  host.quitNotUsed = undefined;

  const ws = FakeWS.last;
  ws.open();
  ws.message({ v: PROTOCOL_VERSION, type: 'error', code: 'unauthorized' });
  await waitFor(() => events.some((e) => e.type === 'stopped'));

  assert.equal(videoStopped, 1, 'захват экрана должен быть остановлен');
  assert.equal(micStopped, 1, 'микрофон должен быть освобождён');
  assert.equal(host.videoTrack, null);
  assert.equal(host.captureStream, null);
  assert.equal(host.micStream, null);
  assert.equal(host.room, null);
  assert.equal(host.inviteUrl, '');
  assert.equal(host.active, false);
  assert.equal(host.starting, false);
  assert.equal(host.closing, false);
  assert.equal(host.running, false);
  assert.equal(FakeWS.instances.length, 1);
  const del = fetchCalls.filter((c) => c.method === 'DELETE');
  assert.equal(del.length, 1);
  const progress = host.getStartupProgress();
  assert.equal(progress.canRetry, true);
  assert.ok(progress.error.length > 0);
  assert.ok(progress.stages.some((s) => s.state === 'error'));
});
