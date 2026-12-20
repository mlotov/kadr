import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  RESOLUTIONS, FPS_OPTIONS, EXPERIMENTAL_FPS_OPTIONS, ALL_FPS_OPTIONS,
  bitrateFor, normalizeProfile,
} from '../shared/constants/index.js';
import {
  CODEC_CHOICES, normalizeCodecChoice, codecChoiceLabel, supportsCodec,
  codecOrderFor, codecOrderForOffer, offeredVideoMimeOrder, codecFallbackMessage,
  codecIdFromMime, negotiatedCodecLabel,
} from '../shared/video/codec-manager.js';
import {
  isExperimentalFps, isSupportedFps, measureRefreshHz, fpsAvailable, fpsModesFor, fpsResult,
} from '../shared/video/fps-capability.js';
import { latencyBreakdown, formatMs } from '../shared/webrtc/stats.js';
import {
  defaultSettings, normalizeStoredSettings, serializeSettings,
} from '../shared/settings/desktop-settings.js';

/* Как и в signaling-lifecycle.test.mjs: исходники Desktop импортируют
   ../shared, что в репозитории указывает на общий каталог shared/. */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.includes('/desktop/src/') && specifier.startsWith('../shared/')) {
      const mapped = new URL(specifier, context.parentURL).href.replace('/desktop/shared/', '/shared/');
      return nextResolve(mapped, context);
    }
    if (context.parentURL && context.parentURL.includes('/web-viewer/src/') && specifier.startsWith('../shared/')) {
      const mapped = new URL(specifier, context.parentURL).href.replace('/web-viewer/shared/', '/shared/');
      return nextResolve(mapped, context);
    }
    return nextResolve(specifier, context);
  },
});

/* --------------------------- Разрешения и FPS --------------------------- */

test('4.0.5: новые разрешения 540p и 900p с битрейтом между ступенями', () => {
  const heights = RESOLUTIONS.map((r) => r.height);
  assert.deepEqual(heights, [360, 480, 540, 720, 900, 1080, 1440, 2160]);
  assert.ok(RESOLUTIONS.some((r) => r.label === '540p' && r.height === 540));
  assert.ok(RESOLUTIONS.some((r) => r.label === '900p' && r.height === 900));
  assert.ok(bitrateFor(540, 30) > bitrateFor(480, 30) && bitrateFor(540, 30) < bitrateFor(720, 30));
  assert.ok(bitrateFor(900, 30) > bitrateFor(720, 30) && bitrateFor(900, 30) < bitrateFor(1080, 30));
  assert.equal(normalizeProfile({ height: 540, fps: 30 }).height, 540);
  assert.equal(normalizeProfile({ height: 900, fps: 30 }).height, 900);
});

test('4.0.5: FPS 25/50 — основные, 90/120 — экспериментальные', () => {
  assert.deepEqual([...FPS_OPTIONS], [15, 24, 25, 30, 50, 60]);
  assert.deepEqual([...EXPERIMENTAL_FPS_OPTIONS], [90, 120]);
  assert.deepEqual([...ALL_FPS_OPTIONS], [15, 24, 25, 30, 50, 60, 90, 120]);
  assert.equal(normalizeProfile({ height: 1080, fps: 25 }).fps, 25);
  assert.equal(normalizeProfile({ height: 1080, fps: 50 }).fps, 50);
  assert.equal(normalizeProfile({ height: 1080, fps: 120 }).fps, 120);
  assert.equal(normalizeProfile({ height: 1080, fps: 47 }), null);
  assert.ok(bitrateFor(1080, 50) > bitrateFor(1080, 30));
  assert.ok(bitrateFor(1080, 25) < bitrateFor(1080, 30));
});

