/* Программная обработка микрофона зрителя (подход как в Discord).

   Зачем: если запросить у браузера системную обработку (echoCancellation /
   noiseSuppression / autoGainControl), мобильная ОС переключает аудиосессию
   в режим связи/звонка. В этом режиме СТРАДАЕТ и воспроизведение: звук
   трансляции становится моно/тише/с меньшей частотой дискретизации
   (Android — AAudio VOICE_COMMUNICATION + MODE_IN_COMMUNICATION, iOS —
   VoiceProcessingIO; WebKit bug 311451).

   Решение: захватываем микрофон «сырым» (все три обработки выключены),
   а шумоподавление и АРУ делаем сами в Web Audio (AudioWorklet):
     - ФВЧ 90 Гц (BiquadFilterNode в mic-chain.js);
     - мягкий экспандер/шумовой гейт;
     - медленная АРУ (RMS -> усиление, ограничение 0.5…4).
   Эхоподавление в браузере остаётся отдельным явным выбором пользователя:
   оно нужно для громкой связи, но на телефоне возвращает режим звонка.

   Чистые функции ниже используются и в AudioWorklet (их исходный код
   подставляется в micWorkletSource), и в юнит-тестах. */

/* Ограничения getUserMedia для «сырого» захвата: браузер не применяет
   никакой обработки и не переключает аудиорежим. browserEcho === true —
   пользователь явно включил системное эхоподавление (только оно). */
export function buildRawMicConstraints(options = {}) {
  const o = options || {};
  const audio = {
    echoCancellation: o.browserEcho === true,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
  };
  if (o.deviceId) audio.deviceId = { exact: o.deviceId };
  return audio;
}

/* Коэффициенты сглаживания для sampleRate (по умолчанию 48 кГц). */
export function micDspCoef(sampleRate) {
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 48000;
  return {
    envRelease: Math.exp(-1 / (0.120 * sr)),
    gateOpen: Math.exp(-1 / (0.004 * sr)),
    gateClose: Math.exp(-1 / (0.160 * sr)),
    rmsAvg: Math.exp(-1 / (0.050 * sr)),
    agcSmooth: Math.exp(-1 / (0.250 * sr)),
  };
}

export function createMicDspState() {
  return { env: 0, gate: 1, rms: 0, agc: 1 };
}

/* Один отсчёт: state меняется на месте, возвращается обработанный отсчёт.
   Функция самодостаточна (без внешних констант) — её toString() уходит
   в AudioWorklet. */
export function micProcessSample(state, sample, noiseSuppression, autoGainControl, coef) {
  const x = typeof sample === 'number' && Number.isFinite(sample) ? sample : 0;
  const c = coef;
  // 1. Шумовой гейт / мягкий экспандер.
  const abs = Math.abs(x);
  state.env = abs > state.env * c.envRelease ? abs : state.env * c.envRelease;
  let gateTarget = 1;
  if (noiseSuppression) {
    const thr = 0.006;   // порог ~ -44 dBFS
    const floor = 0.2;   // минимальное усиление ~ -14 дБ (не полная тишина)
    if (state.env < thr) gateTarget = Math.max(floor, state.env / thr);
    const k = gateTarget > state.gate ? c.gateOpen : c.gateClose;
    state.gate = gateTarget + (state.gate - gateTarget) * k;
  } else {
    state.gate = 1;
  }
  const gated = x * state.gate;
  // 2. АРУ: медленно подтягивает RMS к целевому уровню ~ -21 dBFS.
  let agcTarget = 1;
  if (autoGainControl) {
    state.rms = Math.sqrt(c.rmsAvg * state.rms * state.rms + (1 - c.rmsAvg) * gated * gated);
    agcTarget = 0.09 / Math.max(state.rms, 0.004);
    if (agcTarget > 4) agcTarget = 4;
    if (agcTarget < 0.5) agcTarget = 0.5;
    state.agc = agcTarget + (state.agc - agcTarget) * c.agcSmooth;
  } else {
    state.agc = 1;
  }
  const y = gated * state.agc;
  return y > 1 ? 1 : y < -1 ? -1 : y;
}

/* Исходник AudioWorklet-процессора 'kadr-mic'. Загружается через Blob URL
   в mic-chain.js; при недоступности AudioWorklet остаётся DynamicsCompressor. */
export function micWorkletSource() {
  return [
    `const micDspCoef = ${micDspCoef.toString()};`,
    `const createMicDspState = ${createMicDspState.toString()};`,
    `const micProcessSample = ${micProcessSample.toString()};`,
    'class KadrMicProcessor extends AudioWorkletProcessor {',
    '  constructor(options) {',
    '    super();',
    '    const o = (options && options.processorOptions) || {};',
    '    this.noiseSuppression = o.noiseSuppression !== false;',
    '    this.autoGainControl = o.autoGainControl !== false;',
    '    this.coef = micDspCoef(sampleRate);',
    '    this.state = createMicDspState();',
    '    this.alive = true;',
    '    this.port.onmessage = (e) => { if (e.data === "stop") this.alive = false; };',
    '  }',
    '  process(inputs, outputs) {',
    '    if (!this.alive) return false;',
    '    const output = outputs[0];',
    '    if (!output || !output.length) return true;',
    '    const out = output[0];',
    '    const input = inputs[0];',
    '    const inCh = input && input.length ? input[0] : null;',
    '    if (!inCh || !inCh.length) { out.fill(0); return true; }',
    '    for (let i = 0; i < out.length; i++) {',
    '      const s = i < inCh.length ? inCh[i] : 0;',
    '      out[i] = micProcessSample(this.state, s, this.noiseSuppression, this.autoGainControl, this.coef);',
    '    }',
    '    return true;',
    '  }',
    '}',
    'registerProcessor("kadr-mic", KadrMicProcessor);',
  ].join('\n');
}
