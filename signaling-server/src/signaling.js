/* Durable Objects сервера сигнализации.
   RoomDurableObject — одна комната: аутентификация хозяина и зрителей,
   пересылка SDP/ICE, лимиты, очистка по alarm().
   ControlDurableObject — глобальная квота комнат (дневной и
   одновременный лимиты) и лимиты частоты запросов. */

import { DurableObject } from 'cloudflare:workers';
import {
  LIMITS,
  PROTOCOL_VERSION,
  DEFAULT_STUN,
  ERROR_CODES,
  ERROR_MESSAGES,
} from '../../shared/constants/index.js';
import {
  parseClientMessage,
  buildIce,
} from '../../shared/protocol/signaling.js';
import {
  safeEqual,
  hashIp,
  AttemptLimiter,
  limitsFromEnv,
  jsonResponse,
  turnFromEnv,
} from './validation.js';
import { buildIceServers } from '../../shared/webrtc/ice-config.js';
import {
  verifyHostToken,
  rotateInvite,
  admitViewer,
  removeViewer,
  publicRoomInfo,
  hostViewerList,
  isRoomExpired,
  pruneViewers,
} from './rooms.js';
import {
  nextAlarmAt,
  evaluateAlarm,
  readJsonBody,
} from './cleanup.js';

const HOST_GRACE_EXTRA_MS = 0;

/* Безопасный лог этапа: только идентификаторы и причины, без токенов и SDP. */
function safeLog(event, fields = {}) {
  try {
    const safe = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      safe[k] = typeof v === 'string' ? v.slice(0, 80) : v;
    }
    console.log('[signaling] ' + event + ' ' + JSON.stringify(safe));
  } catch { /* лог не должен ломать обработку */ }
}

