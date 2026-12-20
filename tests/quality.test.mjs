import test from 'node:test';
import assert from 'node:assert/strict';

import {
  orderedVideoCodecs, applyVideoCodecPreferences,
} from '../shared/webrtc/codecs.js';
import { setSenderParams } from '../shared/webrtc/sender-params.js';
import {
  findAudioRecvMid, findViewerMicMid, viewerMicDirection, audioTransceiverSummary,
  parseAudioSections, HOST_MIC_STREAM_ID, HOST_SYSTEM_AUDIO_STREAM_ID,
} from '../shared/webrtc/audio-routing.js';
import { SystemAudioBuffer, normalizeSystemAudioOptions } from '../shared/webrtc/system-audio-buffer.js';
import {
  buildMicConstraints, readMicProcessing, setContentHint, micProcessingMatches,
  micProcessingStates, micProcessingState,
} from '../shared/webrtc/mic-processing.js';
import { AdaptiveQualityController as AQC } from '../shared/protocol/adaptive.js';
import { buildMicStatus, parseControlMessage } from '../shared/protocol/control.js';
import { computeOutboundBudget, scaleBitrates } from '../shared/webrtc/outbound-budget.js';

/* ---------------------- Кодеки ---------------------- */

const caps = (list) => ({ codecs: list.map((m) => ({ mimeType: m })) });

test('кодеки: H.264 Baseline первым, VP8 запасной, VP9/AV1 после', () => {
  const all = caps([
    'video/VP8', 'video/VP9', 'video/AV1',
    'video/H264', 'video/H264', 'video/H264',
    'video/rtx', 'video/red', 'video/ulpfec',
  ]);
  all.codecs[3].sdpFmtpLine = 'profile-level-id=42001f'; // baseline
  all.codecs[4].sdpFmtpLine = 'profile-level-id=42e01f'; // baseline (constrained)
  all.codecs[5].sdpFmtpLine = 'profile-level-id=64001f'; // high
  const ordered = orderedVideoCodecs(() => all);
  const mimes = ordered.map((c) => c.mimeType);
  assert.equal(mimes[0], 'video/H264');
  assert.equal(mimes[1], 'video/H264');
  assert.equal(mimes[2], 'video/H264');
  assert.equal(mimes[3], 'video/VP8');
  assert.equal(mimes[4], 'video/VP9');
  assert.equal(mimes[5], 'video/AV1');
  // Служебные — в конце.
  assert.ok(mimes.indexOf('video/rtx') > mimes.indexOf('video/AV1'));
  // Оба Baseline (4200 и 42e0) идут раньше High (6400).
  assert.ok(/42(00|e0)/.test(ordered[0].sdpFmtpLine));
  assert.ok(/42(00|e0)/.test(ordered[1].sdpFmtpLine));
  assert.equal(ordered[2].sdpFmtpLine, 'profile-level-id=64001f');
});

test('кодеки: нет возможностей — пустой список, без исключений', () => {
  assert.deepEqual(orderedVideoCodecs(null), []);
  assert.deepEqual(orderedVideoCodecs(() => { throw new Error('нет'); }), []);
  assert.deepEqual(orderedVideoCodecs(() => ({})), []);
});

test('кодеки: применяются к видеотрансиверам, аудио не трогаем', () => {
  const calls = [];
  const videoTr = { sender: { track: { kind: 'video' } }, setCodecPreferences: (c) => calls.push(['video', c.length]) };
  const audioTr = { sender: { track: { kind: 'audio' } }, setCodecPreferences: (c) => calls.push(['audio', c.length]) };
  const pc = { getTransceivers: () => [videoTr, audioTr] };
  const ordered = orderedVideoCodecs(() => caps(['video/VP8', 'video/H264']));
  assert.equal(applyVideoCodecPreferences(pc, ordered), true);
  assert.deepEqual(calls, [['video', 2]]);
});

/* ---------------------- setSenderParams ---------------------- */

