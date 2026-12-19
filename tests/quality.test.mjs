import test from 'node:test';
import assert from 'node:assert/strict';

import {
  orderedVideoCodecs, applyVideoCodecPreferences,
} from '../shared/webrtc/codecs.js';
import { setSenderParams } from '../shared/webrtc/sender-params.js';
import {
  findAudioRecvMid, viewerMicDirection, audioTransceiverSummary,
} from '../shared/webrtc/audio-routing.js';
import {
  buildMicConstraints, readMicProcessing, setContentHint, micProcessingMatches,
} from '../shared/webrtc/mic-processing.js';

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
  assert.equal(base.viewerMicEnabled, false);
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
  assert.equal(s.viewerMicEnabled, false);
});
