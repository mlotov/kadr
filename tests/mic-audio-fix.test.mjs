/* Баг: микрофон зрителя не должен ухудшать системный звук.
   Проверяем стерео Opus в SDP, политику отката микрофона,
   статистику входящего звука и предупреждения платформ. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { enableOpusStereo, opusSdpSummary } from '../shared/webrtc/opus-stereo.js';
import {
  relaxedMicConstraints, micConstraintsChange, micFallbackText,
} from '../shared/webrtc/mic-fallback.js';
import { buildMicConstraints } from '../shared/webrtc/mic-processing.js';
import { parseInboundAudioStats } from '../shared/webrtc/audio-stats.js';
import { detectMobilePlatform, micDegradationNote } from '../shared/audio/device-policy.js';

const SDP = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=mid:0',
  'a=msid:video 1111',
  'a=rtpmap:96 H264/90000',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:1',
  'a=msid:kadr-viewer-mic audio1',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:2',
  'a=msid:kadr-system-audio audio2',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
].join('\r\n');

test('SDP: stereo=1 добавляется только в секцию системного звука', () => {
  const res = enableOpusStereo(SDP, 'kadr-system-audio');
  assert.equal(res.changed, true);
  assert.deepEqual(res.payloadTypes, ['111']);
  const lines = res.sdp.split('\r\n');
  const sections = res.sdp.split(/(?=m=)/);
  assert.equal(sections.length, 4); // заголовок + видео + два аудио
  const mic = sections[2];
  const systemAudio = sections[3];
  assert.match(mic, /a=fmtp:111 minptime=10;useinbandfec=1\r\n/);
  assert.ok(!/stereo=1/.test(mic));
  assert.match(systemAudio, /a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1/);
  // Остальные строки на месте, видео не тронуто.
  assert.equal(lines.filter((l) => l.startsWith('a=rtpmap:96')).length, 1);
});

test('SDP: повторный вызов не дублирует параметры', () => {
  const once = enableOpusStereo(SDP, 'kadr-system-audio').sdp;
  const twice = enableOpusStereo(once, 'kadr-system-audio');
  assert.equal(twice.changed, false);
  assert.equal(twice.sdp, once);
  assert.equal((once.match(/;stereo=1/g) || []).length, 1);
});

test('SDP: без нужной метки или без Opus изменений нет', () => {
  assert.equal(enableOpusStereo(SDP, 'other').changed, false);
  assert.equal(enableOpusStereo('', 'kadr-system-audio').changed, false);
  const noOpus = SDP.replace(/opus\/48000\/2/g, 'PCMU/8000');
  assert.equal(enableOpusStereo(noOpus, 'kadr-system-audio').changed, false);
});

test('SDP: выжимка Opus не содержит адресов и кандидатов', () => {
  const lines = opusSdpSummary(SDP);
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((l) => /opus/i.test(l)));
  assert.ok(!lines.some((l) => /candidate|ice-ufrag/i.test(l)));
});

test('микрофон: откат не меняет обработку и устройство', () => {
  const audio = buildMicConstraints({
    noiseSuppression: true, echoCancellation: false, autoGainControl: false, deviceId: 'mic-42',
  });
  const relaxed = relaxedMicConstraints(audio);
  assert.equal(relaxed.channelCount, undefined);
  assert.equal(relaxed.sampleRate, undefined);
  assert.equal(relaxed.echoCancellation, false);
  assert.equal(relaxed.noiseSuppression, true);
  assert.equal(relaxed.autoGainControl, false);
  assert.deepEqual(relaxed.deviceId, { exact: 'mic-42' });
  const change = micConstraintsChange(audio, relaxed);
  assert.equal(change.silentChange, false);
  assert.deepEqual(change.processingChanged, []);
  assert.equal(micFallbackText(change, { relaxed: true }), 'Частота и число каналов не заданы: браузер выбрал их сам.');
});

test('микрофон: тихое включение обработки обнаруживается', () => {
  const before = buildMicConstraints({ echoCancellation: false });
  const after = { ...before, echoCancellation: true };
  const change = micConstraintsChange(before, after);
  assert.deepEqual(change.processingChanged, ['echoCancellation']);
  assert.equal(change.silentChange, true);
  assert.match(micFallbackText(change, {}), /обработки/);
  const device = micConstraintsChange({ deviceId: { exact: 'a' } }, { deviceId: { exact: 'b' } });
  assert.equal(device.deviceChanged, true);
});

test('статистика входящего звука: поля читаются, отсутствующие — null', () => {
  const report = [
    {
      id: 'a1', type: 'inbound-rtp', kind: 'audio', codecId: 'c1',
      packetsReceived: 120, packetsLost: 2, jitter: 0.02,
      jitterBufferDelay: 3.5, jitterBufferEmittedCount: 100,
      totalSamplesReceived: 96000, totalSamplesDecoded: 95000,
      concealedSamples: 40, concealmentEvents: 1,
    },
    { id: 'c1', type: 'codec', mimeType: 'audio/opus' },
    { id: 'v1', type: 'inbound-rtp', kind: 'video' },
  ];
  const a = parseInboundAudioStats(report);
  assert.equal(a.channels, null);
  assert.equal(a.clockRate, null);
  assert.equal(a.packetsReceived, 120);
  assert.equal(a.codec, 'audio/opus');
  assert.equal(a.jitterBufferDelay, 3.5);
  assert.equal(parseInboundAudioStats([{ type: 'inbound-rtp', kind: 'video' }]), null);
  assert.equal(parseInboundAudioStats(null), null);
  const map = new Map(report.map((r) => [r.id, r]));
  assert.equal(parseInboundAudioStats(map).packetsLost, 2);
});

test('платформа: предупреждение только для iOS и Android', () => {
  assert.equal(detectMobilePlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)'), 'ios');
  assert.equal(detectMobilePlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5), 'ios');
  assert.equal(detectMobilePlatform('Mozilla/5.0 (Linux; Android 15; Pixel 9)'), 'android');
  assert.equal(detectMobilePlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), '');
  assert.equal(micDegradationNote(''), '');
  assert.match(micDegradationNote('ios'), /моно|тише|треском/);
  assert.match(micDegradationNote('android'), /Bluetooth/);
});