function fakeSender({ rejectAll = false, rejectFields = [], ignoreFps = false } = {}) {
  const state = { encodings: [{}], degradationPreference: 'balanced' };
  return {
    state,
    getParameters() { return JSON.parse(JSON.stringify(state)); },
    async setParameters(p) {
      if (rejectAll) throw new Error('rejected');
      const enc = p.encodings[0];
      if (enc.maxBitrate !== undefined && rejectFields.includes('bitrate')) throw new Error('bitrate');
      if (enc.maxFramerate !== undefined && rejectFields.includes('fps')) throw new Error('fps');
      if (enc.scaleResolutionDownBy !== undefined && rejectFields.includes('scale')) throw new Error('scale');
      state.encodings[0] = { ...enc };
      state.degradationPreference = p.degradationPreference;
      if (ignoreFps) delete state.encodings[0].maxFramerate;
    },
  };
}

test('setSenderParams: применяет все поля одним вызовом и подтверждает чтением', async () => {
  const s = fakeSender();
  const r = await setSenderParams(s, { bitrate: 3_000_000, fps: 60, scale: 1.5, degradation: 'maintain-resolution' });
  assert.deepEqual(r.accepted, { bitrate: true, fps: true, scale: true, degradation: true });
  assert.deepEqual(r.verified, { bitrate: true, fps: true, scale: true, degradation: true });
  assert.equal(s.state.encodings[0].maxBitrate, 3_000_000);
  assert.equal(s.state.encodings[0].maxFramerate, 60);
  assert.equal(s.state.encodings[0].scaleResolutionDownBy, 1.5);
  assert.equal(s.state.degradationPreference, 'maintain-resolution');
});

test('setSenderParams: отвергнутый объект — применяем по одному полю', async () => {
  const s = fakeSender({ rejectAll: true });
  // rejectAll бросает всегда, поэтому ни одно поле не применится.
  const r = await setSenderParams(s, { bitrate: 1_000_000, fps: 30, scale: 2 });
  assert.deepEqual(r.accepted, { bitrate: false, fps: false, scale: false, degradation: false });
  assert.deepEqual(r.verified, { bitrate: false, fps: false, scale: false, degradation: false });
});

test('setSenderParams: браузер молча проигнорировал FPS — verified.fps = false', async () => {
  const s = fakeSender({ ignoreFps: true });
  const r = await setSenderParams(s, { bitrate: 1_000_000, fps: 60, scale: 1 });
  assert.equal(r.accepted.bitrate, true);
  assert.equal(r.accepted.scale, true);
  assert.equal(r.verified.fps, false);
});

test('setSenderParams: нет setParameters — все false, без исключения', async () => {
  const r = await setSenderParams(null, { bitrate: 1 });
  assert.equal(r.accepted.bitrate, false);
  const r2 = await setSenderParams({}, { bitrate: 1 });
  assert.equal(r2.accepted.bitrate, false);
});

/* ---------------------- Аудиотрансиверы ---------------------- */

const SDP = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:0',
  'a=sendonly',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=mid:1',
  'a=sendonly',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:2',
  'a=sendonly',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:3',
  'a=recvonly',
  '',
].join('\r\n');

test('аудио: mid микрофонного трансивера зрителя определяется по SDP', () => {
  // Только раздел с recvonly — это «микрофон зрителя → ведущий».
  assert.equal(findAudioRecvMid(SDP), '3');
  // Без recvonly-раздела микрофона зрителя нет.
  const noRecv = SDP.replace('a=recvonly', 'a=sendonly');
  assert.equal(findAudioRecvMid(noRecv), '');
});

test('аудио: направление меняется только у микрофонного трансивера', () => {
  // Воспроизводим логику prepareMicTransceiver: найти по mid и поменять
  // направление только у него.
  const trs = [
    { mid: '0', direction: 'recvonly', receiver: { track: { kind: 'audio' } } }, // микрофон ведущего
    { mid: '1', direction: 'recvonly', receiver: { track: { kind: 'video' } } }, // видео
    { mid: '2', direction: 'recvonly', receiver: { track: { kind: 'audio' } } }, // системный звук
    { mid: '3', direction: 'recvonly', receiver: { track: { kind: 'audio' } } }, // микрофон зрителя
  ];
  const mid = findAudioRecvMid(SDP);
  const target = trs.find((t) => t.mid === mid);
  target.direction = 'sendonly';
  assert.equal(trs[0].direction, 'recvonly');
  assert.equal(trs[2].direction, 'recvonly');
  assert.equal(trs[3].direction, 'sendonly');
});

