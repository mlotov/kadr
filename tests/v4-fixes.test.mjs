/* Регрессионные тесты исправлений версии 4.0.0.
   Проверяют именно найденные ошибки: расчёт потерь, независимый
   видеобюджет зрителей, профиль 30 к/с, единицы битрейта, статичный
   источник и переход 30 → 60 к/с. */

import test from 'node:test';
import assert from 'node:assert/strict';

import { lossDelta, perFrameMs, jitterBufferMs, streamKey } from '../shared/webrtc/stats.js';
import { bpsToMbps, mbpsToBps, formatBitrate, parseBitrate } from '../shared/units/bitrate.js';
import {
  computeOutboundBudget, allocateFairShares, estimateUplink, peerIndependentCap, audioReserveFor,
} from '../shared/webrtc/outbound-budget.js';
import { AdaptiveQualityController, ADAPTIVE_STATES } from '../shared/protocol/adaptive.js';
import { parseControlMessage, buildQualityRequest } from '../shared/protocol/control.js';
import { normalizeProfile } from '../shared/constants/index.js';

/* ---------------------- Потери пакетов ---------------------- */

test('потери: первый замер даёт «нет данных», а не 0 %', () => {
  assert.equal(lossDelta({ lost: 10, received: 100, prevLost: 0, prevReceived: 0, reset: true }), null);
  assert.equal(lossDelta({ lost: 0, received: 0 }), null);
});

test('потери: расчёт по разнице соседних замеров', () => {
  const d = lossDelta({ lost: 15, received: 985, prevLost: 5, prevReceived: 885 });
  // dLost = 10, dReceived = 100 → 100 * 10 / 110
  assert.ok(Math.abs(d.lossPct - (1000 / 110)) < 1e-9);
  assert.equal(d.dLost, 10);
  assert.equal(d.dReceived, 100);
});

test('потери: отрицательная коррекция и сброс счётчиков не считаются потерями', () => {
  // packetsLost уменьшился (коррекция) — считаем нулевые потери, не null.
  assert.equal(lossDelta({ lost: 3, received: 500, prevLost: 9, prevReceived: 400 }).lossPct, 0);
  assert.equal(lossDelta({ lost: 900, received: 10, prevLost: 5, prevReceived: 500 }), null);
  // Отрицательная коррекция без прироста received: делить не на что — null.
  assert.equal(lossDelta({ lost: 4, received: 600, prevLost: 12, prevReceived: 600 }), null);
});

test('потери: нулевой знаменатель и отсутствие метрик', () => {
  assert.equal(lossDelta({ lost: 5, received: 500, prevLost: 5, prevReceived: 500 }), null);
  assert.equal(lossDelta({ lost: undefined, received: 10, prevLost: 1, prevReceived: 1 }), null);
});

test('потери: смена SSRC — новый ключ, расчёт не через границу', () => {
  assert.equal(streamKey({ ssrc: 1 }), 'ssrc:1');
  assert.notEqual(streamKey({ ssrc: 1 }), streamKey({ ssrc: 2 }));
  assert.equal(streamKey({ trackIdentifier: 't1' }), 'track:t1');
});

test('время кодирования и jitter buffer: дельты, нулевой знаменатель', () => {
  assert.equal(perFrameMs({ time: 1.2, frames: 120, prevTime: 0.6, prevFrames: 60 }), 10);
  assert.equal(perFrameMs({ time: 1, frames: 60, prevTime: 1, prevFrames: 60 }), null);
  assert.ok(Math.abs(jitterBufferMs({ delay: 0.9, emitted: 300, prevDelay: 0.3, prevEmitted: 100 }) - 3) < 1e-9);
  assert.equal(jitterBufferMs({ delay: 1, emitted: 5, prevDelay: 1, prevEmitted: 5 }), null);
});

/* ---------------------- Единицы битрейта ---------------------- */

test('битрейт: бит/с и Мбит/с не путаются', () => {
  assert.equal(bpsToMbps(6_000_000), 6);
  assert.equal(mbpsToBps(6), 6_000_000);
  assert.equal(bpsToMbps(0), 0);
  assert.equal(mbpsToBps('abc'), 0);
  assert.equal(formatBitrate(6_000_000), '6.0 Мбит/с');
  assert.equal(formatBitrate(850_000), '850 кбит/с');
  assert.equal(formatBitrate(null), 'нет данных');
});

test('битрейт: разбор ручного ввода', () => {
  assert.equal(parseBitrate('5'), 5_000_000);
  assert.equal(parseBitrate('0,5'), 500_000);
  assert.equal(parseBitrate('500 кбит/с'), 500_000);
  assert.equal(parseBitrate('8 Мбит/с'), 8_000_000);
  assert.equal(parseBitrate(''), 0);
  assert.equal(parseBitrate('abc'), 0);
  assert.equal(parseBitrate(5_000_000, { bareUnit: 'bps' }), 5_000_000);
});