test('FPS-возможности: экспериментальные 90/120 только при подтверждении всего пути', () => {
  assert.equal(isExperimentalFps(90), true);
  assert.equal(isExperimentalFps(120), true);
  assert.equal(isExperimentalFps(60), false);
  assert.equal(isSupportedFps(50), true);
  assert.equal(isSupportedFps(75), false);
  // Экран 60 Гц не подтверждает 120.
  assert.equal(fpsAvailable(120, { sourceFps: 120, refreshHz: 60 }), false);
  // Источник 60 к/с не подтверждает 120 даже на 144-Гц экране.
  assert.equal(fpsAvailable(120, { sourceFps: 60, refreshHz: 144 }), false);
  // Неизвестные данные — не подтверждение.
  assert.equal(fpsAvailable(120, {}), false);
  assert.equal(fpsAvailable(90, { sourceFps: 90, refreshHz: 90 }), true);
  assert.equal(fpsAvailable(120, { sourceFps: 120, refreshHz: 120 }), true);
  // Основные режимы не блокируются экспериментальной проверкой.
  assert.equal(fpsAvailable(60, {}), true);
  assert.deepEqual(fpsModesFor({}), [15, 24, 25, 30, 50, 60]);
  assert.deepEqual(fpsModesFor({ sourceFps: 120, refreshHz: 120 }), [15, 24, 25, 30, 50, 60, 90, 120]);
});

test('FPS-возможности: измерение частоты обновления и честный итог shortfall', async () => {
  assert.equal(await measureRefreshHz(null), null);
  let t = 0;
  const raf = (cb) => { t += 1000 / 120; cb(t); };
  const hz = await measureRefreshHz(raf, () => t, 500);
  assert.ok(hz >= 118 && hz <= 122, `ожидалось ~120 Гц, получено ${hz}`);
  const r = fpsResult(120, 60);
  assert.equal(r.actualFps, 60);
  assert.equal(r.shortfall, true);
  assert.match(r.note, /120.*60/);
  const ok = fpsResult(60, 59);
  assert.equal(ok.shortfall, false);
});

/* ------------------------------ Codec Manager --------------------------- */