/* Новый отправитель 3.1.3: микрофон ведущего — sendrecv с меткой msid,
   системный звук — отдельный sendonly. */
const NEW_SDP = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=mid:0',
  'a=sendrecv',
  'a=msid:host-video host-video-track',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:1',
  'a=sendrecv',
  `a=msid:${HOST_MIC_STREAM_ID} 7f3c2a`,
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:2',
  'a=sendonly',
  `a=msid:${HOST_SYSTEM_AUDIO_STREAM_ID} 91be04`,
  '',
].join('\r\n');

test('аудио: mic-линия зрителя ищется по метке a=msid:kadr-viewer-mic', () => {
  const secs = parseAudioSections(NEW_SDP);
  assert.equal(secs.length, 2);
  assert.equal(secs[0].mid, '1');
  assert.equal(secs[0].dir, 'sendrecv');
  assert.equal(secs[0].msidStream, HOST_MIC_STREAM_ID);
  assert.equal(secs[1].mid, '2');
  assert.equal(secs[1].dir, 'sendonly');
  assert.equal(secs[1].msidStream, HOST_SYSTEM_AUDIO_STREAM_ID);
  assert.equal(findViewerMicMid(NEW_SDP), '1');
  // У нового отправителя recvonly-раздела нет — старый поиск ничего не находит.
  assert.equal(findAudioRecvMid(NEW_SDP), '');
  // Направление у зрителя всегда sendrecv (не меняется после answer).
  assert.equal(viewerMicDirection(false), 'sendrecv');
  assert.equal(viewerMicDirection(true), 'sendrecv');
});

test('аудио: без метки mic-линия определяется как sendrecv, старый recvonly — запасной вариант', () => {
  const noTag = NEW_SDP.replace(`a=msid:${HOST_MIC_STREAM_ID} 7f3c2a`, 'a=msid:-');
  assert.equal(findViewerMicMid(noTag), '1');
  // Старый формат 3.1.0–3.1.2 (все аудио sendonly + один recvonly).
  assert.equal(findViewerMicMid(SDP), '3');
  // Системный звук никогда не выбирается как микрофонная линия.
  const onlySystem = NEW_SDP.replace('a=sendrecv\r\na=msid:kadr-viewer-mic 7f3c2a', 'a=sendonly\r\na=msid:other 1');
  assert.equal(findViewerMicMid(onlySystem), '');
});

test('аудио: сводка трансиверов содержит mid, направление и msid', () => {
  const sum = audioTransceiverSummary(NEW_SDP);
  assert.deepEqual(sum.map((s) => s.mid), ['1', '2']);
  assert.equal(sum[0].msid, `${HOST_MIC_STREAM_ID} 7f3c2a`);
});

test('mic-status: ведущий подтверждает приём байтов, мусор отбрасывается', () => {
  const live = parseControlMessage(JSON.stringify(buildMicStatus({ live: true, bytes: 1234 })));
  assert.deepEqual(live, { type: 'mic-status', live: true, bytes: 1234 });
  const off = parseControlMessage(JSON.stringify(buildMicStatus({ live: false, bytes: -5 })));
  assert.deepEqual(off, { type: 'mic-status', live: false, bytes: 0 });
  assert.equal(parseControlMessage(JSON.stringify({ type: 'mic-status' })), null);
  assert.equal(parseControlMessage(JSON.stringify({ type: 'mic-status', live: 'yes' })), null);
});

/* ---------------------- Микрофон ---------------------- */