export class RoomDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null;
    this.limits = limitsFromEnv(env);
    this.failedJoins = new AttemptLimiter({
      limit: this.limits.maxFailedJoinsPerMinute,
      windowMs: 60_000,
      lockMs: this.limits.joinLockSeconds * 1000,
    });
    ctx.blockConcurrencyWhile(async () => {
      this.room = (await ctx.storage.get('room')) || null;
      // Счётчики неудачных попыток переживают перезапуск Durable Object:
      // иначе подбор приглашения сбрасывался бы при каждом холодном старте.
      const saved = await ctx.storage.get('failedJoins');
      if (saved && Array.isArray(saved.entries)) {
        this.failedJoins.restore(saved.entries);
      }
    });
  }

  /* Сохранить счётчики попыток в хранилище DO. */
  async persistFailedJoins() {
    try {
      await this.ctx.storage.put('failedJoins', { entries: this.failedJoins.serialize(), at: Date.now() });
    } catch { /* необязательно */ }
  }

  /* ------------------------- HTTP внутри DO ------------------------- */

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/ws') return await this.handleWebSocket(request);
      if (url.pathname === '/init' && request.method === 'POST') return await this.handleInit(request);
      if (url.pathname === '/invite/rotate' && request.method === 'POST') return await this.handleRotateInvite(request);
      if ((url.pathname === '/close' || url.pathname === '/end') && (request.method === 'POST' || request.method === 'DELETE')) {
        return await this.handleCloseRequest(request);
      }
      return jsonResponse({ error: 'not-found' }, 404);
    } catch (err) {
      safeLog('do-internal-error', { path: url.pathname, error: String(err && err.message || err) });
      return jsonResponse({ error: ERROR_CODES.INTERNAL, message: String(err && err.message || err) }, 500);
    }
  }

  async handleInit(request) {
    const { ok, value } = await readJsonBody(request, 16 * 1024);
    if (!ok || !value || typeof value.id !== 'string') return jsonResponse({ ok: false, error: 'bad-request' }, 400);
    if (this.room && !this.room.closed) return jsonResponse({ ok: false, error: 'exists' }, 409);
    this.room = value;
    await this.ctx.storage.put('room', this.room);
    await this.scheduleAlarm(Date.now());
    safeLog('room-init', { room: this.room.id });
    return jsonResponse({ ok: true });
  }

  async handleRotateInvite(request) {
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!this.room || !verifyHostToken(this.room, token)) {
      return jsonResponse({ ok: false, error: ERROR_CODES.UNAUTHORIZED }, 401);
    }
    const now = Date.now();
    if (isRoomExpired(this.room, now)) return jsonResponse({ ok: false, error: ERROR_CODES.ROOM_EXPIRED }, 410);
    const inviteToken = rotateInvite(this.room, now);
    await this.persist();
    const host = await this.findHostSocket();
    if (host) this.send(host, { type: 'invite-rotated', inviteToken });
    return jsonResponse({ ok: true, inviteToken });
  }

  async handleCloseRequest(request) {
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!this.room || !verifyHostToken(this.room, token)) {
      return jsonResponse({ ok: false, error: ERROR_CODES.UNAUTHORIZED }, 401);
    }
    await this.closeRoom('ended');
    return jsonResponse({ ok: true });
  }

  /* ------------------------- WebSocket ------------------------- */

  async handleWebSocket(request) {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      safeLog('ws-upgrade-required', {});
      return jsonResponse({ error: ERROR_CODES.BAD_REQUEST }, 426);
    }
    if (!this.room) {
      safeLog('ws-room-not-found', {});
      return jsonResponse({ error: ERROR_CODES.ROOM_NOT_FOUND }, 404);
    }
    if (isRoomExpired(this.room, Date.now())) {
      safeLog('ws-room-expired', { room: this.room.id });
      return jsonResponse({ error: ERROR_CODES.ROOM_EXPIRED }, 410);
    }
    const ipHash = await hashIp(request.headers.get('x-client-ip') || 'unknown');
    safeLog('ws-open', { room: this.room.id });
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      authed: false, role: '', viewerId: '', ipHash,
      windowStart: Date.now(), count: 0,
    });
    // Неавторизованное соединение не должно висеть вечно.
    const self = this;
    setTimeout(() => {
      try {
        for (const ws of self.ctx.getWebSockets()) {
          const a = ws.deserializeAttachment();
          if (a && !a.authed && a.ipHash === ipHash && Date.now() - a.windowStart > 14000) ws.close(4008, 'auth-timeout');
        }
      } catch { /* уже закрыто */ }
    }, 15000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const now = Date.now();
    let att = ws.deserializeAttachment();
    if (!att) { try { ws.close(1011, 'no-attachment'); } catch { /* уже */ } return; }
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    // Частотный лимит сообщений с одного сокета.
    if (now - att.windowStart > 60_000) { att.windowStart = now; att.count = 0; }
    att.count++;
    if (att.count > this.limits.maxSignalingMessagesPerMinute) {
      ws.serializeAttachment(att);
      this.sendError(ws, ERROR_CODES.TOO_FAST);
      return;
    }
    ws.serializeAttachment(att);

    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      this.sendError(ws, parsed.code);
      if (!att.authed && parsed.code !== ERROR_CODES.TOO_FAST) {
        this.failedJoins.fail(att.ipHash || 'unknown', now);
        await this.persistFailedJoins();
      }
      return;
    }
    const msg = parsed.msg;

    if (!att.authed) {
      if (msg.type !== 'auth') { this.sendError(ws, ERROR_CODES.UNAUTHORIZED); try { ws.close(1008, 'auth-required'); } catch { /* уже */ } return; }
      await this.handleAuth(ws, msg, att, now);
      return;
    }

    if (this.room && isRoomExpired(this.room, now)) {
      await this.closeRoom(this.room.closed ? (this.room.closeReason || 'expired') : 'expired');
      return;
    }

    if (msg.type === 'ping') { this.send(ws, { type: 'pong' }); return; }
    if (att.role === 'host') await this.routeHostMessage(ws, msg, now);
    else if (att.role === 'viewer') await this.routeViewerMessage(ws, att.viewerId, msg, now);
  }

  async handleAuth(ws, msg, att, now) {
    if (!this.room) {
      safeLog('auth-room-not-found', { role: msg.role });
      this.sendError(ws, ERROR_CODES.ROOM_NOT_FOUND);
      this.closeSocket(ws, 4004, 'no-room');
      return;
    }
    if (msg.roomId !== this.room.id) {
      safeLog('auth-wrong-room', { room: this.room.id, role: msg.role });
      this.sendError(ws, ERROR_CODES.INVALID_ROOM);
      this.closeSocket(ws, 4004, 'wrong-room');
      return;
    }
    if (isRoomExpired(this.room, now)) {
      safeLog('auth-room-expired', { room: this.room.id, role: msg.role });
      this.sendError(ws, ERROR_CODES.ROOM_EXPIRED);
      if (!this.room.closed) await this.closeRoom('expired');
      else this.closeSocket(ws, 4004, 'expired');
      return;
    }

    if (msg.role === 'host') {
      if (!verifyHostToken(this.room, msg.token)) {
        const res = this.failedJoins.fail('host', now);
        await this.persistFailedJoins();
        safeLog('auth-host-rejected', { room: this.room.id, reason: res.lockedFor ? 'locked' : 'unauthorized' });
        this.sendError(ws, ERROR_CODES.UNAUTHORIZED);
        this.closeSocket(ws, 4003, res.lockedFor ? 'locked' : 'unauthorized');
        return;
      }
      att.authed = true; att.role = 'host'; att.viewerId = '';
      ws.serializeAttachment(att);
      // Повторное подключение ведущего: старый сокет заменяем новым.
      for (const other of this.ctx.getWebSockets()) {
        if (other === ws) continue;
        const oa = other.deserializeAttachment();
        if (oa && oa.authed && oa.role === 'host') this.closeSocket(other, 4001, 'replaced');
      }
      this.room.hostOnline = true;
      this.room.hostLastSeenAt = now;
      delete this.room.hostOfflineAt;
      await this.persist();
      await this.scheduleAlarm(now);
      const sent = this.send(ws, {
        v: PROTOCOL_VERSION,
        type: 'auth-ok',
        role: 'host',
        room: publicRoomInfo(this.room),
        viewers: hostViewerList(this.room),
        iceServers: buildIceServers({
          stun: DEFAULT_STUN,
          ...turnFromEnv(this.env),
        }),
      });
      safeLog(sent ? 'auth-host-ok' : 'auth-host-send-failed', { room: this.room.id });
      return;
    }

    // Зритель.
    const retryAfter = this.failedJoins.retryAfter(att.ipHash || 'unknown', now);
    if (retryAfter > 0) {
      this.sendError(ws, ERROR_CODES.RATE_LIMITED, `Слишком много попыток. Повторите через ${retryAfter} с.`);
      this.closeSocket(ws, 4029, 'rate-limited');
      return;
    }
    const admitted = admitViewer(this.room, {
      inviteToken: msg.inviteToken || '',
      accessToken: msg.accessToken || '',
      clientId: msg.clientId || '',
      name: msg.name || '',
      ipHash: att.ipHash || '',
      now,
      limits: this.limits,
    });
    if (!admitted.ok) {
      const res = this.failedJoins.fail(att.ipHash || 'unknown', now);
      await this.persistFailedJoins();
      safeLog('auth-viewer-rejected', { room: this.room.id, reason: admitted.code });
      this.sendError(ws, admitted.code);
      this.closeSocket(ws, 4003, res.lockedFor ? 'locked' : admitted.code);
      return;
    }
    this.failedJoins.clear(att.ipHash || 'unknown');
    await this.persistFailedJoins();
    const viewer = admitted.viewer;
    att.authed = true; att.role = 'viewer'; att.viewerId = viewer.id;
    ws.serializeAttachment(att);
    // Старые сокеты этого же зрителя (переподключение/обновление) закрываем.
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const oa = other.deserializeAttachment();
      if (oa && oa.authed && oa.role === 'viewer' && oa.viewerId === viewer.id) {
        this.send(other, { type: 'kicked', reason: 'replaced' });
        this.closeSocket(other, 4001, 'replaced');
      }
    }
    await this.persist();
    await this.scheduleAlarm(now);
    const sent = this.send(ws, {
      v: PROTOCOL_VERSION,
      type: 'auth-ok',
      role: 'viewer',
      viewerId: viewer.id,
      accessToken: viewer.accessToken,
      accessTokenExpiresAt: viewer.accessTokenExpiresAt,
      room: publicRoomInfo(this.room),
      iceServers: buildIceServers({
        stun: DEFAULT_STUN,
        ...turnFromEnv(this.env),
      }),
    });
    safeLog(sent ? 'auth-viewer-ok' : 'auth-viewer-send-failed', { room: this.room.id, viewer: viewer.id });
    const host = await this.findHostSocket();
    if (host) {
      this.send(host, {
        type: 'viewer-joined',
        viewer: { id: viewer.id, name: viewer.name || '' },
        rejoin: !!admitted.rejoin,
      });
    }
  }

  async routeHostMessage(ws, msg, now) {
    if (msg.type === 'offer') {
      const target = await this.findViewerSocket(msg.to);
      if (!target) { this.sendError(ws, ERROR_CODES.VIEWER_OFFLINE); return; }
      this.send(target, { type: 'offer', from: 'host', sdp: msg.sdp });
      return;
    }
    if (msg.type === 'ice') {
      if (!msg.to) { this.sendError(ws, ERROR_CODES.BAD_REQUEST); return; }
      const target = await this.findViewerSocket(msg.to);
      if (target) this.send(target, { type: 'ice', from: 'host', candidate: msg.candidate });
      return;
    }
    if (msg.type === 'kick') {
      for (const target of await this.findViewerSockets(msg.viewerId)) {
        this.send(target, { type: 'kicked', reason: 'kicked' });
        this.closeSocket(target, 4003, 'kicked');
      }
      const existed = removeViewer(this.room, msg.viewerId);
      if (existed) {
        await this.persist();
        this.send(ws, { type: 'viewer-left', viewerId: msg.viewerId, reason: 'kicked' });
        const host = await this.findHostSocket();
        if (host && host !== ws) this.send(host, { type: 'viewer-left', viewerId: msg.viewerId, reason: 'kicked' });
      }
      return;
    }
    if (msg.type === 'room-settings') {
      if (typeof msg.name === 'string') {
        this.room.name = msg.name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
      }
      if (Number.isFinite(msg.maxViewers)) {
        this.room.maxViewers = Math.max(1, Math.min(this.limits.hardMaxViewers, Math.floor(msg.maxViewers)));
      }
      if (typeof msg.locked === 'boolean') {
        this.room.locked = msg.locked;
      }
      await this.persist();
      const info = publicRoomInfo(this.room);
      for (const { ws: sock, att } of await this.allSockets()) {
        if (att && att.authed) this.send(sock, { type: 'room-updated', room: info });
      }
      return;
    }
    if (msg.type === 'end') {
      await this.closeRoom('ended');
      return;
    }
    this.sendError(ws, ERROR_CODES.BAD_REQUEST);
  }

  async routeViewerMessage(ws, viewerId, msg, now) {
    if (msg.type === 'answer') {
      const host = await this.findHostSocket();
      if (host) this.send(host, { type: 'answer', from: viewerId, sdp: msg.sdp });
      return;
    }
    if (msg.type === 'ice') {
      const host = await this.findHostSocket();
      if (host) this.send(host, { type: 'ice', from: viewerId, candidate: msg.candidate });
      return;
    }
    if (msg.type === 'leave') {
      const existed = removeViewer(this.room, viewerId);
      if (existed) {
        await this.persist();
        const host = await this.findHostSocket();
        if (host) this.send(host, { type: 'viewer-left', viewerId, reason: 'left' });
      }
      this.closeSocket(ws, 1000, 'left');
      await this.scheduleAlarm(now);
      return;
    }
    this.sendError(ws, ERROR_CODES.BAD_REQUEST);
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code === 1006 ? 1000 : code, reason || ''); } catch { /* уже закрыт */ }
    const att = ws.deserializeAttachment();
    if (!att || !att.authed || !this.room) return;
    const now = Date.now();
    if (att.role === 'host') {
      const otherHost = (await this.allSockets()).some((s) => s !== ws && s.att.authed && s.att.role === 'host');
      if (!otherHost && this.room.hostOnline) {
        this.room.hostOnline = false;
        this.room.hostOfflineAt = now;
        this.room.hostLastSeenAt = now;
        await this.persist();
        await this.scheduleAlarm(now);
      }
    } else if (att.role === 'viewer' && att.viewerId) {
      const replaced = (await this.allSockets()).some((s) => s !== ws && s.att.authed && s.att.role === 'viewer' && s.att.viewerId === att.viewerId);
      if (!replaced) {
        const viewer = this.room.viewers && this.room.viewers[att.viewerId];
        if (viewer && viewer.connected) {
          viewer.connected = false;
          viewer.lastSeenAt = now;
          await this.persist();
          const host = await this.findHostSocket();
          if (host) this.send(host, { type: 'viewer-left', viewerId: att.viewerId, reason: 'disconnected' });
          await this.scheduleAlarm(now);
        }
      }
    }
  }

  async webSocketError(ws, error) {
    // Ошибка сокета обычно сопровождается webSocketClose; там и убираем состояние.
    void ws; void error;
  }

  /* ------------------------- Alarm / очистка ------------------------- */

  async alarm() {
    const now = Date.now();
    if (!this.room) {
      this.room = (await this.ctx.storage.get('room')) || null;
      if (!this.room) return;
    }
    const decision = evaluateAlarm(this.room, { now, limits: this.limits });
    if (decision.action === 'close') {
      await this.closeRoom(decision.reason || 'expired');
      return;
    }
    if (decision.removedViewerIds.length > 0) {
      const host = await this.findHostSocket();
      for (const id of decision.removedViewerIds) {
        for (const s of await this.findViewerSockets(id)) this.closeSocket(s, 4004, 'expired');
        if (host) this.send(host, { type: 'viewer-left', viewerId: id, reason: 'expired' });
      }
    }
    await this.persist();
    if (decision.nextAt) await this.ctx.storage.setAlarm(decision.nextAt);
  }

  async closeRoom(reason) {
    const room = this.room;
    for (const { ws, att } of await this.allSockets()) {
      if (!att.authed) { this.closeSocket(ws, 1000, reason); continue; }
      if (att.role === 'viewer') this.send(ws, { type: 'room-closed', reason: reason || 'ended' });
      else if (reason !== 'ended') this.send(ws, { type: 'room-closed', reason: reason || 'ended' });
      this.closeSocket(ws, 1000, reason || 'ended');
    }
    this.room = null;
    try { await this.ctx.storage.delete('room'); } catch { /* уже */ }
    try { await this.ctx.storage.deleteAlarm(); } catch { /* уже */ }
    if (room) await this.releaseQuota(room.id);
  }

  /* ------------------------- Вспомогательное ------------------------- */

  async persist() {
    if (this.room) await this.ctx.storage.put('room', this.room);
  }

  async scheduleAlarm(now) {
    if (!this.room) { try { await this.ctx.storage.deleteAlarm(); } catch { /* уже */ } return; }
    const at = nextAlarmAt(this.room, {
      now,
      hostGraceMs: this.limits.hostGraceSeconds * 1000 + HOST_GRACE_EXTRA_MS,
    });
    try { await this.ctx.storage.setAlarm(at); } catch { /* alarm недоступен */ }
  }

  async releaseQuota(roomId) {
    try {
      const stub = this.env.CONTROL.get(this.env.CONTROL.idFromName('quota'));
      await stub.fetch('https://control/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId }),
      });
    } catch { /* квота самоочистится по времени */ }
  }

  async allSockets() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att) out.push({ ws, att });
    }
    return out;
  }

  async findHostSocket() {
    const list = await this.allSockets();
    const found = list.find((x) => x.att.authed && x.att.role === 'host');
    return found ? found.ws : null;
  }

  async findViewerSockets(viewerId) {
    return (await this.allSockets())
      .filter((x) => x.att.authed && x.att.role === 'viewer' && x.att.viewerId === viewerId)
      .map((x) => x.ws);
  }

  async findViewerSocket(viewerId) {
    return (await this.findViewerSockets(viewerId))[0] || null;
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  sendError(ws, code, message) {
    this.send(ws, {
      v: PROTOCOL_VERSION,
      type: 'error',
      code,
      message: message || ERROR_MESSAGES[code] || ERROR_MESSAGES.internal,
    });
  }

  closeSocket(ws, code, reason) {
    try { ws.close(code || 1000, String(reason || '').slice(0, 100)); } catch { /* уже */ }
  }
}