const CAPS = [
  { mimeType: 'video/VP8' },
  { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
  { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42001f' },
  { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=4d001f' },
  { mimeType: 'video/AV1' },
  { mimeType: 'video/rtx' },
  { mimeType: 'video/red' },
  { mimeType: 'video/ulpfec' },
];
const capsFn = () => ({ codecs: CAPS });

test('Codec Manager: список кодеков и нормализация выбора', () => {
  assert.deepEqual(CODEC_CHOICES.map((c) => c.id), ['auto', 'h264', 'vp8', 'vp9', 'av1', 'hevc']);
  assert.equal(normalizeCodecChoice('vp9'), 'vp9');
  assert.equal(normalizeCodecChoice('bogus'), 'auto');
  assert.equal(normalizeCodecChoice(undefined), 'auto');
  assert.equal(codecChoiceLabel('av1'), 'AV1');
  assert.equal(codecChoiceLabel('hevc'), 'HEVC (H.265)');
  assert.equal(codecIdFromMime('video/h265'), 'hevc');
});

test('Codec Manager: выбранный кодек первым, H.264 остаётся совместимым запасным', () => {
  const auto = codecOrderFor('auto', capsFn);
  assert.equal(auto[0].sdpFmtpLine, 'profile-level-id=42001f');
  assert.deepEqual(auto.slice(-3).map((c) => c.mimeType), ['video/rtx', 'video/red', 'video/ulpfec']);
  const vp9 = codecOrderFor('vp9', capsFn);
  assert.equal(vp9[0].mimeType, 'video/VP9');
  assert.ok(vp9.some((c) => c.mimeType === 'video/H264'));
  assert.deepEqual(vp9.slice(-3).map((c) => c.mimeType), ['video/rtx', 'video/red', 'video/ulpfec']);
  const av1 = codecOrderFor('av1', capsFn);
  assert.equal(av1[0].mimeType, 'video/AV1');
  // HEVC не поддерживается этим браузером — порядок не ломается.
  const hevc = codecOrderFor('hevc', capsFn);
  assert.equal(hevc[0].sdpFmtpLine, 'profile-level-id=42001f');
  assert.deepEqual(hevc.slice(-3).map((c) => c.mimeType), ['video/rtx', 'video/red', 'video/ulpfec']);
});

test('Codec Manager: поддерживаемость и честное сообщение об откате', () => {
  assert.equal(supportsCodec('auto', capsFn), true);
  assert.equal(supportsCodec('h264', capsFn), true);
  assert.equal(supportsCodec('av1', capsFn), true);
  assert.equal(supportsCodec('hevc', capsFn), false);
  assert.equal(supportsCodec('vp9', null), false);
  assert.equal(codecFallbackMessage('vp9', capsFn), null);
  assert.equal(codecFallbackMessage('auto', null), null);
  const msg = codecFallbackMessage('hevc', capsFn);
  assert.match(msg, /HEVC/);
  assert.match(msg, /H\.264/);
  const noCaps = codecFallbackMessage('hevc', null);
  assert.match(noCaps, /кодек по умолчанию/);
});

const OFFER_VP9 = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 100',
  'a=rtpmap:96 VP9/90000',
  'a=rtpmap:97 H264/90000',
  'a=rtpmap:98 VP8/90000',
  'a=rtpmap:99 rtx/90000',
  'a=rtpmap:100 red/90000',
].join('\r\n');

test('Codec Manager: зритель сохраняет порядок кодеков из offer ведущего', () => {
  assert.deepEqual(offeredVideoMimeOrder(OFFER_VP9), ['video/vp9', 'video/h264', 'video/vp8', 'video/rtx', 'video/red']);
  const order = codecOrderForOffer(OFFER_VP9, capsFn);
  assert.equal(order[0].mimeType, 'video/VP9');
  assert.equal(order[1].mimeType, 'video/H264');
  // Семейства идут в порядке offer: VP9 → H.264 (все профили) → VP8.
  const families = [...new Set(order.map((c) => c.mimeType))];
  assert.deepEqual(families.slice(0, 3), ['video/VP9', 'video/H264', 'video/VP8']);
  // Без разобранного offer — совместимый порядок (H.264 первым).
  const fallback = codecOrderForOffer('', capsFn);
  assert.equal(fallback[0].sdpFmtpLine, 'profile-level-id=42001f');
  assert.deepEqual(codecOrderForOffer(OFFER_VP9, null), []);
});

test('Codec Manager: название фактического кодека из getStats', () => {
  const codecEntry = { id: 'c1', mimeType: 'video/VP9' };
  const map = new Map([
    ['c1', codecEntry],
    ['r1', { type: 'inbound-rtp', kind: 'video', codecId: 'c1' }],
  ]);
  assert.equal(negotiatedCodecLabel(map), 'VP9');
  assert.equal(negotiatedCodecLabel(null), '');
});

/* --------------------------- Диагностика задержки ----------------------- */

test('Задержка: RTT не подменяется сквозной задержкой', () => {
  const b = latencyBreakdown({ rtt: 42, jitter: 5, encodeMs: 7.5, decodeMs: 12, jitterBufferMs: 30 });
  assert.equal(b.rttMs, 42);
  assert.equal(b.jitterMs, 5);
  assert.equal(b.encodeMs, 7.5);
  assert.equal(b.decodeMs, 12);
  assert.equal(b.jitterBufferMs, 30);
  assert.equal(b.e2eMs, null);
  const empty = latencyBreakdown();
  assert.deepEqual(empty, { rttMs: null, jitterMs: null, encodeMs: null, decodeMs: null, jitterBufferMs: null, e2eMs: null });
  // Отрицательные и нечисловые значения — «нет данных», не ноль.
  assert.equal(latencyBreakdown({ rtt: -1, jitter: 'x' }).rttMs, null);
  assert.equal(latencyBreakdown({ rtt: 0 }).rttMs, 0);
  assert.equal(formatMs(0), '0 мс');
  assert.equal(formatMs(12.6), '13 мс');
  assert.equal(formatMs(null), 'Нет данных');
  assert.equal(formatMs(-3), 'Нет данных');
});

/* ----------------------------- Настройки -------------------------------- */

test('Настройки: videoCodec и новые разрешения/FPS сохраняются и нормализуются', () => {
  const base = defaultSettings();
  assert.equal(base.videoCodec, 'auto');
  const stored = normalizeStoredSettings({
    qualityHeight: 540, fpsCap: 50, videoCodec: 'vp9', contentHint: 'balanced',
  }, base);
  assert.equal(stored.qualityHeight, 540);
  assert.equal(stored.fpsCap, 50);
  assert.equal(stored.videoCodec, 'vp9');
  assert.equal(stored.contentHint, 'balanced');
  const stored2 = normalizeStoredSettings({ qualityHeight: 900, fpsCap: 120, videoCodec: 'hevc' }, base);
  assert.equal(stored2.qualityHeight, 900);
  assert.equal(stored2.fpsCap, 120);
  assert.equal(stored2.videoCodec, 'hevc');
  // Мусор заменяется значениями по умолчанию.
  const bad = normalizeStoredSettings({ qualityHeight: 600, fpsCap: 47, videoCodec: 'divx' }, base);
  assert.equal(bad.qualityHeight, 1080);
  assert.equal(bad.fpsCap, 30);
  assert.equal(bad.videoCodec, 'auto');
  const ser = serializeSettings(stored);
  assert.equal(ser.videoCodec, 'vp9');
  assert.equal(serializeSettings({ ...stored, videoCodec: 'nope' }).videoCodec, 'auto');
});

/* --------------------- Голос конкретного зрителя ------------------------- */

const { HostSession } = await import('../desktop/src/sender.js');

function fakeHost() {
  const events = [];
  const host = new HostSession({
    emit: (type, payload) => events.push({ type, payload }),
    getSettings: () => defaultSettings(),
  });
  const mkAudio = () => {
    const a = { volume: 1, muted: false, playCalls: 0, play() { this.playCalls++; return Promise.resolve(); } };
    return a;
  };
  const a1 = mkAudio();
  const a2 = mkAudio();
  host.viewerMicEnabled = true;
  host.peers = new Map([
    ['v1', { closed: false, voiceVolume: 1, voiceMuted: false, remoteAudio: a1 }],
    ['v2', { closed: false, voiceVolume: 1, voiceMuted: false, remoteAudio: a2 }],
    ['v3', { closed: false, voiceVolume: 1, voiceMuted: false, remoteAudio: null }],
  ]);
  host.roster = new Map([
    ['v1', { name: 'Аня', connected: true }],
    ['v2', { name: 'Борис', connected: true }],
  ]);
  return { host, events, a1, a2 };
}

test('Голос зрителя: персональная громкость и mute не влияют на других', () => {
  const { host, a1, a2 } = fakeHost();
  assert.equal(host.setViewerVoiceVolume('v1', 0.35), true);
  assert.equal(host.peers.get('v1').voiceVolume, 0.35);
  assert.equal(a1.volume, 0.35);
  assert.equal(a2.volume, 1);
  // Ограничение диапазона.
  host.setViewerVoiceVolume('v1', 5);
  assert.equal(host.peers.get('v1').voiceVolume, 1);
  host.setViewerVoiceVolume('v1', -2);
  assert.equal(host.peers.get('v1').voiceVolume, 0);
  host.setViewerVoiceVolume('v1', 0.4);
  assert.equal(host.setViewerVoiceVolume('nobody', 0.5), false);

  assert.equal(host.setViewerVoiceMuted('v1', true), true);
  assert.equal(a1.muted, true);
  assert.equal(a2.muted, false);
  assert.equal(host.setViewerVoiceMuted('nobody', true), false);

  // Глобальное выключение микрофонов зрителей mute-ит всех, но помнит
  // персональный mute: после включения v1 остаётся заглушён, v2 — слышен.
  const before = a2.playCalls;
  host.setViewerMicEnabled(false);
  assert.equal(a1.muted, true);
  assert.equal(a2.muted, true);
  host.setViewerMicEnabled(true);
  assert.equal(a1.muted, true);
  assert.equal(a2.muted, false);
  assert.equal(a2.playCalls, before + 1);
  // Снятие персонального mute включает воспроизведение синхронно.
  host.setViewerVoiceMuted('v1', false);
  assert.equal(a1.muted, false);
  assert.ok(a1.playCalls >= 1);
  // Персональная громкость сохраняется после глобального переключения.
  assert.equal(a1.volume, 0.4);
});

test('Голос зрителя: getViewers отдаёт громкость, mute и кодек', () => {
  const { host } = fakeHost();
  host.setViewerVoiceVolume('v1', 0.25);
  host.setViewerVoiceMuted('v2', true);
  host.peers.get('v1').lastStats = { codec: 'VP9' };
  const list = host.getViewers();
  const v1 = list.find((v) => v.id === 'v1');
  const v2 = list.find((v) => v.id === 'v2');
  assert.equal(v1.voiceVolume, 0.25);
  assert.equal(v1.voiceMuted, false);
  assert.equal(v1.codec, 'VP9');
  assert.equal(v2.voiceVolume, 1);
  assert.equal(v2.voiceMuted, true);
});

test('Хост: экспериментальные 90/120 к/с доходят до профиля и sourceLimits', () => {
  const { host } = fakeHost();
  host.fpsCap = 120;
  host.qualityHeight = 1080;
  host.baseHeight = 1440;
  assert.equal(host.hostProfile().fps, 120);
  assert.equal(host.sourceLimits().sourceMaxFps, 120);
  host.fpsCap = 90;
  assert.equal(host.sourceLimits().sourceMaxFps, 90);
  host.fpsCap = 47;
  assert.equal(host.sourceLimits().sourceMaxFps, 30);
  host.fpsCap = 50;
  assert.equal(host.hostProfile().fps, 50);
  const auto = host.setVideoCodec('auto');
  assert.equal(auto.ok, true);
  assert.equal(auto.codec, 'auto');
  assert.equal(auto.label, 'Авто');
  assert.equal(host.videoCodec, 'auto');
  const bogus = host.setVideoCodec('divx');
  assert.equal(bogus.codec, 'auto');
});

/* --------------- Реальное применение кодеков через модули --------------- */

test('Кодеки: ведущий реально применяет выбранный кодек к transceiver', async () => {
  const { preferVideoCodec } = await import('../desktop/src/rtc-utils.js');
  const prevSender = globalThis.RTCRtpSender;
  let captured = null;
  globalThis.RTCRtpSender = { getCapabilities: (kind) => (kind === 'video' ? { codecs: CAPS } : null) };
  const pc = {
    getTransceivers: () => [{
      sender: { track: { kind: 'video' } },
      setCodecPreferences(list) { captured = list; },
    }],
  };
  try {
    assert.equal(preferVideoCodec(pc, 'av1'), true);
    assert.equal(captured[0].mimeType, 'video/AV1');
    captured = null;
    assert.equal(preferVideoCodec(pc, 'auto'), true);
    assert.equal(captured[0].sdpFmtpLine, 'profile-level-id=42001f');
  } finally {
    globalThis.RTCRtpSender = prevSender;
  }
});

test('Кодеки: зритель реально применяет порядок из offer (VP9 первым)', async () => {
  const { preferViewerVideoCodecs } = await import('../web-viewer/src/webrtc.js');
  const prevReceiver = globalThis.RTCRtpReceiver;
  let captured = null;
  globalThis.RTCRtpReceiver = { getCapabilities: (kind) => (kind === 'video' ? { codecs: CAPS } : null) };
  const pc = {
    getTransceivers: () => [{
      receiver: { track: { kind: 'video' } },
      setCodecPreferences(list) { captured = list; },
    }],
  };
  try {
    preferViewerVideoCodecs(pc, OFFER_VP9);
    assert.ok(captured && captured.length > 0, 'порядок кодеков должен применяться');
    assert.equal(captured[0].mimeType, 'video/VP9');
    assert.deepEqual([...new Set(captured.map((c) => c.mimeType))].slice(0, 3), ['video/VP9', 'video/H264', 'video/VP8']);
    // Без offer — совместимый порядок.
    captured = null;
    preferViewerVideoCodecs(pc, '');
    assert.equal(captured[0].sdpFmtpLine, 'profile-level-id=42001f');
  } finally {
    globalThis.RTCRtpReceiver = prevReceiver;
  }
});