test('микрофон: ограничения обработки следуют настройкам', () => {
  const on = buildMicConstraints({ noiseSuppression: true, echoCancellation: true, autoGainControl: true });
  assert.equal(on.noiseSuppression, true);
  assert.equal(on.echoCancellation, true);
  assert.equal(on.autoGainControl, true);
  const off = buildMicConstraints({ noiseSuppression: false, echoCancellation: true, autoGainControl: false });
  assert.equal(off.noiseSuppression, false);
  assert.equal(off.echoCancellation, true);
  assert.equal(off.autoGainControl, false);
  const withDev = buildMicConstraints({ deviceId: 'mic-1', noiseSuppression: false });
  assert.deepEqual(withDev.deviceId, { exact: 'mic-1' });
});

test('микрофон: readMicProcessing читает фактические настройки дорожки', () => {
  const track = { getSettings: () => ({ noiseSuppression: false, echoCancellation: true, autoGainControl: true, deviceId: 'd' }) };
  const got = readMicProcessing(track);
  assert.equal(got.noiseSuppression, false);
  assert.equal(got.echoCancellation, true);
  assert.equal(got.deviceId, 'd');
  assert.deepEqual(readMicProcessing(null), { noiseSuppression: null, echoCancellation: null, autoGainControl: null, deviceId: '' });
});

test('contentHint: detail/motion, ошибка браузера не роняет', () => {
  const track = { contentHint: '' };
  assert.equal(setContentHint(track, 'detail'), true);
  assert.equal(track.contentHint, 'detail');
  assert.equal(setContentHint(track, 'motion'), true);
  assert.equal(track.contentHint, 'motion');
  const bad = { get contentHint() { return ''; }, set contentHint(v) { throw new Error('нет'); } };
  assert.equal(setContentHint(bad, 'detail'), false);
  assert.equal(setContentHint(null, 'detail'), false);
});


/* ---------------------- Настройки ---------------------- */

import { defaultSettings, normalizeStoredSettings, serializeSettings } from '../shared/settings/desktop-settings.js';

test('настройки: новые поля сохраняются и читаются', () => {
  const base = defaultSettings({});
  assert.equal(base.qualityMode, 'auto');
  assert.equal(base.contentHint, 'detail');
  assert.equal(base.noiseSuppression, true);
  // Голос зрителя по умолчанию слышен (с предупреждением про эхо на одном ПК).
  assert.equal(base.viewerMicEnabled, true);
  assert.equal(base.fpsCap, 30);

  const saved = serializeSettings({
    ...base,
    qualityHeight: 1440,
    fpsCap: 60,
    qualityMode: 'fixed',
    allowViewerQuality: false,
    contentHint: 'motion',
    maxBitrate: 8_000_000,
    noiseSuppression: false,
    echoCancellation: false,
    autoGainControl: false,
    viewerMicEnabled: true,
  });
  const loaded = normalizeStoredSettings(saved, base);
  assert.equal(loaded.qualityHeight, 1440);
  assert.equal(loaded.fpsCap, 60);
  assert.equal(loaded.qualityMode, 'fixed');
  assert.equal(loaded.allowViewerQuality, false);
  assert.equal(loaded.contentHint, 'motion');
  assert.equal(loaded.maxBitrate, 8_000_000);
  assert.equal(loaded.noiseSuppression, false);
  assert.equal(loaded.echoCancellation, false);
  assert.equal(loaded.autoGainControl, false);
  assert.equal(loaded.viewerMicEnabled, true);
});

test('настройки: мусор отбрасывается', () => {
  const base = defaultSettings({});
  const s = normalizeStoredSettings({
    qualityHeight: 777, fpsCap: 47, qualityMode: 'weird', contentHint: 'x',
    maxBitrate: -5, noiseSuppression: 'yes', viewerMicEnabled: 'true',
  }, base);
  assert.equal(s.qualityHeight, 1080);
  assert.equal(s.fpsCap, 30);
  assert.equal(s.qualityMode, 'auto');
  assert.equal(s.contentHint, 'detail');
  assert.equal(s.maxBitrate, 0);
  assert.equal(s.noiseSuppression, true);
  // Строка 'true' — не boolean, поэтому берётся значение по умолчанию (true).
  assert.equal(s.viewerMicEnabled, true);
});

