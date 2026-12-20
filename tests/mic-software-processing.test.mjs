/* 4.0.6: микрофон зрителя не переводит телефон в режим звонка.

   Проверяем: сырой захват (все системные обработки выключены, системное
   эхоподавление — только по явному выбору), программную обработку
   (гейт + АРУ) как чистые функции и как реальный AudioWorklet-процессор,
   а также сборку Web Audio-цепочки и запасной путь без AudioWorklet. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  buildRawMicConstraints, micDspCoef, createMicDspState, micProcessSample, micWorkletSource,
} from '../shared/audio/software-mic-processing.js';
import { relaxedMicConstraints, micConstraintsChange } from '../shared/webrtc/mic-fallback.js';

/* Исходники web-viewer импортируют ../shared/..., который в сборке лежит
   в dist/shared. В тестах подменяем путь на корневой shared/. */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.includes('/web-viewer/src/') &&
        specifier.startsWith('../shared/')) {
      const mapped = new URL(specifier, context.parentURL).href
        .replace('/web-viewer/shared/', '/shared/');
      return nextResolve(mapped, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  createSoftwareMicChain, softwareMicSupported, primeMicAudioContext,
} = await import('../web-viewer/src/mic-chain.js');

test('захват: по умолчанию все системные обработки выключены', () => {
  const a = buildRawMicConstraints();
  assert.equal(a.echoCancellation, false);
  assert.equal(a.noiseSuppression, false);
  assert.equal(a.autoGainControl, false);
  assert.deepEqual(a.channelCount, { ideal: 1 });
  assert.deepEqual(a.sampleRate, { ideal: 48000 });
  assert.equal(a.deviceId, undefined);
});

test('захват: системное эхоподавление — только по явному выбору', () => {
  const on = buildRawMicConstraints({ browserEcho: true, deviceId: 'mic-7' });
  assert.equal(on.echoCancellation, true);
  assert.equal(on.noiseSuppression, false);
  assert.equal(on.autoGainControl, false);
  assert.deepEqual(on.deviceId, { exact: 'mic-7' });
  // Откат снимает только частоту/каналы и не включает обработку тайно.
  const relaxed = relaxedMicConstraints(on);
  assert.equal(relaxed.echoCancellation, true);
  assert.equal(relaxed.noiseSuppression, false);
  assert.equal(relaxed.autoGainControl, false);
  assert.equal(relaxed.sampleRate, undefined);
  assert.equal(relaxed.channelCount, undefined);
  assert.equal(micConstraintsChange(on, relaxed).silentChange, false);
  // Без явного выбора откат остаётся полностью без системной обработки.
  const off = buildRawMicConstraints();
  const offRelaxed = relaxedMicConstraints(off);
  assert.equal(offRelaxed.echoCancellation, false);
  assert.equal(offRelaxed.noiseSuppression, false);
  assert.equal(offRelaxed.autoGainControl, false);
});

test('DSP: шумовой гейт приглушает тихий шум и пропускает громкий голос', () => {
  const coef = micDspCoef(48000);
  const quiet = createMicDspState();
  const loud = createMicDspState();
  const N = 48000;
  let quietPeak = 0;
  let loudPeak = 0;
  for (let i = 0; i < N; i++) {
    const q = 0.0005 * Math.sin(2 * Math.PI * 440 * i / 48000);
    const l = 0.3 * Math.sin(2 * Math.PI * 440 * i / 48000);
    const yq = micProcessSample(quiet, q, true, false, coef);
    const yl = micProcessSample(loud, l, true, false, coef);
    if (i > N - 4800) {
      quietPeak = Math.max(quietPeak, Math.abs(yq));
      loudPeak = Math.max(loudPeak, Math.abs(yl));
    }
  }
  // Тихий шум ослаблен (гейт закрыт), громкий сигнал проходит почти как есть.
  assert.ok(quietPeak < 0.00025, `тихий шум должен ослабляться: ${quietPeak}`);
  assert.ok(loudPeak > 0.25, `громкий сигнал должен проходить: ${loudPeak}`);
  // Без шумоподавления сигнал не глохнет.
  const off = createMicDspState();
  let offPeak = 0;
  for (let i = 0; i < 2000; i++) {
    offPeak = Math.max(offPeak, Math.abs(micProcessSample(off, 0.0005 * Math.sin(i * 0.1), false, false, coef)));
  }
  assert.ok(offPeak > 0.0001);
});

test('DSP: АРУ поднимает тихий голос и не превышает предел', () => {
  const coef = micDspCoef(48000);
  const state = createMicDspState();
  let peak = 0;
  let firstPeak = 0;
  for (let i = 0; i < 48000 * 2; i++) {
    const amp = 0.01;
    const s = amp * Math.sin(2 * Math.PI * 300 * i / 48000);
    const y = micProcessSample(state, s, false, true, coef);
    if (i < 4800) firstPeak = Math.max(firstPeak, Math.abs(y));
    peak = Math.max(peak, Math.abs(y));
    assert.ok(Number.isFinite(y) && y >= -1 && y <= 1);
  }
  // Через 2 секунды усиление выросло относительно первых 100 мс.
  assert.ok(peak > firstPeak * 1.5, `АРУ должно поднять уровень: ${firstPeak} -> ${peak}`);
  // Слишком громкий сигнал ограничивается по амплитуде.
  const hot = createMicDspState();
  let hotOut = 0;
  for (let i = 0; i < 20000; i++) hotOut = micProcessSample(hot, 0.95 * Math.sin(i * 0.2), true, true, coef);
  assert.ok(Math.abs(hotOut) <= 1);
  // Некорректный отсчёт не ломает состояние.
  const bad = createMicDspState();
  assert.equal(micProcessSample(bad, NaN, true, true, coef), 0);
});

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('UI: системное эхоподавление по умолчанию выключено, обработка — в приложении', () => {
  const html = readFileSync(join(root, 'web-viewer', 'index.html'), 'utf8');
  const echoInput = html.match(/<input[^>]*id="micEchoCancellation"[^>]*>/);
  assert.ok(echoInput, 'переключатель эхоподавления должен быть в разметке');
  assert.doesNotMatch(echoInput[0], /\bchecked\b/, 'эхоподавление не должно быть включено по умолчанию');
  const viewer = readFileSync(join(root, 'web-viewer', 'src', 'viewer.js'), 'utf8');
  assert.match(viewer, /kadr-viewer-mic-audio-v2/, 'новый ключ настроек исключает старое echoCancellation: true');
  assert.match(viewer, /buildRawMicConstraints\(/, 'захват должен идти без системной обработки');
  assert.match(viewer, /createSoftwareMicChain\(/, 'обработка должна идти в приложении');
  assert.doesNotMatch(viewer, /buildMicConstraints\(/, 'старые системные ограничения не должны запрашиваться');
});

/* Запускает реальный исходник ворклета в поддельном AudioWorkletGlobalScope. */
function loadWorklet() {
  let Registered = null;
  let registeredName = '';
  class AudioWorkletProcessor {
    constructor() { this.port = { postMessage() {} }; }
  }
  const registerProcessor = (name, cls) => { registeredName = name; Registered = cls; };
  const src = micWorkletSource();
  // AudioWorkletGlobalScope передаёт sampleRate как глобальную переменную.
  const fn = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate',
    `"use strict";\n${src}`);
  fn(AudioWorkletProcessor, registerProcessor, 48000);
  return { cls: Registered, name: registeredName };
}

test('ворклет: регистрируется и реально обрабатывает аудио', () => {
  const { cls, name } = loadWorklet();
  assert.equal(name, 'kadr-mic');
  assert.equal(typeof cls, 'function');

  const gate = new cls({ processorOptions: { noiseSuppression: true, autoGainControl: false } });
  const quietIn = [new Float32Array(128).fill(0.0002)];
  const quietOut = [new Float32Array(128)];
  // Несколько блоков, чтобы гейт успел закрыться (~0.8 с).
  for (let b = 0; b < 300; b++) gate.process([quietIn], [quietOut]);
  const qMax = Math.max(...quietOut[0].map((v) => Math.abs(v)));
  assert.ok(qMax < 0.0001, `гейт должен ослабить шум: ${qMax}`);

  const loud = new cls({ processorOptions: { noiseSuppression: true, autoGainControl: false } });
  const loudIn = [new Float32Array(128).fill(0.3)];
  const loudOut = [new Float32Array(128)];
  for (let b = 0; b < 20; b++) loud.process([loudIn], [loudOut]);
  const lMax = Math.max(...loudOut[0].map((v) => Math.abs(v)));
  assert.ok(lMax > 0.25, `громкий сигнал должен пройти: ${lMax}`);

  // Пустой вход не падает и даёт тишину.
  const empty = new cls({ processorOptions: {} });
  const out = [new Float32Array(128).fill(1)];
  assert.equal(empty.process([[]], [out]), true);
  assert.equal(Math.max(...out[0].map(Math.abs)), 0);

  // Команда stop завершает процессор.
  gate.port.onmessage({ data: 'stop' });
  assert.equal(gate.process([quietIn], [quietOut]), false);
});

/* --------------------- Web Audio-цепочка --------------------- */

class FakeNode {
  constructor(ctx) {
    this.ctx = ctx;
    this._log = ctx && ctx._log ? ctx._log : null;
    this.disconnected = false;
    this.channelCount = 2;
  }
  connect(n) {
    if (this._log) this._log.connectedPairs.push([this.kind, n.kind]);
    return n;
  }
  disconnect() { this.disconnected = true; }
}

function fakeEnv({ worklet = true, addModuleThrows = false, compressor = true, gain = true } = {}) {
  const log = { connectedPairs: [], addModuleUrls: [], closed: 0, resumed: 0, contexts: 0, workletOptions: null, compressor: null };
  class FakeCtx {
    constructor(opts) {
      this.opts = opts;
      this.state = 'suspended';
      this.created = [];
      this._log = log;
      log.contexts++;
      if (worklet) {
        this.audioWorklet = {
          addModule: async (url) => {
            log.addModuleUrls.push(url);
            if (addModuleThrows) throw new Error('addModule failed');
          },
        };
      }
    }
    createMediaStreamSource(stream) {
      const n = new FakeNode(this); n.kind = 'source'; n.stream = stream; this.created.push(n); return n;
    }
    createMediaStreamDestination() {
      const n = new FakeNode(this); n.kind = 'dest';
      const track = { id: 'processed-track', kind: 'audio', stop() {} };
      n.stream = { getAudioTracks: () => [track] };
      n.track = track; this.created.push(n); return n;
    }
    createBiquadFilter() {
      const n = new FakeNode(this); n.kind = 'filter';
      n.frequency = { value: 0 }; n.Q = { value: 0 }; n.type = '';
      this.created.push(n); return n;
    }
    createDynamicsCompressor() {
      if (!compressor) throw new Error('no compressor');
      const n = new FakeNode(this); n.kind = 'compressor';
      n.threshold = { value: 0 }; n.knee = { value: 0 }; n.ratio = { value: 0 };
      n.attack = { value: 0 }; n.release = { value: 0 };
      log.compressor = n; this.created.push(n); return n;
    }
    createGain() {
      if (!gain) throw new Error('no gain');
      const n = new FakeNode(this); n.kind = 'gain'; n.gain = { value: 1 }; this.created.push(n); return n;
    }
    async resume() { log.resumed++; this.state = 'running'; }
    async close() { log.closed++; this.state = 'closed'; }
  }
  class FakeWorkletNode extends FakeNode {
    constructor(ctx, name, options) {
      super(ctx); this.kind = 'worklet'; this.name = name; this.options = options;
      this.port = { postMessage() {}, onmessage: null };
      log.workletOptions = options;
    }
  }
  const env = {
    AudioContext: FakeCtx,
    AudioWorkletNode: worklet ? FakeWorkletNode : undefined,
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
    URL: {
      createObjectURL: (blob) => { log.lastBlob = blob; return 'blob:fake'; },
      revokeObjectURL: () => {},
    },
  };
  const stream = { getAudioTracks: () => [{ kind: 'audio', id: 'raw' }] };
  return { env, stream, log, FakeCtx };
}

test('цепочка: сырой поток идёт через ФВЧ и ворклет, наружу — только MediaStreamDestination', async () => {
  const { env, stream, log } = fakeEnv();
  assert.equal(softwareMicSupported(env), true);
  const chain = await createSoftwareMicChain(stream, { noiseSuppression: true, autoGainControl: false }, env);
  assert.ok(chain, 'цепочка должна собраться');
  assert.equal(chain.mode, 'worklet');
  assert.equal(chain.track.id, 'processed-track');
  assert.deepEqual(log.connectedPairs, [['source', 'filter'], ['filter', 'worklet'], ['worklet', 'dest']]);
  assert.equal(log.workletOptions.processorOptions.noiseSuppression, true);
  assert.equal(log.workletOptions.processorOptions.autoGainControl, false);
  assert.equal(log.workletOptions.outputChannelCount[0], 1);
  assert.deepEqual(log.addModuleUrls, ['blob:fake']);
  assert.match(log.lastBlob.parts[0], /registerProcessor\("kadr-mic"/);
  assert.ok(log.resumed >= 1, 'контекст должен быть запущен');
  chain.cleanup();
  assert.equal(log.closed, 1);
  // Повторная очистка безопасна.
  chain.cleanup();
});

test('цепочка: без AudioWorklet остаётся DynamicsCompressor (АРУ) и ФВЧ', async () => {
  const { env, stream, log } = fakeEnv({ worklet: true, addModuleThrows: true, compressor: true });
  const chain = await createSoftwareMicChain(stream, { noiseSuppression: true, autoGainControl: true }, env);
  assert.ok(chain);
  assert.equal(chain.mode, 'compressor');
  assert.ok(log.compressor, 'должен использоваться DynamicsCompressor');
  assert.equal(log.compressor.threshold.value, -28);
  assert.equal(log.compressor.ratio.value, 4);
  assert.deepEqual(log.connectedPairs, [['source', 'filter'], ['filter', 'compressor'], ['compressor', 'dest']]);
  chain.cleanup();
  assert.equal(log.closed, 1);
});

test('AudioContext: запускается синхронно в жесте и переиспользуется цепочкой', async () => {
  const { env, stream, log } = fakeEnv();
  const primed = primeMicAudioContext(env);
  assert.ok(primed, 'контекст должен создаться');
  // resume() вызван синхронно, до любых await.
  assert.equal(log.resumed, 1);
  assert.equal(primed.state, 'running');

  const chain = await createSoftwareMicChain(stream, {}, env, primed);
  assert.ok(chain);
  // Второй контекст не создавался — использован заранее запущенный.
  assert.equal(log.contexts, 1);
  assert.equal(chain.context, primed);
  chain.cleanup();
  assert.equal(log.closed, 1);
  assert.equal(primeMicAudioContext({}), null);
});

test('AudioContext: при сбое цепочки заранее созданный контекст закрывается', async () => {
  // Поток без дорожек: цепочка не строится, контекст не должен «утечь».
  const { env, log } = fakeEnv();
  const primed = primeMicAudioContext(env);
  assert.ok(primed);
  assert.equal(await createSoftwareMicChain({ getAudioTracks: () => [] }, {}, env, primed), null);
  assert.equal(log.closed, 1);

  // Ошибка создания узлов: контекст тоже закрывается.
  const second = fakeEnv({ worklet: false, compressor: false, gain: false });
  const primed2 = primeMicAudioContext(second.env);
  assert.ok(primed2);
  assert.equal(await createSoftwareMicChain(second.stream, {}, second.env, primed2), null);
  assert.equal(second.log.closed, 1);
});

test('цепочка: при отсутствии Web Audio возвращает null (будет сырая дорожка)', async () => {
  const { stream, env } = fakeEnv();
  assert.equal(await createSoftwareMicChain(stream, {}, {}), null);
  assert.equal(softwareMicSupported({}), false);
  // Поток без аудиодорожек не принимаем.
  assert.equal(await createSoftwareMicChain({ getAudioTracks: () => [] }, {}, env), null);
});