/* ---------------------- Профиль 30 к/с ---------------------- */

test('профиль 30 к/с сохраняет явные bitrate и contentHint', () => {
  const msg = parseControlMessage(JSON.stringify({
    type: 'quality', height: 1080, fps: 30, bitrate: 8_000_000, contentHint: 'motion',
  }));
  assert.ok(msg);
  assert.equal(msg.profile.fps, 30);
  assert.equal(msg.profile.bitrate, 8_000_000);
  assert.equal(msg.profile.contentHint, 'motion');
});

test('профиль без fps остаётся legacy и получает значения по умолчанию', () => {
  const msg = parseControlMessage(JSON.stringify({ type: 'quality', height: 720 }));
  assert.equal(msg.profile.fps, 30);
  assert.equal(msg.profile.bitrate, 3_000_000);
  assert.equal(msg.profile.contentHint, 'detail');
});

test('профиль: ручной лимит может быть выше таблицы (до 100 Мбит/с)', () => {
  assert.equal(normalizeProfile({ height: 1080, fps: 60, bitrate: 50_000_000 }).bitrate, 50_000_000);
  assert.equal(normalizeProfile({ height: 1080, fps: 60, bitrate: 999_000_000 }).bitrate, 100_000_000);
});

test('профиль: запрос качества передаёт все поля', () => {
  const q = buildQualityRequest({ height: 1080, fps: 60, bitrate: 12_000_000, contentHint: 'motion' });
  assert.equal(q.height, 1080);
  assert.equal(q.fps, 60);
  assert.equal(q.bitrate, 12_000_000);
});

/* ---------------------- Бюджет зрителей ---------------------- */

test('бюджет: один слабый зритель не снижает качество остальным', () => {
  const peers = [
    { viewerId: 'a', availableOutgoingBitrate: 30_000_000, bitrateMbps: 6, appliedBitrate: 6_000_000, requestedBitrate: 6_000_000 },
    { viewerId: 'b', availableOutgoingBitrate: 20_000_000, bitrateMbps: 6, appliedBitrate: 6_000_000, requestedBitrate: 6_000_000 },
    { viewerId: 'c', availableOutgoingBitrate: 3_000_000, bitrateMbps: 1.2, appliedBitrate: 6_000_000, requestedBitrate: 6_000_000 },
  ];
  const b = computeOutboundBudget(peers);
  const byId = Object.fromEntries(b.allocations.map((a) => [a.viewerId, a]));
  // Сильный зритель получает свой запрос целиком.
  assert.equal(byId.a.allocated, 6_000_000);
  assert.equal(byId.b.allocated, 6_000_000);
  // Слабый — не больше собственного потолка и заметно меньше остальных.
  assert.ok(byId.c.cap < 3_000_000);
  assert.ok(byId.c.allocated <= byId.c.cap);
  assert.ok(byId.c.allocated < byId.a.allocated);
  // Это НЕ старое поведение «всем ~591 кбит/с».
  assert.ok(byId.a.allocated > 590_000);
});

test('бюджет: минимум оценок не становится общим каналом', () => {
  const peers = [
    { viewerId: 'a', availableOutgoingBitrate: 30_000_000, bitrateMbps: 5, appliedBitrate: 5_000_000 },
    { viewerId: 'c', availableOutgoingBitrate: 3_000_000, bitrateMbps: 1, appliedBitrate: 5_000_000 },
  ];
  const est = estimateUplink(peers);
  assert.notEqual(est.bps, 3_000_000);
  assert.equal(est.source, 'unknown');
  const b = computeOutboundBudget(peers);
  assert.equal(b.estimatesFromMin, undefined);
  assert.notEqual(b.perViewer, Math.floor(b.total / 2));
});

test('бюджет: явный общий лимит делится справедливо (weighted max-min)', () => {
  const out = allocateFairShares([10_000_000, 10_000_000, 10_000_000], 12_000_000);
  assert.deepEqual(out, [4_000_000, 4_000_000, 4_000_000]);
  // Кто просит меньше — насыщается, остаток идёт другим.
  const mixed = allocateFairShares([1_000_000, 10_000_000, 10_000_000], 12_000_000);
  assert.equal(mixed[0], 1_000_000);
  assert.equal(mixed[1], 5_500_000);
  assert.equal(mixed[2], 5_500_000);
  // Веса.
  const w = allocateFairShares([10_000_000, 10_000_000], 9_000_000, { weights: [1, 2] });
  assert.deepEqual(w, [3_000_000, 6_000_000]);
  assert.deepEqual(allocateFairShares([1_000_000], 0), [0]);
});

