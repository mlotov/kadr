/* Программная цепочка обработки микрофона в Web Viewer.

   Сырой поток getUserMedia -> MediaStreamAudioSourceNode ->
   BiquadFilter (ФВЧ 90 Гц) -> AudioWorklet 'kadr-mic' (гейт + АРУ) ->
   MediaStreamAudioDestinationNode -> дорожка для replaceTrack.

   Если AudioWorklet недоступен, остаётся DynamicsCompressor (АРУ) + ФВЧ.
   Никакой звук не выводится в динамики: цепочка заканчивается только
   MediaStreamDestination, поэтому эха от самой обработки нет.

   AudioContext создаётся/запускается синхронно в обработчике жеста
   (primeMicAudioContext), до ожидания getUserMedia: иначе на iOS Safari
   после системного запроса разрешения контекст может остаться
   приостановленным, и обработанная дорожка была бы без звука. */

import { micWorkletSource } from '../shared/audio/software-mic-processing.js';

export function softwareMicSupported(env = globalThis) {
  const Ctor = env.AudioContext || env.webkitAudioContext;
  return !!(Ctor && Ctor.prototype &&
    typeof Ctor.prototype.createMediaStreamDestination === 'function' &&
    typeof Ctor.prototype.createMediaStreamSource === 'function');
}

function resumeContext(ctx) {
  if (!ctx || typeof ctx.resume !== 'function') return;
  try {
    const p = ctx.resume();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* контекст уже запущен */ }
}

function closeContext(ctx) {
  if (!ctx) return;
  try { if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close(); } catch { /* уже */ }
}

/* Создаёт и запускает AudioContext. Вызывать синхронно в обработчике
   пользовательского действия (клик/change), до любых await. */
export function primeMicAudioContext(env = globalThis) {
  const Ctor = env.AudioContext || env.webkitAudioContext;
  if (!Ctor) return null;
  let ctx;
  try {
    try { ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' }); }
    catch { ctx = new Ctor({ latencyHint: 'interactive' }); }
  } catch { return null; }
  if (typeof ctx.createMediaStreamDestination !== 'function' ||
      typeof ctx.createMediaStreamSource !== 'function' ||
      typeof ctx.createBiquadFilter !== 'function') {
    closeContext(ctx);
    return null;
  }
  resumeContext(ctx);
  return ctx;
}

/* Возвращает { track, context, mode, cleanup } или null.
   mode: 'worklet' — гейт + АРУ; 'compressor' — только АРУ (гейта нет).
   primedContext — контекст из primeMicAudioContext (его владельцем
   становится цепочка; при неудаче он закрывается). */
export async function createSoftwareMicChain(rawStream, prefs = {}, env = globalThis, primedContext = null) {
  const fail = () => {
    closeContext(primedContext);
    return null;
  };
  if (!rawStream || typeof rawStream.getAudioTracks !== 'function' ||
      !rawStream.getAudioTracks().length) {
    return fail();
  }

  let ctx = primedContext;
  if (ctx && (typeof ctx.createMediaStreamDestination !== 'function' ||
      typeof ctx.createMediaStreamSource !== 'function' ||
      typeof ctx.createBiquadFilter !== 'function')) {
    closeContext(ctx);
    ctx = null;
  }
  if (!ctx) {
    ctx = primeMicAudioContext(env);
    if (!ctx) return null;
  }

  let source = null;
  let hp = null;
  let node = null;
  let dest = null;
  const cleanup = () => {
    try { if (node && node.port) node.port.postMessage('stop'); } catch { /* нет порта */ }
    for (const n of [source, hp, node, dest]) {
      try { if (n && typeof n.disconnect === 'function') n.disconnect(); } catch { /* уже */ }
    }
    closeContext(ctx);
  };

  try {
    let mode = 'worklet';
    if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' &&
        typeof env.AudioWorkletNode === 'function' && typeof env.Blob === 'function' &&
        env.URL && typeof env.URL.createObjectURL === 'function') {
      try {
        const blob = new env.Blob([micWorkletSource()], { type: 'application/javascript' });
        const url = env.URL.createObjectURL(blob);
        try { await ctx.audioWorklet.addModule(url); }
        finally { try { env.URL.revokeObjectURL(url); } catch { /* уже */ } }
        node = new env.AudioWorkletNode(ctx, 'kadr-mic', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
          processorOptions: {
            noiseSuppression: prefs.noiseSuppression !== false,
            autoGainControl: prefs.autoGainControl !== false,
          },
        });
      } catch {
        node = null;
      }
    }
    if (!node) {
      mode = 'compressor';
      if (typeof ctx.createDynamicsCompressor === 'function') {
        node = ctx.createDynamicsCompressor();
        if (node.threshold) node.threshold.value = -28;
        if (node.knee) node.knee.value = 12;
        if (node.ratio) node.ratio.value = 4;
        if (node.attack) node.attack.value = 0.005;
        if (node.release) node.release.value = 0.2;
      } else if (typeof ctx.createGain === 'function') {
        node = ctx.createGain();
      } else {
        cleanup();
        return null;
      }
    }

    source = ctx.createMediaStreamSource(rawStream);
    hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 90;
    hp.Q.value = 0.707;

    dest = ctx.createMediaStreamDestination();
    try { dest.channelCount = 1; dest.channelCountMode = 'explicit'; } catch { /* необязательно */ }

    source.connect(hp);
    hp.connect(node);
    node.connect(dest);

    resumeContext(ctx);

    const tracks = dest.stream.getAudioTracks();
    const track = tracks && tracks.length ? tracks[0] : null;
    if (!track) {
      cleanup();
      return null;
    }
    return { track, context: ctx, mode, cleanup };
  } catch {
    cleanup();
    return null;
  }
}