/* Глобальный контроллер квот и частоты запросов. */
export class ControlDurableObject extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const { ok, value } = await readJsonBody(request, 4096);
    if (!ok) return jsonResponse({ error: 'bad-request' }, 400);
    try {
      if (url.pathname === '/reserve') return await this.reserve(value);
      if (url.pathname === '/release') return await this.release(value);
      if (url.pathname === '/rate-hit') return await this.rateHit(value);
      return jsonResponse({ error: 'not-found' }, 404);
    } catch (err) {
      return jsonResponse({ error: String(err && err.message || err) }, 500);
    }
  }

  async reserve(value) {
    const now = Number(value.now) || Date.now();
    const roomId = String(value.roomId || '');
    const maxPerDay = Math.max(1, Number(value.maxPerDay) || LIMITS.maxRoomsPerDay);
    const maxConcurrent = Math.max(1, Number(value.maxConcurrent) || LIMITS.maxConcurrentRooms);
    let state = (await this.ctx.storage.get('quota')) || null;
    if (!state || typeof state !== 'object') state = { day: '', createdToday: 0, active: [] };
    const day = new Date(now).toISOString().slice(0, 10);
    if (state.day !== day) { state.day = day; state.createdToday = 0; }
    // Самоочистка: запись старше 12 часов считается потерянной.
    state.active = (Array.isArray(state.active) ? state.active : []).filter((x) => x && now - Number(x.at) < 12 * 3600 * 1000);
    if (state.createdToday >= maxPerDay) {
      const nextDay = Date.parse(day + 'T00:00:00Z') + 24 * 3600 * 1000;
      return jsonResponse({ allowed: false, reason: 'daily', retryAfterSeconds: Math.max(1, Math.ceil((nextDay - now) / 1000)) });
    }
    if (state.active.length >= maxConcurrent) {
      return jsonResponse({ allowed: false, reason: 'concurrent', retryAfterSeconds: 60 });
    }
    if (!state.active.some((x) => x.roomId === roomId)) state.active.push({ roomId, at: now });
    state.createdToday++;
    await this.ctx.storage.put('quota', state);
    return jsonResponse({ allowed: true, createdToday: state.createdToday, active: state.active.length });
  }

  async release(value) {
    const roomId = String(value.roomId || '');
    const state = (await this.ctx.storage.get('quota')) || null;
    if (state && Array.isArray(state.active)) {
      state.active = state.active.filter((x) => x && x.roomId !== roomId);
      await this.ctx.storage.put('quota', state);
    }
    return jsonResponse({ ok: true });
  }

  async rateHit(value) {
    const now = Number(value.now) || Date.now();
    const limit = Math.max(1, Number(value.limit) || 10);
    const windowMs = Math.max(1000, Number(value.windowMs) || 60000);
    const lockMs = Math.max(1000, Number(value.lockMs) || 60000);
    let state = (await this.ctx.storage.get('rate')) || { windowStart: 0, count: 0, lockedUntil: 0 };
    if (state.lockedUntil > now) {
      return jsonResponse({ allowed: false, retryAfterSeconds: Math.ceil((state.lockedUntil - now) / 1000) });
    }
    if (now - state.windowStart > windowMs) { state.windowStart = now; state.count = 0; }
    state.count++;
    if (state.count > limit) {
      state.lockedUntil = now + lockMs;
      state.count = 0;
      state.windowStart = now;
      await this.ctx.storage.put('rate', state);
      return jsonResponse({ allowed: false, retryAfterSeconds: Math.ceil(lockMs / 1000) });
    }
    await this.ctx.storage.put('rate', state);
    return jsonResponse({ allowed: true });
  }
}