test('бюджет: для 1, 2, 3, 4 и 8 зрителей лимит не превышается', () => {
  for (const n of [1, 2, 3, 4, 8]) {
    const peers = Array.from({ length: n }, (_, i) => ({
      viewerId: 'v' + i,
      availableOutgoingBitrate: 8_000_000,
      bitrateMbps: 2,
      appliedBitrate: 4_000_000,
      requestedBitrate: 4_000_000,
    }));
    const b = computeOutboundBudget(peers, { totalUplinkBps: 20_000_000 });
    const sum = b.allocations.reduce((s, a) => s + a.allocated, 0);
    assert.ok(sum <= b.total, `n=${n}: сумма ${sum} > ${b.total}`);
    for (const a of b.allocations) assert.ok(a.allocated <= a.requested);
    assert.ok(b.allocations.every((a) => a.allocated >= 0));
  }
});

test('бюджет: аудиорезерв только при реальной передаче', () => {
  assert.equal(audioReserveFor({}), 64_000 + 128_000);
  assert.equal(audioReserveFor({ sendingVoice: false }), 128_000);
  assert.equal(audioReserveFor({ sendingVoice: false, sendingScreenAudio: false }), 0);
  const withAudio = peerIndependentCap({ availableOutgoingBitrate: 2_000_000 }, {});
  const withoutAudio = peerIndependentCap({ availableOutgoingBitrate: 2_000_000, sendingVoice: false, sendingScreenAudio: false }, {});
  assert.ok(withoutAudio > withAudio);
});

test('бюджет: без данных состояние unknown, ограничений не вводим', () => {
  const b = computeOutboundBudget([{ viewerId: 'a', appliedBitrate: 3_000_000 }]);
  assert.equal(b.state, 'unknown');
  assert.equal(b.allocations[0].allocated, 3_000_000);
});

/* ---------------------- Адаптация 30 → 60 к/с ---------------------- */

test('адаптация: стартовые 30 к/с не запрещают 60 к/с', () => {
  let t = 0;
  const ctl = new AdaptiveQualityController({
    maxHeight: 1080, initialFps: 30, deviceMaxFps: 60, now: () => t,
  });
  assert.equal(ctl.current.fps, 30);
  assert.equal(ctl.maxFps, 60);
  ctl.confirmApplied(1080, 30);
  const good = { lossPct: 0.2, rttMs: 40, jitterMs: 5, fps: 30 };
  t = 100000;
  for (let i = 0; i < 8; i++) ctl.noteSample(good);
  // Первая ступень по лестнице FPS: 30 → 50.
  assert.equal(ctl.current.fps, 50);
  // Следующая ступень (50 → 60) — после подтверждения фактических 50 к/с.
  t += 16000;
  const good50 = { ...good, fps: 50 };
  for (let i = 0; i < 8; i++) ctl.noteSample(good50);
  assert.equal(ctl.current.fps, 60);
  assert.equal(ctl.diagnostics().initialFps, 30);
  assert.equal(ctl.diagnostics().deviceMaxFps, 60);
});

test('адаптация: статичный источник не вызывает деградацию', () => {
  let t = 0;
  const ctl = new AdaptiveQualityController({ maxHeight: 1080, initialFps: 30, deviceMaxFps: 60, now: () => t });
  // Мало кадров, но сеть в порядке и источник статичен — это норма.
  const s = { lossPct: 0.1, rttMs: 30, jitterMs: 2, fps: 3, contentStatic: true };
  for (let i = 0; i < 10; i++) {
    t += 1000;
    assert.equal(ctl.noteSample(s), null);
  }
  assert.equal(ctl.current.height, 1080);
  assert.equal(ctl.current.fps, 30);
  assert.equal(ctl.state, ADAPTIVE_STATES.SOURCE_STATIC);
});

test('адаптация: низкий FPS без подтверждения статики — повод снижать', () => {
  let t = 0;
  const ctl = new AdaptiveQualityController({ maxHeight: 1080, initialFps: 30, deviceMaxFps: 60, now: () => t });
  const s = { lossPct: 0.1, rttMs: 30, jitterMs: 2, fps: 5 };
  t = 8000;
  ctl.noteSample(s); ctl.noteSample(s); ctl.noteSample(s);
  // Первый шаг вниз по лестнице FPS: 30 → 25.
  assert.equal(ctl.current.fps, 25);
  assert.equal(ctl.state, ADAPTIVE_STATES.ENCODER_LIMITED);
});

test('адаптация: перегрузка сети даёт состояние NETWORK_LIMITED', () => {
  let t = 0;
  const ctl = new AdaptiveQualityController({ maxHeight: 1080, initialFps: 30, deviceMaxFps: 60, now: () => t });
  t = 8000;
  const s = { lossPct: 12, rttMs: 600, jitterMs: 150, fps: 28 };
  ctl.noteSample(s); ctl.noteSample(s); ctl.noteSample(s);
  assert.equal(ctl.state, ADAPTIVE_STATES.NETWORK_LIMITED);
  // Первая ступень вниз по лестнице разрешений: 1080 → 900.
  assert.equal(ctl.current.height, 900);
});