/* ---------------------- Адаптивные потолки ---------------------- */


test('адаптация: потолок источника ограничивает рост, даже если устройство тянет больше', () => {
  let t = 0;
  const req = [];
  const ctl = new AQC({ maxHeight: 1440, fps: 60, now: () => t, onRequest: (q, r) => req.push([q.height, q.fps, r]) });
  ctl.setSourceLimits({ maxHeight: 1080, maxFps: 30 });
  assert.equal(ctl.maxHeight, 1080);
  assert.equal(ctl.maxFps, 30);
  // Текущий профиль опускается до потолка источника.
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 30);
  // Хорошие замеры не поднимают выше 1080p.
  const good = { lossPct: 0.2, rttMs: 40, jitterMs: 5, fps: 30 };
  t = 100000;
  for (let i = 0; i < 30; i++) ctl.noteSample(good);
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 30);
});

test('адаптация: после потолка разрешения растёт FPS до 60', () => {
  let t = 0;
  const ctl = new AQC({ maxHeight: 1440, fps: 60, now: () => t });
  ctl.setSourceLimits({ maxHeight: 1080, maxFps: 60 });
  ctl.confirmApplied(1080, 30);
  const good = { lossPct: 0.2, rttMs: 40, jitterMs: 5, fps: 30 };
  t = 100000;
  for (let i = 0; i < 8; i++) ctl.noteSample(good);
  // Разрешение уже на потолке источника — поднимаем FPS по ступеням: 30 → 50 → 60.
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 50);
  // Чтобы подняться на следующую ступень, фактический FPS должен подтвердить 50 к/с.
  const good50 = { ...good, fps: 50 };
  t += 16000;
  for (let i = 0; i < 8; i++) ctl.noteSample(good50);
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 60);
});

test('адаптация: потолок устройства не даёт запросить больше', () => {
  let t = 0;
  const ctl = new AQC({ maxHeight: 720, fps: 30, now: () => t });
  ctl.setSourceLimits({ maxHeight: 2160, maxFps: 60 });
  assert.equal(ctl.maxHeight, 720);
  assert.equal(ctl.maxFps, 30);
  assert.equal(ctl.current.height, 720);
});

test('адаптация: enableAuto возвращает автоматику и применяет потолки', () => {
  let t = 0;
  const ctl = new AQC({ maxHeight: 1440, fps: 60, now: () => t });
  ctl.requestManual(1440, 60);
  assert.equal(ctl.manual, true);
  ctl.setSourceLimits({ maxHeight: 1080, maxFps: 30 });
  // В ручном режиме потолок не применяется.
  assert.equal(ctl.current.height, 1440);
  ctl.enableAuto();
  assert.equal(ctl.manual, false);
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 30);
});

/* ---------------------- Бюджет исходящей скорости ---------------------- */

test('бюджет: неизвестная оценка — состояние unknown', () => {
  const b = computeOutboundBudget([{ availableOutgoingBitrate: null, bitrateMbps: 2, appliedBitrate: 3_000_000 }]);
  assert.equal(b.state, 'unknown');
});

test('бюджет: достаточный, недостаточный и нулевой', () => {
  const one = (est, applied) => computeOutboundBudget([{ availableOutgoingBitrate: est, bitrateMbps: 1, appliedBitrate: applied }]);
  assert.equal(one(20_000_000, 3_000_000).state, 'sufficient');
  assert.equal(one(1_000_000, 3_000_000).state, 'insufficient');
  // Собственный потолок соединения нулевой и трафика нет — бюджета нет.
  const zero = computeOutboundBudget([{ availableOutgoingBitrate: 100_000, bitrateMbps: 0, appliedBitrate: 3_000_000 }]);
  assert.equal(zero.state, 'zero');
  assert.equal(zero.perViewer, 0);
});

