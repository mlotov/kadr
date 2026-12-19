/* Локальный e2e-тест сервера сигнализации (wrangler dev --local).
   Запуск: node signaling-server/test-e2e.mjs [http://127.0.0.1:8787] */

const BASE = (process.argv[2] || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const WS = BASE.replace(/^http/, 'ws');

function api(path, opts = {}) {
  return fetch(BASE + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
}

async function waitHealth(timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return await r.json();
    } catch { /* ещё не поднялся */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Сервер не ответил на /health за ' + timeoutMs + ' мс');
}

function connect(roomId) {
  const ws = new WebSocket(`${WS}/ws?room=${roomId}`);
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) { const w = waiters.splice(idx, 1)[0]; clearTimeout(w.timer); w.resolve(msg); }
    else inbox.push(msg);
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
  const expect = (pred, timeoutMs = 8000) => {
    const idx = inbox.findIndex(pred);
    if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for message; inbox=' + JSON.stringify(inbox))), timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };
  return { ws, opened, send: (o) => ws.send(JSON.stringify(o)), expect };
}

let passed = 0;
function check(cond, name) {
  if (!cond) throw new Error('FAILED: ' + name);
  passed++;
  console.log('ok -', name);
}

const health = await waitHealth();
check(health.ok === true, 'health');

// Создание комнаты
const createRes = await api('/api/rooms', { method: 'POST', body: JSON.stringify({ name: 'Тест', maxViewers: 2 }) });
check(createRes.status === 201, 'create room 201');
const room = await createRes.json();
check(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/.test(room.roomId), 'room id format: ' + room.roomId);
check(typeof room.hostToken === 'string' && room.hostToken.length >= 32, 'host token');
check(typeof room.inviteToken === 'string' && room.inviteToken.length >= 32, 'invite token');
check(typeof room.expiresAt === 'number' && room.expiresAt > Date.now(), 'expiresAt');

// Хост подключается
const host = connect(room.roomId);
await host.opened;
host.send({ type: 'auth', role: 'host', roomId: room.roomId, token: room.hostToken });
const hostAuth = await host.expect((m) => m.type === 'auth-ok' || m.type === 'error');
check(hostAuth.type === 'auth-ok' && hostAuth.role === 'host', 'host auth-ok');
check(hostAuth.room.id === room.roomId && hostAuth.room.name === 'Тест', 'host room info');

// Неверный токен приглашения
const bad = connect(room.roomId);
await bad.opened;
bad.send({ type: 'auth', role: 'viewer', roomId: room.roomId, inviteToken: 'x'.repeat(32) });
const badMsg = await bad.expect((m) => m.type === 'error');
check(badMsg.code === 'invalid-invite', 'wrong invite rejected: ' + badMsg.code);

// Доступ только по ID комнаты невозможен
const noTok = connect(room.roomId);
await noTok.opened;
noTok.send({ type: 'auth', role: 'viewer', roomId: room.roomId });
const noTokMsg = await noTok.expect((m) => m.type === 'error');
check(noTokMsg.type === 'error', 'room id alone rejected: ' + noTokMsg.code);

// Неверный hostToken отклоняется: error unauthorized + закрытие сокета
const wrongHost = connect(room.roomId);
await wrongHost.opened;
wrongHost.send({ type: 'auth', role: 'host', roomId: room.roomId, token: 'W'.repeat(32) });
const wrongHostMsg = await wrongHost.expect((m) => m.type === 'error');
check(wrongHostMsg.code === 'unauthorized', 'wrong host token rejected: ' + wrongHostMsg.code);
await new Promise((resolve) => {
  const timer = setTimeout(() => resolve('timeout'), 3000);
  wrongHost.ws.addEventListener('close', () => { clearTimeout(timer); resolve('closed'); }, { once: true });
}).then((r) => check(r === 'closed', 'wrong host socket closed after unauthorized'));

// Некорректная авторизация (неизвестная роль)
const badRole = connect(room.roomId);
await badRole.opened;
badRole.send({ type: 'auth', role: 'admin', roomId: room.roomId, token: room.hostToken });
const badRoleMsg = await badRole.expect((m) => m.type === 'error');
check(badRoleMsg.code === 'bad-request', 'malformed auth rejected: ' + badRoleMsg.code);

// Несуществующая комната: WebSocket не подтверждает соединение
const missingRoom = 'ZZZZZZ';
const missingResult = await new Promise((resolve) => {
  let settled = false;
  const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
  try {
    const ws = new WebSocket(`${WS}/ws?room=${missingRoom}`);
    const timer = setTimeout(() => { try { ws.close(); } catch { /* уже */ } finish('timeout'); }, 4000);
    ws.addEventListener('open', () => { clearTimeout(timer); try { ws.close(); } catch { /* уже */ } finish('opened'); });
    ws.addEventListener('error', () => { clearTimeout(timer); finish('closed'); });
    ws.addEventListener('close', () => { clearTimeout(timer); finish('closed'); });
  } catch { finish('closed'); }
});
check(missingResult === 'closed', 'missing room rejects WebSocket: ' + missingResult);

// Зритель с верным приглашением
const viewer = connect(room.roomId);
await viewer.opened;
viewer.send({ type: 'auth', role: 'viewer', roomId: room.roomId, inviteToken: room.inviteToken, clientId: 'c_testclient1234', name: 'Телефон' });
const vAuth = await viewer.expect((m) => m.type === 'auth-ok' || m.type === 'error');
check(vAuth.type === 'auth-ok' && vAuth.role === 'viewer', 'viewer auth-ok');
check(/^v_[A-Za-z0-9_-]+$/.test(vAuth.viewerId), 'viewer id format');
check(typeof vAuth.accessToken === 'string' && vAuth.accessTokenExpiresAt > Date.now(), 'temporary access token issued');
check(Array.isArray(vAuth.iceServers) && vAuth.iceServers.length > 0, 'iceServers provided');

const joined = await host.expect((m) => m.type === 'viewer-joined');
check(joined.viewer.id === vAuth.viewerId && joined.viewer.name === 'Телефон', 'host notified viewer-joined');

// SDP offer/answer и ICE-кандидаты
const fakeSdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
host.send({ type: 'offer', to: vAuth.viewerId, sdp: fakeSdp });
const offer = await viewer.expect((m) => m.type === 'offer');
check(offer.from === 'host' && offer.sdp === fakeSdp, 'offer relayed host -> viewer');
viewer.send({ type: 'answer', sdp: fakeSdp });
const answer = await host.expect((m) => m.type === 'answer');
check(answer.from === vAuth.viewerId && answer.sdp === fakeSdp, 'answer relayed viewer -> host');
host.send({ type: 'ice', to: vAuth.viewerId, candidate: 'candidate:1 1 udp 2122260223 192.168.1.2 5000 typ host' });
const ice1 = await viewer.expect((m) => m.type === 'ice');
check(ice1.from === 'host' && ice1.candidate.startsWith('candidate:'), 'ice host -> viewer');
viewer.send({ type: 'ice', candidate: 'candidate:2 1 udp 2122260223 10.0.0.2 5001 typ host' });
const ice2 = await host.expect((m) => m.type === 'ice');
check(ice2.from === vAuth.viewerId && ice2.candidate.startsWith('candidate:'), 'ice viewer -> host');

// Мусор отклоняется
viewer.send({ type: 'offer', sdp: 'not-sdp' });
const errBad = await viewer.expect((m) => m.type === 'error');
check(errBad.code === 'bad-request', 'malformed message rejected');

// Ротация приглашения: старый токен перестаёт работать, новый работает
const rot = await api(`/api/rooms/${room.roomId}/invite/rotate`, { method: 'POST', headers: { authorization: 'Bearer ' + room.hostToken } });
check(rot.status === 200, 'rotate invite 200');
const rotated = await rot.json();
check(rotated.inviteToken && rotated.inviteToken !== room.inviteToken, 'new invite token issued');
const hostRotated = await host.expect((m) => m.type === 'invite-rotated');
check(hostRotated.inviteToken === rotated.inviteToken, 'host notified invite-rotated');

const oldInvite = connect(room.roomId);
await oldInvite.opened;
oldInvite.send({ type: 'auth', role: 'viewer', roomId: room.roomId, inviteToken: room.inviteToken, clientId: 'c_oldinvite12345' });
const oldMsg = await oldInvite.expect((m) => m.type === 'error');
check(oldMsg.code === 'invalid-invite' || oldMsg.code === 'invite-revoked', 'old invite rejected: ' + oldMsg.code);

const second = connect(room.roomId);
await second.opened;
second.send({ type: 'auth', role: 'viewer', roomId: room.roomId, inviteToken: rotated.inviteToken, clientId: 'c_secondviewer12', name: 'Второй' });
const v2Auth = await second.expect((m) => m.type === 'auth-ok' || m.type === 'error');
check(v2Auth.type === 'auth-ok', 'new invite accepted');

// Лимит зрителей (maxViewers=2)
const third = connect(room.roomId);
await third.opened;
third.send({ type: 'auth', role: 'viewer', roomId: room.roomId, inviteToken: rotated.inviteToken, clientId: 'c_thirdviewer123', name: 'Третий' });
const thirdMsg = await third.expect((m) => m.type === 'error');
check(thirdMsg.code === 'room-full', 'max viewers enforced: ' + thirdMsg.code);

// Кик зрителя отправителем
host.send({ type: 'kick', viewerId: vAuth.viewerId });
const kicked = await viewer.expect((m) => m.type === 'kicked');
check(kicked.type === 'kicked', 'viewer kicked');
const left = await host.expect((m) => m.type === 'viewer-left' && m.viewerId === vAuth.viewerId);
check(left.reason === 'kicked', 'host notified viewer-left');

// Переподключение по временному токену
const rejoin = connect(room.roomId);
await rejoin.opened;
rejoin.send({ type: 'auth', role: 'viewer', roomId: room.roomId, accessToken: v2Auth.accessToken, clientId: 'c_secondviewer12', name: 'Второй' });
const rAuth = await rejoin.expect((m) => m.type === 'auth-ok' || m.type === 'error');
check(rAuth.type === 'auth-ok' && rAuth.viewerId === v2Auth.viewerId, 'viewer reconnects by access token');

// Повторное подключение ведущего: новый сокет получает auth-ok, старый закрывается
const host2 = connect(room.roomId);
await host2.opened;
host2.send({ type: 'auth', role: 'host', roomId: room.roomId, token: room.hostToken });
const host2Auth = await host2.expect((m) => m.type === 'auth-ok' || m.type === 'error');
check(host2Auth.type === 'auth-ok' && host2Auth.role === 'host', 'host reconnects and receives auth-ok');
check(host2Auth.v === 2, 'auth-ok contains protocol version');
const firstHostClosed = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve('open'), 3000);
  host.ws.addEventListener('close', () => { clearTimeout(timer); resolve('closed'); }, { once: true });
});
check(firstHostClosed === 'closed', 'old host socket replaced on reconnect');

// Завершение комнаты хозяином
const closeRes = await api(`/api/rooms/${room.roomId}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + room.hostToken } });
check(closeRes.status === 200, 'host closes room via REST');

// Неверный токен хозяина
const wrongHostApi = await api(`/api/rooms/${room.roomId}/invite/rotate`, { method: 'POST', headers: { authorization: 'Bearer wrongwrongwrongwrongwrong' } });
check(wrongHostApi.status === 401, 'wrong host token rejected');

console.log(`\nВсе проверки пройдены: ${passed}`);
for (const c of [host, host2, viewer, second, rejoin, bad, noTok, oldInvite, third, wrongHost, badRole]) { try { c.ws.close(); } catch { /* уже */ } }
process.exit(0);