test('бюджет: у каждого зрителя свой потолок, минимум оценок не общий канал', () => {
  const peers = [
    { viewerId: 'a', availableOutgoingBitrate: 10_000_000, bitrateMbps: 2, appliedBitrate: 3_000_000 },
    { viewerId: 'b', availableOutgoingBitrate: 8_000_000, bitrateMbps: 2, appliedBitrate: 3_000_000 },
  ];
  const b = computeOutboundBudget(peers);
  // Общий канал неизвестен: минимум оценок НЕ используется как uplink.
  assert.equal(b.estimate, null);
  assert.equal(b.source, 'unknown');
  // Каждый получает столько, сколько выдерживает его соединение.
  const byId = Object.fromEntries(b.allocations.map((a) => [a.viewerId, a]));
  assert.ok(byId.a.allocated > 0 && byId.b.allocated > 0);
  assert.ok(byId.a.allocated <= 3_000_000);
  assert.ok(byId.b.allocated <= 3_000_000);
  assert.equal(b.state, 'sufficient');
});

test('бюджет: scaleBitrates пропорционально снижает, не ниже минимума', () => {
  const out = scaleBitrates([{ bitrate: 6_000_000 }, { bitrate: 6_000_000 }], 6_000_000, 200_000);
  assert.equal(out[0].bitrate, 3_000_000);
  assert.equal(out[1].bitrate, 3_000_000);
  const low = scaleBitrates([{ bitrate: 1_000_000 }], 100_000, 200_000);
  assert.equal(low[0].bitrate, 200_000);
});

/* ---------------------- Микрофон: три состояния ---------------------- */

test('микрофон: неизвестное не считается подтверждением', () => {
  assert.equal(micProcessingState({ noiseSuppression: true }, 'noiseSuppression'), 'on');
  assert.equal(micProcessingState({ noiseSuppression: false }, 'noiseSuppression'), 'off');
  assert.equal(micProcessingState({}, 'noiseSuppression'), 'unknown');
  assert.equal(micProcessingState({ noiseSuppression: null }, 'noiseSuppression'), 'unknown');
  const st = micProcessingStates({ noiseSuppression: true, echoCancellation: null });
  assert.equal(st.noiseSuppression, 'on');
  assert.equal(st.echoCancellation, 'unknown');
  assert.equal(st.autoGainControl, 'unknown');
});

test('микрофон: micProcessingMatches не подтверждает неизвестное', () => {
  const want = { noiseSuppression: false, echoCancellation: true, autoGainControl: true };
  // Браузер не сообщил — не подтверждено.
  const m1 = micProcessingMatches({ noiseSuppression: null, echoCancellation: true, autoGainControl: true }, want);
  assert.equal(m1.ok, false);
  assert.deepEqual(m1.unknown, ['noiseSuppression']);
  // Всё подтверждено.
  const m2 = micProcessingMatches({ noiseSuppression: false, echoCancellation: true, autoGainControl: true }, want);
  assert.equal(m2.ok, true);
  // Значение не совпало.
  const m3 = micProcessingMatches({ noiseSuppression: true, echoCancellation: true, autoGainControl: true }, want);
  assert.equal(m3.ok, false);
  assert.deepEqual(m3.mismatched, ['noiseSuppression']);
});

/* ---------------------- Безопасность комнат ---------------------- */

import { createRoomRecord, admitViewer, verifyInvite, publicRoomInfo } from '../signaling-server/src/rooms.js';
import { AttemptLimiter } from '../signaling-server/src/validation.js';
import { buildIceServers, hasTurn, parseTurnUrls, iceTransportPolicy } from '../shared/webrtc/ice-config.js';
import { redactSecrets, buildReport, summarizeChecks, formatReportText, formatReportJson } from '../shared/diagnostics/report.js';

const TOKEN2 = 'ZzYyXxWwVvUuTtSsRrQqPpOo';

test('комната: закрыта для новых зрителей, существующие переподключаются', () => {
  const now = 1_000_000;
  const room = createRoomRecord({ roomId: '7K4P9M', name: 'Тест', maxViewers: 2, hostToken: TOKEN2, inviteToken: TOKEN2, now });
  const first = admitViewer(room, { inviteToken: TOKEN2, clientId: 'c_12345678', name: 'A', now });
  assert.equal(first.ok, true);
  room.locked = true;
  // Новый зритель не пускается.
  const second = admitViewer(room, { inviteToken: TOKEN2, clientId: 'c_87654321', name: 'B', now });
  assert.equal(second.ok, false);
  // Существующий переподключается по clientId.
  const again = admitViewer(room, { inviteToken: TOKEN2, clientId: 'c_12345678', name: 'A', now });
  assert.equal(again.ok, true);
  assert.equal(again.rejoin, true);
  assert.equal(publicRoomInfo(room).locked, true);
});

test('комната: отозванное приглашение не работает', () => {
  const now = 1_000_000;
  const room = createRoomRecord({ roomId: '7K4P9M', name: 'Тест', maxViewers: 2, hostToken: TOKEN2, inviteToken: TOKEN2, now });
  const old = room.inviteToken;
  room.revokedInvites = [old];
  room.inviteToken = 'AaBbCcDdEeFfGgHhIiJjKkLl';
  const res = verifyInvite(room, old, now);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invite-revoked');
});

test('ограничитель попыток: сериализация переживает перезапуск', () => {
  const lim = new AttemptLimiter({ limit: 3, windowMs: 60_000, lockMs: 60_000 });
  lim.fail('ip1', 1000);
  lim.fail('ip1', 1000);
  const data = lim.serialize();
  const lim2 = new AttemptLimiter({ limit: 3, windowMs: 60_000, lockMs: 60_000 });
  lim2.restore(data);
  assert.equal(lim2.retryAfter('ip1', 1000), 0);
  lim2.fail('ip1', 1000);
  // Третья неудача — блокировка.
  assert.ok(lim2.retryAfter('ip1', 1000) > 0);
});

/* ---------------------- TURN (необязательный) ---------------------- */

test('TURN: без настройки остаётся только STUN', () => {
  const servers = buildIceServers({ stun: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
  assert.equal(servers.length, 1);
  assert.equal(hasTurn(servers), false);
  assert.equal(iceTransportPolicy(false), 'all');
  assert.equal(iceTransportPolicy(true), 'relay');
});

test('TURN: добавляется к STUN с учётными данными', () => {
  const servers = buildIceServers({
    stun: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
    username: 'u', credential: 'c',
  });
  assert.equal(servers.length, 2);
  assert.equal(hasTurn(servers), true);
  assert.equal(servers[1].username, 'u');
  assert.equal(servers[1].urls.length, 2);
});

test('TURN: parseTurnUrls отбрасывает не-TURN адреса', () => {
  assert.deepEqual(parseTurnUrls('turn:a:3478, stun:b:3478, turns:c:5349'), ['turn:a:3478', 'turns:c:5349']);
  assert.deepEqual(parseTurnUrls(''), []);
});

/* ---------------------- Диагностика ---------------------- */

test('диагностика: секреты вырезаются из отчёта', () => {
  const s = redactSecrets('Ссылка https://x.dev/j/7K4P9M#AbCdEfGhIjKlMnOpQrStUvWx и ?token=secret123');
  assert.equal(s.includes('AbCdEfGhIjKlMnOpQrStUvWx'), false);
  assert.equal(s.includes('secret123'), false);
  assert.ok(s.includes('/j/7K4P9M#***'));
});

test('диагностика: итог и форматы отчёта', () => {
  const report = buildReport({
    checks: [
      { id: 'a', title: 'A', status: 'ok', detail: 'fine' },
      { id: 'b', title: 'B', status: 'fail', detail: 'token=abc' },
    ],
    platform: 'win', appVersion: '3.0.9', time: '2026-01-01T00:00:00Z',
  });
  assert.equal(report.summary.verdict, 'fail');
  assert.equal(report.summary.ok, 1);
  assert.equal(report.summary.fail, 1);
  const txt = formatReportText(report);
  assert.ok(txt.includes('[FAIL] B'));
  assert.equal(txt.includes('abc'), false);
  const json = JSON.parse(formatReportJson(report));
  assert.equal(json.checks.length, 2);
  assert.equal(json.summary.verdict, 'fail');
  assert.equal(summarizeChecks(report.checks).total, 2);
});
